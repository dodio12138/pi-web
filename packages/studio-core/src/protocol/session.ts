// What Studio needs from a host to record one of its session files
// (M3-ADR-0038). A host's adapter implements `SessionHost`; whoever puts the two
// together hands it over. Types only: nothing here is stored or exchanged.

import type { RuntimeEvent } from "#protocol/events.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { BlobDigest } from "#protocol/schema/common.ts";

export interface SessionRevision {
  byteLength: number;
  /** SHA-256 of the first `byteLength` bytes. */
  digest: BlobDigest;
}

/** `stale`: the file no longer begins with what was read from it earlier. */
export type RevisionChange = "same" | "appended" | "stale";

/**
 * What has been recorded of one session. Plain data; whoever stores it does so
 * in the same transaction as the events, or stores neither.
 */
export interface SessionLedger {
  readonly sessionId: StudioId<"session">;
  readonly hostSessionId: string;
  /** The file as it was when last recorded. Null before the first time. */
  readonly revision: SessionRevision | null;
  readonly createdEventId: StudioId<"event"> | null;
  /** The host's entry ID to event ID. */
  readonly eventIds: Readonly<Record<string, StudioId<"event">>>;
  /** First entry of a branch to branch ID. */
  readonly branchIds: Readonly<Record<string, StudioId<"branch">>>;
}

export interface RecordOptions {
  /** UTC timestamp of this recording. */
  recordedAt: string;
  /** The project the user assigned the session to. Leave it out if there is none; never guess it from a path. */
  projectId?: StudioId<"project">;
}

export interface RecordedEvents {
  /** Only what the ledger did not know yet, in file order. */
  events: RuntimeEvent[];
  /** The ledger to store with them. The given one is unchanged. */
  ledger: SessionLedger;
  /** Entries recorded before that later lines made unreadable, such as by using an ID again. Their events stay as they are. */
  noLongerReadable: string[];
}

export interface EntryText {
  /** SHA-256 of the entry's raw bytes, as its event's `payloadRef` has it. */
  digest: BlobDigest;
  /** Position in the entry's content, other kinds of block counted, and the decoded text. Empty when the entry holds no text. */
  blocks: { blockIndex: number; text: string }[];
}

/** A session file as it was at one moment. */
export interface HostSession {
  /** The host's own ID of the session, as the file gives it. */
  readonly hostSessionId: string;
  /** The folder the host worked in. A path of this machine, to show to the person who picked the file: never store it, and decide nothing by it. */
  readonly folder?: string;
  readonly revision: SessionRevision;
  /** The last line was cut off, as happens while it is written. */
  readonly incompleteTail: boolean;
  /** Lines that cannot be used, and why. What depends on them is not recorded. */
  readonly damage: readonly { line: number; rule: string }[];
  changeSince(earlier: SessionRevision): RevisionChange;
  record(ledger: SessionLedger, options: RecordOptions): RecordedEvents;
  /** Throws INTEGRITY_FAILED for an entry that cannot be read any more. */
  textOf(entryId: string): EntryText;
}

/** Reads session files and never writes one. `path` is absolute. */
export interface SessionHost {
  readonly name: string;
  open(path: string): Promise<HostSession>;
  /** How the file changed since then, without reading its entries. */
  compare(path: string, earlier: SessionRevision): Promise<RevisionChange>;
}
