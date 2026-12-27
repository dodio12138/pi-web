import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { errorCode, refusal } from "./errors";
import { STUDIO_RUN_REASON, runFolderOf } from "./studio-run-folder";

// What this server does not do to a run of Studio's (fork only, M5-ADR-0074).
// Another process writes its session, behind a gate and within limits, and what
// it leaves is checked and decided about. Here it can be read, and nothing else:
// no agent works in its folder, whatever chat asks for one, and its session file
// and its files are not changed. It holds with Studio off as well.

function realOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
const folderOf = (cwd: string) => runFolderOf(cwd) ?? runFolderOf(realOf(cwd));
export const isStudioRunFolder = (cwd: string): boolean => folderOf(cwd) !== null;

/** Throws a refusal (409) for the folder of a run. */
export function assertNoStudioRun(cwd: string | null | undefined): void {
  if (cwd && isStudioRunFolder(cwd)) throw Object.assign(refusal("This is Pi's work on a task of Studio's. It can only be read here.", 409), { reason: STUDIO_RUN_REASON });
}

/**
 * Whether the run in this folder may still be writing its session. Told by the
 * process that Studio noted beside the work tree. A number that another process
 * has by now counts as alive: this only keeps a session from being deleted.
 */
export function isStudioRunAlive(cwd: string | null | undefined): boolean {
  const folder = cwd ? folderOf(cwd) : null;
  if (!folder) return false;
  let pid: unknown;
  try {
    const own = /^gitdir: (.+?)\s*$/.exec(readFileSync(join(folder.tree, ".git"), "utf8"))?.[1];
    if (!own) return false;
    ({ pid } = JSON.parse(readFileSync(join(own, "studio-run.json"), "utf8")) as { pid?: unknown });
  } catch {
    return false;
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}
