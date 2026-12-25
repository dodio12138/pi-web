// Searching what was said, and the person's notes (M3-ADR-0041). The session
// files are read each time and no index is kept: one would hold the text a
// second time, and would have to follow every deletion and withdrawal.
//
// Who asks gets only what `sessionFor` lets them see, and that is asked again
// after reading. A cursor is a place to go on from and gives no right to anything.

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { readContext } from "#context/database.ts";
import { HISTORY, openRecorded } from "#context/events.ts";
import { entryTree, quoter, type NodeTree } from "#context/graph.ts";
import { notesOf, type NoteState, type StoredNote } from "#context/notes.ts";
import { assertReader, hidden, revisionOf, sessionFor, type SessionRow } from "#context/sessions.ts";
import { canonicalBytes } from "#protocol/canonical.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { SessionIdSchema, type StudioId } from "#protocol/ids.ts";
import { DIGEST_PATTERN, UtcTimestampSchema } from "#protocol/schema/common.ts";
import type { EntryContent, HostSession, SessionHost } from "#protocol/session.ts";
import { digestOf } from "#protocol/sha256.ts";
import type { SourceSpan } from "#protocol/spans.ts";
import { textFinder, type Place } from "#storage/search-text.ts";

export const MAX_HITS = 100;
/** How long it works before others in this process, and a cancellation, get their turn. */
const TURN_MS = 50;

export interface SearchOptions {
  studioRoot: string;
  host: SessionHost;
  /** For whom, as in `SessionRequest`. */
  projectId: StudioId<"project"> | null;
  /** Words separated by spaces, all of which must occur in one text. */
  query: string;
  /** Only this session, and with `branchId` only what this branch sees. */
  sessionId?: StudioId<"session">;
  branchId?: StudioId<"branch">;
  /** At most this many hits, from 1 to `MAX_HITS`. */
  limit?: number;
  /** `next` of the same search before. */
  cursor?: string;
  signal?: AbortSignal;
}

export interface SearchHit {
  sessionId: StudioId<"session">;
  /** The branch that the entry stands on. */
  branchId: StudioId<"branch">;
  entryId: string;
  /** The smallest node that holds all the words. Null for a note on a quote that the person picked. */
  nodeId: string | null;
  /** Where the first of the words stands in it. For a note: what the note stands on. */
  span: SourceSpan;
  author: EntryContent["author"];
  /** Some of the text around that place, on one line. */
  excerpt: string;
  /** Set when the words are in a note and not in what was said. */
  note: { noteId: StudioId<"note">; state: NoteState } | null;
}

export interface SearchResult {
  hits: SearchHit[];
  /** Goes on after the last hit. Null when everything was searched. There may turn out to be nothing more. */
  next: string | null;
  /**
   * What of the sessions gone through here could not be searched. Notes always are.
   * `removed`: taken out, so Studio does not know the file any more. `changed`: the recorded part is not what it was.
   * `damaged`: an entry cannot be read any more. `unquotable`: a text has characters that no span can name.
   * `notRecorded`: the file has more than was recorded.
   */
  unsearched: { sessionId: StudioId<"session">; reason: "removed" | "unavailable" | "changed" | "damaged" | "unquotable" | "notRecorded" }[];
}

/** The order of all hits: by session, entry, and place in it. */
const CursorSchema = Type.Tuple([Type.String({ pattern: DIGEST_PATTERN }), UtcTimestampSchema, SessionIdSchema, Type.Integer({ minimum: 0 }), Type.String({ maxLength: 64 })]);
type Cursor = Static<typeof CursorSchema>;
const cursorValidator = Compile(CursorSchema);

function readCursor(cursor: string, search: string): Cursor {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString());
  } catch {
    value = null;
  }
  if (!cursorValidator.Check(value) || value[0] !== search) throw invalid([{ pointer: "/cursor", rule: "search.cursor" }], "SearchQuery");
  return value;
}

