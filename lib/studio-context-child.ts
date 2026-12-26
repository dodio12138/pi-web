// Studio's work on a chat's context, in a process of its own (fork only,
// UI-ADR-0043). lib/studio-context.ts starts it for one request: JSON comes in
// on stdin, the answer goes out on stdout. Exit code 0: it is the answer.
// 3: it is Studio's public error. Anything else: it broke, and stderr says why.
//
// It runs as it stands while developing, by Node's own type stripping, and as
// .next/server/studio-context.js in a build. So it imports relative files with
// their extension, and nothing of Next.js or Pi Web.

import { stat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
// @ts-expect-error TS5097: Node needs the extension.
import { StudioError, toStudioError, type StudioId } from "../packages/studio-core/src/index.ts";
import {
  assignSession, findSession, planContext, readEntryNodes, readNotes, readOutline, recordSession,
  type ContextPlan, type Directive, type InReason, type NodeShape, type Note, type NoteKind, type NoteState, type OutReason, type Outline, type PlanItem,
// @ts-expect-error TS5097: Node needs the extension.
} from "../packages/studio-core/src/context/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { piSessions } from "../packages/studio-adapter-pi/src/sessions.ts";

/** A whole entry, or with `node` one of its parts. */
export interface Target { entry: string; node?: string }
/** What a person tries out. It is an input of the plan, and stored nowhere. */
export interface Trial {
  /** Tokens that the model takes, or null when nobody knows. */
  window: number | null;
  lock: Target[];
  exclude: Target[];
}
interface Chat {
  studioRoot: string;
  projectId: StudioId<"project">;
  hostSessionId: string;
  /** The session file, or null when it is not there. */
  path: string | null;
}
export type ContextRequest = Chat & (
  /** `move`: also out of another project. `restart`: also when the file is not what was recorded. */
  | { action: "add"; apply: boolean; move?: boolean; restart?: boolean }
  /** `leaf`: the last entry that the chat shows. `open`: one that is looked at closely, so it comes along. */
  | ({ action: "view"; leaf: string | null; open?: string } & Trial)
  /** `isPartly`: some of it is in and some is not, so only a plan knows about its parts. */
  | ({ action: "entry"; leaf: string; entry: string; isPartly: boolean } & Trial)
);

export type Sign = "in" | "part" | "out";
export type Reason = InReason | OutReason;
export interface ContextRow {
  id: string;
  who: "human" | "agent" | "tool" | "summary" | "system" | "other";
  title?: string;
  tools?: string[];
  /** Left out when nothing could be planned. */
  sign?: Sign;
  /** Left out when its parts have different ones. */
  why?: Reason;
  pi?: PlanItem["host"];
  /** The upper end, in tokens. */
  upTo?: number;
  /** What its notes say, for each one. */
  notes?: NoteSays[];
}
export type NoteSays = NoteState | "conflict";
export interface ContextView {
  state: "ready";
  /** Counts up to here. */
  leaf: string;
  status: ContextPlan["status"];
  budget: ContextPlan["budget"];
  rows: ContextRow[];
  /** What has to be in and cannot. `by`: the excluded entry that stands in the way. */
  conflicts: { entry: string; why: OutReason; by: string | null }[];
  /** Lines of the file that cannot be used. */
  damaged: number;
  open?: ContextEntry;
}
/** `moved`: the file is at another place than the record says. `changed`: it is not what was recorded. */
export type ContextAnswer = ContextView | { state: "absent" | "moved" | "changed" | "missing" | "empty" };

export interface ContextPart {
  id: string;
  depth: number;
  shape: NodeShape;
  title: string | null;
  /** Can be locked or excluded by itself. */
  isText: boolean;
  sign?: Sign;
  why?: Reason;
}
export interface ContextNote {
  id: string;
  kind: NoteKind | null;
  says: NoteState;
  text: string;
  quote: string | null;
  /** The texts of the others. */
  conflictsWith: string[];
  supersededBy: string[];
}
export interface ContextEntry {
  id: string;
  parts: ContextPart[];
  /** Parts beyond those that are listed. */
  more: number;
  notes: ContextNote[];
}

const MAX_PARTS = 1000;
const hidden = () => new StudioError("NOT_FOUND_OR_DENIED", {});
const refusal = (rule: string, message: string) => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule }] }, { message });

/** Several functions read the same file for one request. It is read again when it has changed since. */
const opened = new Map<string, { key: string; file: ReturnType<typeof piSessions.open> }>();
const host: typeof piSessions = {
  ...piSessions,
  async open(path) {
    const key = await stat(path, { bigint: true }).then(({ dev, ino, size, mtimeNs, ctimeNs }) => [dev, ino, size, mtimeNs, ctimeNs].join(), () => null);
    const known = opened.get(path);
    if (key !== null && known?.key === key) return known.file;
    const file = piSessions.open(path);
    if (key !== null) opened.set(path, { key, file });
    return file;
  },
};

