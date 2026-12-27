// Results as the database and the repository hold them (M4-ADR-0059):
//
//   refs/studio/<attempt>/<commit>    keeps a result, and commits that the agent made itself
//
// A ref is written before the row that speaks of it. A kill in between leaves a
// ref with the name of its attempt, and doing the same again gives the same
// commit. No name and no message in the repository holds a word of the task.


import type { StudioId } from "#protocol/ids.ts";
import { StudioError } from "#protocol/errors.ts";
import { readProject } from "#registry/projects.ts";
import { statOrNull } from "#storage/files.ts";
import { type Content, readContent } from "#execution/content.ts";
import { type ReadHandle, keptExecution } from "#execution/database.ts";
import { withNames } from "#execution/attempt-records.ts";
import { OWN_REFS, commitOf, git, inParts, line, repositoryOf, withSettings } from "#execution/git.ts";
import type { Snapshot } from "#execution/steps.ts";
import { damaged } from "#execution/tasks.ts";
import { type OwnPlace, ownPlace } from "#execution/own-place.ts";
import { type TreePlace, inTree, stateOfTree } from "#execution/work-tree.ts";

/** Another way to make a result, or to say what it changes, needs another number. */
export const RESULT_RULES = 1;

export interface Side {
  /** As Git has it: 100644, 100755 for what can be run, 120000 for a link, 160000 for a submodule. */
  mode: string;
  id: string;
}
export interface Change {
  /** In the repository, of which the project may be a part. */
  path: string;
  kind: "added" | "deleted" | "changed" | "type";
  before: Side | null;
  after: Side | null;
  /** Lines. Null for what Git takes for no text. */
  added: number | null;
  removed: number | null;
  /** It is written like a program: see `Content`. */
  isScript: boolean;
}
export interface Result {
  schemaVersion: 1;
  attemptId: StudioId<"attempt">;
  projectId: StudioId<"project">;
  taskId: StudioId<"task">;
  /** The one that the attempt was for. */
  taskRevision: number;
  /** Where in the repository the project is. */
  prefix: string;
  /** The person's commit with which it is compared. An attempt that went on from an earlier result has the one of that. */
  base: string;
  /** Made by Studio, with `base` as its only parent. */
  commit: string;
  /** Git's name of all files together. */
  tree: string;
  /** Of the project.lock.yaml in it; null when there is none. */
  lockDigest: string | null;
  /** Whether that is the lock whose resources stand in the work tree. */
  isLockApplied: boolean;
  changes: Change[];
  /** What was there and is not in it, by name. */
  leftOut: Pick<Content, "ignored" | "studio" | "studioGone" | "system" | "submodules" | "notHere">;
  /** Commits that the agent made itself. They are kept beside it, and are no part of it. */
  ownCommits: number;
  rules: { result: number; git: string };
}
export interface RecordedResult extends Result {
  resultId: StudioId<"artifact">;
  /** Of all of the above. Whoever decides about a result says which one they have seen. */
  digest: string;
  recordedAt: string;
}

interface Row { result_id: StudioId<"artifact">; digest: string; recorded_at: string; content: string }
/** The results of an attempt, the oldest first. The last one is the one that counts. */
export function resultsOf(handle: ReadHandle, attemptId: string): RecordedResult[] {
  return handle.all<Row>("SELECT result_id, digest, recorded_at, content FROM results WHERE attempt_id = ? ORDER BY rowid", attemptId).map(({ result_id: resultId, digest, recorded_at: recordedAt, content }) => {
    try {
      const result = JSON.parse(content) as Result;
      return { ...withNames(result, result.base, result.commit, result.tree), resultId, digest, recordedAt };
    } catch (error) {
      throw damaged(error);
    }
  });
}
export function snapshotIn(handle: ReadHandle, attemptId: string): Snapshot | null {
  const row = handle.get<{ content: string }>("SELECT content FROM snapshots WHERE attempt_id = ?", attemptId);
  if (!row) return null;
  const snapshot = JSON.parse(row.content) as Snapshot;
  return withNames(snapshot, snapshot.commit, snapshot.tree);
}

export interface Decision {
  decision: "accepted" | "sentBack";
  attemptId: StudioId<"attempt">;
  resultId: StudioId<"artifact"> | null;
  taskRevision: number;
  decidedAt: string;
  /** The person's own words, for the next attempt. Null for an acceptance. */
  note: string | null;
  /** The next attempt begins from this result, and not from the person's commit. */
  goesOn: boolean;
}
interface DecisionRow { decision: Decision["decision"]; attempt_id: StudioId<"attempt">; result_id: StudioId<"artifact"> | null; revision: number; decided_at: string; content: string }
/** All decisions about a task, the oldest first. */
export const decisionsOf = (handle: ReadHandle, taskId: string): Decision[] => handle.all<DecisionRow>("SELECT * FROM decisions WHERE task_id = ? ORDER BY seq", taskId).map((row) => {
  const { note = null, goesOn = false } = JSON.parse(row.content) as { note?: string; goesOn?: boolean };
  return { decision: row.decision, attemptId: row.attempt_id, resultId: row.result_id, taskRevision: row.revision, decidedAt: row.decided_at, note, goesOn };
});

