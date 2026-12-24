// Reading published content by permission (section 5.2 item 6 of the
// specification, M1-ADR-0027). The way in is always the name of a release:
// a digest alone opens nothing, so knowing one of another project's is no use.

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { LibraryIdSchema, ProjectIdSchema, ResourceIdSchema, type StudioId } from "#protocol/ids.ts";
import type { ReleaseRecord, ResourceManifest, TreeManifest } from "#protocol/manifest.ts";
import { ReleaseVersionSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { readBlob, readTree } from "#registry/content-store.ts";
import { readableLibraries } from "#registry/grants.ts";
import { readResource, type ReleaseState } from "#registry/lifecycle.ts";
import { neverApproved, readManifest, standing, strangerOf, type CatalogOptions } from "#registry/snapshot.ts";
import { readSources, type Source } from "#registry/sources.ts";
import type { Lifecycle } from "#resolver/types.ts";

const RequestSchema = strictObject({
  projectId: Type.Union([ProjectIdSchema, Type.Null()]),
  release: strictObject({ libraryId: LibraryIdSchema, resourceId: ResourceIdSchema, version: ReleaseVersionSchema }),
});
const requestValidator = Compile(RequestSchema);

export interface OpenOptions extends CatalogOptions, Static<typeof RequestSchema> {
  /** The project that reads. Null is the person who owns the Studio and sees everything; it is never assumed. */
  projectId: StudioId<"project"> | null;
}
export interface OpenedRelease {
  record: ReleaseRecord;
  /** As the snapshot says it: without its source's approval a release counts as yanked at best. */
  lifecycle: Lifecycle;
  /** The source that published it. */
  source: Source;
  manifest: ResourceManifest;
  tree: TreeManifest;
  /**
   * One file of the tree, by its path. Permission is asked again when the first
   * chunk is. As with `ContentStore.read`: act on nothing before the end.
   */
  read(path: string): AsyncIterable<Uint8Array>;
}

/** The same for what is hidden and what does not exist, so that nobody learns which it was. */
const notFound = () => new StudioError("NOT_FOUND_OR_DENIED", {});

/**
 * Opens one exact release. What the project may not see is NOT_FOUND_OR_DENIED,
 * like what is not there; a revoked release is PERMISSION_DENIED for every
 * project. An opening that begins after a grant was withdrawn fails.
 */
export async function openRelease({ studioRoot, store, projectId, release }: OpenOptions): Promise<OpenedRelease> {
  const request = { projectId, release };
  if (!requestValidator.Check(request)) throw invalid(schemaIssues(requestValidator.Errors(request)), "OpenRelease");
  const { libraryId, resourceId, version } = release;

  const assertMayRead = async () => {
    if (projectId !== null && !(await readableLibraries(studioRoot, projectId)).has(libraryId)) throw notFound();
  };
  /** The release as it stands now, if it may be read. Not even damage is reported to a project that may not see the library. */
  const current = async (): Promise<{ found: ReleaseState; source: Source; lifecycle: Lifecycle }> => {
    await assertMayRead();
    const { releases } = await readResource(studioRoot, { libraryId, resourceId });
    const found = releases.find(({ entry }) => entry.record.version === version);
    if (!found) throw notFound();
    // After the release: its source was approved before it.
    const sources = await readSources(studioRoot);
    if (strangerOf(sources, found)) throw neverApproved();
    const source = sources.find(({ sourceId }) => sourceId === found.entry.record.sourceId)!;
    const lifecycle = standing(found.lifecycle, source);
    if (projectId !== null && lifecycle === "revoked") throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This release is revoked." });
    return { found, source, lifecycle };
  };

  const { found: { entry }, source, lifecycle } = await current();
  const manifest = await readManifest(store, entry);
  const tree = await readTree(store, manifest.treeDigest);
  // Kept apart from the tree that is handed out: nobody may put another digest in.
  const files = new Map(tree.entries.flatMap((known) => (known.type === "file" ? [[known.path, { digest: known.blobDigest, sizeBytes: known.sizeBytes }] as const] : [])));
  // It may have been published after a withdrawal that came since the first look.
  await assertMayRead();
  return {
    record: entry.record, lifecycle, source, manifest, tree,
    async *read(path) {
      await current();
      const file = files.get(path);
      if (!file) throw notFound();
      yield* readBlob(store, file.digest, file.sizeBytes);
    },
  };
}
