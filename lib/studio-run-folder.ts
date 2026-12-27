// The folder in which a run of Studio's works (fork only, M5-ADR-0074), told by
// its name alone: `<repository>-worktrees/<attempt>/<project>`, as
// packages/studio-core/src/execution/work-tree.ts makes it. So the page and the
// server come to the same answer, also with Studio off or the folder gone. For
// both; no code of Studio's.

const RUN_FOLDER = /^(.+)-worktrees[\\/](attempt_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?=[\\/]|$)/i;

export interface RunFolder {
  /** Studio's ID of the attempt. */
  attempt: string;
  /** Its work tree. */
  tree: string;
  /** The same folder in the repository itself, where the project is. */
  project: string;
}

/** Null for every other folder. */
export function runFolderOf(cwd: string | null | undefined): RunFolder | null {
  const [tree, repository, attempt] = RUN_FOLDER.exec(cwd ?? "") ?? [];
  return tree ? { attempt: attempt.toLowerCase(), tree, project: `${repository}${cwd!.slice(tree.length)}` } : null;
}

export const STUDIO_RUN_REASON = "studio-run" as const;
