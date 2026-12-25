// What was recorded of a session (M3-ADR-0038): one event for each entry, never
// changed afterwards. The rows are the ledger as well, so the two cannot differ.
// The text is read from the session file each time and checked.

import { ATTEMPTS, changeContext, type ReadHandle, type WriteHandle } from "#context/database.ts";
import { hidden, openFile, placeOf, readFor, revisionOf, sessionFor, type SessionRequest, type SessionRow } from "#context/sessions.ts";
import { parseDocument } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import type { RuntimeEvent } from "#protocol/events.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { EntryText, HostSession, SessionHost, SessionLedger } from "#protocol/session.ts";
import { readSourceSpan, textBlockBytes, type SourceSpan } from "#protocol/spans.ts";

/** The file of a record, or null when it no longer begins with what was recorded, whatever it is instead. */
export async function openRecorded(host: SessionHost, row: SessionRow): Promise<HostSession | null> {
  const path = placeOf(row, host);
  const revision = revisionOf(row);
  try {
    const file = await openFile(host, path);
    return revision && file.changeSince(revision) === "stale" ? null : file;
  } catch (error) {
    if (revision && await host.compare(path, revision).catch(() => null) === "stale") return null;
    throw error;
  }
}

function ledgerOf(handle: ReadHandle, row: SessionRow): SessionLedger {
  const events = handle.all<{ host_event_id: string; event_id: StudioId<"event">; seq: number }>("SELECT host_event_id, event_id, seq FROM source_events WHERE session_id = ?", row.session_id);
  const branches = handle.all<{ first_entry_id: string; branch_id: StudioId<"branch"> }>("SELECT first_entry_id, branch_id FROM branches WHERE session_id = ?", row.session_id);
  return {
    sessionId: row.session_id,
    hostSessionId: row.host_session_id,
    revision: revisionOf(row),
    createdEventId: events.find(({ seq }) => seq === 0)?.event_id ?? null,
    eventIds: Object.fromEntries(events.filter(({ seq }) => seq > 0).map((event) => [event.host_event_id, event.event_id])),
    branchIds: Object.fromEntries(branches.map((branch) => [branch.first_entry_id, branch.branch_id])),
  };
}

