// Histories for the shadow compiler, and a slow model of it for tiny ones.
import { importSession, contentOf } from "../../../studio-adapter-pi/src/index.ts";
import { bytes, entry, header, reply, user } from "../../../studio-adapter-pi/test/support/sessions.mjs";
import { planOf } from "../../src/context/plan.ts";
import { verifyPlan } from "../../src/context/plan-verify.ts";
import { nodeIdOf } from "../../src/context/graph.ts";

export const SESSION = "ses_33333333-3333-4333-8333-333333333333";
export const BRANCH = "branch_33333333-3333-4333-8333-333333333333";
export const noteId = (number) => `note_33333333-3333-4333-8333-${String(number).padStart(12, "0")}`;

/** What stands before and at one entry, as `planContext` reads it. */
export function historyOf(lines, leaf) {
  const snapshot = importSession(bytes(lines));
  return snapshot.cut(leaf ?? snapshot.lastEntryId).entries.map((one) => ({ entryId: one.id, branchId: BRANCH, content: contentOf(one) }));
}
/** The ID of a whole entry, or of the part whose text is given. */
export const idOf = (history, entryId) => nodeIdOf(SESSION, entryId, ((role) => (role === "other" ? "unknown" : role))(history.find((one) => one.entryId === entryId).content.role));

export function checkedPlan(input) {
  const whole = { sessionId: SESSION, branchId: BRANCH, notes: [], directives: [], ...input };
  const plan = planOf(whole);
  verifyPlan(whole, plan);
  return plan;
}
export const reasonsOf = (items) => Object.fromEntries(items.map(({ entryId, nodeId, note, title, fidelity, reason }) => [note ? note.noteId : fidelity === "excerpt" || !/:-:-:[A-Za-z]+$/.test(nodeId) ? `${entryId} ${title}` : entryId, reason]));

const WORDS = ["引擎", "渲染", "vulkan", "ecs", "地图", "x1"];

/** A few entries in one line, with tools that answer late, twice or never, and summaries that keep more or less than the ones before. */
export function tinySession({ below, pick }) {
  const path = [];
  const lines = [header()];
  for (let index = 0, count = 3 + below(9); index < count; index += 1) {
    const [id, parent] = [`e${index}`, path.at(-1)?.id ?? null];
    const calls = path.flatMap((one) => one.calls ?? []);
    const one = { id, type: pick(["user", "reply", "call", "result", "result", "setting", "compaction"]), words: Array.from({ length: 1 + below(3) }, () => pick(WORDS)) };
    if (one.type === "result" && calls.length === 0) one.type = "user";
    const text = `${one.words.join("，")}${"。".repeat(below(30))}`;
    if (one.type === "user") lines.push(user(id, parent, text));
    if (one.type === "reply") lines.push(reply(id, parent, text));
    if (one.type === "call") {
      one.calls = Array.from({ length: 1 + below(2) }, (_, call) => `${id}:${call}`);
      lines.push(reply(id, parent, "", { content: [{ type: "text", text }, ...one.calls.map((call) => ({ type: "toolCall", id: call, name: "read", arguments: {} }))] }));
    }
    if (one.type === "result") {
      one.answers = pick(calls);
      lines.push(entry("message", id, parent, { message: { role: "toolResult", toolCallId: one.answers, toolName: "read", content: [{ type: "text", text }], isError: false } }));
    }
    if (one.type === "setting") lines.push(entry("model_change", id, parent, { provider: "p", modelId: "m" }));
    if (one.type === "compaction") {
      one.words = [];
      one.keeps = below(4) === 0 || path.length === 0 ? "none" : pick(path).id;
      lines.push(entry("compaction", id, parent, { summary: "摘".repeat(below(20)), firstKeptEntryId: one.keeps, tokensBefore: 1 }));
    }
    path.push(one);
  }
  return { lines, path: path.filter(({ type }) => type !== "setting"), whole: path };
}

