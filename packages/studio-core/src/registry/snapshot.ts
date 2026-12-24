// What the resolver may know about releases, read from the disk at one moment:
// the approved sources, the release records, their lifecycle, and the manifests
// from the content store (M1-ADR-0025). Reads only.

import { canonicalBytes, compareCodeUnits } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS, decodeJson } from "#protocol/decode.ts";
import { blobDigest, revisionDigestInput } from "#protocol/digest.ts";
import { StudioError, type PublicError } from "#protocol/errors.ts";
import { isId, type ResourceKey, type StudioId } from "#protocol/ids.ts";
import type { ResourceManifest } from "#protocol/manifest.ts";
import { RELEASES_PATH, releaseLog, type ReleaseEntry } from "#registry/catalog.ts";
import { storeError, type ContentStore } from "#registry/content-store.ts";
import { EVENTS_PATH, headsOf, readResource, type ReleaseState, type ResourceHeads } from "#registry/lifecycle.ts";
import { namesIn } from "#registry/numbered-log.ts";
import { SOURCES, readSources, sourceLog, unsupportedType, type Source } from "#registry/sources.ts";
import type { CatalogSnapshot, Lifecycle, ResolverPolicy, SnapshotRelease } from "#resolver/types.ts";

/** Something the snapshot had to leave out. Its library is incomplete; without one, every library is. */
export interface SnapshotProblem {
  libraryId?: StudioId<"library">;
  resourceId?: StudioId<"resource">;
  version?: string;
  sourceId?: StudioId<"source">;
  error: PublicError;
}
export interface SnapshotOptions {
  studioRoot: string;
  store: ContentStore;
  /** What the resolver allows; passed on in the snapshot as it is. */
  policy: ResolverPolicy;
}
export interface SnapshotReport {
  snapshot: CatalogSnapshot;
  /** Empty exactly when every source is complete. */
  problems: SnapshotProblem[];
}

/** Sweeps before giving up on a catalog that never stands still. */
const MAX_SWEEPS = 100;
/** Resources read at the same time. */
const WIDTH = 8;
/** As text, a manifest may be several times as long as the draft's YAML, which is limited to 1 MiB. */
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MANIFEST_LIMITS = { maxBytes: MAX_MANIFEST_BYTES, maxDepth: DEFAULT_DECODE_LIMITS.maxDepth, maxNodes: 2 * DEFAULT_DECODE_LIMITS.maxNodes };

/** How far every log goes. */
interface Sweep {
  sources: number;
  resources: { key: ResourceKey; heads: ResourceHeads }[];
  problems: SnapshotProblem[];
}

/** Runs `work`, and turns a failure we can name into a problem. */
async function noting(problems: SnapshotProblem[], where: Omit<SnapshotProblem, "error">, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    problems.push({ ...where, error: error.toPublic() });
  }
}

async function sweep(studioRoot: string): Promise<Sweep> {
  const { last: sources } = await sourceLog.list(studioRoot, SOURCES);
  const problems: SnapshotProblem[] = [];
  const resources: Sweep["resources"] = [];
  /** The IDs below a directory of releases and the same one of events: a resource of which only events are left was lost. */
  const idsIn = async <K extends "library" | "resource">(kind: K, path: string): Promise<StudioId<K>[]> => {
    const names = new Set<string>();
    for (const area of [EVENTS_PATH, RELEASES_PATH]) for (const name of await namesIn(studioRoot, `${area}${path}`, releaseLog.damaged)) names.add(name);
    const ids = [...names].filter((name): name is StudioId<K> => isId(kind, name)).sort(compareCodeUnits);
    // It may be one of ours that was renamed.
    if (ids.length < names.size) problems.push({ ...(path ? { libraryId: path.slice(1) as StudioId<"library"> } : {}), error: releaseLog.damaged().toPublic() });
    return ids;
  };
  await noting(problems, {}, async () => {
    for (const libraryId of await idsIn("library", "")) {
      await noting(problems, { libraryId }, async () => {
        for (const resourceId of await idsIn("resource", `/${libraryId}`)) {
          const key = { libraryId, resourceId };
          await noting(problems, key, async () => { resources.push({ key, heads: (await headsOf(studioRoot, key)).heads }); });
        }
      });
    }
  });
  return { sources, resources, problems };
}

/**
 * The state of all logs at one moment. They only ever grow, so two sweeps with
 * the same result prove that everything stood exactly so between the two.
 */
async function standingStill(studioRoot: string): Promise<Sweep> {
  let before = await sweep(studioRoot);
  for (let count = 1; count < MAX_SWEEPS; count += 1) {
    const now = await sweep(studioRoot);
    if (JSON.stringify(now) === JSON.stringify(before)) return now;
    before = now;
  }
  throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "The catalog kept changing while it was read.", retryable: true });
}