function store(handle: WriteHandle, { sessionId, branchIds }: SessionLedger, events: readonly RuntimeEvent[]): void {
  const known = new Set<string>(Object.values(branchIds));
  for (const { eventId, branchId = null, seq, hostEventId = null, parentEventId = null, type, occurredAt, recordedAt, payloadRef = null, payload = {} } of events) {
    // A branch begins with its first entry, whose parent stands on the branch it left.
    if (branchId !== null && !known.has(branchId)) {
      known.add(branchId);
      handle.run("INSERT INTO branches (branch_id, session_id, first_entry_id, cutoff_event_id) VALUES (?, ?, ?, ?)", branchId, sessionId, hostEventId, parentEventId);
    }
    handle.run(`
      INSERT INTO source_events (event_id, session_id, seq, branch_id, host_event_id, parent_event_id, type, occurred_at, recorded_at, payload_ref, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, eventId, sessionId, seq, branchId, hostEventId, parentEventId, type, occurredAt, recordedAt, payloadRef, JSON.stringify(payload));
  }
}

export interface Recording {
  /** `stale`: the recorded part of the file changed, so nothing was recorded, and what was stays as it is. */
  status: "recorded" | "unchanged" | "stale";
  isWritten: boolean;
  /** How many events are new. */
  added: number;
  /** How many there are with them. */
  events: number;
  /** The last line was not complete yet. Everything before it counts. */
  incompleteTail: boolean;
  /** Lines of the file that cannot be used. What depends on them is not recorded. */
  damage: HostSession["damage"];
  /** Recorded entries that later lines made unreadable. Their events stay. */
  noLongerReadable: string[];
}

/** Records what is new in a session file, or says what that would be. Can be repeated at any time. */
export async function recordSession({ studioRoot, host, sessionId, apply = false }: { studioRoot: string; host: SessionHost; sessionId: StudioId<"session">; apply?: boolean }): Promise<Recording> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    // The ledger before the file: the other way round, what another process recorded meanwhile would look like a changed file.
    const { row, ledger } = await readFor({ studioRoot, projectId: null, sessionId }, (handle, found) => ({ row: found, ledger: ledgerOf(handle, found) }));
    const known = Object.keys(ledger.eventIds).length + (ledger.createdEventId ? 1 : 0);
    const file = await openRecorded(host, row);
    if (!file) return { status: "stale", isWritten: false, added: 0, events: known, incompleteTail: false, damage: [], noLongerReadable: [] };
    const { revision, incompleteTail, damage } = file;
    const recordedAt = new Date().toISOString();
    const { events, noLongerReadable } = file.record(ledger, { recordedAt, projectId: row.project_id });
    const result = { added: events.length, events: known + events.length, incompleteTail, damage, noLongerReadable };
    if (revision.digest === ledger.revision?.digest) return { status: "unchanged", isWritten: false, ...result };
    if (!apply) return { status: "recorded", isWritten: false, ...result };
    const isWritten = await changeContext(studioRoot, (handle) => {
      const now = sessionFor(handle, sessionId, null);
      if (now.path !== row.path || now.digest !== row.digest) return false;
      store(handle, ledger, events);
      handle.run("UPDATE sessions SET byte_length = ?, digest = ?, recorded_at = ? WHERE session_id = ?", revision.byteLength, revision.digest, recordedAt, sessionId);
      return true;
    });
    if (isWritten) return { status: "recorded", isWritten, ...result };
  }
  throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "Other processes keep recording this session.", retryable: true });
}

export interface RecordedBranch {
  branchId: StudioId<"branch">;
  /** The host's ID of its first entry, which names the branch for good. */
  firstEntryId: string;
  /** The branch it left, and the last event there that belongs to its history. Null for one that begins the session. */
  parent: { branchId: StudioId<"branch">; cutoffEventId: StudioId<"event"> } | null;
  /** Its own events, those of its parent not counted. */
  events: number;
}

export interface RecordedSession {
  sessionId: StudioId<"session">;
  projectId: StudioId<"project">;
  hostSessionId: string;
  branches: RecordedBranch[];
  /** In the order of the file. */
  events: RuntimeEvent[];
}

interface EventRow {
  event_id: string; branch_id: string | null; seq: number; host_event_id: string; parent_event_id: string | null;
  type: string; occurred_at: string; recorded_at: string; payload_ref: string | null; payload: string;
}

function eventOf({ session_id: sessionId, project_id: projectId }: SessionRow, row: EventRow): RuntimeEvent {
  try {
    return parseDocument("RuntimeEvent", {
      schemaVersion: 1, eventId: row.event_id, projectId, sessionId, ...(row.branch_id === null ? {} : { branchId: row.branch_id }), seq: row.seq,
      occurredAt: row.occurred_at, recordedAt: row.recorded_at, hostEventId: row.host_event_id, ...(row.parent_event_id === null ? {} : { parentEventId: row.parent_event_id }),
      type: row.type, ...(row.payload_ref === null ? {} : { payloadRef: row.payload_ref }), payload: JSON.parse(row.payload) as unknown,
    });
  } catch (error) {
    throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "A recorded event is damaged.", cause: error });
  }
}

/** The history a branch ends: itself, and of each branch before it what stands up to where it was left. */
export const HISTORY = `
  WITH RECURSIVE history (branch_id, last_seq) AS (
    SELECT branch_id, (SELECT max(seq) FROM source_events WHERE session_id = branches.session_id) FROM branches WHERE session_id = ? AND branch_id = ?
    UNION ALL
    SELECT cutoff.branch_id, cutoff.seq FROM history JOIN branches USING (branch_id) JOIN source_events AS cutoff ON cutoff.event_id = branches.cutoff_event_id
  )
  SELECT source_events.* FROM source_events JOIN history USING (branch_id) WHERE session_id = ? AND seq <= last_seq ORDER BY seq`;

/** The branches and events that were recorded. With `branchId` only the events that this branch sees, none of its siblings'. */
export async function readRecorded({ branchId, ...request }: SessionRequest & { branchId?: StudioId<"branch"> }): Promise<RecordedSession> {
  return readFor(request, (handle, row) => {
    const { session_id: sessionId, project_id: projectId, host_session_id: hostSessionId } = row;
    const branches = handle.all<{ branch_id: StudioId<"branch">; first_entry_id: string; cutoff_event_id: StudioId<"event"> | null; parent_id: StudioId<"branch"> | null; events: number }>(`
      SELECT branches.*, cutoff.branch_id AS parent_id, own.events
      FROM branches JOIN (SELECT branch_id, count(*) AS events, min(seq) AS first_seq FROM source_events WHERE session_id = ? GROUP BY branch_id) AS own USING (branch_id)
      LEFT JOIN source_events AS cutoff ON cutoff.event_id = branches.cutoff_event_id
      WHERE branches.session_id = ? ORDER BY own.first_seq`, sessionId, sessionId).map((branch): RecordedBranch => ({
      branchId: branch.branch_id, firstEntryId: branch.first_entry_id, events: branch.events,
      parent: branch.parent_id === null || branch.cutoff_event_id === null ? null : { branchId: branch.parent_id, cutoffEventId: branch.cutoff_event_id },
    }));
    if (branchId !== undefined && !branches.some((branch) => branch.branchId === branchId)) throw hidden();
    const rows = branchId === undefined ? handle.all<EventRow>("SELECT * FROM source_events WHERE session_id = ? ORDER BY seq", sessionId) : handle.all<EventRow>(HISTORY, sessionId, branchId, sessionId);
    return { sessionId, projectId, hostSessionId, branches, events: rows.map((event) => eventOf(row, event)) };
  });
}

export interface TextOptions extends SessionRequest {
  host: SessionHost;
}

/** The file of a record that still proves what was said: all that was recorded is there, byte for byte. */
export async function openProving(host: SessionHost, row: SessionRow): Promise<HostSession> {
  const file = await openRecorded(host, row);
  if (!file) {
    throw new StudioError("INTEGRITY_FAILED", { reason: "sourceRevisionMismatch" }, { message: "The recorded part of the session file has changed, so it no longer proves what was said." });
  }
  return file;
}

/**
 * The text of one recorded entry, from the session file. Any change of the
 * recorded part of the file is an error, also one that left this entry alone.
 */
export async function readEntryText({ host, entryId, ...request }: TextOptions & { entryId: string }): Promise<EntryText> {
  const { row, payloadRef } = await readFor(request, (handle, found) => {
    const event = handle.get<{ payload_ref: string }>("SELECT payload_ref FROM source_events WHERE session_id = ? AND host_event_id = ? AND seq > 0", found.session_id, entryId);
    if (!event) throw hidden();
    return { row: found, payloadRef: event.payload_ref };
  });
  const text = (await openProving(host, row)).textOf(entryId);
  if (text.digest !== payloadRef) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" });
  // Asked again now that it is read: the session may have been taken out meanwhile.
  await readFor(request, () => null);
  return text;
}

/** The text a span quotes, checked against the span's own digests, too. */
export async function readSpanText({ span, ...options }: Omit<TextOptions, "sessionId"> & { span: SourceSpan }): Promise<string> {
  const { target } = parseDocument("SourceSpan", span);
  if (target.kind !== "sessionText") throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "span.blobInSession" });
  const { blocks } = await readEntryText({ ...options, sessionId: target.sessionId, entryId: target.entryId });
  const block = blocks.find(({ blockIndex }) => blockIndex === target.blockIndex);
  if (!block) throw invalid([{ pointer: "/target/blockIndex", rule: "span.notText" }], "SourceSpan");
  return readSourceSpan(span, textBlockBytes(block.text));
}
