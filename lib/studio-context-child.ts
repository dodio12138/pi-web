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
  addNote, assignSession, deleteNote, findSession, planContext, readEntryNodes, readNotes, readOutline, recordSession, reviseNote,
  type ContextPlan, type Directive, type InReason, type NodeShape, type Note, type NoteChange, type NoteKind, type NoteState, type OutReason, type Outline, type PlanItem,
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
type NoteId = StudioId<"note">;
/** Other notes that one names. The page may not see all that are named, for they can be on another branch, so it says what it changes. */
export interface Relinking { add: NoteId[]; remove: NoteId[] }
/** What a person changes of a note. Whatever is left out stays. */
export type NoteWords = Pick<NoteChange, "text" | "kind" | "state" | "followUp"> & { supersedes?: Relinking; contradicts?: Relinking };
/** Which view is asked for. */
export type ViewOf = { leaf: string | null; open?: string } & Trial;
/** After it is written: this view, with the note in it. */
interface Writing { note: NoteId; view?: ViewOf }
export type NoteRequest =
  /** `note`: made up by the page, so that the same request sent again writes nothing more. */
  | (Writing & { action: "addNote"; apply: boolean; on: Target; change: NoteWords })
  /** `expected`: the revision that the page showed. */
  | (Writing & { action: "reviseNote"; apply: boolean; expected: number; change: NoteWords })
  /** Without `apply` it says what would go. */
  | (Writing & { action: "deleteNote"; apply: boolean; expected: number });
