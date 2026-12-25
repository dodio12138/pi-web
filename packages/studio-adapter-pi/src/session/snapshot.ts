// A session file at one moment, read without the SDK's own loader: that one
// skips every line it cannot parse, and a branch through such a line then comes
// back shorter with no error (host-capabilities.md, section 2).
//
// The rule everywhere below: an entry is readable only if its own line is sound,
// its ID is used once, and its parent is readable and stands on an earlier line.
// So a branch is either complete to its root or refused.

import { StudioError, blobDigest, invalid, type BlobDigest } from "#core";
import { readEntryFields, readHeader, type EntryFields, type EntryNotice, type EntryProblem, type SessionHeader } from "#adapter/session/entries.ts";
import { DEFAULT_SESSION_LIMITS, contentLines, lineText, readLine, type LineProblem, type RawLine, type SessionLimits } from "#adapter/session/lines.ts";
import { compareRevision, revisionOf, type RevisionChange, type SessionRevision } from "#adapter/session/revision.ts";

export type SessionDamage =
  | LineProblem
  | EntryProblem
  | "line.unexpectedHeader"
  | "entry.duplicateId"
  | "entry.missingParent"
  | "entry.parentCycle"
  | "entry.parentAfterChild"
  | "entry.foreignRoot";

export interface SessionIssue {
  line: number;
  rule: SessionDamage | EntryNotice | "file.byteOrderMark";
  /** `notice`: kept and readable, but not what this version of Pi writes. */
  severity: "damage" | "notice";
  entryId?: string;
}

export interface SessionEntry extends Readonly<EntryFields> {
  readonly line: number;
  /** The entry's raw line in the file, newline excluded. */
  readonly startByte: number;
  readonly endByte: number;
  /** False for a type, or a form of a known type, that this adapter does not know. */
  readonly recognized: boolean;
  /** The first entry of the branch this entry belongs to. */
  readonly branchKey: string;
  /** The whole entry, parsed anew each time, so no caller can change it for another. */
  read(): Record<string, unknown>;
}

export interface SessionBranch {
  /** The branch's first entry. It names the branch for good, while the tip moves with every append. */
  key: string;
  /** Where it left another branch: that branch, and its last entry this one can see. Null for a root. */
  parent: { key: string; cutoffEntryId: string } | null;
  tipEntryId: string;
}

/** One leaf and exactly its ancestors. */
export interface BranchCut {
  readonly snapshot: SessionSnapshot;
  readonly leafId: string;
  /** From the root to the leaf, every entry type included. */
  readonly entries: readonly SessionEntry[];
  /** The newest name and labels set on this path. Pi shows those of the whole file, other branches included. */
  readonly name: string | null;
  readonly labels: ReadonlyMap<string, string>;
}

interface Row extends RawLine {
  id?: string;
  parentId?: string | null;
  fields?: EntryFields;
  damage?: SessionDamage;
  notice?: EntryNotice;
  /** Stands after a second header, so a root here may belong to another session. */
  afterForeignHeader: boolean;
}

export class SessionSnapshot {
  readonly header: SessionHeader;
  readonly revision: SessionRevision;
  /** The last line was cut off, as happens while Pi is writing it. Everything before it was used. */
  readonly incompleteTail: boolean;
  /** Something other than such a tail is wrong. Branches that do not depend on it are still readable. */
  readonly damaged: boolean;
  readonly issues: readonly SessionIssue[];
  /** Readable entries in file order. */
  readonly entries: readonly SessionEntry[];
  readonly branches: readonly SessionBranch[];
  /** The entry Pi would continue from: the file's last. Null if there is none or its line cannot be read. */
  readonly lastEntryId: string | null;

  readonly #bytes: Uint8Array;
  readonly #byId: Map<string, SessionEntry>;
  readonly #blocked: Map<string, SessionIssue>;
  readonly #prefixDigests = new Map<number, BlobDigest>();

