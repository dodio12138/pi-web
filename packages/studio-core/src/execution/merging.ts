// What merging a result into the person's branch would give (M4-ADR-0063). Git
// works it out without touching a branch, an index or a file; only new objects
// that nothing names are written. Studio never merges: it says how.

import { assertReader, hidden, readProject } from "#registry/projects.ts";
import { attemptFor } from "#execution/attempt-records.ts";
import type { AttemptRequest } from "#execution/attempts.ts";
import { keptExecution } from "#execution/database.ts";
import { changesIn, commitOf, commitTree, git, inParts, line, merged, refusal, repositoryOf, tryGit } from "#execution/git.ts";
import { type RecordedResult, repositoryWith, resultsOf } from "#execution/result-records.ts";
import { noResult } from "#execution/results.ts";
import { taskFor } from "#execution/tasks.ts";

export interface MergePreview {
  /**
   * - `merged`: the person's branch has all of it already.  - `clean`: it fits.
   * - `conflicts`: both changed the same places; see `conflicts`.
   */
  status: "merged" | "clean" | "conflicts";
  result: RecordedResult;
  isAccepted: boolean;
  /** Where the person is now. */
  into: { commit: string; branch: string | null };
  conflicts: string[];
  /** What their branch would hold; null with conflicts. */
  tree: string | null;
  /** The very files of the result. Otherwise no check has seen them together, whatever has passed. */
  isResultTree: boolean;
  /** Changed in the person's folder and touched by the merge: Git refuses to begin before these are committed or put aside. */
  inTheWay: string[];
  /** Some files would be merged by a program of the repository's settings. Studio did not run it, so Git may do better than this says. */
  hasDrivers: boolean;
  /** For the person to run. Its words, not for a shell. */
  command: string[] | null;
}
/** Says what merging the last result of an attempt (or the accepted one) into what the person has checked out now would give. Changes nothing of theirs. */
export async function previewMerge({ studioRoot, projectId, attemptId }: AttemptRequest): Promise<MergePreview> {
  await assertReader(studioRoot, projectId);
  const found = await keptExecution.read(studioRoot, (handle) => {
    const { place, attempt } = attemptFor(handle, attemptId, projectId);
    if (!attempt) throw hidden();
    const { task } = taskFor(handle, attempt.taskId, projectId);
    // Once one is accepted, that is the one to merge, whatever was made of the work tree since.
    const results = resultsOf(handle, attemptId);
    return { place, result: results.find(({ resultId }) => resultId === task.accepted?.resultId) ?? results.at(-1), accepted: task.accepted };
  });
  if (!found) throw hidden();
  const { place, result, accepted } = found;
  if (!result) throw noResult();
  await repositoryWith(studioRoot, place, result.commit);
  const { root } = await readProject(studioRoot, place.projectId);
  const { top } = await repositoryOf(root);
  const commit = await commitOf(root, "HEAD");
  if (!commit || !await commitOf(root, result.commit)) throw refusal("repository.noCommit");
  const head = await tryGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const into = { commit, branch: head.code === 0 ? line(head.stdout) : null };
  const same = { result, isAccepted: accepted?.commit === result.commit, into, conflicts: [], inTheWay: [], hasDrivers: false, command: null };
  const own = await commitTree(root, commit);
  const { tree, conflicts, hasDrivers } = await merged(root, commit, result.commit);
  if (tree === own || (await tryGit(root, ["merge-base", "--is-ancestor", result.commit, commit])).code === 0) return { ...same, status: "merged", tree: own, isResultTree: own === result.tree };
  const touched = new Set([...conflicts, ...(tree ? inParts(await git(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", own, tree])) : result.changes.map(({ path }) => path))]);
  const { changed, untracked } = await changesIn(root);
  return {
    ...same, status: tree ? "clean" : "conflicts", conflicts, tree, isResultTree: tree === result.tree, hasDrivers,
    inTheWay: [...changed, ...untracked].filter((path) => touched.has(path)).sort(), command: ["git", "-C", top, "merge", "--no-ff", result.commit],
  };
}
