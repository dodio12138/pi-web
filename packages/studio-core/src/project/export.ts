// Taking a project's releases elsewhere (M2-ADR-0033): what its lock names and
// may be passed on, as a directory that `importProject` reads.

import { mkdir, realpath, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalBytes } from "#protocol/canonical.ts";
import { blobDigest } from "#protocol/digest.ts";
import { StudioError, type Issue } from "#protocol/errors.ts";
import { assertSupportedPlatform } from "#protocol/fs-path.ts";
import { formatResourceKey, type ResourceKey, type StudioId } from "#protocol/ids.ts";
import { openLocked } from "#project/apply.ts";
import { EXPORT_FILE, exportBytes, redistributionOf, type ExportContent, type ExportedRelease, type Redistribution } from "#project/export-format.ts";
import type { ProjectPlace } from "#project/files.ts";
import { previewResolution, type ResolutionPreview } from "#project/resolution.ts";
import { once, type ContentRef } from "#registry/content-store.ts";
import { objectPath } from "#registry/disk-store.ts";
import type { OpenedRelease, OpenedReleases } from "#registry/release-reader.ts";
import type { CatalogOptions } from "#registry/snapshot.ts";
import { codeOf, disk, fileError, statOrNull, sync, temporaryPath, writeVerified } from "#storage/files.ts";

export interface PreviewExportOptions extends CatalogOptions, ProjectPlace {
  /** Resources with an unclear license that the person may pass on, and says so. */
  include?: readonly ResourceKey[];
  /** The directory to make. There must be nothing by that name, and the one above it must exist. */
  target?: string;
}
export interface ExportOptions extends PreviewExportOptions {
  target: string;
}

/** One release of the lock, and what becomes of it. */
export interface ExportDecision extends Pick<ExportedRelease, "record" | "kind" | "slug" | "license"> {
  lifecycle: OpenedRelease["lifecycle"];
  redistribution: Redistribution;
  /** Null: it stays out. */
  includedBy: ExportedRelease["includedBy"] | null;
  /** Another project that its manifest names as its origin. A manifest cannot be changed, so that name goes along. */
  namesProject?: StudioId<"project">;
}
export interface ExportPlan {
  /** What export.json says. */
  content: ExportContent;
  /** Every release of the lock, in its order. */
  decisions: ExportDecision[];
}
export interface ExportPreview {
  /** Whether the lock can be used as it stands. */
  resolution: ResolutionPreview;
  /** Null when it cannot. */
  plan: ExportPlan | null;
}

interface Prepared {
  preview: ExportPreview;
  work: null | { content: ExportContent; opened: OpenedReleases; sources: ExportSource[] };
}
interface ExportSource {
  ref: ContentRef;
  /** Its bytes, or the release of the lock and the path in it to read them from. */
  from: Uint8Array | { release: number; path: string };
}

/** A lock as it is needs no solver. */
const NO_SOLVER = { solve: (): never => { throw new TypeError("A frozen lock is not solved"); } };

/** Everything that a release consists of. */
function sourcesOf({ manifest, tree, record }: OpenedRelease, release: number): ExportSource[] {
  const documents = ([["manifest", record.revisionDigest, manifest], ["tree", manifest.treeDigest, tree]] as const).map(([kind, digest, document]) => {
    const from = canonicalBytes(document);
    return { ref: { kind, digest, sizeBytes: from.length } as ContentRef, from };
  });
  return [...documents, ...tree.entries.flatMap((entry) => (entry.type === "file" ? [{ ref: { kind: "blob" as const, digest: entry.blobDigest, sizeBytes: entry.sizeBytes }, from: { release, path: entry.path } }] : []))];
}

function decide({ record, lifecycle, manifest: { kind, identity: { slug }, license, provenance } }: OpenedRelease, projectId: string, isIncluded: boolean): ExportDecision {
  const redistribution = redistributionOf(license);
  const origin = provenance?.sourceProjectId;
  return {
    record, kind, slug, lifecycle, license, redistribution, includedBy: redistribution === "allowed" ? "license" : isIncluded ? "person" : null,
    ...(origin === undefined || origin === projectId ? {} : { namesProject: origin }),
  };
}

/** A person's word that says nothing is a slip, and one for a restricted release does not count. */
function assertIncludable(include: readonly ResourceKey[], opened: readonly OpenedRelease[]): void {
  const issues = include.flatMap((key, index): Issue[] => {
    const release = opened.find(({ record }) => formatResourceKey(record) === formatResourceKey(key));
    const says = release && redistributionOf(release.manifest.license);
    return says === "unclear" ? [] : [{ pointer: `/include/${index}`, rule: says === undefined ? "include.notInLock" : says === "restricted" ? "include.restricted" : "include.notNeeded" }];
  });
  if (issues.length > 0) throw new StudioError("PLAN_INVALID", { issues }, { message: "Only a release of the lock whose license leaves open whether it may be passed on can be included on your word. Nothing was written." });
}

