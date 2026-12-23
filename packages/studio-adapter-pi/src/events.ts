// Pi entries as Studio events. The session file is the only source: one readable
// entry gives one event, known again by its entry ID, so reading the file twice,
// or again after a lost connection, records nothing twice (M0-ADR-0018).

import {
  StudioError, blobDigest, createId, parseDocument, type RuntimeEvent, type StudioId,
} from "#core";
import type { SessionRevision } from "#adapter/session/revision.ts";
import type { SessionEntry, SessionSnapshot } from "#adapter/session/snapshot.ts";

/**
 * What has been recorded of one session. Plain data; the caller stores it in the
 * same transaction as the events, or neither.
 */
export interface SessionLedger {
  readonly sessionId: StudioId<"session">;
  readonly hostSessionId: string;
  /** The file as it was when last recorded. Null before the first time. */
  readonly revision: SessionRevision | null;
  readonly createdEventId: StudioId<"event"> | null;
  /** Pi entry ID to event ID. */
  readonly eventIds: Readonly<Record<string, StudioId<"event">>>;
  /** First entry of a branch to branch ID. */
  readonly branchIds: Readonly<Record<string, StudioId<"branch">>>;
}

/** The Studio identity of a session the user picked. */
export function createLedger(snapshot: SessionSnapshot, sessionId: StudioId<"session"> = createId("session")): SessionLedger {
  return { sessionId, hostSessionId: snapshot.header.hostSessionId, revision: null, createdEventId: null, eventIds: {}, branchIds: {} };
}

export interface RecordedEvents {
  /** Only what the ledger did not know yet, in file order. */
  events: RuntimeEvent[];
  /** The ledger to store with them. The given one is unchanged. */
  ledger: SessionLedger;
  /** Entries recorded before that later lines made unreadable, such as by using an ID again. Their events stay as they are. */
  noLongerReadable: string[];
}

export interface RecordOptions {
  /** UTC timestamp of this recording. */
  recordedAt: string;
  /** The project the user assigned the session to. Leave it out if there is none; never guess it from a path. */
  projectId?: StudioId<"project">;
}

export function recordEvents(snapshot: SessionSnapshot, ledger: SessionLedger, options: RecordOptions): RecordedEvents {
  if (snapshot.header.hostSessionId !== ledger.hostSessionId) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" });
  if (ledger.revision && snapshot.changeSince(ledger.revision) === "stale") {
    throw new StudioError("INTEGRITY_FAILED", { reason: "sourceRevisionMismatch" });
  }
  // Maps, because an entry ID may be the name of something every object has.
  const eventIds = new Map(Object.entries(ledger.eventIds));
  const branchIds = new Map(Object.entries(ledger.branchIds));
  const events: RuntimeEvent[] = [];
  const add = (event: Pick<RuntimeEvent, "seq" | "occurredAt" | "type"> & Partial<RuntimeEvent>) => {
    const eventId = createId("event");
    events.push(parseDocument("RuntimeEvent", {
      schemaVersion: 1,
      eventId,
      sessionId: ledger.sessionId,
      ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
      recordedAt: options.recordedAt,
      ...event,
    }));
    return eventId;
  };

  const createdEventId = ledger.createdEventId ?? add({
    // The header comes before every entry, and entries count from their line.
    seq: 0,
    occurredAt: snapshot.header.timestamp,
    type: "session.created",
    hostEventId: snapshot.header.hostSessionId,
    // The parent's path is private, so only the fact is kept.
    payload: { isFork: snapshot.header.parentSession !== undefined },
  });
  for (const entry of snapshot.entries) {
    if (eventIds.has(entry.id)) continue;
    let branchId = branchIds.get(entry.branchKey);
    if (!branchId) branchIds.set(entry.branchKey, branchId = createId("branch"));
    const parentEventId = entry.parentId === null ? undefined : eventIds.get(entry.parentId);
    eventIds.set(entry.id, add({
      branchId,
      seq: entry.line,
      occurredAt: entry.timestamp,
      hostEventId: entry.id,
      ...(parentEventId === undefined ? {} : { parentEventId }),
      payloadRef: blobDigest(snapshot.rawBytes(entry)),
      ...describe(entry),
    }));
  }
  const readable = new Set(snapshot.entries.map(({ id }) => id));
  return {
    events,
    ledger: {
      ...ledger,
      revision: snapshot.revision,
      createdEventId,
      eventIds: Object.fromEntries(eventIds),
      branchIds: Object.fromEntries(branchIds),
    },
    noLongerReadable: Object.keys(ledger.eventIds).filter((id) => !readable.has(id)),
  };
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Type and a small description. The text itself stays in the file; `payloadRef` is the digest of the entry's raw line. */
function describe(entry: SessionEntry): { type: string; payload: Record<string, unknown> } {
  const value = entry.read();
  const payload: Record<string, unknown> = { entryType: entry.type, source: { startByte: entry.startByte, endByte: entry.endByte } };
  const keep = (from: Record<string, unknown>, ...names: string[]) => {
    for (const name of names) {
      const item = from[name];
      if (typeof item === "boolean" || Number.isSafeInteger(item) || (typeof item === "string" && item.length <= 256)) payload[name] = item;
    }
  };
  // An extension event is recorded and drives nothing.
  const extension = (kind: string, name: string) => ({ type: `pi.${kind}/${NAME.test(name) ? name : "other"}`, payload });
  if (!entry.recognized) return extension("unrecognized", entry.type);
  switch (entry.type) {
    case "message": {
      const message = value.message as Record<string, unknown> & { role: string };
      keep(message, "role", "provider", "model", "stopReason", "toolCallId", "toolName", "isError", "exitCode", "cancelled");
      if (message.role === "toolResult") return { type: message.isError === true ? "tool.failed" : "tool.completed", payload };
      // Completed means the final form was stored. `stopReason` says how it ended.
      if (message.role === "user" || message.role === "assistant") return { type: "message.completed", payload };
      return extension("message", message.role);
    }
    case "compaction":
      keep(value, "firstKeptEntryId", "tokensBefore", "fromHook");
      return { type: "context.compacted", payload };
    case "usage":
      keep(value, "kind", "provider", "model");
      return { type: "usage.reported", payload };
    default:
      keep(value, "customType", "provider", "modelId", "thinkingLevel", "targetId", "fromId", "fromHook");
      return extension("session", entry.type);
  }
}