  /** Use `importSession`. */
  constructor(bytes: Uint8Array, header: SessionHeader, rows: Row[], hasByteOrderMark: boolean) {
    this.#bytes = bytes;
    this.header = header;
    this.revision = revisionOf(bytes);
    const linked = link(bytes, rows);
    this.#byId = linked.byId;
    this.#blocked = linked.blocked;
    this.entries = Object.freeze([...linked.byId.values()]);
    this.branches = Object.freeze(linked.branches);
    const issues = rows.flatMap((row): SessionIssue[] => {
      const rule = row.damage ?? row.notice;
      return rule ? [issueOf(row, rule)] : [];
    });
    if (hasByteOrderMark) issues.unshift({ line: 1, rule: "file.byteOrderMark", severity: "notice" });
    this.issues = Object.freeze(issues);
    this.incompleteTail = issues.some(({ rule }) => rule === "line.incomplete");
    this.damaged = issues.some(({ rule, severity }) => severity === "damage" && rule !== "line.incomplete");
    const last = rows.findLast(({ damage }) => damage !== "line.incomplete");
    this.lastEntryId = last?.id ?? null;
    Object.freeze(this);
  }

  /** Why an entry cannot be read: its own fault, or that of the ancestor nearest to the root. */
  problemOf(entryId: string): SessionIssue | null {
    return this.#blocked.get(entryId) ?? null;
  }

  /** The history that ends at `leafId`, whole, or an error. Never a shortened one. */
  cut(leafId: string): BranchCut {
    const path: SessionEntry[] = [];
    for (let entry = this.entry(leafId); ; entry = this.entry(entry.parentId)) {
      path.push(entry);
      if (entry.parentId === null) break;
    }
    path.reverse();
    let name: string | null = null;
    const labels = new Map<string, string>();
    for (const entry of path) {
      if (!entry.recognized || (entry.type !== "label" && entry.type !== "session_info")) continue;
      const value = entry.read() as { name?: string | null; targetId: string; label?: string | null };
      if (entry.type === "session_info") name = value.name?.trim() || null;
      else if (value.label) labels.set(value.targetId, value.label);
      else labels.delete(value.targetId);
    }
    return Object.freeze({ snapshot: this, leafId, entries: Object.freeze(path), name, labels });
  }

  /** How the file changed since `earlier` was read from it. */
  changeSince(earlier: SessionRevision): RevisionChange {
    return compareRevision(earlier, this.#bytes, (length) => {
      // Many references share a revision, and hashing a large file each time is slow.
      const digest = length === this.revision.byteLength ? this.revision.digest : this.#prefixDigests.get(length) ?? blobDigest(this.#bytes.subarray(0, length));
      this.#prefixDigests.set(length, digest);
      return digest;
    });
  }

  /** A copy of raw bytes of the file. */
  rawBytes(range: { startByte: number; endByte: number }): Uint8Array {
    return this.#bytes.slice(range.startByte, range.endByte);
  }

  /** One entry whose history is whole, or an error. */
  entry(id: string): SessionEntry {
    const entry = this.#byId.get(id);
    if (entry) return entry;
    if (this.#blocked.has(id) || this.damaged) {
      // In a damaged file an unknown ID may be one of the lines nobody can read.
      throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "The session file is damaged, and this branch depends on the damaged part." });
    }
    if (this.incompleteTail) throw new StudioError("SOURCE_INCOMPLETE", { reason: "metadata" }, { retryable: true });
    throw new StudioError("NOT_FOUND_OR_DENIED", {});
  }
}

const isDamage = (rule: SessionIssue["rule"]) => !["entry.unknownType", "entry.unexpectedShape", "file.byteOrderMark"].includes(rule);

function issueOf(row: Row, rule: SessionIssue["rule"]): SessionIssue {
  return Object.freeze({ line: row.number, rule, severity: isDamage(rule) ? "damage" : "notice", ...(row.id === undefined ? {} : { entryId: row.id }) });
}