async function add({ studioRoot, projectId, hostSessionId, path, apply, move = false, restart = false }: Extract<ContextRequest, { action: "add" }>) {
  if (path === null) throw hidden();
  const options = { studioRoot, host, path, projectId, restart };
  const { status, closes } = await assignSession(options);
  const isOwn = await findSession({ studioRoot, projectId, host, hostSessionId }) !== null;
  // It is not said which project that is.
  if (!isOwn && !move && (status === "conflict" || closes !== null)) throw refusal("session.inAnother", "This chat is in another project.");
  if (status === "conflict") throw refusal("session.changed", "The file of this chat is not what was recorded of it.");
  const { isWritten } = await assignSession({ ...options, apply });
  return { status, isWritten };
}

/** What was picked, as the compiler wants it. What the chat does not show just now is left out: it may be on another branch. */
function directivesOf({ entries }: Outline, { lock, exclude }: Trial): Directive[] {
  const nodes = new Map(entries.map(({ entryId, nodeId }) => [entryId, nodeId]));
  const named = (targets: readonly Target[], mode: "lock" | "exclude"): Directive[] =>
    targets.flatMap(({ entry, node }) => (nodes.has(entry) ? [{ id: node ?? nodes.get(entry)!, mode }] : []));
  return [...named(lock, "lock"), ...named(exclude, "exclude")];
}

const signOf = (included: number, omitted: number): Sign => (omitted === 0 ? "in" : included === 0 ? "out" : "part");
type Found = { included: PlanItem[]; omitted: PlanItem[] };
/** What the plan says of each entry. The notes are apart: they are no part of what was said. */
function byEntry({ included, omitted }: ContextPlan): Map<string, Found> {
  const found = new Map<string, Found>();
  for (const [name, items] of [["included", included], ["omitted", omitted]] as const) {
    for (const item of items) {
      if (item.nodeId === null) continue;
      if (!found.has(item.entryId)) found.set(item.entryId, { included: [], omitted: [] });
      found.get(item.entryId)![name].push(item);
    }
  }
  return found;
}

const saysOf = ({ state, conflictsWith }: Note): NoteSays => (conflictsWith.length > 0 ? "conflict" : state);

async function view({ studioRoot, projectId, hostSessionId, path, leaf, open, ...trial }: Extract<ContextRequest, { action: "view" }>): Promise<ContextAnswer> {
  const sessionId = await findSession({ studioRoot, projectId, host, hostSessionId });
  if (path === null) {
    if (sessionId === null) throw hidden();
    return { state: "missing" };
  }
  if (sessionId === null) return { state: "absent" };
  const { status: place } = await assignSession({ studioRoot, host, path, projectId });
  if (place === "moved") return { state: "moved" };
  if (place === "conflict") return { state: "changed" };
  if (leaf === null) return { state: "empty" };
  const { status, damage } = await recordSession({ studioRoot, host, sessionId, apply: true });
  if (status === "stale") return { state: "changed" };

  const at = { studioRoot, projectId, sessionId, host };
  const outline = await readOutline({ ...at, entryId: leaf });
  if (outline.entries.length === 0) return { state: "empty" };
  const { branchId, cutoffEntryId, entries } = outline;
  const directives = directivesOf(outline, trial);
  const plan = await planContext({ ...at, branchId, cutoffEntryId, directives, budget: { window: trial.window } });
  const written = await readNotes({ ...at, branchId, cutoffEntryId });
  const notes = new Map<string, NoteSays[]>();
  for (const note of written) notes.set(note.entryId, [...(notes.get(note.entryId) ?? []), saysOf(note)]);
  const found = byEntry(plan);
  const rows = entries.map(({ entryId: id, role, author, isFixed, title, tools }): ContextRow => {
    const { included = [], omitted = [] } = found.get(id) ?? {};
    const items = [...included, ...omitted];
    const reasons = new Set(items.map(({ reason }) => reason));
    return {
      id, who: isFixed ? "system" : role === "summary" ? "summary" : role === "other" ? "other" : author ?? "other",
      ...(title === null ? {} : { title }), ...(tools.length > 0 ? { tools } : {}),
      ...(items.length === 0 ? {} : { sign: signOf(included.length, omitted.length), pi: items[0].host, upTo: items.reduce((sum, { tokens }) => sum + tokens.upTo, 0) }),
      ...(reasons.size === 1 ? { why: items[0].reason } : {}), ...(notes.has(id) ? { notes: notes.get(id) } : {}),
    };
  });
  const owners = new Map([...entries.map(({ nodeId, entryId }) => [nodeId, entryId] as const), ...[...trial.lock, ...trial.exclude].flatMap(({ node, entry }) => (node ? [[node, entry] as const] : []))]);
  return {
    state: "ready", leaf: cutoffEntryId, status: plan.status, budget: plan.budget, rows, damaged: damage.length,
    conflicts: plan.conflicts.map(({ id, reason, excluded }) => ({ entry: owners.get(id)!, why: reason, by: excluded === null ? null : owners.get(excluded) ?? null })),
    ...(entries.some(({ entryId }) => entryId === open) ? { open: entryOf(open!, await readEntryNodes({ ...at, entryId: open! }), found.get(open!), written) } : {}),
  };
}

