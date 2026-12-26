// What a person says about a session (M3-ADR-0041). A note stands on an exact
// quote, which it proves with digests, and belongs to one record of a session
// like the events do. It only grows: each change is a new revision. Whether a
// thing is decided is said here and nowhere else, and by a person only.
//
// Its text is the person's own and may hold anything, so no error repeats it.

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { noteDeletion, type Closings } from "#context/closings.ts";
import { changeContext, eraseDeleted, readContext, type ReadHandle } from "#context/database.ts";
import { HISTORY, openProving, openRecorded, readEntryText } from "#context/events.ts";
import { entryTree, findNode, placeOfNodeId } from "#context/graph.ts";
import { assertReader, hidden, readFor, sessionFor, type SessionRequest, type SessionRow } from "#context/sessions.ts";
import { parseDocument, schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { NoteIdSchema, createId, isId, type StudioId } from "#protocol/ids.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import type { SessionHost } from "#protocol/session.ts";
import { readSourceSpan, textBlockBytes, type SourceSpan } from "#protocol/spans.ts";

/** Those of the specification's kinds (section 15.1) that a person can say by themselves. The others name a file, a task or a memory, which a note does not. */
export const NOTE_KINDS = ["goal", "requirement", "constraint", "decision", "proposal", "question", "answer", "fact"] as const;
export const NOTE_STATES = ["proposed", "confirmed", "disputed", "superseded", "invalid"] as const;
/** `supersedes` counts once this note is confirmed. `contradicts` holds in both directions. */
export const NOTE_LINKS = ["supersedes", "derivedFrom", "contradicts"] as const;
type LinkType = (typeof NOTE_LINKS)[number];
export type NoteKind = (typeof NOTE_KINDS)[number];
export type NoteState = (typeof NOTE_STATES)[number];

const MAX_TEXT_BYTES = 64 * 1024;
const oneOf = <T extends string>(values: readonly T[]) => Type.Unsafe<T>(Type.Union(values.map((value) => Type.Literal(value))));
const LinksSchema = Type.Array(NoteIdSchema, { maxItems: 100, uniqueItems: true });
const NoteChangeSchema = strictObject({
  text: Type.Optional(Type.String()),
  kind: Type.Optional(Type.Union([oneOf(NOTE_KINDS), Type.Null()])),
  state: Type.Optional(oneOf(NOTE_STATES)),
  followUp: Type.Optional(Type.Boolean()),
  supersedes: Type.Optional(LinksSchema),
  derivedFrom: Type.Optional(LinksSchema),
  contradicts: Type.Optional(LinksSchema),
});
const changeValidator = Compile(NoteChangeSchema);
/** What a note says. Whatever is left out stays as it is, or is empty; a list of notes takes the place of the one before. */
export type NoteChange = Static<typeof NoteChangeSchema>;
/** All that one revision says. */
export type NoteContent = { text: string; kind: NoteKind | null; state: NoteState; followUp: boolean } & Record<LinkType, StudioId<"note">[]>;
export interface NoteRevision extends NoteContent {
  revision: number;
  recordedAt: string;
  author: "human";
}

function checkedChange(change: unknown): NoteChange {
  if (!changeValidator.Check(change)) throw invalid(schemaIssues(changeValidator.Errors(change)), "NoteChange");
  const { text = "" } = change;
  // SQLite would stop reading there.
  if (text.includes("\0")) throw invalid([{ pointer: "/text", rule: "note.nul" }], "NoteChange");
  if (textBlockBytes(text).length > MAX_TEXT_BYTES) throw invalid([{ pointer: "/text", rule: "note.tooLong" }], "NoteChange");
  return change;
}
const EMPTY: NoteContent = { text: "", kind: null, state: "proposed", followUp: false, supersedes: [], derivedFrom: [], contradicts: [] };
/** Every field in its place, so that two contents are equal when their JSON is. */
function changed(before: NoteContent, change: NoteChange): NoteContent {
  const { text, kind, state, followUp, supersedes, derivedFrom, contradicts } = { ...before, ...Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)) } as NoteContent;
  return { text, kind, state, followUp, supersedes: [...supersedes].sort(), derivedFrom: [...derivedFrom].sort(), contradicts: [...contradicts].sort() };
}

/** Only a person writes notes in this version. Whoever calls has to say that it is one. */
function assertPerson(by: "human"): void {
  if (by !== "human") throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "Only a person writes, confirms or deletes notes." });
}

