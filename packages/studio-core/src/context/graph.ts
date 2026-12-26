// What a session's own entries say about its structure (M3-ADR-0040): nodes for
// messages and the parts of their text, and how they hang together. By fixed
// rules, without a model and without guessing: who wrote something is known,
// and whether it is true, wanted or decided is not. Only a person's note says
// that (notes.ts).
//
// Nothing of it is stored. The same history gives the same graph, and an ID says
// where the node stands, so it stays the same while the session grows.

import type { ReadHandle } from "#context/database.ts";
import { HISTORY, openProving } from "#context/events.ts";
import { splitMarkdown, type BlockShape, type TextBlock } from "#context/markdown.ts";
import { hidden, readFor, type SessionRequest } from "#context/sessions.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { EntryContent, EntryPart, SessionHost } from "#protocol/session.ts";
import { spansOf, textBlockBytes, type SourceSpan } from "#protocol/spans.ts";

/** Part of every node ID. Other rules give other nodes, so they need another number. */
export const GRAPH_RULES = 1;

/**
 * What the node is in the file. `text` is a whole text that is not split:
 * a tool's output, or what an extension put in.
 */
export type NodeShape = "message" | "toolResult" | "summary" | "unknown" | "toolCall" | "thinking" | "image" | "other" | "text" | BlockShape;

export interface GraphNode {
  nodeId: string;
  /** The branch that the entry stands on: the one asked for, or one before it. */
  branchId: StudioId<"branch">;
  entryId: string;
  shape: NodeShape;
  /**
   * Only what is certain. `proposal`: put forward by the assistant, and nobody has agreed to it.
   * Null: the file does not say, as for everything the person wrote.
   */
  kind: "proposal" | "toolEvidence" | "summary" | null;
  /** `proposed` for what a model wrote. Never more: confirming is up to the person. */
  state: "proposed" | null;
  author: EntryContent["author"];
  /** The exact text. Null for what has none, or none that can be quoted. */
  span: SourceSpan | null;
  /** The first line, shortened, or the name of a tool. */
  title: string | null;
  /** The node ID of a tool call, on the call and all of its results: they stay together or go together. */
  group: string | null;
  /** Of a tool call, as far as this branch shows. */
  outcome?: "unfinished" | "completed" | "failed";
}

/**
 * `contains`: a message its parts, a heading what stands under it, an item what is nested in it.
 * `follows`: an entry the one before it. Where the two are on different branches, the later one left there.
 * `answers`: a tool result its call. `derivedFrom`: a summary what it took the place of.
 */
export interface GraphEdge {
  type: "contains" | "follows" | "answers" | "derivedFrom";
  from: string;
  to: string;
  /** `explicit`: the file names the other end. `deterministic`: a fixed rule finds it. */
  origin: "explicit" | "deterministic";
}

