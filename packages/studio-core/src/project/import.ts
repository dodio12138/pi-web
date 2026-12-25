// Taking in an export (M2-ADR-0033). Everything in it is untrusted: nothing is
// written before all of it is read and checked. Then the content comes first,
// the approval of its sources next, and each release last and in one step, so
// whatever stops this, no release is seen that is not whole, and doing it again
// does the rest.

import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { basename } from "node:path";
import { canonicalize } from "#protocol/canonical.ts";
import { blobDigest, treeDigest } from "#protocol/digest.ts";
import { StudioError, toStudioError, type Issue } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { TreeEntry } from "#protocol/manifest.ts";
import { issueAt } from "#project/change-journal.ts";
import { EXPORT_FILE, EXPORT_LIMITS, contentBytes, exportError, parseExport, refOf, type ExportedRelease, type ProjectExport } from "#project/export-format.ts";
import { readTree, storeAll, type ContentReader, type ContentRef } from "#registry/content-store.ts";
import { objectPath } from "#registry/disk-store.ts";
import { chunksOf, readDraftFiles } from "#registry/draft-files.ts";
import { packageProblems } from "#registry/draft.ts";
import { addForeignRelease, importConflict, importOutcome, type ForeignRelease, type ImportOutcome } from "#registry/import-release.ts";
import { catalogLibraries, readManifest, type CatalogOptions } from "#registry/snapshot.ts";
import { approveImported, importApproval, readSources, type ImportedSource } from "#registry/sources.ts";
import type { Lifecycle } from "#resolver/types.ts";
import { disk, fileError } from "#storage/files.ts";

export interface ImportOptions extends CatalogOptions {
  /** The directory that `exportProject` made. */
  directory: string;
}

/** One release of the export, and what becomes of it here. */
export interface ImportDecision extends ExportedRelease {
  /** `identical`: it is here already, and stays as it is. */
  outcome: ImportOutcome["status"];
  /** Of one that is here already: its state here, which may be another than in the export. */
  lifecycleHere?: Lifecycle;
  /** Of a conflict. */
  error?: StudioError;
}
export interface ImportPreview extends Pick<ProjectExport, "projectId" | "lockDigest" | "isComplete" | "leftOut"> {
  releases: ImportDecision[];
  /** The sources that importing would approve, each for its one library and without the right to publish. */
  approvals: { sourceId: StudioId<"source">; libraryId: StudioId<"library">; projectId?: StudioId<"project"> }[];
  /** Libraries that get releases although a source of this Studio publishes to them, too. */
  alsoPublishedHere: StudioId<"library">[];
}

/** Reads the objects of an export. As with any `ContentReader`, whoever uses it compares them with their digests. */
const readerOf = (root: string): ContentReader => ({
  async *read(ref) {
    const { type, absolutePath } = await resolveInsideRoot(root, objectPath(ref));
    if (type !== "file") throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingBlob" });
    const handle = await disk(open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
    try {
      yield* chunksOf(handle, "maxBytes" in ref ? ref.maxBytes : ref.sizeBytes);
    } catch (error) {
      throw fileError(error);
    } finally {
      await handle.close();
    }
  },
});

/** An export has at most 3 × 257 directories. The rest is for what Finder adds to them. */
const MAX_OTHER_ENTRIES = 2000;

/** Throws unless the directory holds exactly the files that export.json names, each with its bytes, and no link. */
async function assertExactFiles(root: string, document: ProjectExport, own: Uint8Array): Promise<void> {
  const expected = new Map(document.objects.map(({ kind, digest, sizeBytes }) => [objectPath(refOf({ kind, digest, sizeBytes })), { digest, sizeBytes }]));
  expected.set(EXPORT_FILE, { digest: blobDigest(own), sizeBytes: own.length });
  // What is there may be anything, so what should be there sets the limits.
  const limits = {
    maxEntries: expected.size + MAX_OTHER_ENTRIES, maxDepth: 4, maxManifestBytes: 0, maxTotalBytes: contentBytes(document) + own.length,
    maxFileBytes: [...expected.values()].reduce((most, { sizeBytes }) => Math.max(most, sizeBytes), 0),
  };
  const { entries, paths, problems, exclusions } = await readDraftFiles(root, limits, { isPublished: true }).catch((error: unknown) => {
    const { code } = toStudioError(error);
    throw code === "PLAN_STALE" ? new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "The export changed while it was read.", retryable: true, cause: error }) : error;
  });
  const extra = [...problems, ...exclusions.filter(({ path, rule }) => !(rule === "exclude.systemFile" && basename(path) === ".DS_Store"))];
  const refused = new Set(extra.map(({ path }) => path));
  const found = [...paths?.files ?? [], ...(entries ?? []).flatMap(({ type, path }) => (type === "directory" ? [path] : []))];
  const issues: Issue[] = [
    // Names first: they say more than that all of it together is too large.
    ...found.filter((path) => !expected.has(path)).map((path) => issueAt(path, "export.unexpected")),
    ...(paths ? [...expected.keys()].filter((path) => !paths.files.has(path) && !refused.has(path)).map((path) => issueAt(path, "export.missing")) : []),
    ...extra.map(({ path, rule }) => issueAt(path, rule)),
  ];
  if (issues.length > 0 || !entries) throw exportError(issues);
  const isRight = (entry: TreeEntry) => entry.type === "file" && entry.blobDigest === expected.get(entry.path)!.digest && entry.sizeBytes === expected.get(entry.path)!.sizeBytes;
  if (!entries.every(isRight)) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" }, { message: "A file of the export is not what its name says." });
}

