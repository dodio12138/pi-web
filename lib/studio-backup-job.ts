import type { BackupAnswer, BackupRequest } from "./studio-backup";
import { type JobView, jobSlot } from "./studio-job";
import { noteDamage } from "./studio-trouble";

// The one backup, look into one, or restoring that goes on (fork only, M6-ADR-0077).

export interface BackupJobView extends JobView<BackupAnswer> {
  kind: BackupRequest["job"];
  /** The folder that the person picked for it: where to, or where from. */
  folder: string;
}
const slot = jobSlot<BackupRequest, BackupAnswer, BackupJobView>("backup", {
  busy: "Another backup is just being made or put back.", viewOf: (request) => ({ kind: request.job, folder: request.job === "backup" ? request.to : request.folder }),
});

export const backupJob = slot.current;
export const startBackupJob = (request: BackupRequest, run?: NonNullable<Parameters<typeof slot.start>[1]>["run"]): BackupJobView => slot.start(request, {
  run,
  onDone(answer) { if (request.job === "backup" && answer.kind === "backup" && answer.problems.count > 0) noteDamage(request.studioRoot); },
});
export const stopBackupJob = slot.stop;
export const dismissBackupJob = slot.dismiss;
