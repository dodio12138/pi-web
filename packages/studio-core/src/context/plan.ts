// What Studio would put into the next request, what it would leave out, and why
// (M3-ADR-0042). A plan only: nothing is sent, applied or stored, no model is
// asked, and the same input gives the same plan, byte for byte.
//
// First what has to be in: the newest message of the person, what they locked,
// and what these depend on. Then the rest in one order, as long as there is
// room. `verifyPlan` checks the result by itself. Titles are for people; no
// other text is in a plan.

import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { ATTEMPTS } from "#context/database.ts";
import { HISTORY, openProving } from "#context/events.ts";
import { GRAPH_RULES, entryTree, findNode, nodeIdOf, placeOfNodeId, titleOf, type GraphEntry, type NodeTree } from "#context/graph.ts";
import { notesOf, type NoteKind, type NoteState, type StoredNote } from "#context/notes.ts";
import { verifyPlan } from "#context/plan-verify.ts";
import { hidden, readFor, type SessionRequest } from "#context/sessions.ts";
import { COUNTER_RULES, FRAME, NOTHING, addSizes, addTokens, sizeOfContent, tokensOf, type Tokens } from "#context/tokens.ts";
import { schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { isId, type StudioId } from "#protocol/ids.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import type { SessionHost } from "#protocol/session.ts";
import { sizeOf } from "#protocol/text-size.ts";
import { sharedWords } from "#storage/search-text.ts";

/** Another way to choose needs another number. */
export const PLAN_RULES = 2;
/** From so many entries that are too long pieces are taken, in their turn. Splitting them all could take minutes and all memory, for a room that is nearly full. */
const MAX_IN_PIECES = 20;
/** This part of the room is for the newest, before anything is chosen by its words. */
const FOR_THE_NEWEST = 1 / 4;
export const FIDELITIES = ["raw", "excerpt"] as const;
/** `raw`: the whole entry. `excerpt`: some of its nodes, each word for word. Summaries may come to stand beside them (L2 to L4 of the specification). */
export type Fidelity = (typeof FIDELITIES)[number];

const TokenCountSchema = Type.Integer({ minimum: 0, maximum: 1e12 });
const NullableCountSchema = Type.Union([TokenCountSchema, Type.Null()]);
const PlanRequestSchema = strictObject({
  directives: Type.Array(Type.Union([
    strictObject({
      id: Type.String({ maxLength: 512 }), mode: Type.Literal("auto"), priority: Type.Optional(Type.Integer({ minimum: -1000, maximum: 1000 })),
      minFidelity: Type.Optional(Type.Unsafe<Fidelity>(Type.Union(FIDELITIES.map((value) => Type.Literal(value))))),
    }),
    strictObject({ id: Type.String({ maxLength: 512 }), mode: Type.Union([Type.Literal("lock"), Type.Literal("exclude")]) }),
  ]), { maxItems: 1000 }),
  budget: strictObject({ window: NullableCountSchema, fixed: Type.Optional(NullableCountSchema), reserve: Type.Optional(NullableCountSchema), margin: Type.Optional(TokenCountSchema) }),
});
const requestValidator = Compile(PlanRequestSchema);
type PlanRequest = Static<typeof PlanRequestSchema>;
/**
 * What the person wants of a node or a note, by its ID. `lock`: it goes in,
 * whole. `exclude`: neither it nor what was made from it does. `auto`: a higher
 * `priority` comes first, and 0 is the usual one; `minFidelity` is the least
 * that is of use. On a part of an entry, `auto` counts for the entry.
 */
export type Directive = PlanRequest["directives"][number];
/**
 * Tokens. `window`: all that the model takes. `fixed`: instructions and tools.
 * `reserve`: kept for the answer. `margin`: kept beyond the upper end of the
 * estimates. Null, or left out, for what is not known; `margin` is then 0.
 */
export type PlanBudget = PlanRequest["budget"];

export interface PlanInput extends PlanRequest {
  sessionId: StudioId<"session">;
  branchId: StudioId<"branch">;
  /** What the branch sees, from its first entry to the one after which the request would be made. */
  history: readonly GraphEntry[];
  /** Those on this history. */
  notes: readonly StoredNote[];
}

/** `goesWith`: something else that is in does not go without it. `sharedWords`: it, or what it answers, has words of the newest message. */
export type InReason = "fixed" | "newestMessage" | "locked" | "goesWith" | "priority" | "note" | "recent" | "sharedWords";
/**
 * `withExcluded`: made from something excluded, or inseparable from it. `unfinishedCall`: a tool call without its result.
 * `noCall`: a result without its call. `brokenOff`: an answer that was stopped or failed. `notKnown`: a kind of entry that the host's adapter does not know.
 * `keptBack`: the person kept it from the model. `edited`: the host sends something else instead, or nothing.
 * `outdated`: a note says that it is invalid or superseded. `newerSummary`: a later summary holds it. `repeated`: all it was made from is in.
 * `noRoom`: it did not fit when its turn came.
 */
export type OutReason = "excluded" | "withExcluded" | "unfinishedCall" | "noCall" | "brokenOff" | "notKnown" | "keptBack" | "edited" | "outdated" | "newerSummary" | "repeated" | "noRoom";

export interface PlanItem<Reason extends string = InReason | OutReason> {
  /** A node that speaks for all it contains, or null for a note. */
  nodeId: string | null;
  entryId: string;
  title: string | null;
  reason: Reason;
  tokens: Tokens;
  /** What the host does with it now. `replaced`: a summary stands for it. `edited`: something else is sent. `leftOut`: it sends nothing of it. */
  host: "sent" | "edited" | "replaced" | "leftOut";
  /** The notes that call something in it invalid or superseded. */
  outdatedBy?: StudioId<"note">[];
  /** Of a note. What is not `confirmed` is no decision, and with `conflictsWith` it is not known which holds. */
  note?: { noteId: StudioId<"note">; revision: number; kind: NoteKind | null; state: NoteState; conflictsWith: StudioId<"note">[] };
}
export interface IncludedItem extends PlanItem<InReason> { fidelity: Fidelity }

export interface PlanConflict {
  /** What has to be in: the ID that was locked, or of the person's newest message. */
  id: string;
  reason: OutReason;
  /** What was excluded, when that is why. */
  excluded: string | null;
}

/** `session`: the host wrote them into the file. `assumed`: a quarter of the window, because nobody knows. */
interface Share { tokens: number; from: "given" | "session" | "assumed" }

export interface ContextPlan {
  rules: { plan: number; nodes: number; counter: number };
  sessionId: StudioId<"session">;
  branchId: StudioId<"branch">;
  /** The last entry that counts. Null when there is none. */
  cutoffEntryId: string | null;
  /** Planned from the file and estimated. It says nothing about what is sent. */
  observation: "planned";
  /** `tooSmall`: what has to be in does not fit, and stands in `included` by itself. `conflict`: it cannot be in at all, and nothing was planned. */
  status: "planned" | "tooSmall" | "conflict";
  budget: {
    /** Null when it is not known. Then only what has to be in is. */
    window: number | null;
    fixed: Share;
    reserve: Share;
    margin: number;
    /** What is left for the conversation, the newest message included. Below 0 when not even the rest fits. */
    available: number | null;
    /** Of this, the person's newest message. */
    newestMessage: number;
    /** The upper end of what is included, without `fixed`. */
    used: number;
    /** How much is missing. */
    shortBy: number;
  };
  included: IncludedItem[];
  omitted: PlanItem<OutReason>[];
  conflicts: PlanConflict[];
  host: {
    /** All that the host would send of this conversation by its own rules, without its instructions and tools. */
    tokens: Tokens;
    /** What the provider last counted for a request and its answer, everything included. Null when nothing in the file still holds. */
    counted: { entryId: string; tokens: number } | null;
  };
}

interface Range { blockIndex: number; startByte: number; endByte: number }
interface Entry extends GraphEntry {
  index: number;
  nodeId: string;
  tokens: Tokens;
  host: PlanItem["host"];
  unit: Unit;
  /** What the person excluded of it: all, some text, or something that cannot be quoted. `by`: the first of the directives. */
  out: { by: string; isWhole: boolean; ranges: Range[] } | null;
  /** What a note calls invalid or superseded. `isHeld`: another note still holds it up. */
  stale: { range: Range; noteId: StudioId<"note">; isHeld: boolean }[];
  notes: PlanNote[];
}
/** Entries that go in whole or not at all: a message with tool calls, and all results of these. */
interface Unit {
  entries: Entry[];
  /** Why it can never go in whole. */
  never: OutReason | null;
  /** Why it does not by itself, but does when the person says so. */
  unlessLocked: OutReason | null;
}
interface PlanNote {
  note: StoredNote;
  entry: Entry;
  range: Range;
  tokens: Tokens;
  never: OutReason | null;
  unlessLocked: OutReason | null;
  /** Itself and the confirmed ones it is in conflict with, over however many: together or not at all. */
  together: PlanNote[];
}

const overlaps = (a: Range, b: Range) => a.blockIndex === b.blockIndex && a.startByte < b.endByte && b.startByte < a.endByte;
const holds = (a: Range, b: Range) => a.blockIndex === b.blockIndex && a.startByte <= b.startByte && b.endByte <= a.endByte;
function rangeOf({ node: { span } }: NodeTree): Range | null {
  if (span?.target.kind !== "sessionText") return null;
  return { blockIndex: span.target.blockIndex, startByte: span.startByte, endByte: span.endByte };
}
/** The host's own instructions: in, whatever anybody wants, and counted by themselves. */
const isFixed = ({ content: { role, fixed } }: GraphEntry) => fixed !== undefined && role !== "summary";
const isMessage = ({ content: { role, fixed } }: GraphEntry) => role === "message" && fixed === undefined;
const isSummary = ({ content }: GraphEntry) => content.firstKeptEntryId !== undefined;

/** The largest nodes that `isIn` holds for as a whole. It is asked about a node before its parts. */
function largest(trees: readonly NodeTree[], isIn: (tree: NodeTree) => boolean): NodeTree[] {
  return trees.flatMap((tree) => (isIn(tree) ? [tree] : largest(tree.parts, isIn)));
}
/** The nodes that hold all of a quote: no larger than they have to be. */
function covering(trees: readonly NodeTree[], range: Range): NodeTree[] {
  return trees.flatMap((tree) => {
    const own = rangeOf(tree);
    if (!own || !overlaps(own, range)) return [];
    return tree.parts.length === 0 || holds(range, own) ? [tree] : covering(tree.parts, range);
  });
}

export function planOf(input: PlanInput): ContextPlan {
  const { sessionId, branchId, directives, budget } = input;
  if (!requestValidator.Check({ directives, budget })) throw invalid(schemaIssues(requestValidator.Errors({ directives, budget })), "PlanRequest");
  const edits = new Map(input.history.flatMap(({ content: { edit } }) => (edit ? [[edit.targetId, edit.size] as const] : [])));

  // 1. The entries, what the host does with each, and which belong together.
  const newestSummary = input.history.findLastIndex(isSummary);
  const place = new Map(input.history.map(({ entryId }, index) => [entryId, index]));
  const keptFrom = (summary: number) => Math.min(place.get(input.history[summary].content.firstKeptEntryId!) ?? summary, summary);
  const hostStart = newestSummary < 0 ? 0 : keptFrom(newestSummary);
  const hostOf = ({ entryId, content }: GraphEntry, index: number): PlanItem["host"] => {
    const isReplaced = index < hostStart || (index < newestSummary && content.fixed !== undefined) || (content.firstKeptEntryId !== undefined && index !== newestSummary);
    if (isReplaced) return "replaced";
    if (content.isKeptBack || content.role === "other" || edits.get(entryId) === null) return "leftOut";
    return edits.has(entryId) ? "edited" : "sent";
  };
  const entries: Entry[] = [];
  const byId = new Map<string, Entry>();
  const calls = new Map<string, Entry>();
  let hostTokens: Tokens = { estimate: 0, upTo: 0 };
  input.history.forEach((source, index) => {
    const { entryId, content } = source;
    const { role, result, parts } = content;
    if (role === null) return;
    const host = hostOf(source, index);
    const entry: Entry = { ...source, index, host, nodeId: nodeIdOf(sessionId, entryId, role === "other" ? "unknown" : role), tokens: tokensOf(sizeOfContent(content)), out: null, stale: [], notes: [], unit: { entries: [], never: null, unlessLocked: null } };
    const call = result && calls.get(result.callId);
    if (call) entry.unit = call.unit;
    entry.unit.entries.push(entry);
    for (const part of parts) if (part.kind === "toolCall") calls.set(part.callId, entry);
    entries.push(entry);
    byId.set(entryId, entry);
    if (isFixed(source)) return;
    if (host === "sent") hostTokens = addTokens(hostTokens, entry.tokens);
    if (host === "edited") hostTokens = addTokens(hostTokens, tokensOf(edits.get(entryId)!));
  });
  const trees = new Map<Entry, NodeTree>();
  const treeOf = (entry: Entry): NodeTree => {
    if (!trees.has(entry)) trees.set(entry, entryTree(sessionId, entry)!);
    return trees.get(entry)!;
  };

  // 2. What the directives name.
  const notes = new Map<string, PlanNote>();
  const noteTokens = ({ now: { text } }: StoredNote) => tokensOf(addSizes(NOTHING, sizeOf(text)));
  for (const note of input.notes) {
    const entry = byId.get(note.entryId)!;
    const { startByte, endByte, target } = note.span;
    const known: PlanNote = { note, entry, range: { blockIndex: target.kind === "sessionText" ? target.blockIndex : 0, startByte, endByte }, tokens: noteTokens(note), never: null, unlessLocked: null, together: [] };
    known.together.push(known);
    notes.set(note.noteId, known);
    entry.notes.push(known);
  }
  const named = directives.map((directive) => {
    if (isId("note", directive.id)) {
      const note = notes.get(directive.id);
      if (!note) throw hidden();
      return { directive, note, entry: note.entry, tree: null };
    }
    const at = placeOfNodeId(directive.id);
    const entry = at?.sessionId === sessionId ? byId.get(at.entryId) : undefined;
    const tree = entry && findNode(entry.nodeId === directive.id ? { node: { nodeId: entry.nodeId } as NodeTree["node"], place: null, parts: [] } : treeOf(entry), directive.id);
    // On another branch, after the cut, or nowhere: the answer is the same.
    if (!entry || !tree) throw hidden();
    return { directive, note: null, entry, tree };
  });
  type Named = (typeof named)[number];
  const twice = directives.findIndex(({ id, mode }, index) => directives.some((other, at) => at < index && other.id === id && (other.mode === mode || other.mode === "auto" || mode === "auto")));
  if (twice >= 0) throw invalid([{ pointer: `/directives/${twice}/id`, rule: "plan.namedTwice" }], "PlanRequest");
  const isSame = (a: Named, b: Named): boolean => {
    if (a.note || b.note) return a.note === b.note;
    if (a.entry !== b.entry) return false;
    const [first, second] = [a, b].map(({ tree }) => rangeOf(tree!));
    return a.directive.id === b.directive.id || [a, b].some(({ directive, entry }) => directive.id === entry.nodeId) || (first !== null && second !== null && overlaps(first, second));
  };
  const locks = named.filter(({ directive }) => directive.mode === "lock");
  const exclusions = named.filter(({ directive }) => directive.mode === "exclude");
  const opposed = named.flatMap((one, index) => (one.directive.mode === "exclude" && locks.some((lock) => lock.entry === one.entry && isSame(one, lock)) ? [{ pointer: `/directives/${index}`, rule: "plan.lockedAndExcluded" }] : []));
  if (opposed.length > 0) throw new StudioError("PLAN_INVALID", { issues: opposed.slice(0, 50) }, { message: "The same thing is locked and excluded, by itself or with what contains it." });

  // 3. What can never go in, or not by itself.
  for (const { directive: { id }, entry, note, tree } of exclusions) {
    if (note) {
      note.never = "excluded";
      continue;
    }
    entry.out ??= { by: id, isWhole: false, ranges: [] };
    const range = rangeOf(tree);
    if (id === entry.nodeId) entry.out.isWhole = true;
    else if (range) entry.out.ranges.push(range);
  }
  /** A summary, and what it took the place of: as the graph has it, but by entry. */
  const sources = new Map<Entry, Entry[]>();
  const [waiting, summaries]: [Entry[], Entry[]] = [[], []];
  let replaced = 0;
  for (const entry of entries) {
    if (!isSummary(entry)) {
      waiting.push(entry);
      continue;
    }
    const from = summaries.slice(-1);
    for (const kept = keptFrom(entry.index); replaced < waiting.length && waiting[replaced].index < kept; replaced += 1) from.push(waiting[replaced]);
    sources.set(entry, from);
    summaries.push(entry);
    // Nobody can tell what a summary took over from what it was made from.
    const excluded = from.find(({ out }) => out !== null)?.out;
    if (excluded) entry.out ??= { by: excluded.by, isWhole: false, ranges: [] };
  }
  const isExcluded = ({ out, nodeId }: Entry) => out !== null && (out.by === nodeId || exclusions.some(({ directive }) => directive.id === nodeId));
  const newestUsable = summaries.findLast(({ out }) => out === null);

  for (const known of notes.values()) {
    const { note: { state }, entry, range } = known;
    if (state === "invalid" || state === "superseded") known.unlessLocked = "outdated";
    if (entry.out && (entry.out.isWhole || entry.out.ranges.some((one) => overlaps(one, range)))) known.never ??= "withExcluded";
  }
  for (const { note, entry, range } of notes.values()) {
    if (!["invalid", "superseded"].includes(note.state)) continue;
    entry.stale.push({ range, noteId: note.noteId, isHeld: entry.notes.some((other) => other.unlessLocked === null && other.never === null && overlaps(other.range, range)) });
  }
  for (const unit of new Set(entries.map((entry) => entry.unit))) {
    const [{ content }] = unit.entries;
    const answered = new Set(unit.entries.flatMap(({ content: { result } }) => (result ? [result.callId] : [])));
    unit.never = unit.entries.some(({ out }) => out) ? "withExcluded"
      : content.role === "other" ? "notKnown"
      : content.isKeptBack && content.author === "agent" ? "brokenOff"
      : content.role === "toolResult" ? "noCall"
      : content.parts.some((part) => part.kind === "toolCall" && !answered.has(part.callId)) ? "unfinishedCall" : null;
    unit.unlessLocked = unit.entries.some(({ content: { isKeptBack } }) => isKeptBack) ? "keptBack"
      : unit.entries.some(({ entryId }) => edits.has(entryId)) ? "edited"
      : unit.entries.some(({ stale }) => stale.some(({ isHeld }) => !isHeld)) ? "outdated"
      : isSummary(unit.entries[0]) && unit.entries[0] !== newestUsable ? "newerSummary" : null;
  }
  /** The text of it that does not go in by itself. */
  const barredIn = ({ out, stale }: Entry): Range[] => [...(out?.ranges ?? []), ...stale.filter(({ isHeld }) => !isHeld).map(({ range }) => range)];
  /** The host does not send its text as it is, so it does not come back by itself. */
  const isWithheld = ({ content, entryId }: Entry) => content.isKeptBack === true || edits.has(entryId);
  // What was made from an excluded note is out, too, over however many others.
  const madeInto = new Map<string, StudioId<"note">[]>();
  for (const { note: { noteId, now } } of notes.values()) for (const id of now.derivedFrom) madeInto.set(id, [...(madeInto.get(id) ?? []), noteId]);
  const fromExcluded = new Set([...notes.values()].flatMap(({ note, never }) => (never === "excluded" ? [note.noteId] : [])));
  for (const id of fromExcluded) for (const next of madeInto.get(id) ?? []) fromExcluded.add(next);
  for (const known of notes.values()) {
    const { entry, note } = known;
    if (!isMessage(entry) && !isFixed(entry)) known.never ??= entry.unit.never;
    if (isFixed(entry) && entry.host !== "sent") known.never ??= "newerSummary";
    if (isWithheld(entry) || (!isMessage(entry) && entry.unit.unlessLocked)) known.unlessLocked ??= entry.unit.unlessLocked;
    if (fromExcluded.has(note.noteId)) known.never ??= "withExcluded";
  }
  for (const known of notes.values()) {
    for (const id of known.never ? [] : known.note.conflictsWith) {
      const other = notes.get(id)!;
      if (other.never || other.together === known.together) continue;
      const together = [...known.together, ...other.together];
      for (const one of together) one.together = together;
    }
  }
  for (const known of notes.values()) known.unlessLocked ??= known.together.find(({ unlessLocked }) => unlessLocked)?.unlessLocked ?? null;

  // 4. What is chosen. An entry is in as a whole, or with some of its nodes.
  type Chosen = { isRaw: boolean; nodes: Map<string, { tree: NodeTree; range: Range; reason: InReason; tokens: Tokens }>; reason: InReason };
  const chosen = new Map<Entry, Chosen>();
  const chosenNotes = new Map<PlanNote, InReason>();
  const nodeTokens = (entry: Entry, { place: at }: NodeTree): Tokens => {
    const part = entry.content.parts.find((one) => one.blockIndex === at!.blockIndex);
    return tokensOf(addSizes(NOTHING, sizeOf(part?.kind === "text" ? part.text.slice(at!.start, at!.end) : "")));
  };
  type Want = { entry: Entry; tree: NodeTree | null } | { note: PlanNote };
  type Step = { entries: Map<Entry, Chosen>; notes: Map<PlanNote, InReason>; upTo: number };
  const costOf = ({ isRaw, nodes }: Chosen, entry: Entry) => (isRaw ? entry.tokens.upTo : [...nodes.values()].reduce((sum, { tokens }) => sum + tokens.upTo, 0));
  /** What comes in with these, all that they depend on included, or why it cannot. */
  const stepFor = (wants: readonly Want[], reason: InReason, isLocked: boolean): Step | { failed: OutReason; excluded: string | null } => {
    const step: Step = { entries: new Map(), notes: new Map(), upTo: 0 };
    const queue = wants.map((want) => ({ want, why: reason }));
    const chosenOf = (entry: Entry): Chosen => {
      const now = step.entries.get(entry) ?? chosen.get(entry);
      const own: Chosen = now ? { ...now, nodes: new Map(now.nodes) } : { isRaw: false, nodes: new Map(), reason };
      step.entries.set(entry, own);
      return own;
    };
    /** Notes in conflict come along with any of the texts they stand on. */
    const bring = (entry: Entry, range: Range | null) => {
      for (const note of entry.notes) if (note.together.length > 1 && (range === null || overlaps(range, note.range))) queue.push({ want: { note }, why: "goesWith" });
    };
    for (const { want, why } of queue) {
      if ("note" in want) {
        const { note } = want;
        if (chosenNotes.has(note) || step.notes.has(note)) continue;
        const problem = note.never ?? (isLocked ? null : note.unlessLocked);
        if (problem) return { failed: problem, excluded: note.never === "withExcluded" ? note.entry.out?.by ?? null : null };
        step.notes.set(note, why);
        step.upTo += note.tokens.upTo;
        const { entry, range } = note;
        for (const other of note.together) queue.push({ want: { note: other }, why: "goesWith" });
        if (isFixed(entry)) continue;
        if (isMessage(entry)) for (const tree of covering(treeOf(entry).parts, range)) queue.push({ want: { entry, tree }, why: "goesWith" });
        else queue.push({ want: { entry, tree: null }, why: "goesWith" });
        continue;
      }
      const { entry, tree } = want;
      if ((step.entries.get(entry) ?? chosen.get(entry))?.isRaw) continue;
      const range = tree && rangeOf(tree);
      if (!tree || !range) {
        const problem = entry.unit.never ?? (isLocked ? null : entry.unit.unlessLocked);
        if (problem) return { failed: problem, excluded: entry.unit.entries.find(({ out }) => out)?.out?.by ?? null };
        for (const member of entry.unit.entries) {
          const own = chosenOf(member);
          step.upTo += member.tokens.upTo - costOf(own, member);
          Object.assign(own, { isRaw: true, reason: member === entry ? why : "goesWith" });
          bring(member, null);
        }
        continue;
      }
      const own = chosenOf(entry);
      if ([...own.nodes.values()].some((other) => holds(other.range, range))) continue;
      step.upTo -= costOf(own, entry);
      for (const [id, other] of own.nodes) if (holds(range, other.range)) own.nodes.delete(id);
      own.nodes.set(tree.node.nodeId, { tree, range, reason: why, tokens: nodeTokens(entry, tree) });
      step.upTo += costOf(own, entry);
      bring(entry, range);
    }
    return step;
  };
  let used = 0;
  /** Why something did not come in, when that was not for want of room. */
  const refused = new Map<Unit, OutReason>();
  const take = (step: Step) => {
    for (const [entry, own] of step.entries) chosen.set(entry, own);
    for (const [note, reason] of step.notes) chosenNotes.set(note, reason);
    used += step.upTo;
  };

  // 5. What has to be in.
  const newest = entries.findLast((entry) => isMessage(entry) && entry.content.author === "human");
  const conflicts: PlanConflict[] = [];
  const demand = (id: string, want: Want, reason: InReason) => {
    const step = stepFor([want], reason, true);
    if ("failed" in step) conflicts.push({ id, reason: step.failed, excluded: step.excluded });
    else take(step);
  };
  for (const { directive: { id }, entry } of exclusions) if (isFixed(entry) && entry.host === "sent") conflicts.push({ id, reason: "excluded", excluded: id });
  if (newest) demand(newest.nodeId, { entry: newest, tree: null }, "newestMessage");
  for (const { directive: { id }, entry, note, tree } of locks) {
    if (note) demand(id, { note }, "locked");
    else if (isFixed(entry)) {
      if (entry.host !== "sent") conflicts.push({ id, reason: "newerSummary", excluded: null });
    } else demand( // A tool's output cannot stand without its call, nor anything but text without its message.
      id, { entry, tree: isMessage(entry) && id !== entry.nodeId ? tree : null }, "locked");
  }

  const fixedSizes = entries.filter(({ content, host }) => content.fixed && host === "sent").map(({ content }) => content.fixed!);
  const share = (given: number | null | undefined, known: number | null): Share =>
    (typeof given === "number" ? { tokens: given, from: "given" } : known !== null ? { tokens: known, from: "session" } : { tokens: Math.ceil((budget.window ?? 0) / 4), from: "assumed" });
  const fixed = share(budget.fixed, fixedSizes.length > 0 ? tokensOf(fixedSizes.reduce(addSizes, NOTHING)).upTo : null);
  const reserve = share(budget.reserve, null);
  const { window, margin = 0 } = budget;
  const available = window === null ? null : window - fixed.tokens - reserve.tokens - margin;
  const shortBy = available === null ? 0 : Math.max(0, used - available);
  const status = conflicts.length > 0 ? "conflict" : shortBy > 0 ? "tooSmall" : "planned";

  // 6. The rest: by priority, then what the person put a note on, then the newest up to a part of the room, then what shares words with the newest message, and then the newest again.
  if (status === "planned" && available !== null) {
    const priorities = new Map<Unit | PlanNote, number>();
    const rawOnly = new Set<Unit>();
    for (const { directive, entry, note } of named) {
      if (directive.mode !== "auto") continue;
      const of = note ?? entry.unit;
      priorities.set(of, Math.max(priorities.get(of) ?? -Infinity, directive.priority ?? 0));
      if (directive.minFidelity === "raw" && !note) rawOnly.add(entry.unit);
    }
    const priorityOf = (of: Unit | PlanNote) => priorities.get(of) ?? 0;
    const newestText = newest?.content.parts.flatMap((part) => (part.kind === "text" ? [part.text] : [])).join("\n") ?? "";
    const wordsIn = sharedWords(newestText);
    const texts = (list: readonly Entry[]) => list.flatMap(({ content }) => content.parts.flatMap((part) => (part.kind === "text" ? [part.text] : [])));
    const units = [...new Set(entries.filter((entry) => !isFixed(entry)).map((entry) => entry.unit))]
      .map((unit) => ({ unit, at: unit.entries.at(-1)!.index, size: unit.entries.reduce((sum, { tokens }) => sum + tokens.upTo, 0), words: wordsIn ? [...new Set(texts(unit.entries).flatMap((text) => wordsIn(text)))] : [] }));
    /** In how many units each word stands. It counts for one in all of them together, so the fewer, the more it says. */
    const spread = new Map<number, number>();
    for (const { words } of units) for (const word of words) spread.set(word, (spread.get(word) ?? 0) + 1);
    const worthOf = (words: readonly number[]) => words.reduce((sum, word) => sum + 1 / spread.get(word)!, 0);
    // What the shared words are worth for the room that it takes: by itself, or read together with what it answers.
    const lastOf = new Map<string | null, { worth: number; size: number }>();
    const weighed = units.map((one) => {
      const [{ content: { role, author } }] = one.unit.entries;
      const own = { worth: worthOf(one.words), size: one.size };
      const asked = role === "message" ? lastOf.get(author === "human" ? "agent" : "human") : undefined;
      if (role === "message") lastOf.set(author, own);
      return { ...one, density: Math.max(own.worth / own.size, asked ? (own.worth + asked.worth) / (own.size + asked.size) : 0) };
    });
    const recent = weighed.sort((a, b) => b.at - a.at);
    const related = recent.filter(({ density }) => density > 0).sort((a, b) => b.density - a.density || b.at - a.at);

    const isDone = new Set<Unit>();
    let inPieces = 0;
    const hasRoom = () => available - used > FRAME;
    const offer = (wants: readonly Want[], reason: InReason, unit?: Unit): boolean => {
      const step = stepFor(wants, reason, false);
      if ("failed" in step && unit) refused.set(unit, step.failed);
      if ("failed" in step || used + step.upTo > available) return false;
      take(step);
      return true;
    };
    const offerUnit = ({ unit, words }: (typeof units)[number], turn: InReason) => {
      if (isDone.has(unit)) return;
      isDone.add(unit);
      const reason = priorityOf(unit) > 0 ? "priority" : turn;
      const isWhole = unit.never === null && unit.unlessLocked === null;
      if ((isWhole && offer([{ entry: unit.entries[0], tree: null }], reason, unit)) || rawOnly.has(unit)) return;
      for (const entry of unit.entries) {
        if (!isMessage(entry) || isWithheld(entry) || entry.out?.isWhole || (isWhole && (words.length === 0 || inPieces >= MAX_IN_PIECES))) continue;
        if (isWhole) inPieces += 1;
        const barred = barredIn(entry);
        const free = largest(treeOf(entry).parts, (tree) => { const range = rangeOf(tree); return range !== null && !barred.some((one) => overlaps(one, range)); });
        // What stands beside something left out goes in as a whole; of a text that is too long, the pieces with the words.
        if (free.length === 0 || (!isWhole && offer(free.map((tree) => ({ entry, tree })), reason)) || !wordsIn) continue;
        const pieces = (list: readonly NodeTree[]): NodeTree[] => list.flatMap((tree) => (tree.parts.length > 0 ? pieces(tree.parts) : [tree]));
        // Those that say the most for their size first, by the same rule as the messages. No letter takes less than half a token.
        const held = pieces(free).filter(({ place: at }) => FRAME + (at!.end - at!.start) / 2 <= available - used)
          .map((tree) => ({ tree, worth: worthOf(wordsIn(textAt(entry, tree), words)) })).filter(({ worth }) => worth > 0)
          .map(({ tree, worth }) => ({ tree, upTo: nodeTokens(entry, tree).upTo, worth })).sort((a, b) => b.worth / b.upTo - a.worth / a.upTo);
        // At once, which is much faster, unless notes on them bring more along than there is room for.
        let left = available - used;
        const fitting = held.filter(({ upTo }) => { if (upTo > left) return false; left -= upTo; return true; });
        if (fitting.length > 0 && !offer(fitting.map(({ tree }) => ({ entry, tree })), reason)) for (const { tree } of held) if (hasRoom()) offer([{ entry, tree }], reason);
      }
    };
    const levels = [...new Set([0, ...priorities.values()])].sort((a, b) => b - a);
    const marked = [...notes.values()].reverse();
    for (const level of levels) {
      for (const note of marked) if (priorityOf(note) === level && !chosenNotes.has(note)) offer([{ note }], level > 0 ? "priority" : "note");
      const [newestFirst, bestFirst] = [recent, related].map((list) => list.filter(({ unit }) => priorityOf(unit) === level));
      const upTo = used + (available - used) * FOR_THE_NEWEST;
      for (const { unit } of newestFirst) {
        if (!hasRoom()) break;
        if (unit.never !== null || unit.unlessLocked !== null) continue;
        const step = stepFor([{ entry: unit.entries[0], tree: null }], level > 0 ? "priority" : "recent", false);
        if ("failed" in step) continue;
        if (used + step.upTo > upTo) break;
        take(step);
        isDone.add(unit);
      }
      for (const one of bestFirst) if (hasRoom()) offerUnit(one, "sharedWords");
      for (const one of newestFirst) if (hasRoom()) offerUnit(one, "recent");
    }
  }
  /** All that a summary was made from, over the summaries before it. */
  const originsOf = (summary: Entry): Entry[] => summaries.slice(0, summaries.indexOf(summary) + 1).flatMap((one) => sources.get(one)!.filter((entry) => !sources.has(entry)));
  const summary = newestUsable && chosen.get(newestUsable);
  const isRepeated = summary?.reason === "recent" && originsOf(newestUsable!).every((entry) => isFixed(entry) || chosen.get(entry)?.isRaw);
  if (isRepeated) {
    chosen.delete(newestUsable!);
    used -= newestUsable!.tokens.upTo;
  }

  // 7. The answer, in the order of the file.
  const included: IncludedItem[] = [];
  const omitted: PlanItem<OutReason>[] = [];
  const noteIds = (list: Entry["stale"]) => (list.length > 0 ? { outdatedBy: list.map(({ noteId }) => noteId) } : {});
  for (const entry of status === "conflict" ? [] : entries) {
    const { entryId, nodeId, host, unit, content, out, stale, tokens } = entry;
    const barred = barredIn(entry);
    const own = chosen.get(entry);
    const title = content.result ? titleOf(content.result.name) : onlyText(entry);
    const whole = { nodeId, entryId, title, tokens, host };
    if (isFixed(entry)) {
      const item = { ...whole, tokens: tokensOf(addSizes(NOTHING, content.fixed!)) };
      if (host === "sent") included.push({ ...item, fidelity: "raw", reason: "fixed" });
      else omitted.push({ ...item, reason: isExcluded(entry) ? "excluded" : "newerSummary" });
    }
    else if (own?.isRaw) included.push({ ...whole, fidelity: "raw", reason: own.reason, ...noteIds(isSummary(entry) ? originsOf(entry).flatMap((one) => one.stale) : stale) });
    else {
      const why = isExcluded(entry) ? "excluded" : unit.never ?? unit.unlessLocked ?? (isRepeated && entry === newestUsable ? "repeated" : refused.get(unit) ?? "noRoom");
      if (own || (isMessage(entry) && !out?.isWhole && (out || barred.length > 0))) {
        const nodes = [...(own?.nodes.values() ?? [])];
        /** Each part once: what is in, what is out as a whole, and nothing twice. */
        const list = (trees: readonly NodeTree[]) => {
          for (const tree of trees) {
            const { node } = tree;
            const range = rangeOf(tree);
            const item = { nodeId: node.nodeId, entryId, title: node.title, host };
            const inside = range ? stale.filter((one) => overlaps(one.range, range)) : [];
            const found = own?.nodes.get(node.nodeId);
            if (found) {
              included.push({ ...item, tokens: found.tokens, fidelity: "excerpt", reason: found.reason, ...noteIds(inside) });
              continue;
            }
            const isMixed = range !== null && tree.parts.length > 0 && (nodes.some((one) => holds(range, one.range)) || barred.some((one) => overlaps(one, range) && !holds(one, range)));
            if (isMixed) {
              list(tree.parts);
              continue;
            }
            const isOut = exclusions.some(({ directive }) => directive.id === node.nodeId) || (range !== null && out?.ranges.some((one) => overlaps(one, range)));
            const reason = isOut ? "excluded" : inside.some(({ isHeld }) => !isHeld) ? "outdated" : range === null || isWithheld(entry) ? why : "noRoom";
            omitted.push({ ...item, reason, tokens: range ? nodeTokens(entry, tree) : partTokens(entry, node.nodeId), ...noteIds(inside) });
          }
        };
        list(treeOf(entry).parts);
      } else omitted.push({ ...whole, reason: why, ...noteIds(stale) });
    }
    for (const known of entry.notes) {
      const { note: { noteId, now: { revision, kind, text }, state, conflictsWith } } = known;
      const item = { nodeId: null, entryId, title: titleOf(text), tokens: known.tokens, host: "leftOut" as const, note: { noteId, revision, kind, state, conflictsWith } };
      const reason = chosenNotes.get(known);
      if (reason) included.push({ ...item, fidelity: "raw", reason });
      else omitted.push({ ...item, reason: known.never ?? known.unlessLocked ?? "noRoom" });
    }
  }
  const lastChange = input.history.findLastIndex(({ content: { edit, firstKeptEntryId } }) => edit !== undefined || firstKeptEntryId !== undefined);
  const counted = input.history.findLast(({ content: { usage } }, index) => usage !== undefined && index > lastChange);
  return {
    rules: { plan: PLAN_RULES, nodes: GRAPH_RULES, counter: COUNTER_RULES }, sessionId, branchId, cutoffEntryId: input.history.at(-1)?.entryId ?? null, observation: "planned", status,
    budget: { window, fixed, reserve, margin, available, newestMessage: newest?.tokens.upTo ?? 0, used: status === "conflict" ? 0 : used, shortBy: status === "conflict" ? 0 : shortBy },
    included, omitted, conflicts,
    host: { tokens: hostTokens, counted: counted ? { entryId: counted.entryId, tokens: counted.content.usage! } : null },
  };

  function partTokens(entry: Entry, nodeId: string): Tokens {
    const part = entry.content.parts.find(({ kind, blockIndex }) => nodeIdOf(sessionId, entry.entryId, kind, blockIndex) === nodeId);
    return part ? tokensOf(sizeOfContent({ role: "message", author: null, parts: [part] })) : { estimate: 0, upTo: 0 };
  }
}

function textAt({ content }: GraphEntry, { place }: NodeTree): string {
  const part = content.parts.find(({ blockIndex }) => blockIndex === place?.blockIndex);
  return part?.kind === "text" ? part.text.slice(place!.start, place!.end) : "";
}
/** As the graph has it: the first line, when there is a single text. */
function onlyText({ content: { parts } }: GraphEntry): string | null {
  const texts = parts.flatMap((part) => (part.kind === "text" && part.text !== "" ? [part.text] : []));
  return texts.length === 1 ? titleOf(texts[0]) : null;
}

export interface PlanOptions extends SessionRequest, Pick<PlanInput, "branchId" | "directives" | "budget"> {
  host: SessionHost;
  /** The entry after which the request would be made. Left out: the last one of the branch. */
  cutoffEntryId?: string;
}

/** Plans the next request of a branch from its session file, and has the plan checked. */
export async function planContext({ host, branchId, cutoffEntryId, directives, budget, ...request }: PlanOptions): Promise<ContextPlan> {
  const { sessionId } = request;
  const { row, events } = await readFor(request, (handle, found) => {
    const all = handle.all<{ host_event_id: string; branch_id: StudioId<"branch">; seq: number }>(HISTORY, sessionId, branchId, sessionId);
    const end = cutoffEntryId === undefined ? all.length - 1 : all.findIndex((event) => event.host_event_id === cutoffEntryId);
    if (end < 0) throw hidden();
    return { row: found, events: all.slice(0, end + 1) };
  });
  const file = await openProving(host, row);
  const history = events.map((event) => ({ entryId: event.host_event_id, branchId: event.branch_id, content: file.contentOf(event.host_event_id) }));
  const readNotes = () => readFor(request, (handle) => notesOf(handle, sessionId, branchId, events.at(-1)!.seq));
  let notes = await readNotes();
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const input = { sessionId, branchId, history, notes, directives, budget };
    const plan = planOf(input);
    verifyPlan(input, plan);
    // Asked again now that all is done: the session may have been taken out meanwhile, or a note deleted.
    const now = await readNotes();
    if (JSON.stringify(now) === JSON.stringify(notes)) return plan;
    notes = now;
  }
  throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "The notes of this session keep changing.", retryable: true });
}