export interface SessionGraph {
  sessionId: StudioId<"session">;
  branchId: StudioId<"branch">;
  /** In the order of the file, and each node before what it contains. */
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export interface GraphEntry {
  entryId: string;
  branchId: StudioId<"branch">;
  content: EntryContent;
}

const TITLE_LENGTH = 80;
/** The beginning of a text's first line that is not empty. */
export function titleOf(text: string, start = 0, end = text.length): string {
  // More than fits, but not all of a long text.
  const [line] = text.slice(start, Math.min(end, start + 4 * TITLE_LENGTH)).trimStart().split(/[\r\n]/, 1);
  if (line.length <= TITLE_LENGTH) return line.trimEnd();
  const characters = [...line.trimEnd()];
  return characters.length > TITLE_LENGTH ? `${characters.slice(0, TITLE_LENGTH).join("")}…` : characters.join("");
}

/** Turns UTF-16 offsets into byte offsets, in one pass over the text. `offsets` are those that will be asked for, in any order. */
function bytesAt(text: string, bytes: Uint8Array, offsets: Iterable<number>): (offset: number) => number {
  if (bytes.length === text.length) return (offset) => offset;
  const known = new Map<number, number>();
  let [last, byte] = [0, 0];
  for (const offset of Float64Array.from(new Set(offsets)).sort()) {
    for (; last < offset; last += 1) {
      const unit = text.charCodeAt(last);
      // Half of a character with four bytes counts two. There is no half without the other here.
      byte += unit < 0x80 ? 1 : unit < 0x800 || (unit >= 0xd800 && unit <= 0xdfff) ? 2 : 3;
    }
    known.set(offset, byte);
  }
  return (offset) => known.get(offset)!;
}

function* offsetsOf(blocks: readonly TextBlock[]): Generator<number> {
  for (const { start, end, parts } of blocks) {
    yield start;
    yield end;
    yield* offsetsOf(parts);
  }
}

type TextPart = Extract<EntryPart, { kind: "text" }>;

/** Exact spans of one text block by UTF-16 offsets, or null when it has characters that no span can name (M0-ADR-0008). `offsets` are those that will be asked for. */
export function quoter(sessionId: StudioId<"session">, entryId: string, { blockIndex, text }: TextPart, offsets: Iterable<number>): ((start: number, end: number) => SourceSpan) | null {
  if (!text.isWellFormed()) return null;
  const bytes = textBlockBytes(text);
  const spanOf = spansOf(bytes, { kind: "sessionText", sessionId, entryId, blockIndex });
  const byteAt = bytesAt(text, bytes, offsets);
  return (start, end) => spanOf(byteAt(start), byteAt(end));
}

/** A node with what it contains, before the history around it is known. */
export interface NodeTree {
  node: GraphNode;
  /** The text it stands in, and where, by UTF-16 offsets. Null for an entry and for what is no text. */
  place: { blockIndex: number; start: number; end: number } | null;
  /** Of a tool call: the host's ID. */
  callId?: string;
  parts: NodeTree[];
}

/** The entry's own ID may hold a colon. The three fields after it cannot, so no two places give one ID. */
export const nodeIdOf = (sessionId: StudioId<"session">, entryId: string, shape: NodeShape, blockIndex: number | "-" = "-", range = "-") => `node${GRAPH_RULES}:${sessionId}:${entryId}:${blockIndex}:${range}:${shape}`;
const NODE_ID = /^node\d+:(ses_[0-9a-f-]{36}):([!-~]{1,128}):(?:\d+|-):(?:\d+-\d+|-):[A-Za-z]+$/;
/** Where a node ID says that its node stands. Whether there is one is another matter. */
export function placeOfNodeId(nodeId: string): { sessionId: string; entryId: string } | null {
  const [, sessionId, entryId] = NODE_ID.exec(nodeId) ?? [];
  return entryId === undefined ? null : { sessionId, entryId };
}
export const findNode = (tree: NodeTree, nodeId: string): NodeTree | undefined => (tree.node.nodeId === nodeId ? tree : tree.parts.map((part) => findNode(part, nodeId)).find((found) => found !== undefined));

/** The nodes of one entry, or null for one that only records a setting. */
export function entryTree(sessionId: StudioId<"session">, { entryId, branchId, content }: GraphEntry): NodeTree | null {
  const { role, author, parts, result } = content;
  if (role === null) return null;
  const nodeOf = (shape: NodeShape, blockIndex: number | "-", range: string, more: Partial<GraphNode> = {}): GraphNode => ({
    nodeId: nodeIdOf(sessionId, entryId, shape, blockIndex, range),
    branchId, entryId, shape, kind: null, state: null, author, span: null, title: null, group: null, ...more,
  });
  if (role === "summary") return { node: nodeOf("summary", "-", "-", { kind: "summary", state: "proposed" }), place: null, parts: [] };
  if (role === "other") return { node: nodeOf("unknown", "-", "-"), place: null, parts: [] };

  const evidence: Partial<GraphNode> = role === "toolResult" ? { kind: "toolEvidence" } : {};
  const said: Partial<GraphNode> = author === "agent" ? { kind: "proposal", state: "proposed" } : evidence;
  const texts: Partial<GraphNode>[] = [];
  const children = parts.flatMap((part): NodeTree[] => {
    const { blockIndex } = part;
    if (part.kind === "toolCall") return [{ node: nodeOf("toolCall", blockIndex, "-", { title: titleOf(part.name), outcome: "unfinished" }), place: null, callId: part.callId, parts: [] }];
    if (part.kind !== "text") return [{ node: nodeOf(part.kind, blockIndex, "-"), place: null, parts: [] }];
    const { text } = part;
    if (text === "") return [];
    // What a tool gave out, or an extension put in, is not laid out as what somebody says.
    const blocks = role === "message" && author !== null ? splitMarkdown(text) : null;
    const spanOf = quoter(sessionId, entryId, part, [0, text.length, ...offsetsOf(blocks ?? [])]);
    const whole = { span: spanOf?.(0, text.length) ?? null, title: titleOf(text) };
    texts.push(whole);
    if (!blocks || !spanOf) return [{ node: nodeOf("text", blockIndex, "-", { ...said, ...whole }), place: { blockIndex, start: 0, end: text.length }, parts: [] }];
    const treeOf = ({ shape, start, end, parts: inner }: TextBlock): NodeTree => {
      const span = spanOf(start, end);
      const isClaim = !["section", "heading", "rule"].includes(shape);
      return { node: nodeOf(shape, blockIndex, `${span.startByte}-${span.endByte}`, { ...(isClaim ? said : {}), span, title: titleOf(text, start, end) }), place: { blockIndex, start, end }, parts: inner.map(treeOf) };
    };
    return blocks.map(treeOf);
  });
  // With a single text the whole entry can be quoted, too.
  return { node: nodeOf(role, "-", "-", { ...evidence, ...(texts.length === 1 ? texts[0] : {}), ...(result ? { title: titleOf(result.name) } : {}) }), place: null, parts: children };
}

/** The graph of one history, from its first entry to its last. */
export function graphOf(sessionId: StudioId<"session">, branchId: StudioId<"branch">, history: readonly GraphEntry[]): SessionGraph {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const connect = (type: GraphEdge["type"], from: string, to: string, origin: GraphEdge["origin"]) => edges.push({ type, from, to, origin });
  /** The newest call with this ID: a host may use one again. */
  const calls = new Map<string, GraphNode>();
  /** Where each entry of the history stands. */
  const places = new Map(history.map(({ entryId }, index) => [entryId, index]));
  /** The nodes of the entries before, and which of them no summary has replaced yet. */
  const shown: { nodeId: string; index: number }[] = [];
  let replaced = 0;
  let lastSummary: string | null = null;
  let previous: string | null = null;

  history.forEach((entry, index) => {
    const tree = entryTree(sessionId, entry);
    if (!tree) return;
    const { result, firstKeptEntryId } = entry.content;
    const call = result && calls.get(result.callId);
    const add = ({ node, callId, parts }: NodeTree) => {
      if (call) node.group = call.nodeId;
      if (callId !== undefined) {
        node.group = node.nodeId;
        calls.set(callId, node);
      }
      nodes.push(node);
      for (const part of parts) {
        connect("contains", node.nodeId, part.node.nodeId, "deterministic");
        add(part);
      }
    };
    add(tree);
    const { nodeId } = tree.node;
    if (previous !== null) connect("follows", nodeId, previous, "explicit");
    if (call) {
      call.outcome = result.isError ? "failed" : "completed";
      connect("answers", nodeId, call.nodeId, "explicit");
    }
    if (firstKeptEntryId !== undefined) {
      // As Pi does: only the newest summary counts, and an entry that is not there keeps nothing.
      const kept = Math.min(places.get(firstKeptEntryId) ?? index, index);
      if (lastSummary !== null) connect("derivedFrom", nodeId, lastSummary, "deterministic");
      for (; replaced < shown.length && shown[replaced].index < kept; replaced += 1) connect("derivedFrom", nodeId, shown[replaced].nodeId, "deterministic");
      lastSummary = nodeId;
    } else shown.push({ nodeId, index });
    previous = nodeId;
  });
  return { sessionId, branchId, nodes, edges };
}

export interface GraphOptions extends SessionRequest {
  host: SessionHost;
  /** Whose history: what this branch sees, and nothing of any other. */
  branchId: StudioId<"branch">;
}

/** The graph of one branch, read from the session file and checked. */
export async function readGraph({ host, branchId, ...request }: GraphOptions): Promise<SessionGraph> {
  const { sessionId } = request;
  const { row, events } = await readFor(request, (handle, found) => {
    const rows = handle.all<{ host_event_id: string; branch_id: StudioId<"branch"> }>(HISTORY, sessionId, branchId, sessionId);
    if (rows.length === 0) throw hidden();
    return { row: found, events: rows };
  });
  const file = await openProving(host, row);
  const graph = graphOf(sessionId, branchId, events.map((event) => ({ entryId: event.host_event_id, branchId: event.branch_id, content: file.contentOf(event.host_event_id) })));
  // Asked again now that it is read: the session may have been taken out meanwhile.
  await readFor(request, () => null);
  return graph;
}

export interface OutlineEntry {
  entryId: string;
  /** The node that speaks for all of it. */
  nodeId: string;
  role: NonNullable<EntryContent["role"]>;
  author: EntryContent["author"];
  /** The host's own instructions, which are no part of the conversation. */
  isFixed: boolean;
  /** The first line of its text, shortened. */
  title: string | null;
  /** The tools that it calls, or the one whose result it is. */
  tools: string[];
  /** The whole entry can be quoted, so a note can stand on it. */
  isQuotable: boolean;
}

export interface Outline {
  /** The branch that `entryId` stands on. */
  branchId: StudioId<"branch">;
  /** The last entry that belongs to it: after the one asked for come those that only record a setting. */
  cutoffEntryId: string;
  entries: OutlineEntry[];
}

export interface EntryOptions extends SessionRequest {
  host: SessionHost;
  entryId: string;
}

/** The branch that a recorded entry stands on. */
function branchOfEntry(handle: ReadHandle, sessionId: string, entryId: string): StudioId<"branch"> {
  const event = handle.get<{ branch_id: StudioId<"branch"> }>("SELECT branch_id FROM source_events WHERE session_id = ? AND host_event_id = ? AND seq > 0", sessionId, entryId);
  if (!event) throw hidden();
  return event.branch_id;
}

/** What led to one entry, a line for each: no text is split, so it is quick also where the graph is not. */
export async function readOutline({ host, entryId, ...request }: EntryOptions): Promise<Outline> {
  const { row, branchId, events, at } = await readFor(request, (handle, found) => {
    const id = branchOfEntry(handle, request.sessionId, entryId);
    const rows = handle.all<{ host_event_id: string }>(HISTORY, request.sessionId, id, request.sessionId);
    return { row: found, branchId: id, events: rows, at: rows.findIndex((one) => one.host_event_id === entryId) };
  });
  const file = await openProving(host, row);
  const { sessionId } = request;
  const entries: OutlineEntry[] = [];
  let cutoffEntryId = entryId;
  for (const [index, { host_event_id: id }] of events.entries()) {
    const { role, author, parts, result, fixed } = file.contentOf(id);
    if (index > at && role !== null) break;
    cutoffEntryId = id;
    if (role === null) continue;
    const text = parts.find((part) => part.kind === "text" && part.text.trim() !== "");
    const texts = parts.filter((part) => part.kind === "text" && part.text !== "");
    entries.push({
      entryId: id, nodeId: nodeIdOf(sessionId, id, role === "other" ? "unknown" : role), role, author, isFixed: fixed !== undefined && role !== "summary", title: text?.kind === "text" ? titleOf(text.text) : null,
      tools: result ? [titleOf(result.name)] : parts.flatMap((part) => (part.kind === "toolCall" ? [titleOf(part.name)] : [])),
      // As in `entryTree()`.
      isQuotable: (role === "message" || role === "toolResult") && texts.length === 1 && (texts[0] as TextPart).text.isWellFormed(),
    });
  }
  await readFor(request, () => null);
  return { branchId, cutoffEntryId, entries };
}

/** The nodes of one entry as the graph has them, each before what it contains, and how deep it stands. */
export async function readEntryNodes({ host, entryId, ...request }: EntryOptions): Promise<{ node: GraphNode; depth: number }[]> {
  const { row, branchId } = await readFor(request, (handle, found) => ({ row: found, branchId: branchOfEntry(handle, request.sessionId, entryId) }));
  const tree = entryTree(request.sessionId, { entryId, branchId, content: (await openProving(host, row)).contentOf(entryId) });
  await readFor(request, () => null);
  const listed: { node: GraphNode; depth: number }[] = [];
  const list = ({ node, parts }: NodeTree, depth: number) => {
    listed.push({ node, depth });
    for (const part of parts) list(part, depth + 1);
  };
  if (tree) list(tree, 0);
  return listed;
}