const EXCERPT_BEFORE = 30;
const EXCERPT_AFTER = 90;
function excerptOf(text: string, { start }: Place): string {
  // One unit less rather than half a character.
  const whole = (at: number, step: 1 | -1) => (/[\udc00-\udfff]/.test(text[at] ?? "") && /[\ud800-\udbff]/.test(text[at - 1] ?? "") ? at + step : at);
  const [from, to] = [whole(Math.max(0, start - EXCERPT_BEFORE), 1), whole(Math.min(text.length, start + EXCERPT_AFTER), -1)];
  return `${from > 0 ? "…" : ""}${text.slice(from, to).replace(/\s+/gu, " ").trim()}${to < text.length ? "…" : ""}`;
}

/** The first of these places that is within a part of the text. They are in order and do not overlap. */
function firstWithin(places: readonly Place[], start: number, end: number): Place | null {
  let [low, high] = [0, places.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (places[middle].start < start) low = middle + 1;
    else high = middle;
  }
  return low < places.length && places[low].end <= end ? places[low] : null;
}

type Find = NonNullable<ReturnType<typeof textFinder>>;
type Found = Omit<SearchHit, "sessionId" | "branchId" | "entryId" | "note">;

/** The smallest nodes of an entry that hold all the words within one text, in order. */
function hitsIn(sessionId: StudioId<"session">, entry: { entryId: string; branchId: StudioId<"branch">; content: EntryContent }, find: Find): Found[] {
  const hits: Found[] = [];
  let tree: NodeTree | null = null;
  for (const part of entry.content.parts) {
    if (part.kind !== "text" || !part.text.isWellFormed()) continue;
    const words = find(part.text);
    if (!words) continue;
    tree ??= entryTree(sessionId, entry);
    if (!tree) continue;
    const places: { node: NodeTree["node"]; place: Place }[] = [];
    const look = ({ node, parts }: NodeTree, start: number, end: number): boolean => {
      const found = words.map((all) => firstWithin(all, start, end));
      if (found.includes(null)) return false;
      const inner = parts.filter(({ place }) => place?.blockIndex === part.blockIndex).map((child) => look(child, child.place!.start, child.place!.end));
      if (!inner.includes(true)) places.push({ node, place: found[0]! });
      return true;
    };
    look(tree, 0, part.text.length);
    const spanOf = quoter(sessionId, entry.entryId, part, places.flatMap(({ place }) => [place.start, place.end]))!;
    for (const { node, place } of places) hits.push({ nodeId: node.nodeId, author: node.author, span: spanOf(place.start, place.end), excerpt: excerptOf(part.text, place) });
  }
  return hits;
}