/** A note as the database has it. */
export interface StoredNote {
  noteId: StudioId<"note">;
  sessionId: StudioId<"session">;
  branchId: StudioId<"branch">;
  entryId: string;
  /** The node it was put on. Null for a quote that the person picked. */
  nodeId: string | null;
  span: SourceSpan;
  /** What it says now. */
  now: NoteRevision;
  /** All of them, the oldest first. */
  revisions: NoteRevision[];
  /** `superseded` when a note that was confirmed takes this one's place, and otherwise as in `now`. */
  state: NoteState;
  supersededBy: StudioId<"note">[];
  /** Confirmed ones that contradict this one, while it is confirmed, too. Which of them holds is up to the person. */
  conflictsWith: StudioId<"note">[];
}

const damaged = (cause?: unknown) => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "A note is damaged.", cause });

/** The notes of a record in the order of its entries, and with `branchId` only what this branch sees, up to its entry `lastSeq` if there is one: no other note, and no word about one. */
export function notesOf(handle: ReadHandle, sessionId: StudioId<"session">, branchId?: StudioId<"branch">, lastSeq = Infinity): StoredNote[] {
  const rows = handle.all<{ note_id: StudioId<"note">; entry_id: string; node_id: string | null; span: string; branch_id: StudioId<"branch">; seq: number }>(`
    SELECT notes.*, source_events.branch_id, seq FROM notes JOIN source_events ON source_events.session_id = notes.session_id AND host_event_id = entry_id AND seq > 0
    WHERE notes.session_id = ? ORDER BY seq, note_id`, sessionId);
  if (rows.length === 0) return [];
  const visible = branchId === undefined ? null : new Set(handle.all<{ host_event_id: string }>(HISTORY, sessionId, branchId, sessionId).map((event) => event.host_event_id));
  const shown = rows.filter((row) => row.seq <= lastSeq && (visible === null || visible.has(row.entry_id)));
  const ids = new Set(shown.map((row) => row.note_id));

  const links = new Map<string, Record<LinkType, StudioId<"note">[]>>();
  const linksOf = (noteId: string, revision: number) => {
    const key = `${noteId} ${revision}`;
    if (!links.has(key)) links.set(key, { supersedes: [], derivedFrom: [], contradicts: [] });
    return links.get(key)!;
  };
  for (const link of handle.all<{ note_id: string; revision: number; type: LinkType; target_id: StudioId<"note"> }>("SELECT note_id, revision, type, target_id FROM note_links WHERE session_id = ? ORDER BY target_id", sessionId)) {
    if (ids.has(link.target_id)) linksOf(link.note_id, link.revision)[link.type].push(link.target_id);
  }
  const revisions = new Map<string, NoteRevision[]>(shown.map((row) => [row.note_id, []]));
  for (const row of handle.all<{ note_id: string; revision: number; recorded_at: string; body: string; kind: NoteKind | null; state: NoteState; follow_up: number }>(
    "SELECT note_id, revision, recorded_at, body, kind, state, follow_up FROM note_revisions WHERE session_id = ? ORDER BY note_id, revision", sessionId)) {
    revisions.get(row.note_id)?.push({
      revision: row.revision, recordedAt: row.recorded_at, author: "human", text: row.body, kind: row.kind, state: row.state, followUp: row.follow_up === 1, ...linksOf(row.note_id, row.revision),
    });
  }

  const notes = shown.map((row): StoredNote => {
    const all = revisions.get(row.note_id)!;
    const now = all.at(-1);
    if (!now) throw damaged();
    let span: SourceSpan;
    try {
      span = parseDocument("SourceSpan", JSON.parse(row.span) as unknown);
    } catch (error) {
      throw damaged(error);
    }
    return {
      noteId: row.note_id, sessionId, branchId: row.branch_id, entryId: row.entry_id, nodeId: row.node_id, span,
      now, revisions: all, state: now.state, supersededBy: [], conflictsWith: [],
    };
  });
  const byId = new Map(notes.map((note) => [note.noteId, note]));
  const confirmed = notes.filter((note) => note.now.state === "confirmed");
  for (const { noteId, now, revisions: all } of notes) {
    // One that was confirmed and is superseded itself does not give its place back.
    if (now.state !== "confirmed" && !(now.state === "superseded" && all.some((revision) => revision.state === "confirmed"))) continue;
    for (const target of now.supersedes) {
      const old = byId.get(target)!;
      old.supersededBy.push(noteId);
      old.state = "superseded";
    }
  }
  // Only now is it known which are still confirmed.
  for (const note of confirmed) {
    for (const target of note.now.contradicts) {
      const other = byId.get(target)!;
      if (note.state !== "confirmed" || other.state !== "confirmed" || note.conflictsWith.includes(target)) continue;
      note.conflictsWith.push(target);
      other.conflictsWith.push(note.noteId);
    }
  }
  for (const note of notes) note.conflictsWith.sort();
  return notes;
}

