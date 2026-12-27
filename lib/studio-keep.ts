// From a project into the library, for the page (fork only, M5-ADR-0070). Runs in
// lib/studio-tasks-child.ts and nowhere else: it reads whole folders, and what
// was accepted is only known there. The server may import its types.

import { homedir, userInfo } from "node:os";
// @ts-expect-error TS5097: Node needs the extension.
import { type StudioId, type TreeEntry, StudioError, formatResourceKey, invalid, parseResourceKey, readFileInsideRoot } from "../packages/studio-core/src/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type FilesPlace, type ListedEntry, MAX_COMPARED_BYTES, listProjectFolder, listResultFolder, patchBetween, projectPlace, withResultFiles } from "../packages/studio-core/src/execution/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { type FilesLook, type KeepWords, type OwnWords, lookAtFiles, openDiskStore, openRelease, publishFiles } from "../packages/studio-core/src/registry/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { seen } from "./studio-seen.ts";

/** `attempt`: of its accepted result, instead of the folder. */
interface From { attempt?: string }
export type KeepQuery =
  /** What stands in one folder; empty is the project itself. */
  | (From & { action: "folder"; folder: string })
  /** `also`: what Git ignores and is wanted all the same. `resource`: null for a new one, and nothing for the one that came from the same place. */
  | (From & { action: "look"; paths: string[]; also: string[]; resource?: string | null })
  /** One file, below the project. `last`: the same one in a release, to compare with. */
  | (From & { action: "file"; path: string; last?: { resource: string; version: string; path: string } });
export type KeepOrder = From & {
  action: "publish"; paths: string[]; also: string[]; resource: string; library: string | null; isNew: boolean; words: KeepWords; entries: TreeEntry[]; basis: string;
  /** Of a template: the folder of a project that its files stand in. */
  within?: string;
};
export type KeepRequest = { keep: KeepQuery | KeepOrder; studioRoot: string; projectId: StudioId<"project">; /** The project's folder. */ root: string };

export interface KeepFolder { entries: ListedEntry[]; /** Only of a result: all that it made or changed, and the title of its task. */ changed: string[] | null; title: string | null }
export type KeepLook = Omit<FilesLook, "target" | "last"> & {
  target: { library: string | null; resource: string | null };
  last: null | { resource: string; words: KeepWords; isOtherwise: boolean; isFound: boolean };
};
/** `patch`: against the release before, when both are text. */
export interface KeepFile { text: string | null; patch: string | null; missing: "binary" | "tooLarge" | null }
export interface KeepDone { status: "published" | "unchanged"; resource: string; version: string }

export const isKeepRequest = (request: object): request is KeepRequest => "keep" in request;

/** What would tell where something came from. */
export const own = (root: string): OwnWords => {
  let user = "";
  try { user = userInfo().username; } catch { /* This system does not name it. */ }
  return { paths: [homedir(), root], user };
};
/** Whether these bytes can be read as text, and what they say. */
function textOf(bytes: Uint8Array): string | null {
  try {
    return bytes.includes(0) ? null : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
const isTooLarge = (error: unknown) => error instanceof StudioError && error.code === "INVALID_SCHEMA" && (error as StudioError<"INVALID_SCHEMA">).details.issues[0]?.rule === "input.tooLarge";

/** The lowest folder that all of it is in: Git has to look nowhere else. */
function sharedFolder(paths: readonly string[]): string {
  const [first, ...others] = paths.map((path) => path.split("/"));
  let depth = 0;
  while (depth < first.length && others.every((names) => names[depth] === first[depth])) depth += 1;
  return first.slice(0, depth).join("/");
}

async function file({ studioRoot, projectId }: KeepRequest, { path, last }: Extract<KeepQuery, { action: "file" }>, { root }: FilesPlace): Promise<KeepFile> {
  let bytes: Uint8Array;
  try {
    bytes = await readFileInsideRoot(root, path, MAX_COMPARED_BYTES, { refuseHardLinks: true });
  } catch (error) {
    if (isTooLarge(error)) return { text: null, patch: null, missing: "tooLarge" };
    throw error;
  }
  const text = textOf(bytes);
  if (text === null) return { text, patch: null, missing: "binary" };
  const now: KeepFile = { text: seen(text), patch: null, missing: null };
  if (!last) return now;
  const { tree, read } = await openRelease({ studioRoot, store: openDiskStore(studioRoot), projectId, release: { ...parseResourceKey(last.resource), version: last.version } });
  const entry = tree.entries.find((one) => one.path === last.path);
  if (entry?.type !== "file" || entry.sizeBytes > MAX_COMPARED_BYTES) return now;
  const chunks: Uint8Array[] = [];
  for await (const chunk of read(last.path)) chunks.push(chunk);
  const before = Buffer.concat(chunks);
  const patch = textOf(before) === null ? null : await patchBetween(before, bytes);
  return { ...now, patch: patch && seen(patch) };
}

export async function keepWork(request: KeepRequest, signal: AbortSignal): Promise<KeepFolder | KeepLook | KeepFile | KeepDone> {
  const { keep, studioRoot, projectId, root } = request;
  const attempt = keep.attempt === undefined ? null : { studioRoot, projectId, attemptId: keep.attempt as StudioId<"attempt"> };
  if (keep.action === "folder") return attempt ? listResultFolder(attempt, keep.folder) : { entries: await listProjectFolder(root, keep.folder), changed: null, title: null };
  const paths = keep.action === "file" ? [keep.path] : keep.paths;
  if (paths.length === 0) throw invalid([{ pointer: "/paths", rule: "paths.none" }]);
  const at = <T>(work: (place: FilesPlace) => Promise<T>): Promise<T> => {
    if (attempt) return withResultFiles({ ...attempt, folder: root.slice(root.lastIndexOf("/") + 1), paths }, work);
    return keep.action === "file" ? work({ root, folder: "", commit: null, uncommitted: [], ignored: [] }) : projectPlace(root, sharedFolder(paths)).then(work);
  };
  const store = openDiskStore(studioRoot);
  return at<KeepLook | KeepFile | KeepDone>(async (place) => {
    if (keep.action === "file") return file(request, keep, place);
    const from = { ...place, projectId, paths, also: keep.also };
    if (keep.action === "look") {
      const { target, last, ...look } = await lookAtFiles({ studioRoot, store, from, own: own(root), signal, ...(keep.resource === undefined ? {} : { resource: keep.resource === null ? null : parseResourceKey(keep.resource) }) });
      return {
        ...look, target: { library: target.libraryId, resource: target.resourceId },
        last: last && { resource: formatResourceKey(last.key), words: last.words, isOtherwise: last.isOtherwise, isFound: last.isFound },
      };
    }
    const target = { libraryId: keep.library as StudioId<"library"> | null, resourceId: keep.resource as StudioId<"resource"> };
    const { status, record } = await publishFiles({ studioRoot, store, from, target, isNew: keep.isNew, words: keep.words, entries: keep.entries, basis: keep.basis, within: keep.within });
    return { status, resource: formatResourceKey(record), version: record.version };
  });
}