/** Decides for every line whether it is readable, and to which branch it belongs. Marks damage on `rows`. */
function link(bytes: Uint8Array, rows: Row[]) {
  const rowsById = new Map<string, Row[]>();
  for (const row of rows) {
    if (row.id === undefined) continue;
    const sameId = rowsById.get(row.id);
    if (sameId) sameId.push(row);
    else rowsById.set(row.id, [row]);
  }
  // Which of two lines Pi meant cannot be known, so neither is used.
  for (const sameId of rowsById.values()) if (sameId.length > 1) for (const row of sameId) row.damage = "entry.duplicateId";

  const byId = new Map<string, SessionEntry>();
  const blocked = new Map<string, SessionIssue>();
  const branches = new Map<string, SessionBranch>();
  /** Entries some line already continues, so that the next one starts a branch. */
  const continued = new Set<string>();
  let cycles: Set<Row> | undefined;
  for (const row of rows) {
    const { id, fields } = row;
    if (id === undefined) continue;
    const parentId = row.parentId ?? null;
    if (!row.damage && parentId === null && row.afterForeignHeader) row.damage = "entry.foreignRoot";
    if (!row.damage && parentId !== null && !byId.has(parentId) && !blocked.has(parentId)) {
      // Pi always writes a parent before its children.
      cycles ??= findCycles(rowsById);
      row.damage = cycles.has(row) ? "entry.parentCycle" : rowsById.has(parentId) ? "entry.parentAfterChild" : "entry.missingParent";
    }
    const startsBranch = parentId === null || continued.has(parentId);
    if (parentId !== null) continued.add(parentId);
    const issue = row.damage ? issueOf(row, row.damage) : parentId === null ? undefined : blocked.get(parentId);
    if (issue || !fields) {
      if (issue && !blocked.has(id)) blocked.set(id, issue);
      continue;
    }
    const parent = parentId === null ? undefined : byId.get(parentId);
    const branchKey = startsBranch || !parent ? id : parent.branchKey;
    if (branchKey === id) branches.set(id, { key: id, parent: parent ? { key: parent.branchKey, cutoffEntryId: parent.id } : null, tipEntryId: id });
    else (branches.get(branchKey) as SessionBranch).tipEntryId = id;
    byId.set(id, Object.freeze({
      ...fields,
      line: row.number,
      startByte: row.startByte,
      endByte: row.endByte,
      recognized: row.notice === undefined,
      branchKey,
      read: () => JSON.parse(lineText(bytes, row)) as Record<string, unknown>,
    }));
  }
  return { byId, blocked, branches: [...branches.values()].map((branch) => Object.freeze(branch)) };
}

/** The rows whose parent chain leads back to themselves. Each row is walked once, however long the chains are. */
function findCycles(rowsById: Map<string, Row[]>): Set<Row> {
  const cyclic = new Set<Row>();
  const walked = new Set<Row>();
  for (const [start] of rowsById.values()) {
    const path: Row[] = [];
    let at: Row | undefined = start;
    for (; at && !walked.has(at); at = typeof at.parentId === "string" ? rowsById.get(at.parentId)?.[0] : undefined) {
      walked.add(at);
      path.push(at);
    }
    const entrance = at ? path.indexOf(at) : -1;
    if (entrance !== -1) for (const row of path.slice(entrance)) cyclic.add(row);
  }
  return cyclic;
}

/**
 * Reads a session file's bytes. Refuses the whole file only when nothing in it
 * can be trusted: no readable header, another format version, or over the limit.
 */
export function importSession(input: Uint8Array, limits: Partial<SessionLimits> = {}): SessionSnapshot {
  const effective = { ...DEFAULT_SESSION_LIMITS, ...limits };
  if (input.byteLength > effective.maxFileBytes) throw invalid([{ pointer: "", rule: "input.tooLarge" }], "PiSession");
  // A copy: the caller's buffer may be reused, and every offset below refers to these bytes.
  const bytes = new Uint8Array(input);
  const hasByteOrderMark = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const lines = contentLines(bytes, hasByteOrderMark ? 3 : 0);

  const first = lines.next();
  if (first.done) throw invalid([{ pointer: "", rule: "input.empty" }], "PiSession");
  const head = readLine(bytes, first.value, effective);
  if ("problem" in head) {
    if (head.problem === "line.incomplete") throw new StudioError("SOURCE_INCOMPLETE", { reason: "metadata" }, { retryable: true });
    throw invalid([{ pointer: "", rule: head.problem, line: first.value.number }], "PiSession");
  }
  const header = readHeader(head.value);

  const rows: Row[] = [];
  let afterForeignHeader = false;
  for (const line of lines) {
    const row: Row = { ...line, afterForeignHeader };
    rows.push(row);
    const read = readLine(bytes, line, effective);
    if ("problem" in read) {
      row.damage = read.problem;
      continue;
    }
    if (read.value.type === "session") {
      afterForeignHeader = true;
      row.damage = "line.unexpectedHeader";
      continue;
    }
    const entry = readEntryFields(read.value);
    if ("problem" in entry) Object.assign(row, { damage: entry.problem, id: entry.id, parentId: entry.parentId });
    else Object.assign(row, { id: entry.fields.id, parentId: entry.fields.parentId, fields: entry.fields, notice: entry.notice });
  }
  return new SessionSnapshot(bytes, header, rows, hasByteOrderMark);
}