export interface Note extends StoredNote {
  /** `changed`: the recorded part of the session file is not what it was, so nothing proves the quote any more. `unavailable`: the file is not there. */
  source: "current" | "changed" | "unavailable";
  /** What it stands on, word for word, as long as that can be checked. */
  quote: string | null;
}

export interface NotesOptions extends SessionRequest {
  host: SessionHost;
  branchId?: StudioId<"branch">;
  /** With a branch: only what stands up to this entry of it, as for a plan. */
  cutoffEntryId?: string;
}

/** The notes of a session, each with what became of its source. */
export async function readNotes({ host, branchId, cutoffEntryId, ...request }: NotesOptions): Promise<Note[]> {
  const read = () => readFor(request, (handle, found) => {
    if (branchId !== undefined && !handle.get("SELECT 1 FROM branches WHERE session_id = ? AND branch_id = ?", request.sessionId, branchId)) throw hidden();
    if (branchId === undefined || cutoffEntryId === undefined) return { row: found, notes: notesOf(handle, request.sessionId, branchId) };
    const last = handle.all<{ host_event_id: string; seq: number }>(HISTORY, request.sessionId, branchId, request.sessionId).find((event) => event.host_event_id === cutoffEntryId);
    if (!last) throw hidden();
    return { row: found, notes: notesOf(handle, request.sessionId, branchId, last.seq) };
  });
  const before = await read();
  if (before.notes.length === 0) return [];
  const quoteOf = await quotes(host, before.row);
  // As they are now that the file is read: one may have been deleted meanwhile, or the session taken out.
  const { notes } = await read();
  return notes.map((note) => ({ ...note, ...quoteOf(note.span) }));
}

/** Reads quotes back from a record's file, or says why it cannot. */
async function quotes(host: SessionHost, row: SessionRow): Promise<(span: SourceSpan) => Pick<Note, "source" | "quote">> {
  try {
    const file = await openRecorded(host, row);
    return (span) => {
      try {
        const { entryId, blockIndex } = span.target as Extract<SourceSpan["target"], { kind: "sessionText" }>;
        const block = file?.textOf(entryId).blocks.find((candidate) => candidate.blockIndex === blockIndex);
        return block ? { source: "current", quote: readSourceSpan(span, textBlockBytes(block.text)) } : { source: "changed", quote: null };
      } catch (error) {
        if (!(error instanceof StudioError)) throw error;
        return { source: "changed", quote: null };
      }
    };
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    return () => ({ source: "unavailable", quote: null });
  }
}

/** The span of a node, found where its ID says it stands. */
async function spanOfNode({ host, ...request }: NotesOptions, nodeId: string): Promise<SourceSpan> {
  const place = placeOfNodeId(nodeId);
  if (place?.sessionId !== request.sessionId) throw hidden();
  const { sessionId, entryId } = place;
  const { row, event } = await readFor(request, (handle, found) => {
    const recorded = handle.get<{ branch_id: StudioId<"branch"> }>("SELECT branch_id FROM source_events WHERE session_id = ? AND host_event_id = ? AND seq > 0", sessionId, entryId);
    if (!recorded) throw hidden();
    return { row: found, event: recorded };
  });
  const content = (await openProving(host, row)).contentOf(entryId);
  const tree = entryTree(request.sessionId, { entryId, branchId: event.branch_id, content });
  const found = tree && findNode(tree, nodeId);
  if (!found) throw hidden();
  if (!found.node.span) throw invalid([{ pointer: "/nodeId", rule: "span.notText" }], "Note");
  return found.node.span;
}

/** A note may not come from itself, over however many others, nor take the place of what it comes from. Both kinds of link lead back in time. */
function assertNoCycle(notes: readonly StoredNote[], noteId: string, content: NoteContent): void {
  const back = ({ supersedes, derivedFrom }: NoteContent) => [...supersedes, ...derivedFrom];
  const next = new Map<string, string[]>(notes.map((note) => [note.noteId, back(note.now)]));
  const waiting: string[] = back(content);
  const seen = new Set<string>();
  for (let id = waiting.pop(); id !== undefined; id = waiting.pop()) {
    if (id === noteId) throw invalid([{ pointer: "", rule: "note.cycle" }], "Note");
    if (seen.has(id)) continue;
    seen.add(id);
    waiting.push(...(next.get(id) ?? []));
  }
}

