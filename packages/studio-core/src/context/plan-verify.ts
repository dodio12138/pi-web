// Checks a plan against what it was made from. It knows the input and the result
// and nothing of how the compiler chose, so a mistake there does not hide itself
// here. It shares the nodes and the counter with it, and no decision.

import { entryTree, nodeIdOf, type GraphEntry, type NodeTree } from "#context/graph.ts";
import type { ContextPlan, IncludedItem, PlanInput, PlanItem } from "#context/plan.ts";
import { NOTHING, addSizes, sizeOfContent, tokensOf } from "#context/tokens.ts";
import { MAX_ISSUES, StudioError, type Issue } from "#protocol/errors.ts";
import type { SourceSpan } from "#protocol/spans.ts";
import { sizeOf } from "#protocol/text-size.ts";

const blockOf = ({ target }: SourceSpan) => (target.kind === "sessionText" ? target.blockIndex : -1);
const meet = (a: SourceSpan | null, b: SourceSpan | null) => a !== null && b !== null && blockOf(a) === blockOf(b) && a.startByte < b.endByte && b.startByte < a.endByte;
const REQUIRED = ["fixed", "newestMessage", "locked", "goesWith"];

/** Throws PLAN_INVALID, with a rule and a place in the plan or the input for each problem. */
export function verifyPlan(input: PlanInput, plan: ContextPlan): void {
  const issues: Issue[] = [];
  const check = (holds: boolean, rule: string, pointer = "") => { if (!holds && issues.length < MAX_ISSUES) issues.push({ pointer, rule: `plan.${rule}` }); };
  const finish = () => { if (issues.length > 0) throw new StudioError("PLAN_INVALID", { issues }, { message: "The plan breaks its own rules. This is a fault of Studio." }); };
  const { sessionId, history, notes, directives, budget } = input;
  const { included, omitted, status, budget: room } = plan;
  check(plan.sessionId === sessionId && plan.branchId === input.branchId && plan.cutoffEntryId === (history.at(-1)?.entryId ?? null), "wrongPlace");
  check((status === "conflict") === (plan.conflicts.length > 0), "status", "/status");
  if (status === "conflict") {
    check(included.length + omitted.length === 0, "status", "/status");
    return finish();
  }

  const places = new Map(history.map((entry, index) => [entry.entryId, index]));
  const contentAt = (entryId: string) => history[places.get(entryId) ?? -1]?.content;
  const trees = new Map<string, NodeTree>();
  const treeOf = (entry: GraphEntry) => {
    if (!trees.has(entry.entryId)) trees.set(entry.entryId, entryTree(sessionId, entry)!);
    return trees.get(entry.entryId)!;
  };
  const rootOf = ({ entryId, content: { role } }: GraphEntry) => nodeIdOf(sessionId, entryId, role === "other" ? "unknown" : role!);
  type Placed = { item: PlanItem; isIn: boolean };
  const listed = new Map<string, Placed[]>();
  const listedNotes = new Map<string, Placed>();
  const place = (item: PlanItem, isIn: boolean, pointer: string) => {
    if (item.note) {
      check(!listedNotes.has(item.note.noteId), "listedTwice", pointer);
      listedNotes.set(item.note.noteId, { item, isIn });
    } else listed.set(item.entryId, [...(listed.get(item.entryId) ?? []), { item, isIn }]);
  };
  included.forEach((item, index) => place(item, true, `/included/${index}`));
  omitted.forEach((item, index) => place(item, false, `/omitted/${index}`));

  // Everything stands there once, as a whole or by its parts, with its size.
  const raw = new Set<string>();
  /** The quotes that are in, by entry. */
  const quotes = new Map<string, NodeTree[]>();
  let count = 0;
  for (const [index, entry] of history.entries()) {
    const { entryId, content } = entry;
    if (content.role === null) continue;
    const items = listed.get(entryId) ?? [];
    count += items.length;
    const pointer = `/history/${index}`;
    if (items.length === 1 && items[0].item.nodeId === rootOf(entry)) {
      const [{ item, isIn }] = items;
      if (isIn) {
        raw.add(entryId);
        check((item as IncludedItem).fidelity === "raw", "fidelity", pointer);
      }
      const size = content.fixed && content.role !== "summary" ? addSizes(NOTHING, content.fixed) : sizeOfContent(content);
      check(item.tokens.upTo === tokensOf(size).upTo, "tokens", pointer);
      continue;
    }
    const left = new Map(items.map((one) => [one.item.nodeId, one]));
    const walk = (tree: NodeTree): boolean => {
      const one = left.get(tree.node.nodeId);
      if (!one) return tree.parts.length > 0 && tree.parts.map(walk).every(Boolean);
      left.delete(tree.node.nodeId);
      if (!one.isIn) return true;
      const { place: at, node: { span } } = tree;
      const part = content.parts.find(({ blockIndex }) => blockIndex === at?.blockIndex);
      check(content.role === "message" && (one.item as IncludedItem).fidelity === "excerpt" && span !== null && part?.kind === "text"
        && one.item.tokens.upTo === tokensOf(addSizes(NOTHING, sizeOf(part.text.slice(at!.start, at!.end)))).upTo, "excerpt", pointer);
      quotes.set(entryId, [...(quotes.get(entryId) ?? []), tree]);
      return true;
    };
    check(items.length > 0 && treeOf(entry).parts.map(walk).every(Boolean) && left.size === 0, "coverage", pointer);
  }
  check(count + listedNotes.size === included.length + omitted.length && listedNotes.size === notes.length, "coverage");
  const covers = (entryId: string, span: SourceSpan) => raw.has(entryId) || (quotes.get(entryId) ?? []).some(({ node }) => meet(node.span, span));

  // Calls and their results.
  const calls = new Map<string, string>();
  const answers = new Map<string, string[]>();
  const keyOf = (entryId: string, callId: string) => JSON.stringify([entryId, callId]);
  for (const { entryId, content: { parts, result } } of history) {
    if (result) {
      const caller = calls.get(result.callId);
      check(!raw.has(entryId) || (caller !== undefined && raw.has(caller)), "resultWithoutCall", `/history/${places.get(entryId)}`);
      if (caller !== undefined) answers.set(keyOf(caller, result.callId), [...(answers.get(keyOf(caller, result.callId)) ?? []), entryId]);
    }
    for (const part of parts) if (part.kind === "toolCall") calls.set(part.callId, entryId);
  }
  for (const entryId of raw) {
    const { parts, author, isKeptBack, role } = contentAt(entryId)!;
    for (const part of parts) {
      if (part.kind !== "toolCall") continue;
      const results = answers.get(keyOf(entryId, part.callId)) ?? [];
      check(results.length > 0 && results.every((id) => raw.has(id)), "callWithoutResult", `/history/${places.get(entryId)}`);
    }
    check(role !== "other" && !(isKeptBack && author === "agent"), "cannotBeSent", `/history/${places.get(entryId)}`);
  }

  // What the person said.
  const newest = history.findLast(({ content: { role, author } }) => role === "message" && author === "human");
  check(!newest || raw.has(newest.entryId), "newestMessage");
  /** Up to where in the history something is in a summary: the farthest that it, or one before it, has replaced. */
  let reach = 0;
  const reaches = new Map<string, number>();
  history.forEach(({ entryId, content: { firstKeptEntryId } }, index) => {
    if (firstKeptEntryId === undefined) return;
    reach = Math.max(reach, Math.min(places.get(firstKeptEntryId) ?? index, index));
    reaches.set(entryId, reach);
  });
  const summariesIn = [...reaches].filter(([entryId]) => raw.has(entryId));
  const nodes = new Map<string, NodeTree>();
  const remember = (tree: NodeTree) => { nodes.set(tree.node.nodeId, tree); tree.parts.forEach(remember); };
  const isNamed = (id: string, entry: GraphEntry) => rootOf(entry) === id;
  directives.forEach(({ id, mode }, index) => {
    const pointer = `/directives/${index}`;
    const note = notes.find(({ noteId }) => noteId === id);
    if (note) {
      const isIn = listedNotes.get(id)?.isIn;
      check(mode === "auto" || isIn === (mode === "lock"), mode, pointer);
      return;
    }
    // The entry's own ID may hold a colon, too.
    const entry = history[places.get(id.split(":").slice(2, -3).join(":")) ?? -1];
    if (entry && !isNamed(id, entry)) remember(treeOf(entry));
    if (!entry || !(isNamed(id, entry) || nodes.has(id))) return check(false, "unknown", pointer);
    const { entryId } = entry;
    const span = nodes.get(id)?.node.span ?? null;
    if (mode === "lock") {
      check(raw.has(entryId) || (!isNamed(id, entry) && (quotes.get(entryId) ?? []).some(({ node }) => meet(node.span, span) && node.span!.startByte <= span!.startByte && node.span!.endByte >= span!.endByte)), "lock", pointer);
    }
    if (mode !== "exclude") return;
    check(!raw.has(entryId) && (isNamed(id, entry) ? !quotes.has(entryId) : !(quotes.get(entryId) ?? []).some(({ node }) => meet(node.span, span))), "exclude", pointer);
    const at = places.get(entryId)!;
    check(summariesIn.every(([summary, end]) => at >= end && !(reaches.has(entryId) && places.get(summary)! > at)), "excludedInSummary", pointer);
    check(notes.every((one) => one.entryId !== entryId || !(isNamed(id, entry) || meet(one.span, span)) || !listedNotes.get(one.noteId)?.isIn), "excludedInNote", pointer);
  });

  /** All that goes back to an excluded note. */
  const tainted = new Set<string>(directives.flatMap(({ id, mode }) => (mode === "exclude" ? [id] : [])));
  for (let before = -1; before !== tainted.size;) {
    before = tainted.size;
    for (const { noteId, now } of notes) if (now.derivedFrom.some((id) => tainted.has(id))) tainted.add(noteId);
  }
  // Notes: with what they stand on, and never one side of a conflict as if there were no other.
  for (const { noteId, entryId, span, state, now, conflictsWith } of notes) {
    const known = listedNotes.get(noteId);
    if (!known?.item.note) continue;
    const { item: { note, reason }, isIn } = known;
    const isShort = !isIn && reason === "noRoom";
    check(note!.state === state && note!.kind === now.kind && note!.revision === now.revision && JSON.stringify(note!.conflictsWith) === JSON.stringify(conflictsWith), "noteState");
    if (isIn) {
      check(covers(entryId, span), "noteWithoutSource");
      check(!["invalid", "superseded"].includes(state) || reason === "locked", "outdatedNote");
      check(!tainted.has(noteId), "excludedInNote");
    }
    if (conflictsWith.length === 0) continue;
    for (const id of conflictsWith) check(listedNotes.has(id) && !(isIn && listedNotes.get(id)!.item.reason === "noRoom" && !listedNotes.get(id)!.isIn), "halfAConflict");
    // The host's instructions are in whatever fits, so they ask for no note.
    check(!isShort || contentAt(entryId)?.fixed !== undefined || !covers(entryId, span) || conflictsWith.every((id) => !["noRoom"].includes(listedNotes.get(id)?.item.reason ?? "noRoom")), "halfAConflict");
  }

  for (const { noteId, entryId, span } of notes.filter(({ state }) => ["invalid", "superseded"].includes(state))) {
    for (const { item, isIn } of listed.get(entryId) ?? []) {
      const own = (quotes.get(entryId) ?? []).find(({ node }) => node.nodeId === item.nodeId);
      check(!isIn || item.reason === "fixed" || !(raw.has(entryId) || meet(own?.node.span ?? null, span)) || (item.outdatedBy ?? []).includes(noteId), "outdatedNote");
    }
  }

  // The room.
  const used = included.reduce((sum, { reason, tokens }) => sum + (reason === "fixed" ? 0 : tokens.upTo), 0);
  const available = budget.window === null ? null : budget.window - room.fixed.tokens - room.reserve.tokens - room.margin;
  check(room.window === budget.window && room.available === available && room.used === used && room.shortBy === (available === null ? 0 : Math.max(0, used - available)), "budget", "/budget");
  for (const name of ["fixed", "reserve"] as const) check(typeof budget[name] === "number" ? room[name].tokens === budget[name] && room[name].from === "given" : room[name].from !== "given", "budget", `/budget/${name}`);
  check(room.margin === (budget.margin ?? 0), "budget", "/budget/margin");
  check((status === "tooSmall") === (room.shortBy > 0), "status", "/status");
  if (status === "tooSmall" || available === null) check(included.every(({ reason }) => REQUIRED.includes(reason)), "moreThanRequired", "/included");
  finish();
}