/** The releases with their manifests. Throws unless each is one that could have been published, and together they are all that the export holds. */
async function readReleases(reader: ContentReader, { releases, objects }: ProjectExport): Promise<ForeignRelease[]> {
  const unused = new Map(objects.map(({ kind, digest, sizeBytes }) => [`${kind} ${digest}`, sizeBytes]));
  const found: ForeignRelease[] = [];
  const known = new Map(unused);
  for (const [index, { record, kind, slug, lifecycle, license }] of releases.entries()) {
    const at = `/releases/${index}`;
    const need = (object: string, sizeBytes = known.get(object)) => {
      if (sizeBytes === undefined || known.get(object) !== sizeBytes) throw exportError([{ pointer: at, rule: "export.missingObject" }]);
      unused.delete(object);
    };
    need(`manifest ${record.revisionDigest}`);
    const manifest = await readManifest(reader, { record, kind, slug }).catch((error: unknown) => {
      // Said of a catalog's record elsewhere. Here it is the export that is wrong.
      if (!(error instanceof StudioError) || error.code !== "INTEGRITY_FAILED") throw error;
      throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: `What ${EXPORT_FILE} says about a release is not what its manifest says.`, cause: error });
    });
    // What was judged is what export.json says, so it has to be true.
    if (canonicalize(manifest.license) !== canonicalize(license)) throw exportError([{ pointer: `${at}/license`, rule: "export.otherLicense" }]);
    need(`tree ${manifest.treeDigest}`);
    const tree = await readTree(reader, manifest.treeDigest);
    // The same tree written in another way would have another digest wherever it is checked later.
    if (treeDigest(tree) !== manifest.treeDigest) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
    for (const entry of tree.entries) if (entry.type === "file") need(`blob ${entry.blobDigest}`, entry.sizeBytes);
    const [problem] = packageProblems(manifest, tree);
    if (problem) throw exportError([{ pointer: at, rule: problem.rule }]);
    found.push({ record, manifest, lifecycle });
  }
  if (unused.size > 0) throw exportError([{ pointer: "/objects", rule: "export.unusedObject" }]);
  return found;
}

interface CheckedExport {
  document: ProjectExport;
  releases: ForeignRelease[];
  reader: ContentReader;
}

