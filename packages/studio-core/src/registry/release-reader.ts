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

const ReleaseNameSchema = strictObject({ libraryId: LibraryIdSchema, resourceId: ResourceIdSchema, version: ReleaseVersionSchema });
type ReleaseName = Static<typeof ReleaseNameSchema>;
const requestValidator = Compile(strictObject({ projectId: Type.Union([ProjectIdSchema, Type.Null()]), releases: Type.Array(ReleaseNameSchema) }));

interface ReaderOptions extends CatalogOptions {
  /** The project that reads. Null is the person who owns the Studio and sees everything; it is never assumed. */
  projectId: StudioId<"project"> | null;
}
export interface OpenOptions extends ReaderOptions {
  release: ReleaseName;
}
export interface OpenManyOptions extends ReaderOptions {
  releases: readonly ReleaseName[];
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
/** Reads one file of the release at this place in the list. As with `ContentStore.read`: act on nothing before the end. */
export type ReadFile = (release: number, path: string) => AsyncIterable<Uint8Array>;
export interface OpenedReleases {
  /** In the order in which they were asked for. */
  releases: OpenedRelease[];
  /**
   * Asks permission for all of them once more. One that was taken back, or a
   * release that was revoked, before this began is an error. What it gives reads
   * any of their files without asking again: whoever reads so many calls this
   * once more before making anything of them.
   */
  permit(): Promise<ReadFile>;
}

/** Releases looked at at the same time. */
const WIDTH = 8;
/** The same for what is hidden and what does not exist, so that nobody learns which it was. */
const notFound = () => new StudioError("NOT_FOUND_OR_DENIED", {});

/** The work on each item, a few at a time, in their order. */
export async function mapped<T, R>(items: readonly T[], work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const queue = items.entries();
  await Promise.all(Array.from({ length: WIDTH }, async () => {
    for (const [index, item] of queue) results[index] = await work(item, index);
  }));
  return results;
}

/**
 * Opens exact releases, all or none. What the project may not see is
 * NOT_FOUND_OR_DENIED, like what is not there; a revoked release is
 * PERMISSION_DENIED for every project. An opening that begins after a grant was
 * withdrawn fails.
 */
export async function openReleases({ studioRoot, store, projectId, releases }: OpenManyOptions): Promise<OpenedReleases> {
  const request = { projectId, releases };
  if (!requestValidator.Check(request)) throw invalid(schemaIssues(requestValidator.Errors(request)), "OpenRelease");
  // Copied: what is read later must be what permission is asked for.
  const all = releases.map((release) => ({ ...release }));

  const assertMayRead = async (names: readonly ReleaseName[]) => {
    if (projectId === null) return;
    const readable = await readableLibraries(studioRoot, projectId);
    if (names.some(({ libraryId }) => !readable.has(libraryId))) throw notFound();
  };
  /** The releases as they stand now, if they may be read. Not even damage is reported to a project that may not see the library. */
  const current = async (names: readonly ReleaseName[]): Promise<{ found: ReleaseState; source: Source; lifecycle: Lifecycle }[]> => {
    await assertMayRead(names);
    const states = await mapped(names, async ({ libraryId, resourceId, version }) => {
      const found = (await readResource(studioRoot, { libraryId, resourceId })).releases.find(({ entry }) => entry.record.version === version);
      if (!found) throw notFound();
      return found;
    });
    // After the releases: their sources were approved before them.
    const sources = await readSources(studioRoot);
    return states.map((found) => {
      if (strangerOf(sources, found)) throw neverApproved();
      const source = sources.find(({ sourceId }) => sourceId === found.entry.record.sourceId)!;
      const lifecycle = standing(found.lifecycle, source);
      if (projectId !== null && lifecycle === "revoked") throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This release is revoked." });
      return { found, source, lifecycle };
    });
  };

  const opened = await mapped(await current(all), async ({ found: { entry }, source, lifecycle }) => {
    const manifest = await readManifest(store, entry);
    const tree = await readTree(store, manifest.treeDigest);
    // Kept apart from the tree that is handed out: nobody may put another digest in.
    const files = new Map(tree.entries.flatMap((known) => (known.type === "file" ? [[known.path, { digest: known.blobDigest, sizeBytes: known.sizeBytes }] as const] : [])));
    return { release: { record: entry.record, lifecycle, source, manifest, tree }, files };
  });
  // They may have been published after a withdrawal that came since the first look.
  await assertMayRead(all);
  const readFile: ReadFile = async function* (index, path) {
    const file = opened[index].files.get(path);
    if (!file) throw notFound();
    yield* readBlob(store, file.digest, file.sizeBytes);
  };
  return {
    releases: opened.map(({ release }, index) => ({
      ...release,
      async *read(path) {
        await current([all[index]]);
        yield* readFile(index, path);
      },
    })),
    async permit() {
      await current(all);
      return readFile;
    },
  };
}

/** Opens one exact release, as `openReleases` does. */
export async function openRelease({ release, ...from }: OpenOptions): Promise<OpenedRelease> {
  const { releases: [opened] } = await openReleases({ ...from, releases: [release] });
  return opened;
}