export type ContextRequest = Chat & (
  /** `move`: also out of another project. `restart`: also when the file is not what was recorded. */
  | { action: "add"; apply: boolean; move?: boolean; restart?: boolean }
  /** `leaf`: the last entry that the chat shows. `open`: one that is looked at closely, so it comes along. */
  | ({ action: "view" } & ViewOf)
  /** `isPartly`: some of it is in and some is not, so only a plan knows about its parts. */
  | ({ action: "entry"; leaf: string; entry: string; isPartly: boolean } & Trial)
  | NoteRequest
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
  /** A note can stand on all of it. */
  isQuotable: boolean;
}
export type NoteSays = NoteState | "conflict";
/** A note as the list and the choice of another one show it. */
export interface ContextMark {
  id: NoteId;
  entry: string;
  /** What it stands on. Null for words that were picked by themselves. */
  target: Target | null;
  says: NoteSays;
  followUp: boolean;
  /** The first line of its text, or of what it stands on. */
  title: string;
}
export interface ContextView {
  state: "ready";
  /** Counts up to here. */
  leaf: string;
  status: ContextPlan["status"];
  budget: ContextPlan["budget"];
  rows: ContextRow[];
  /** All that can be seen from here, in the order of the chat. */
  notes: ContextMark[];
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
  id: NoteId;
  target: Target | null;
  revision: number;
  kind: NoteKind | null;
  says: NoteState;
  /** What the person said of it, whatever others say. */
  state: NoteState;
  followUp: boolean;
  /** Those that it names and that can be seen from here. */
  supersedes: NoteId[];
  contradicts: NoteId[];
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

/** `view` is null when the note was written and the rest failed. */
export type NoteAnswer = { revision: number; view?: ContextAnswer | null };
/** What goes for good with a note: its revisions, and that others name it. */
export type NoteFarewell = { revisions: number; referredBy: number } | { view?: ContextAnswer | null };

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

/** A note on the whole entry has no `node`, as when it was put there. */
const targetOf = ({ entryId, nodeId }: Note, whole: string | undefined): Target | null => (nodeId === null ? null : nodeId === whole ? { entry: entryId } : { entry: entryId, node: nodeId });
const MAX_TITLE = 120;
const titleOf = ({ now, quote }: Note) => [...((now.text.trim() || quote || "").trimStart().split(/[\r\n]/, 1)[0])].slice(0, MAX_TITLE).join("");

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
  const found = byEntry(plan);
  const rows = entries.map(({ entryId: id, role, author, isFixed, title, tools, isQuotable }): ContextRow => {
    const { included = [], omitted = [] } = found.get(id) ?? {};
    const items = [...included, ...omitted];
    const reasons = new Set(items.map(({ reason }) => reason));
    return {
      id, isQuotable, who: isFixed ? "system" : role === "summary" ? "summary" : role === "other" ? "other" : author ?? "other",
      ...(title === null ? {} : { title }), ...(tools.length > 0 ? { tools } : {}),
      ...(items.length === 0 ? {} : { sign: signOf(included.length, omitted.length), pi: items[0].host, upTo: items.reduce((sum, { tokens }) => sum + tokens.upTo, 0) }),
      ...(reasons.size === 1 ? { why: items[0].reason } : {}),
    };
  });
  const owners = new Map([...entries.map(({ nodeId, entryId }) => [nodeId, entryId] as const), ...[...trial.lock, ...trial.exclude].flatMap(({ node, entry }) => (node ? [[node, entry] as const] : []))]);
  const wholes = new Map(entries.map(({ entryId, nodeId }) => [entryId, nodeId]));
  return {
    state: "ready", leaf: cutoffEntryId, status: plan.status, budget: plan.budget, rows, damaged: damage.length,
    notes: written.map((note) => ({ id: note.noteId, entry: note.entryId, target: targetOf(note, wholes.get(note.entryId)), says: saysOf(note), followUp: note.now.followUp, title: titleOf(note) })),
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
      id: note.noteId, target: targetOf(note, whole?.node.nodeId), revision: note.now.revision, kind: note.now.kind, says: note.state, state: note.now.state, followUp: note.now.followUp,
      supersedes: note.now.supersedes, contradicts: note.now.contradicts, text: note.now.text, quote: note.quote, conflictsWith: textsOf(note.conflictsWith), supersededBy: textsOf(note.supersededBy),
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

const relinked = (now: readonly NoteId[], { add, remove }: Relinking = { add: [], remove: [] }): NoteId[] => [...new Set([...now.filter((id) => !remove.includes(id)), ...add])];

/**
 * Writes for the person who pressed the button, and says so (`by`). The note has
 * to be one of this chat and this project, also when it is to be deleted, which
 * otherwise only asks for the Studio's owner.
 */
async function writeNote(request: Chat & NoteRequest): Promise<NoteAnswer | NoteFarewell> {
  const { studioRoot, projectId, hostSessionId, path, note: noteId, apply } = request;
  const sessionId = await findSession({ studioRoot, projectId, host, hostSessionId });
  if (sessionId === null) throw hidden();
  const at = { studioRoot, projectId, sessionId, host };
  const known = request.action === "addNote" ? undefined : (await readNotes(at)).find((note) => note.noteId === noteId);
  let answer: NoteAnswer | NoteFarewell;
  if (request.action === "addNote") {
    const { on, change: { supersedes, contradicts, ...change } } = request;
    const nodes = await readEntryNodes({ ...at, entryId: on.entry });
    const nodeId = (on.node === undefined ? nodes[0] : nodes.find(({ node }) => node.nodeId === on.node))?.node.nodeId;
    if (nodeId === undefined) throw hidden();
    const { revision } = await addNote({ ...at, by: "human", noteId, on: { nodeId }, change: { ...change, supersedes: relinked([], supersedes), contradicts: relinked([], contradicts) }, apply });
    answer = { revision };
  } else if (request.action === "reviseNote") {
    const { expected, change: { supersedes, contradicts, ...change } } = request;
    if (!known) throw hidden();
    const links = { ...(supersedes && { supersedes: relinked(known.now.supersedes, supersedes) }), ...(contradicts && { contradicts: relinked(known.now.contradicts, contradicts) }) };
    const { revision } = await reviseNote({ studioRoot, projectId, by: "human", noteId, expected, change: { ...change, ...links }, apply });
    answer = { revision };
  } else {
    const deletion = { studioRoot, by: "human" as const, noteId };
    if (!known) {
      // Asked again after it was deleted: whatever of it is still in the files goes. The answer does not tell this from a note of somebody else.
      if (apply && (await deleteNote(deletion)).note === null) await deleteNote({ ...deletion, apply });
      throw hidden();
    }
    const { note } = await deleteNote({ ...deletion, expected: request.expected, apply });
    answer = apply || note === null ? {} : { revisions: note.revisions, referredBy: note.referredBy };
  }
  if (!apply || request.view === undefined) return answer;
  // It is written, whatever becomes of the rest.
  return { ...answer, view: await view({ studioRoot, projectId, hostSessionId, path, action: "view", ...request.view }).catch((error: unknown) => { logOf(error); return null; }) };
}

/** For the server's log only. An error that was not foreseen may repeat the words of a note, so of that only its name and place are kept. */
function logOf(error: unknown): void {
  if (!(error instanceof Error)) return console.error("Unknown error");
  const { stack = "", message } = error;
  const frames = stack.slice(stack.indexOf(message) + message.length).split("\n").filter((text) => /^\s+at /.test(text));
  console.error([error instanceof StudioError ? `${error.code}: ${message}` : error.name, ...frames].join("\n"));
  if (error.cause !== undefined) logOf(error.cause);
}

function work(request: ContextRequest): Promise<object> {
  switch (request.action) {
    case "add": return add(request);
    case "view": return view(request);
    case "entry": return entry(request);
    default: return writeNote(request);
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
    if (known.code === "UNKNOWN" || known.code === "INTEGRITY_FAILED") logOf(error);
    finish(known.toPublic(), 3);
  }
}
void main();