async function readExport(directory: string): Promise<CheckedExport> {
  const none = (cause: unknown) => new StudioError("NOT_FOUND_OR_DENIED", {}, { message: `This is not an export: there is no readable ${EXPORT_FILE}.`, cause });
  const root = await realpath(directory).catch((error: unknown) => { throw none(error); });
  const bytes = await readFileInsideRoot(root, EXPORT_FILE, EXPORT_LIMITS.fileBytes, { refuseHardLinks: true }).catch((error: unknown) => {
    throw error instanceof StudioError && error.code === "NOT_FOUND_OR_DENIED" ? none(error) : error;
  });
  const document = parseExport(bytes);
  await assertExactFiles(root, document, bytes);
  const reader = readerOf(root);
  return { document, releases: await readReleases(reader, document), reader };
}

interface Prepared extends CheckedExport {
  preview: ImportPreview;
  /** The sources of releases that are not here yet. */
  sources: ImportedSource[];
}

/** Only reads. */
async function prepare({ directory, studioRoot }: Omit<ImportOptions, "store">): Promise<Prepared> {
  const checked = await readExport(directory);
  const { document: { projectId, lockDigest, isComplete, leftOut, libraries, releases: exported }, releases } = checked;
  // Its releases are here, but not whose it is, as after .studio/local was lost. What the export says about that might open it to others.
  const orphans = new Set<string>(await catalogLibraries(studioRoot));
  const known = await readSources(studioRoot);
  for (const { libraryId } of known) orphans.delete(libraryId);
  const orphan = libraries.find(({ libraryId }) => orphans.has(libraryId));
  if (orphan) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: `${orphan.libraryId} has releases here, but no source of it was ever approved, so nobody can tell whose it is. Approve its source first.` });
  const sources = new Map<string, ImportedSource>();
  const decisions: ImportDecision[] = [];
  for (const [index, release] of releases.entries()) {
    const outcome = await importOutcome(studioRoot, release);
    decisions.push({
      ...exported[index], outcome: outcome.status,
      ...(outcome.status === "identical" ? { lifecycleHere: outcome.lifecycle } : {}),
      ...(outcome.status === "conflict" ? { error: importConflict(release, outcome.reason) } : {}),
    });
    const { sourceId, libraryId } = release.record;
    if (outcome.status === "new") sources.set(sourceId, { sourceId, libraryId, projectId, isPrivate: libraries.find((library) => library.libraryId === libraryId)!.isPrivate });
  }
  const approvals = [...sources.values()].flatMap((source) => {
    const approval = importApproval(known, source);
    return approval ? [{ sourceId: approval.sourceId, libraryId: approval.libraryId, ...(approval.projectId === undefined ? {} : { projectId: approval.projectId }) }] : [];
  });
  const growing = new Set([...sources.values()].map(({ libraryId }) => libraryId));
  const alsoPublishedHere = [...growing].filter((libraryId) => known.some((source) => source.libraryId === libraryId && source.allow.includes("publish")));
  return { ...checked, sources: [...sources.values()], preview: { projectId, lockDigest, isComplete, leftOut, releases: decisions, approvals, alsoPublishedHere } };
}

/** What importing would do. Reads and checks all of the export, and writes nothing. */
export const previewImport = async (options: Omit<ImportOptions, "store">): Promise<ImportPreview> => (await prepare(options)).preview;

export interface ImportResult extends ImportPreview {
  /** `unchanged`: every release was here already. */
  status: "imported" | "unchanged";
}

/**
 * Adds the releases of an export to this Studio's catalog. One that is here with
 * other content is IDENTITY_CONFLICT, and nothing is imported then. Content of
 * releases that are here already is put back if it was lost.
 */
export async function importProject({ directory, studioRoot, store }: ImportOptions): Promise<ImportResult> {
  const { preview, document, releases, reader, sources } = await prepare({ directory, studioRoot });
  const conflict = preview.releases.find(({ error }) => error)?.error;
  if (conflict) throw conflict;
  await storeAll(store, document.objects.map((object) => {
    const ref: ContentRef = refOf(object);
    // The store compares the bytes with the digest, so a file that changed since it was checked is refused.
    return { ref, put: () => store.put(ref, reader.read(ref)) };
  }));
  for (const source of sources) await approveImported(studioRoot, source);
  let added = 0;
  for (const release of releases) if (await addForeignRelease(studioRoot, release) === "added") added += 1;
  return { ...preview, status: added > 0 ? "imported" : "unchanged" };
}