export interface NoteWriting {
  studioRoot: string;
  projectId: StudioId<"project"> | null;
  /** Who does it. */
  by: "human";
  change: NoteChange;
  /** Without it nothing is written. */
  apply?: boolean;
}
/** For a caller that shows a note and lets a person change it: the revision that was shown. After another one it is refused, so that nobody's words go unseen. */
export interface Expecting { expected?: number }
export interface WrittenNote {
  status: "changed" | "unchanged";
  isWritten: boolean;
  /** Null for one that is not written yet. */
  noteId: StudioId<"note"> | null;
  span: SourceSpan;
  /** Its newest one, or the one that would be. */
  revision: number;
  /** What it says from now on. */
  content: NoteContent;
}

interface Draft { noteId: StudioId<"note"> | null; sessionId: StudioId<"session">; nodeId: string | null; span: SourceSpan }

const isEqual = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);
const changedMeanwhile = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "note.changed" }] }, { message: "This note was changed meanwhile." });

/** Checks a new revision against the notes there are, and writes it in the same transaction. */
async function write({ studioRoot, projectId, change, apply = false, expected, newId }: Omit<NoteWriting, "by"> & Expecting & { newId?: StudioId<"note"> }, find: (handle: ReadHandle) => Draft): Promise<WrittenNote> {
  await assertReader(studioRoot, projectId);
  const decide = (handle: ReadHandle, { deleted }: Closings) => {
    const draft = find(handle);
    // The one check for every way to write.
    sessionFor(handle, draft.sessionId, projectId);
    const notes = notesOf(handle, draft.sessionId);
    const known = notes.find((note) => note.noteId === draft.noteId);
    const content = changed(known?.now ?? EMPTY, change);
    if (newId !== undefined) {
      const written = notes.find((note) => note.noteId === newId);
      if (written) {
        // The same request once more. What was said since then stands.
        if (!isEqual(written.span, draft.span) || !isEqual(changed(written.revisions[0], {}), content)) throw changedMeanwhile();
        return { draft: { ...draft, noteId: newId }, content: changed(written.now, {}), revision: written.now.revision, status: "unchanged" as const };
      }
      // Nor does a request that comes late bring back what was deleted.
      if (deleted.has(newId) || handle.get("SELECT 1 FROM notes WHERE note_id = ?", newId)) throw hidden();
    }
    // One of another record, or none at all: the answer is the same.
    if (NOTE_LINKS.some((type) => content[type].some((id) => !notes.some((note) => note.noteId === id)))) throw hidden();
    if (NOTE_LINKS.some((type) => draft.noteId !== null && content[type].includes(draft.noteId))) throw invalid([{ pointer: "", rule: "note.cycle" }], "Note");
    if (draft.noteId !== null) assertNoCycle(notes, draft.noteId, content);
    if (known && isEqual(changed(known.now, {}), content)) return { draft, content, revision: known.now.revision, status: "unchanged" as const };
    if (known && expected !== undefined && known.now.revision !== expected) throw changedMeanwhile();
    return { draft, content, revision: (known?.now.revision ?? 0) + 1, status: "changed" as const };
  };
  if (!apply) {
    const found = await readContext(studioRoot, decide);
    if (!found) throw hidden();
    return { status: found.status, isWritten: false, noteId: found.draft.noteId, span: found.draft.span, revision: found.revision, content: found.content };
  }
  return changeContext(studioRoot, (handle, closings) => {
    const { draft: { sessionId, nodeId, span, ...draft }, content, revision, status } = decide(handle, closings);
    if (status === "unchanged") return { status, isWritten: false, noteId: draft.noteId, span, revision, content };
    const noteId = draft.noteId ?? newId ?? createId("note");
    if (draft.noteId === null) {
      handle.run("INSERT INTO notes (note_id, session_id, entry_id, node_id, span) VALUES (?, ?, ?, ?, ?)", noteId, sessionId, (span.target as { entryId: string }).entryId, nodeId, JSON.stringify(span));
    }
    handle.run("INSERT INTO note_revisions (note_id, revision, session_id, author, recorded_at, body, kind, state, follow_up) VALUES (?, ?, ?, 'human', ?, ?, ?, ?, ?)",
      noteId, revision, sessionId, new Date().toISOString(), content.text, content.kind, content.state, content.followUp ? 1 : 0);
    for (const type of NOTE_LINKS) for (const target of content[type]) handle.run("INSERT INTO note_links (note_id, revision, type, target_id, session_id) VALUES (?, ?, ?, ?, ?)", noteId, revision, type, target, sessionId);
    return { status, isWritten: true, noteId, span, revision, content };
  });
}