/** A heading says what its section says, and a line across the page says nothing. */
const UNSAID = new Set<NodeShape>(["heading", "rule"]);

/** An entry's parts and the notes on it. `items`: what a plan says of it, if one was made. */
function entryOf(id: string, nodes: Awaited<ReturnType<typeof readEntryNodes>>, items: Found | undefined, notes: readonly Note[]): ContextEntry {
  const [whole, ...inside] = nodes.filter(({ node }) => !UNSAID.has(node.shape));
  const signs = new Map<string | null, { sign: Sign; why: Reason }>([
    ...(items?.included ?? []).map(({ nodeId, reason }) => [nodeId, { sign: "in" as const, why: reason as Reason }] as const),
    ...(items?.omitted ?? []).map(({ nodeId, reason }) => [nodeId, { sign: "out" as const, why: reason as Reason }] as const),
  ]);
  // What is said of a part holds for all that it contains. Where nothing is said, some of that is in and some is not.
  const above = [signs.get(whole?.node.nodeId ?? null)];
  const parts = inside.map(({ node: { nodeId, shape, title, span }, depth }): ContextPart => {
    const own = signs.get(nodeId) ?? above[depth - 1];
    above.length = depth;
    above[depth] = own;
    return { id: nodeId, depth: depth - 1, shape, title, isText: span !== null && whole.node.shape === "message", ...(own ?? (items ? { sign: "part" } : {})) };
  });
  const texts = new Map(notes.map(({ noteId, now, quote }) => [noteId, now.text || quote || ""]));
  const textsOf = (ids: readonly StudioId<"note">[]) => ids.map((one) => texts.get(one) ?? "");
  return {
    id, parts: parts.slice(0, MAX_PARTS), more: Math.max(0, parts.length - MAX_PARTS),
    notes: notes.filter((note) => note.entryId === id).map((note): ContextNote => ({
      id: note.noteId, kind: note.now.kind, says: note.state, text: note.now.text, quote: note.quote, conflictsWith: textsOf(note.conflictsWith), supersededBy: textsOf(note.supersededBy),
    })),
  };
}

async function entry({ studioRoot, projectId, hostSessionId, leaf, entry: id, isPartly, ...trial }: Extract<ContextRequest, { action: "entry" }>): Promise<ContextEntry> {
  const sessionId = await findSession({ studioRoot, projectId, host, hostSessionId });
  if (sessionId === null) throw hidden();
  const at = { studioRoot, projectId, sessionId, host };
  const outline = await readOutline({ ...at, entryId: leaf });
  const { branchId, cutoffEntryId, entries } = outline;
  if (!entries.some(({ entryId }) => entryId === id)) throw hidden();
  const plan = isPartly ? await planContext({ ...at, branchId, cutoffEntryId, directives: directivesOf(outline, trial), budget: { window: trial.window } }) : null;
  return entryOf(id, await readEntryNodes({ ...at, entryId: id }), plan ? byEntry(plan).get(id) : undefined, await readNotes({ ...at, branchId, cutoffEntryId }));
}

function work(request: ContextRequest): Promise<object> {
  switch (request.action) {
    case "add": return add(request);
    case "view": return view(request);
    case "entry": return entry(request);
  }
}

function finish(answer: object, code: number) {
  process.stdout.on("error", () => process.exit(1));
  process.stdout.write(JSON.stringify(answer), () => process.exit(code));
}

async function main() {
  // Planning is one long computation, in which nothing here would notice that the server is gone. Windows ends the child by itself.
  new Worker("const { ppid } = process; setInterval(() => { if (process.ppid !== ppid) process.kill(process.pid, 'SIGKILL'); }, 500);", { eval: true }).unref();
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  try {
    finish(await work(JSON.parse(Buffer.concat(chunks).toString("utf8")) as ContextRequest), 0);
  } catch (error) {
    const known = toStudioError(error);
    // Not foreseen, so its text may hold anything: for the server's log only.
    if (known.code === "UNKNOWN" || known.code === "INTEGRITY_FAILED") console.error(error);
    finish(known.toPublic(), 3);
  }
}
void main();