/**
 * Which whole entries go in, found by trying every set there is. Of those that
 * keep the rules and fit, it is the one that has the first of the order, then
 * the second, and so on. `cannot`: something required can never go in.
 */
export function slowPlan({ path, whole, tokens, locked, excluded, room }) {
  const at = (one) => whole.indexOf(one);
  const summaries = path.filter(({ type }) => type === "compaction");
  const startOf = (one) => { const kept = whole.findIndex(({ id }) => id === one.keeps); return kept < 0 || kept > at(one) ? at(one) : kept; };
  const madeFrom = (summary) => path.filter((one) => (one.type === "compaction" ? at(one) < at(summary) : summaries.some((other) => at(other) <= at(summary) && at(one) < startOf(other))));
  const isClean = (one) => ![one, ...madeFrom(one)].some(({ id }) => excluded.has(id));
  const newestSummary = summaries.findLast(isClean);
  const callOf = (one) => (one.answers ? path.find(({ calls }) => calls?.includes(one.answers)) : one);
  const groups = path.filter((one) => callOf(one) === one).map((one) => path.filter((other) => callOf(other) === one));
  const isPossible = ([first, ...results]) => ![first, ...results].some(({ id }) => excluded.has(id)) && (first.calls ?? []).every((call) => results.some(({ answers }) => answers === call)) && (first.type !== "compaction" || isClean(first));

  const newest = path.findLast(({ type }) => type === "user");
  const required = groups.filter((group) => group.some((one) => one === newest || locked.has(one.id)));
  if (!required.every(isPossible)) return { status: "conflict" };
  const cost = (list) => list.flat().reduce((sum, { id }) => sum + tokens.get(id), 0);
  if (cost(required) > room) return { status: "tooSmall", shortBy: cost(required) - room };

  // Of a word in Chinese its characters and their pairs count, which here are always together.
  const parts = (word) => (/^[a-z0-9]+$/.test(word) ? 1 : 2 * word.length - 1);
  const holding = (word) => groups.filter((group) => group.some(({ words }) => words.includes(word)));
  const worth = (group) => (newest ? [...new Set(newest.words)] : []).filter((word) => holding(word).includes(group)).reduce((sum, word) => sum + parts(word) / holding(word).length, 0);
  const said = groups.filter(([{ type }]) => type !== "compaction" && type !== "result");
  const isHuman = ([{ type }]) => type === "user";
  const density = (group) => {
    const answered = said.slice(0, Math.max(0, said.indexOf(group))).findLast((other) => isHuman(other) !== isHuman(group));
    return Math.max(worth(group) / cost(group), answered ? (worth(group) + worth(answered)) / (cost(group) + cost(answered)) : 0);
  };
  const recent = groups.toSorted((a, b) => at(b.at(-1)) - at(a.at(-1)));
  const related = recent.filter((group) => density(group) > 0).sort((a, b) => density(b) - density(a));
  const isLegal = (group) => isPossible(group) && (group[0].type !== "compaction" || group[0] === newestSummary || required.includes(group));
  // A quarter of what is left is for the newest, up to the first one that does not fit into it.
  const free = recent.filter((group) => isLegal(group) && !required.includes(group));
  const first = free.filter((_, index) => cost(free.slice(0, index + 1)) <= (room - cost(required)) / 4);
  const order = [...new Set([...first, ...related, ...recent])];
  let best = [];
  for (let set = 0; set < 2 ** order.length; set += 1) {
    // The first of the order is the highest bit, so a later set is a better one.
    const chosen = order.filter((_, index) => set & (1 << (order.length - 1 - index)));
    if (required.every((group) => chosen.includes(group)) && chosen.every(isLegal) && cost(chosen) <= room) best = chosen;
  }
  const chosen = best.flat();
  const isRepeated = newestSummary && !locked.has(newestSummary.id) && madeFrom(newestSummary).every((one) => one.type === "compaction" || chosen.includes(one));
  return { status: "planned", ids: path.filter((one) => chosen.includes(one) && !(isRepeated && one === newestSummary)).map(({ id }) => id) };
}
