// Which sessions were taken out of a project or deleted (M3-ADR-0039):
//
//   .studio/local/sessions/00000001.json     the beginning of this log
//   .studio/local/sessions/00000002.json     one of these
//
// The context database says so, too, but an older copy of it does not. Here is
// what such a copy must not bring back: IDs and times, no content and no path.
// The log begins before the database is made, so an empty one was lost.

import { Type, type Static } from "typebox";
import { StudioError } from "#protocol/errors.ts";
import { EventIdSchema, NoteIdSchema, SessionIdSchema, createId, isId, type StudioId } from "#protocol/ids.ts";
import { UtcTimestampSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { LOG_FIELDS, numberedLog, type LogPlace } from "#registry/numbered-log.ts";

/** In one entry, which has a limit in bytes. */
const MAX_ENDS = 200;
const recorded = { eventId: EventIdSchema, recordedAt: UtcTimestampSchema };
const ClosingEntrySchema = strictObject({
  ...LOG_FIELDS,
  change: Type.Union([
    strictObject({ ...recorded, action: Type.Literal("begin") }),
    /** `assignedAt` tells one time in the project from a later one: compared for equality only, so no clock has to be right. */
    strictObject({ ...recorded, action: Type.Literal("end"), ends: Type.Array(strictObject({ sessionId: SessionIdSchema, assignedAt: UtcTimestampSchema }), { minItems: 1, maxItems: MAX_ENDS }) }),
    strictObject({ ...recorded, action: Type.Literal("delete"), sessionId: SessionIdSchema }),
    /** One note of a person, in a session that stays (M3-ADR-0041). */
    strictObject({ ...recorded, action: Type.Literal("delete"), noteId: NoteIdSchema }),
  ]),
});
type ClosingEntry = Static<typeof ClosingEntrySchema>;

const closingLog = numberedLog<ClosingEntry>({ subject: "log entry about the sessions that were taken out or deleted", documentType: "ClosingEntry", schema: ClosingEntrySchema });
const CLOSINGS: LogPlace<ClosingEntry> = { path: ".studio/local/sessions" };

export interface Closings {
  /** Sessions and single notes. */
  deleted: ReadonlySet<string>;
  /** When which time in a project ended, by `endKey`. */
  ended: ReadonlyMap<string, string>;
}
/** One time of a session in its project, as the database names it. */
export interface End { session_id: string; assigned_at: string }
export const endKey = ({ session_id: sessionId, assigned_at: assignedAt }: End) => `${sessionId} ${assignedAt}`;

function closingsOf(entries: readonly ClosingEntry[]): Closings {
  const deleted = new Set<string>();
  const ended = new Map<string, string>();
  for (const [index, { change }] of entries.entries()) {
    if ((index === 0) !== (change.action === "begin")) throw closingLog.damaged();
    if (change.action === "delete") deleted.add("noteId" in change ? change.noteId : change.sessionId);
    if (change.action === "end") for (const { sessionId, assignedAt } of change.ends) ended.set(endKey({ session_id: sessionId, assigned_at: assignedAt }), change.recordedAt);
  }
  return { deleted, ended };
}

const lost = () => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, {
  message: `The log of the sessions that were taken out or deleted is missing. Put ${CLOSINGS.path} back from a copy of the Studio. If there is none, see: studio session new-log`,
});

export async function readClosings(studioRoot: string): Promise<Closings> {
  const entries = await closingLog.readAll(studioRoot, CLOSINGS);
  if (entries.length === 0) throw lost();
  return closingsOf(entries);
}

export const hasClosings = async (studioRoot: string): Promise<boolean> => (await closingLog.readAll(studioRoot, CLOSINGS)).length > 0;

const now = () => ({ eventId: createId("event"), recordedAt: new Date().toISOString() });

/** Begins the log if there is none. */
export async function beginClosings(studioRoot: string): Promise<void> {
  await closingLog.change(studioRoot, CLOSINGS, (entries) => (entries.length > 0 ? null : { change: { ...now(), action: "begin" } }));
}

/** Writes down those that are not in the log yet. */
export async function noteEnds(studioRoot: string, ends: readonly End[]): Promise<void> {
  for (let start = 0; start < ends.length; start += MAX_ENDS) {
    await closingLog.change(studioRoot, CLOSINGS, (entries) => {
      if (entries.length === 0) throw lost();
      const { ended } = closingsOf(entries);
      const left = ends.slice(start, start + MAX_ENDS).filter((end) => !ended.has(endKey(end))).map((end) => ({ sessionId: end.session_id as StudioId<"session">, assignedAt: end.assigned_at }));
      return left.length > 0 ? { change: { ...now(), action: "end", ends: left } } : null;
    });
  }
}

/** From here on nobody reads the session or the note, whatever the database holds. False when it was deleted before. */
export async function noteDeletion(studioRoot: string, id: StudioId<"session"> | StudioId<"note">): Promise<boolean> {
  const { isChanged } = await closingLog.change(studioRoot, CLOSINGS, (entries) => {
    if (entries.length === 0) throw lost();
    return closingsOf(entries).deleted.has(id) ? null : { change: { ...now(), action: "delete", ...(isId("note", id) ? { noteId: id } : { sessionId: id as StudioId<"session"> }) } };
  });
  return isChanged;
}

/** Writes down in the log of one Studio what that of another copy of it says besides (M6-ADR-0077). Nobody else may be writing there. */
export async function carryClosings(from: string, to: string): Promise<void> {
  const { deleted, ended } = await readClosings(from);
  await beginClosings(to);
  const entries = await closingLog.readAll(to, CLOSINGS);
  const known = closingsOf(entries);
  const ends = [...ended.keys()].filter((key) => !known.ended.has(key)).map((key) => key.split(" ")).map(([sessionId, assignedAt]) => ({ sessionId: sessionId as StudioId<"session">, assignedAt }));
  const changes: ClosingEntry["change"][] = [
    ...[...deleted].filter((id) => !known.deleted.has(id)).map((id) => ({ ...now(), action: "delete" as const, ...(isId("note", id) ? { noteId: id } : { sessionId: id as StudioId<"session"> }) })),
    ...Array.from({ length: Math.ceil(ends.length / MAX_ENDS) }, (_, part) => ({ ...now(), action: "end" as const, ends: ends.slice(part * MAX_ENDS, (part + 1) * MAX_ENDS) })),
  ];
  for (const [index, change] of changes.entries()) await closingLog.append(to, CLOSINGS, entries.length + index + 1, { change });
}