async function readManifest(store: ContentStore, { record, kind, slug }: ReleaseEntry): Promise<ResourceManifest> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for await (const chunk of store.read({ kind: "manifest", digest: record.revisionDigest, maxBytes: MAX_MANIFEST_BYTES })) {
      length += chunk.length;
      if (length > MAX_MANIFEST_BYTES) throw new StudioError("BUDGET_EXCEEDED", { dimension: "content.bytes" });
      chunks.push(chunk);
    }
  } catch (error) {
    throw storeError(error);
  }
  const bytes = Buffer.concat(chunks);
  // The store's word is not enough, nor is a sound manifest of another release.
  if ((blobDigest(bytes) as string) !== record.revisionDigest) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
  const manifest = revisionDigestInput(decodeJson(bytes, MANIFEST_LIMITS) as unknown as ResourceManifest);
  const { identity } = manifest;
  const isOwn = identity.libraryId === record.libraryId && identity.resourceId === record.resourceId && identity.slug === slug && manifest.kind === kind && manifest.version === record.version;
  if (!isOwn || (blobDigest(canonicalBytes(manifest)) as string) !== record.revisionDigest) throw releaseLog.damaged();
  return manifest;
}

/** What a release may be used for now. Without its source's approval nothing new is built on it, but what was built stays. */
const standing = (lifecycle: Lifecycle, source: Source): Lifecycle =>
  (source.status === "withdrawn" && (lifecycle === "published" || lifecycle === "deprecated") ? "yanked" : lifecycle);

/**
 * The catalog as the resolver takes it. The same files give the same snapshot.
 * Whatever cannot be read, or comes from a source that was never approved here,
 * is left out, makes its library incomplete and is listed in `problems`.
 * Throws when the approved sources themselves cannot be read.
 */
export async function readCatalogSnapshot({ studioRoot, store, policy }: SnapshotOptions): Promise<SnapshotReport> {
  const { sources: changes, resources, problems } = await standingStill(studioRoot);
  const sources = await readSources(studioRoot, changes);
  for (const { sourceId, libraryId, type } of sources) if (type !== "local") problems.push({ libraryId, sourceId, error: unsupportedType(type).toPublic() });

  const releases: { at: string; release: SnapshotRelease }[] = [];
  const add = async (key: ResourceKey, { entry, lifecycle, events }: ReleaseState, sequence: number) => {
    const { version, sourceId, revisionDigest } = entry.record;
    const approved = (id: string) => sources.find((source) => source.sourceId === id && source.libraryId === key.libraryId);
    const source = approved(sourceId);
    // An event may loosen a state as well, so its source counts like the release's own.
    const stranger = [sourceId, ...events.map(({ event }) => event.sourceId)].find((id) => !approved(id));
    if (!source || stranger) {
      problems.push({ ...key, version, sourceId: stranger, error: new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This source was never approved for the library." }).toPublic() });
      return;
    }
    await noting(problems, { ...key, version }, async () => {
      const manifest = await readManifest(store, entry);
      releases.push({ at: `${key.libraryId}/${key.resourceId}/${String(sequence).padStart(8, "0")}`, release: { sourceId, revisionDigest, lifecycle: standing(lifecycle, source), manifest } });
    });
  };
  const queue = resources.values();
  await Promise.all(Array.from({ length: WIDTH }, async () => {
    for (const { key, heads } of queue) {
      await noting(problems, key, async () => {
        const { releases: found } = await readResource(studioRoot, key, heads);
        for (const [index, release] of found.entries()) await add(key, release, index + 1);
      });
    }
  }));

  const order = (problem: SnapshotProblem) => JSON.stringify([problem.libraryId ?? "", problem.resourceId ?? "", problem.version ?? "", problem.sourceId ?? "", problem.error]);
  problems.sort((a, b) => compareCodeUnits(order(a), order(b)));
  releases.sort((a, b) => compareCodeUnits(a.at, b.at));
  return {
    snapshot: {
      sources: sources.map(({ sourceId, libraryId }) => {
        const isIncomplete = problems.some((problem) => problem.libraryId === undefined || problem.libraryId === libraryId);
        // Counts the entries of the library's logs, which are only ever added: it never falls, and rises with every change. Of what cannot be listed nothing is counted.
        const generation = resources.reduce((sum, { key, heads }) => (key.libraryId === libraryId ? sum + heads.releases + heads.events : sum), 0);
        return { sourceId, libraryId, generation, complete: !isIncomplete, ...(isIncomplete ? { incompleteReason: "metadata" as const } : {}) };
      }),
      releases: releases.map(({ release }) => release),
      policy,
    },
    problems,
  };
}