/** Puts a note on a node, or on any exact quote of a recorded entry, or says what that would be. With `noteId`, a new one that the caller made up, the same request can be sent again and writes once. */
export async function addNote({ host, sessionId, on, by, noteId: newId, ...writing }: NoteWriting & { host: SessionHost; sessionId: StudioId<"session">; on: { nodeId: string } | { span: SourceSpan }; noteId?: StudioId<"note"> }): Promise<WrittenNote> {
  assertPerson(by);
  if (newId !== undefined && !isId("note", newId)) throw invalid([{ pointer: "/noteId", rule: "id.invalid" }], "Note");
  const change = checkedChange(writing.change);
  const request = { studioRoot: writing.studioRoot, projectId: writing.projectId, sessionId };
  let span: SourceSpan;
  if ("nodeId" in on) span = await spanOfNode({ ...request, host }, on.nodeId);
  else {
    const { target, sourceRevision, startByte, endByte, quoteHash } = parseDocument("SourceSpan", on.span);
    if (target.kind !== "sessionText") throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "span.blobInSession" });
    if (target.sessionId !== sessionId) throw hidden();
    const { blocks } = await readEntryText({ ...request, host, entryId: target.entryId });
    const block = blocks.find(({ blockIndex }) => blockIndex === target.blockIndex);
    if (!block) throw invalid([{ pointer: "/target/blockIndex", rule: "span.notText" }], "SourceSpan");
    // Without its hint for people, which is of no use here and might be a path.
    span = { target, sourceRevision, startByte, endByte, quoteHash };
    readSourceSpan(span, textBlockBytes(block.text));
  }
  return write({ ...writing, change, newId }, () => ({ noteId: null, sessionId, nodeId: "nodeId" in on ? on.nodeId : null, span }));
}

export interface NoteRequest {
  studioRoot: string;
  projectId: StudioId<"project"> | null;
  noteId: StudioId<"note">;
}

/** Where a note belongs. Whether the caller may see that is asked by whoever uses it. */
function placeOfNote(handle: ReadHandle, noteId: string) {
  const note = isId("note", noteId) ? handle.get<{ session_id: StudioId<"session">; node_id: string | null; span: string }>("SELECT session_id, node_id, span FROM notes WHERE note_id = ?", noteId) : undefined;
  if (!note) throw hidden();
  return note;
}

/** Writes the next revision of a note, or says what it would be. What it said before stays readable. */
export async function reviseNote({ noteId, by, ...writing }: NoteWriting & NoteRequest & Expecting): Promise<WrittenNote> {
  assertPerson(by);
  return write({ ...writing, change: checkedChange(writing.change) }, (handle) => {
    const note = placeOfNote(handle, noteId);
    return { noteId, sessionId: note.session_id, nodeId: note.node_id, span: JSON.parse(note.span) as SourceSpan };
  });
}

export interface NoteDeletion {
  /** `unchanged`: it was deleted before. */
  status: "changed" | "unchanged";
  isWritten: boolean;
  /** What goes, or null when it is gone. `referredBy`: how many notes name it, now or earlier, and no longer will. */
  note: { sessionId: StudioId<"session">; revisions: number; referredBy: number } | null;
}

/** Deletes one note with all its revisions for good, for the Studio's owner: like a session (M3-ADR-0039), it does not come back from an older backup. */
export async function deleteNote({ studioRoot, noteId, by, apply = false, expected }: Omit<NoteRequest, "projectId"> & Expecting & { by: "human"; apply?: boolean }): Promise<NoteDeletion> {
  assertPerson(by);
  const found = await readContext(studioRoot, (handle, { deleted }) => {
    if (deleted.has(noteId)) return { note: null };
    const { session_id: sessionId } = placeOfNote(handle, noteId);
    const { revisions, referred } = handle.get<{ revisions: number; referred: number }>(
      "SELECT (SELECT count(*) FROM note_revisions WHERE note_id = ?) AS revisions, (SELECT count(DISTINCT note_id) FROM note_links WHERE target_id = ?) AS referred", noteId, noteId)!;
    // Each one counts one more, and none goes by itself. The log has a lock of its own, so a revision of this very moment goes, too.
    if (expected !== undefined && revisions !== expected) throw changedMeanwhile();
    return { note: { sessionId, revisions, referredBy: referred } };
  });
  if (!found) throw hidden();
  const isWritten = apply && await noteDeletion(studioRoot, noteId);
  if (apply) await eraseDeleted(studioRoot);
  return { status: found.note === null || (apply && !isWritten) ? "unchanged" : "changed", isWritten, note: found.note };
}
