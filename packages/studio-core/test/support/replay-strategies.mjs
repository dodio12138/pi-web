// Five ways to choose from one history, and what is counted of each
// (M3-ADR-0044). What each does, and every figure, is said in the manifest.
import { planOf } from "../../src/context/plan.ts";
import { indexText } from "../../src/storage/search-text.ts";
import { textOf } from "./replay-gates.mjs";

const ENOUGH = 1e9;
const sum = (items) => items.reduce((all, { tokens }) => ({ estimate: all.estimate + tokens.estimate, upTo: all.upTo + tokens.upTo }), { estimate: 0, upTo: 0 });
const wordsOf = (content) => content.parts.flatMap((part) => (part.kind === "text" ? indexText(part.text).split(" ") : [])).filter((word) => /^[\x21-\x7e]+$/.test(word) || [...word].length > 1);

/** Best first; what shares no word with the question scores 0. */
export function bm25(documents, query, { k1, b }) {
  const average = documents.reduce((all, words) => all + words.length, 0) / documents.length;
  const terms = [...new Set(query)].map((term) => ({ term, holding: documents.filter((words) => words.includes(term)).length }));
  return documents.map((words) => terms.reduce((score, { term, holding }) => {
    const count = words.filter((word) => word === term).length;
    return score + Math.log(1 + (documents.length - holding + 0.5) / (holding + 0.5)) * (count * (k1 + 1)) / (count + k1 * (1 - b + b * words.length / average));
  }, 0));
}

/** What has to be in, and then the groups in this order, as long as they fit. Gives the time that ordering and filling took, too. */
function simple(input, budget, scoresOf) {
  const at = (window) => planOf({ ...input, notes: [], budget: { ...input.budget, window } });
  const must = at(null);
  if (must.status === "conflict" || must.budget.used > budget) return { status: must.status === "conflict" ? "conflict" : "tooSmall", items: [], ms: 0 };
  const all = at(ENOUGH);
  const index = new Map(input.history.map(({ entryId }, place) => [entryId, place]));
  const contentOf = (id) => input.history[index.get(id)].content;
  const start = performance.now();
  const callers = new Map(input.history.flatMap(({ entryId, content }) => content.parts.flatMap((part) => (part.kind === "toolCall" ? [[part.callId, entryId]] : []))));
  const groups = new Map();
  // A summary is `repeated` only because without a budget all it was made from is there.
  for (const item of [...all.included, ...all.omitted.filter(({ reason }) => reason === "repeated")]) {
    const key = callers.get(contentOf(item.entryId).result?.callId) ?? item.entryId;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  const recent = [...groups.values()].sort((one, two) => index.get(two.at(-1).entryId) - index.get(one.at(-1).entryId));
  const question = input.history.at(-1);
  const scores = scoresOf ? scoresOf(recent.map((items) => [...new Set(items.map(({ entryId }) => entryId))].flatMap((id) => wordsOf(contentOf(id)))), wordsOf(question.content)) : recent.map(() => 0);
  const order = recent.map((items, place) => ({ items, score: scores[place] })).sort((one, two) => two.score - one.score);
  let items = must.included;
  for (const { items: more } of order) {
    // A whole entry takes the place of the piece of it that had to be in.
    const next = [...items.filter((item) => !more.some(({ entryId }) => entryId === item.entryId)), ...more];
    if (sum(next).upTo <= budget) items = next;
  }
  return { status: "planned", items, ms: performance.now() - start };
}

function compiled(input, budget) {
  const start = performance.now();
  const plan = planOf({ ...input, budget: { ...input.budget, window: budget } });
  return { status: plan.status, items: plan.status === "planned" ? plan.included : [], ms: performance.now() - start, plan };
}

export const strategiesFor = ({ bm25: options }) => ({
  // Its time would be that of the compiler, not of Pi.
  A(input) {
    const { included, omitted, host } = planOf({ ...input, notes: [], directives: [], budget: { ...input.budget, window: ENOUGH } });
    return { status: "sent", items: [...included, ...omitted].filter((item) => item.host === "sent" || item.host === "edited"), ms: null, tokens: host.tokens };
  },
  B: (input, budget) => simple(input, budget),
  C: (input, budget) => simple(input, budget, (documents, query) => bm25(documents, query, options)),
  D: (input, budget) => compiled({ ...input, notes: [] }, budget),
  E: compiled,
});

/** One question under one strategy: which evidence is there, and what else is. */
export function outcomeOf(question, raw, budget, { status, items, ms, tokens = sum(items) }) {
  const texts = items.filter(({ note }) => !note).map((item) => ({ text: textOf(raw, item), isMarked: (item.outdatedBy ?? []).length > 0 }));
  const isIn = ({ quote }) => texts.some(({ text }) => text.includes(quote));
  return {
    name: question.name, status, ms, tokens, isOver: tokens.upTo > budget,
    missing: question.gold.filter((mark) => !isIn(mark)).map(({ quote }) => quote), gold: question.gold.length,
    forbidden: question.not.map((mark) => ({ why: mark.why, isIn: isIn(mark) })),
    replaced: question.replaced.map(({ old, now }) => ({ isCurrent: texts.some(({ text, isMarked }) => !isMarked && text.includes(old.quote)), isAlone: !isIn(now) })),
  };
}

export const quantile = (values, part) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * part) - 1)];
/** Null of nothing, which is shown as N/A: never as 0, and never as all of it. */
const ratio = (count, of) => (of === 0 ? null : { count, of });

/** The figures of the manifest over the outcomes of one strategy and budget. */
export function summaryOf(outcomes) {
  const forbidden = outcomes.flatMap((one) => one.forbidden);
  const replaced = outcomes.flatMap((one) => one.replaced);
  const current = replaced.filter(({ isCurrent }) => isCurrent);
  // Of a question without a plan nothing was used, which would look like little.
  const used = outcomes.filter(({ status }) => status === "planned" || status === "sent").map(({ tokens }) => tokens);
  const gold = outcomes.reduce((all, one) => all + one.gold, 0);
  return {
    fullSupport: ratio(outcomes.filter(({ missing }) => missing.length === 0).length, outcomes.length),
    evidence: ratio(gold - outcomes.reduce((all, { missing }) => all + missing.length, 0), gold),
    forbidden: Object.fromEntries(["otherBranch", "otherProject", "later", "excluded"].map((why) => { const marked = forbidden.filter((one) => one.why === why); return [why, ratio(marked.filter(({ isIn }) => isIn).length, marked.length)]; })),
    replacedAsCurrent: ratio(current.length, replaced.length), withoutNewOne: ratio(current.filter(({ isAlone }) => isAlone).length, replaced.length),
    noPlan: ratio(outcomes.length - used.length, outcomes.length), overBudget: ratio(outcomes.filter(({ isOver }) => isOver).length, outcomes.length),
    tokens: used.length === 0 ? null : { estimate: quantile(used.map(({ estimate }) => estimate), 0.5), upTo: quantile(used.map(({ upTo }) => upTo), 0.5) },
    failed: outcomes.filter(({ missing }) => missing.length > 0).map(({ name }) => name),
  };
}
