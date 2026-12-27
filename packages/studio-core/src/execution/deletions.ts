// Which tasks were deleted (M4-ADR-0047):
//
//   .studio/local/tasks/00000001.json     the beginning of this log
//   .studio/local/tasks/00000002.json     one of these
//
// An older copy of the execution database still has them. Here is what it must
// not bring back: IDs, and no text. As with the sessions (M3-ADR-0039), the log
// begins before the database is made, so an empty one was lost.

import { Type, type Static } from "typebox";
import { StudioError } from "#protocol/errors.ts";
import { EventIdSchema, TaskIdSchema, createId, type StudioId } from "#protocol/ids.ts";
import { UtcTimestampSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { LOG_FIELDS, numberedLog, type LogPlace } from "#registry/numbered-log.ts";

const recorded = { eventId: EventIdSchema, recordedAt: UtcTimestampSchema };
const DeletionEntrySchema = strictObject({
  ...LOG_FIELDS,
  change: Type.Union([
    strictObject({ ...recorded, action: Type.Literal("begin") }),
    strictObject({ ...recorded, action: Type.Literal("delete"), taskId: TaskIdSchema }),
  ]),
});
type DeletionEntry = Static<typeof DeletionEntrySchema>;

const deletionLog = numberedLog<DeletionEntry>({ subject: "log entry about the tasks that were deleted", documentType: "TaskDeletionEntry", schema: DeletionEntrySchema });
const DELETIONS: LogPlace<DeletionEntry> = { path: ".studio/local/tasks" };

/** The IDs of the deleted tasks. */
export type Deletions = ReadonlySet<string>;

const lost = () => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, {
  message: `The log of the tasks that were deleted is missing. Put ${DELETIONS.path} back from a copy of the Studio. If there is none, see: studio task new-log`,
});

function deletionsOf(entries: readonly DeletionEntry[]): Deletions {
  if (entries.length === 0) throw lost();
  const deleted = new Set<string>();
  for (const [index, { change }] of entries.entries()) {
    if ((index === 0) !== (change.action === "begin")) throw deletionLog.damaged();
    if (change.action === "delete") deleted.add(change.taskId);
  }
  return deleted;
}

export const readDeletions = async (studioRoot: string): Promise<Deletions> => deletionsOf(await deletionLog.readAll(studioRoot, DELETIONS));
export const hasDeletions = async (studioRoot: string): Promise<boolean> => (await deletionLog.readAll(studioRoot, DELETIONS)).length > 0;

const now = () => ({ eventId: createId("event"), recordedAt: new Date().toISOString() });

/** Begins the log if there is none. */
export async function beginDeletions(studioRoot: string): Promise<void> {
  await deletionLog.change(studioRoot, DELETIONS, (entries) => (entries.length > 0 ? null : { change: { ...now(), action: "begin" } }));
}

/** From here on nobody reads the task, whatever the database holds. False when it was deleted before. */
export async function noteDeletion(studioRoot: string, taskId: StudioId<"task">): Promise<boolean> {
  const { isChanged } = await deletionLog.change(studioRoot, DELETIONS, (entries) => (deletionsOf(entries).has(taskId) ? null : { change: { ...now(), action: "delete", taskId } }));
  return isChanged;
}

/** Writes down in the log of one Studio what that of another copy of it says besides (M6-ADR-0077). Nobody else may be writing there. */
export async function carryDeletions(from: string, to: string): Promise<void> {
  const deleted = await readDeletions(from);
  await beginDeletions(to);
  const entries = await deletionLog.readAll(to, DELETIONS);
  const known = deletionsOf(entries);
  const ids = [...deleted].filter((id) => !known.has(id)) as StudioId<"task">[];
  for (const [index, taskId] of ids.entries()) await deletionLog.append(to, DELETIONS, entries.length + index + 1, { change: { ...now(), action: "delete", taskId } });
}
