// Where the backups of this Studio are (M6-ADR-0077):
//
//   .studio/local/backups/00000001.json     one backup
//
// It is for the person at this machine, holds a path of it, and goes into no backup.

import { Type, type Static } from "typebox";
import { EventIdSchema, createId } from "#protocol/ids.ts";
import { UtcTimestampSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { LOG_FIELDS, numberedLog, type LogPlace } from "#registry/numbered-log.ts";

const BackupRecordSchema = strictObject({
  /** Absolute. */
  folder: Type.String({ pattern: "^/" }),
  /** All that was done before this is in it. */
  startedAt: UtcTimestampSchema,
  sizeBytes: Type.Integer({ minimum: 0 }),
});
export type BackupRecord = Static<typeof BackupRecordSchema>;
const BackupEntrySchema = strictObject({ ...LOG_FIELDS, backup: strictObject({ eventId: EventIdSchema, recordedAt: UtcTimestampSchema, ...BackupRecordSchema.properties }) });
type BackupEntry = Static<typeof BackupEntrySchema>;

const backupLog = numberedLog<BackupEntry>({ subject: "record of the backups", documentType: "BackupEntry", schema: BackupEntrySchema });
const BACKUPS: LogPlace<BackupEntry> = { path: ".studio/local/backups" };

export async function noteBackup(studioRoot: string, record: BackupRecord): Promise<void> {
  await backupLog.change(studioRoot, BACKUPS, () => ({ backup: { eventId: createId("event"), recordedAt: new Date().toISOString(), ...record } }));
}

/** The last backup that was finished, or null. */
export async function lastBackup(studioRoot: string): Promise<BackupRecord | null> {
  const { last } = await backupLog.list(studioRoot, BACKUPS);
  if (last === 0) return null;
  const { backup: { folder, startedAt, sizeBytes } } = await backupLog.readOne(studioRoot, BACKUPS, last);
  return { folder, startedAt, sizeBytes };
}