/** What stands in the work tree now, compared with a commit. */
export const contentAt = (place: OwnPlace, { notRecorded: { isSparse }, beyondDigests = {} }: Snapshot, commit: string, isWritten = true): Promise<Content> =>
  readContent({ path: place.path, env: inTree(place), prefix: place.prefix, commit, isSparse, known: beyondDigests, isWritten });

const folderOf = (attemptId: string) => `refs/studio/${attemptId}/`;
export const refOf = (attemptId: string, commit: string) => `${folderOf(attemptId)}${commit}`;
const NO_LOG = withSettings([["core.logAllRefUpdates", "false"]]);
/** Never by way of another name: an agent can have made this one point at a branch of the person's, which would move. */
export const keepCommit = (directory: string, attemptId: string, commit: string) => git(directory, ["update-ref", "--no-deref", refOf(attemptId, commit), commit], undefined, undefined, NO_LOG);

/** Commits that an agent, or a person after it, made in a work tree, and that begin nowhere else. */
export async function ownCommitsIn(place: OwnPlace, start: string): Promise<{ tips: string[]; count: number }> {
  const env = inTree(place);
  const refs = inParts(await git(place.path, ["for-each-ref", "--format=%(objectname)%00", ...OWN_REFS.map((name) => name.replace(/\*$/, ""))], undefined, undefined, env)).map((name) => name.trim());
  const tips = new Set<string>();
  for (const name of ["HEAD", ...refs]) {
    const commit = await commitOf(place.path, name, env);
    if (commit && commit !== start) tips.add(commit);
  }
  return { tips: [...tips], count: tips.size === 0 ? 0 : Number(await git(place.path, ["rev-list", "--count", ...tips, "--not", start, "--"], undefined, undefined, env)) };
}

/** The repositories in which something of an attempt can be: where it was made, and where the project is by now. */
async function repositoriesOf(studioRoot: string, { repository, projectId }: OwnPlace): Promise<string[]> {
  const now = await readProject(studioRoot, projectId).then(({ root }) => repositoryOf(root)).then(({ directory }) => directory, () => null);
  const found: string[] = [];
  for (const directory of new Set([repository, ...(now ? [now] : [])])) if ((await statOrNull(directory).catch(() => null))?.isDirectory()) found.push(directory);
  return found;
}
/** The repository that holds this commit, also after it was moved. */
export async function repositoryWith(studioRoot: string, place: TreePlace, commit: string): Promise<string> {
  for (const directory of await repositoriesOf(studioRoot, await ownPlace(studioRoot, place))) if (await commitOf(directory, commit)) return directory;
  throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "The repository does not hold this result any more, or it is not where it was." });
}

/** Where an attempt is by now. When the repository was moved, and the project registered there, Git's part of the work tree is in the new one. */
export async function placeNow(studioRoot: string, named: TreePlace): Promise<OwnPlace> {
  const place = await ownPlace(studioRoot, named);
  for (const repository of await repositoriesOf(studioRoot, place)) if ((await stateOfTree({ ...place, repository })).isKnown) return { ...place, repository };
  return place;
}

/** Whether a result that is still kept has all files of the work tree, but for ignored ones. When nobody can say, it has not. */
export async function isHeld(studioRoot: string, place: OwnPlace): Promise<boolean> {
  const found = await keptExecution.read(studioRoot, (handle) => ({ last: resultsOf(handle, place.attemptId).at(-1), snapshot: snapshotIn(handle, place.attemptId) }));
  if (!found?.last || !found.snapshot || !(await stateOfTree(place)).hasFolder) return false;
  const { last: { commit, tree }, snapshot } = found;
  if (await commitOf(place.repository, refOf(place.attemptId, commit)) !== commit) return false;
  return (await contentAt(place, snapshot, commit).catch(() => null))?.tree === tree;
}

export interface KeptCommit {
  attemptId: StudioId<"attempt">;
  commit: string;
  /** Whether a branch or tag has it, too. */
  isElsewhere: boolean;
}
/** The commits that only Studio's own names may hold. Null when no repository of it is there. */
export async function keptCommits(studioRoot: string, place: TreePlace): Promise<KeptCommit[] | null> {
  const [directory] = await repositoriesOf(studioRoot, await ownPlace(studioRoot, place));
  if (!directory) return null;
  const found: KeptCommit[] = [];
  for (const commit of (await git(directory, ["for-each-ref", "--format=%(objectname)", folderOf(place.attemptId)])).split("\n").filter(Boolean)) {
    found.push({ attemptId: place.attemptId, commit, isElsewhere: line(await git(directory, ["rev-list", "--count", commit, "--not", "--exclude=refs/studio/*", "--glob=refs/*", "--"])) === "0" });
  }
  return found;
}
/** Forgets the names by which the results of an attempt were kept. */
export async function dropResults(studioRoot: string, place: OwnPlace): Promise<void> {
  for (const directory of await repositoriesOf(studioRoot, place)) {
    const refs = (await git(directory, ["for-each-ref", "--format=%(refname)", folderOf(place.attemptId)])).split("\n").filter(Boolean);
    if (refs.length > 0) await git(directory, ["update-ref", "--no-deref", "--stdin"], refs.map((ref) => `delete ${ref}\n`).join(""), undefined, NO_LOG);
  }
}