/** Searches the sessions that the project has, or all there are for the owner, in the order in which they came in. */
export async function searchSessions({ studioRoot, host, projectId, query, sessionId, branchId, limit = 20, cursor, signal }: SearchOptions): Promise<SearchResult> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_HITS) throw invalid([{ pointer: "/limit", rule: "search.limit" }], "SearchQuery");
  if (branchId !== undefined && sessionId === undefined) throw invalid([{ pointer: "/branchId", rule: "search.branchWithoutSession" }], "SearchQuery");
  const find = textFinder(query);
  const search = digestOf<string>(canonicalBytes([query, projectId, sessionId ?? null, branchId ?? null].map((part) => (typeof part === "string" ? part.toWellFormed() : part))));
  const after = cursor === undefined ? null : readCursor(cursor, search);
  await assertReader(studioRoot, projectId);

  /** What this caller may see at this moment. */
  const visible = async (): Promise<SessionRow[]> => {
    const rows = await readContext(studioRoot, (handle) => {
      if (sessionId !== undefined) return [sessionFor(handle, sessionId, projectId)];
      return handle.all<SessionRow>(`SELECT * FROM sessions WHERE ${projectId === null ? "?" : "project_id = ? AND ended_at"} IS NULL ORDER BY assigned_at, session_id`, projectId);
    });
    if (!rows && sessionId !== undefined) throw hidden();
    return rows ?? [];
  };
  let turn = performance.now();
  /** Lets others work, also whoever wants to stop this. */
  const pause = async () => {
    if (performance.now() - turn >= TURN_MS) {
      await new Promise((resolve) => { setImmediate(resolve); });
      turn = performance.now();
    }
    if (signal?.aborted) throw new StudioError("CANCELLED", { reason: "requested" });
  };

  const hits: SearchHit[] = [];
  const unsearched: SearchResult["unsearched"] = [];
  let next: string | null = null;
  const sessions = await visible();
  search: for (const row of sessions) {
    const id = row.session_id;
    const order = after && (row.assigned_at < after[1] || (row.assigned_at === after[1] && id < after[2]) ? -1 : row.assigned_at === after[1] && id === after[2] ? 0 : 1);
    if (order === -1) continue;
    const from = order === 0 ? { seq: after![3], place: after![4] } : { seq: 0, place: "" };
    await pause();
    const recorded = await readContext(studioRoot, (handle) => {
      const now = handle.get<SessionRow>("SELECT * FROM sessions WHERE session_id = ?", id);
      // Gone since. What may still be shown is asked at the end.
      if (!now) return null;
      if (branchId !== undefined && !handle.get("SELECT 1 FROM branches WHERE session_id = ? AND branch_id = ?", id, branchId)) throw hidden();
      type Event = { host_event_id: string; branch_id: StudioId<"branch">; seq: number };
      const events = branchId === undefined
        ? handle.all<Event>("SELECT host_event_id, branch_id, seq FROM source_events WHERE session_id = ? AND seq > 0 ORDER BY seq", id)
        : handle.all<Event>(HISTORY, id, branchId, id);
      return { now, events, notes: notesOf(handle, id, branchId) };
    });
    if (!recorded || !find) continue;
    const notes = new Map<string, StoredNote[]>();
    for (const note of recorded.notes) notes.set(note.entryId, [...(notes.get(note.entryId) ?? []), note]);

    const problems = new Set<SearchResult["unsearched"][number]["reason"]>();
    let file: HostSession | null = null;
    if (recorded.now.path === null) problems.add("removed");
    else {
      try {
        file = await openRecorded(host, recorded.now);
        const revision = revisionOf(recorded.now);
        if (!file) problems.add("changed");
        else if (!revision || file.changeSince(revision) !== "same") problems.add("notRecorded");
      } catch (error) {
        if (!(error instanceof StudioError)) throw error;
        problems.add("unavailable");
      }
    }
    const report = () => { for (const reason of problems) unsearched.push({ sessionId: id, reason }); };
    for (const { host_event_id: entryId, branch_id: own, seq } of recorded.events) {
      if (seq < from.seq) continue;
      await pause();
      const found: { place: string; hit: SearchHit }[] = [];
      try {
        const content = file?.contentOf(entryId);
        if (content?.parts.some((part) => part.kind === "text" && !part.text.isWellFormed())) problems.add("unquotable");
        if (content) hitsIn(id, { entryId, branchId: own, content }, find).forEach((hit, index) => found.push({ place: `0 ${String(index).padStart(9, "0")}`, hit: { sessionId: id, branchId: own, entryId, ...hit, note: null } }));
      } catch (error) {
        if (!(error instanceof StudioError)) throw error;
        problems.add("damaged");
      }
      for (const { noteId, nodeId, span, now, state } of notes.get(entryId) ?? []) {
        const words = find(now.text);
        if (words) found.push({ place: `1 ${noteId}`, hit: { sessionId: id, branchId: own, entryId, nodeId, span, author: now.author, excerpt: excerptOf(now.text, words[0][0]), note: { noteId, state } } });
      }
      for (const { place, hit } of found) {
        if (seq === from.seq && place <= from.place) continue;
        hits.push(hit);
        if (hits.length < limit) continue;
        next = Buffer.from(JSON.stringify([search, row.assigned_at, id, seq, place] satisfies Cursor)).toString("base64url");
        report();
        break search;
      }
    }
    report();
  }
  await pause();
  // Asked again now that all is read: a session may have been taken out meanwhile, or a note deleted.
  const still = new Set((await visible()).map((row) => row.session_id));
  const notes = new Set(await readContext(studioRoot, (handle) => handle.all<{ note_id: string }>("SELECT note_id FROM notes").map((row) => row.note_id)));
  return { hits: hits.filter(({ sessionId: id, note }) => still.has(id) && (!note || notes.has(note.noteId))), next, unsearched: unsearched.filter((one) => still.has(one.sessionId)) };
}