async function prepare({ studioRoot, store, projectId, at, include = [] }: PreviewExportOptions): Promise<Prepared> {
  const resolution = await previewResolution({ studioRoot, store, projectId, at, mode: { type: "frozen" }, solver: NO_SOLVER });
  if (resolution.result.status === "failed") return { preview: { resolution, plan: null }, work: null };
  const { lock, lockDigest } = resolution.result;
  const opened = await openLocked({ studioRoot, store, projectId }, lock);
  assertIncludable(include, opened.releases);
  const wanted = new Set(include.map((key) => formatResourceKey(key)));
  const decisions = opened.releases.map((release) => decide(release, projectId, wanted.has(formatResourceKey(release.record))));

  const sources = new Map<string, ExportSource>();
  const libraries = new Map<string, ExportContent["libraries"][number]>();
  const [releases, leftOut]: [ExportContent["releases"], ExportContent["leftOut"]] = [[], []];
  for (const [index, { record, kind, slug, lifecycle, license, redistribution, includedBy }] of decisions.entries()) {
    const { libraryId, resourceId, version, revisionDigest } = record;
    // A project cannot open a revoked one.
    if (lifecycle === "revoked") throw new StudioError("PERMISSION_DENIED", { reason: "policy" });
    if (includedBy === null) {
      leftOut.push({ libraryId, resourceId, version, revisionDigest, slug, reason: redistribution === "restricted" ? "restricted" : "unclear" });
      continue;
    }
    releases.push({ record, kind, slug, lifecycle, license, includedBy });
    libraries.set(libraryId, { libraryId, isPrivate: opened.releases[index].source.projectId !== undefined });
    for (const source of sourcesOf(opened.releases[index], index)) sources.set(objectPath(source.ref), source);
  }
  const content: ExportContent = {
    schemaVersion: 1, projectId, lockDigest, isComplete: leftOut.length === 0, libraries: [...libraries.values()], releases, leftOut, objects: [...sources.values()].map(({ ref }) => ref),
  };
  return { preview: { resolution, plan: { content, decisions } }, work: { content, opened, sources: [...sources.values()] } };
}

/** What an export would hold and what it would leave out, and why. Writes nothing. */
export async function previewExport({ target, ...options }: PreviewExportOptions): Promise<ExportPreview> {
  if (target !== undefined) await freeTarget(target);
  const { preview, work } = await prepare(options);
  // Its limits, too.
  if (work) exportBytes(work.content);
  return preview;
}

const exists = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "file.exists" }] }, { message: "There is something by the name of the export already. Nothing was written." });

async function freeTarget(path: string): Promise<string> {
  const absolute = resolve(path);
  const above = await realpath(dirname(absolute)).catch((cause: unknown) => { throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "The directory for the export is not there.", cause }); });
  const target = join(above, basename(absolute));
  if (await disk(statOrNull(target))) throw exists();
  return target;
}

/** Writes every object and then export.json into a new directory, all of it flushed. */
async function writeExport(directory: string, { content, sources }: NonNullable<Prepared["work"]>, read: (release: number, path: string) => AsyncIterable<Uint8Array>): Promise<void> {
  const bytes = exportBytes(content);
  await disk(mkdir(directory));
  const directories = new Set([directory]);
  for (const { ref, from } of sources) {
    const path = join(directory, objectPath(ref));
    for (let above = dirname(path); !directories.has(above); above = dirname(above)) directories.add(above);
    await disk(mkdir(dirname(path), { recursive: true }));
    await writeVerified(path, ref, from instanceof Uint8Array ? once(from) : read(from.release, from.path), 0o644);
  }
  await writeVerified(join(directory, EXPORT_FILE), { digest: blobDigest(bytes), sizeBytes: bytes.length }, once(bytes), 0o644);
  for (const path of directories) await disk(sync(path));
}

/**
 * Writes the export, which gets its name in one step when it is whole. Every
 * release is asked for once more right before that: a permission that was taken
 * back or a release that was revoked by then leaves nothing behind.
 */
export async function exportProject({ target: path, ...options }: ExportOptions): Promise<ExportPreview> {
  assertSupportedPlatform();
  const target = await freeTarget(path);
  const { preview, work } = await prepare(options);
  if (!work) return preview;
  const temporary = temporaryPath(target);
  try {
    await writeExport(temporary, work, await work.opened.permit());
    await work.opened.permit();
    // A rename replaces an empty directory without a word.
    if (await disk(statOrNull(target))) throw exists();
    await rename(temporary, target).catch((error: unknown) => { throw ["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(codeOf(error)) ? exists() : fileError(error); });
  } catch (error) {
    await rm(temporary, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  await sync(dirname(target)).catch((cause: unknown) => { throw new StudioError("UNKNOWN", {}, { message: "The export was written, but it is not certain that it is on the disk.", cause }); });
  return preview;
}
