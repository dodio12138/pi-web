import { randomUUID } from "node:crypto";
import type { PublicError } from "@/packages/studio-core/src/protocol/errors";
import type { BackupAnswer, BackupRequest } from "./studio-backup";
import { runStudioJob } from "./studio-tasks";
import { isStudioError, StudioRequestError } from "./studio-http";

// The one backup, look or restoring that goes on, or has ended and was not put
// away yet (fork only, M6-ADR-0077). It is kept here and not in the page, which
// may be closed or loaded again meanwhile.

export interface BackupJobView {
  id: string;
  kind: BackupRequest["job"];
  /** The folder that the person picked for it: where to, or where from. */
  folder: string;
  state: "running" | "stopping" | "done" | "failed";
  /** How much of it is done, from 0 to 1. */
  part: number;
  answer?: BackupAnswer;
  error?: PublicError;
}
interface Job { view: BackupJobView; stop: AbortController }
/** Survives the reloading of this file while developing. */
const held = globalThis as { __piWebStudioBackup?: { job: Job | null } };
const kept = held.__piWebStudioBackup ??= { job: null };

export const backupJob = (): BackupJobView | null => kept.job && { ...kept.job.view };
const isOver = ({ view: { state } }: Job) => state === "done" || state === "failed";

export function startBackupJob(request: BackupRequest, run = runStudioJob): BackupJobView {
  if (kept.job && !isOver(kept.job)) throw new StudioRequestError(409, "SOURCE_UNAVAILABLE", "Another backup is just being made or put back.", { reason: "busy" });
  const job: Job = { view: { id: randomUUID(), kind: request.job, folder: request.job === "backup" ? request.to : request.folder, state: "running", part: 0 }, stop: new AbortController() };
  kept.job = job;
  const { view, stop } = job;
  void run(request, ({ done, total }) => { view.part = Math.min(1, done / Math.max(1, total)); }, stop.signal).then(
    (text) => Object.assign(view, { state: "done", part: 1, answer: JSON.parse(text) as BackupAnswer }),
    (error: unknown) => {
      // The person knows that it was stopped: there is nothing left to say, or to look at.
      if (stop.signal.aborted) kept.job = kept.job === job ? null : kept.job;
      if (!isStudioError(error)) console.error("[studio]", error);
      Object.assign(view, { state: "failed", error: isStudioError(error) ? error.toPublic() : { code: "UNKNOWN", message: "Something went wrong in Studio. The server's log says more.", details: {} } });
    },
  );
  return { ...view };
}

/** Another one that has begun since is not stopped, nor put away. */
export function stopBackupJob(id: string): void {
  const { job } = kept;
  if (job?.view.id !== id || job.view.state !== "running") return;
  job.view.state = "stopping";
  job.stop.abort();
}
/** The person has seen how it ended. */
export function dismissBackupJob(id: string): void {
  if (kept.job?.view.id === id && isOver(kept.job)) kept.job = null;
}
