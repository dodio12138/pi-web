// Plans of the past made again, and simple ways to choose beside them
// (M3-ADR-0044). Nothing is sent or changed, and no model is asked.
//
//   node --no-warnings --experimental-strip-types scripts/context-replay.mjs
//     plans the corpus again and compares with test/fixtures/replay/plans.json; --write records it anew
//   ... context-replay.mjs compare [--all]
//     the five ways side by side; without --all the sessions that were held back stay out
//   Both take --corpus <folder> for another set than test/fixtures/replay: one with a manifest.yaml of its own, such as test/fixtures/replay-2.
//   ... context-replay.mjs digest [--reversed]
//     one digest over the plans of the corpus and of random sessions, for another process to compare
//   ... context-replay.mjs record --studio <root> --session <id> --branch <id> --at <entry> --budget <tokens> [--project <id>] [--lock <node or note>]... [--exclude <node or note>]...
//     prints a record of this plan: IDs, sizes and reasons, and no text
//   ... context-replay.mjs again <record.json> --studio <root> [--project <id>]
//     plans it again from the Studio, so what was deleted or taken out cannot be replayed
//
// Exit codes: 0 the same, or the rules have another version; 1 it is different, and nothing explains it; 2 the command line is wrong; 3 there is no answer, or the input is another one.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { planContext } from "../src/context/index.ts";
import { COUNTER_RULES } from "../src/context/tokens.ts";
import { PLAN_RULES, planOf } from "../src/context/plan.ts";
import { GRAPH_RULES } from "../src/context/graph.ts";
import { StudioError } from "../src/index.ts";
import { piSessions } from "../../studio-adapter-pi/src/index.ts";
import { REPLAY, corpusDigest, inputFor, rawEntries, readCorpus, readManifest } from "../test/support/replay-corpus.mjs";
import { randomCase } from "../test/support/replay-random.mjs";
import { digestOf, plannedCorpus, recordOf, rulesText, verdictOf } from "../test/support/replay-record.mjs";
import { outcomeOf, quantile, strategiesFor, summaryOf } from "../test/support/replay-strategies.mjs";
import { seededRandom } from "../test/support/random.mjs";

const RULES = rulesText({ plan: PLAN_RULES, nodes: GRAPH_RULES, counter: COUNTER_RULES });
const TIMES = 5;

/** Plans the whole corpus again. `plans`: what was recorded. `digest`: that of the corpus. */
export function replayCorpus(plans, corpus, { budgets }, digest = corpusDigest()) {
  const found = [];
  const seen = new Set();
  for (const { name, plan } of plannedCorpus(corpus, budgets)) {
    seen.add(name);
    const before = plans.cases[name] ?? { digest: null, rows: [] };
    found.push({ name, ...verdictOf({ before, now: recordOf(plan), rules: [plans.rules, rulesText(plan.rules)], input: [plans.corpus, digest] }) });
  }
  for (const name of Object.keys(plans.cases)) if (!seen.has(name)) found.push({ name, status: "otherInput", said: "This question is not there any more." });
  return found;
}
const plansOf = (folder) => new URL("plans.json", folder);
export const readPlans = (folder = REPLAY) => JSON.parse(readFileSync(plansOf(folder), "utf8"));

/** One digest over many plans. The order in which they are made, and in which each object has its keys, must not matter. */
export function digestOfAll({ budgets, random }, isReversed) {
  const generator = seededRandom();
  const inputs = [...readCorpus().flatMap((session) => session.questions.flatMap(({ leaf, directives }) => budgets.map((budget) => inputFor(session, leaf, directives, budget)))), ...Array.from({ length: random.sessions }, () => randomCase(generator).input)];
  const turned = (value) => (Array.isArray(value) ? value.map(turned) : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, turned(item)])) : value);
  const digestAt = (input) => {
    try { return digestOf(planOf(isReversed ? turned(input) : input)); } catch (error) {
      if (error.code !== "PLAN_INVALID") throw error;
      return error.code;
    }
  };
  const digests = isReversed ? inputs.reverse().map(digestAt).reverse() : inputs.map(digestAt);
  return digestOf(digests);
}

/** The outcomes of every strategy at every budget, over these sessions. */
export function compare(corpus, manifest) {
  const strategies = strategiesFor(manifest);
  return manifest.budgets.flatMap((budget) => Object.entries(strategies).map(([strategy, choose]) => ({
    budget, strategy,
    outcomes: corpus.flatMap((session) => session.questions.map((question) => {
      const input = inputFor(session, question.leaf, question.directives, budget);
      const runs = Array.from({ length: TIMES }, () => choose(input, budget));
      return { ...outcomeOf(question, rawEntries(session.lines), budget, runs[0]), times: runs.map(({ ms }) => ms) };
    })),
  })));
}

const shown = (ratio) => (ratio === null ? "N/A" : `${ratio.count}/${ratio.of}`);
export function comparisonLines(results, budgets) {
  const lines = ["| 预算 | 方法 | 全部证据 | 证据 | 别的分支 | 别的项目 | 以后的 | 排除的 | 旧决定当作现行（新的也不在） | 没有计划 | 超出预算 | Token 中位数 estimate / upTo | 毫秒 p50 / p95（样本） |", `|${"---|".repeat(13)}`];
  for (const { budget, strategy, outcomes } of results) {
    const { fullSupport, evidence, forbidden, replacedAsCurrent, withoutNewOne, noPlan, overBudget, tokens } = summaryOf(outcomes);
    const times = outcomes.flatMap((one) => one.times).filter((ms) => ms !== null);
    lines.push(`| ${budget} | ${strategy} | ${shown(fullSupport)} | ${shown(evidence)} | ${Object.values(forbidden).map(shown).join(" | ")} | ${shown(replacedAsCurrent)}（${shown(withoutNewOne)}） | ${shown(noPlan)} | ${shown(overBudget)} | ${tokens ? `${tokens.estimate} / ${tokens.upTo}` : "N/A"} | ${times.length === 0 ? "N/A" : `${quantile(times, 0.5).toFixed(2)} / ${quantile(times, 0.95).toFixed(2)}（${times.length}）`} |`);
  }
  const at = (budget, strategy) => results.find((one) => one.budget === budget && one.strategy === strategy).outcomes;
  lines.push("", "| 预算 | 比较 | 只有前者全部在 | 只有后者全部在 | 题数 |", "|---|---|---|---|---|");
  for (const budget of budgets) for (const [one, two] of [["D", "B"], ["D", "C"], ["E", "D"]]) {
    const [first, second] = [at(budget, one), at(budget, two)];
    const only = (mine, other) => mine.filter(({ missing }, index) => missing.length === 0 && other[index].missing.length > 0).map(({ name }) => name);
    const listed = (names) => `${names.length}${names.length > 0 ? `：${names.join("、")}` : ""}`;
    lines.push(`| ${budget} | ${one} 与 ${two} | ${listed(only(first, second))} | ${listed(only(second, first))} | ${first.length} |`);
  }
  lines.push("", `| 题目：缺证据的方法 | ${budgets.join(" | ")} |`, `|---|${budgets.map(() => "---|").join("")}`);
  for (const [index, { name }] of results[0].outcomes.entries()) {
    const failing = budgets.map((budget) => results.filter((one) => one.budget === budget && one.outcomes[index].missing.length > 0).map(({ strategy }) => strategy).join(" "));
    if (failing.some(Boolean)) lines.push(`| ${name} | ${failing.map((one) => one || "—").join(" | ")} |`);
  }
  return lines;
}

const TEXT = { type: "string" };
const LIST = { type: "string", multiple: true };
const COMMANDS = {
  corpus: { write: { type: "boolean" }, corpus: TEXT }, compare: { all: { type: "boolean" }, corpus: TEXT }, digest: { reversed: { type: "boolean" } },
  record: { studio: TEXT, session: TEXT, branch: TEXT, at: TEXT, budget: TEXT, project: TEXT, lock: LIST, exclude: LIST }, again: { studio: TEXT, project: TEXT },
};
const NEEDS = { record: ["studio", "session", "branch", "at", "budget"], again: ["studio"] };

async function recordSession({ input, studio, project = null }) {
  const plan = await planContext({ studioRoot: studio, host: piSessions, projectId: project, ...input });
  // What the notes were is in the rows; this says at once that they are others now.
  const notes = [...plan.included, ...plan.omitted].flatMap(({ note }) => (note ? [`${note.noteId} r${note.revision} ${note.state}`] : [])).sort().join(", ") || "no notes";
  return { rules: rulesText(plan.rules), input, notes, ...recordOf(plan) };
}

/** `out` takes what is to be read. Gives the exit code. */
export async function main(argv, { out, err }) {
  const [command, rest] = argv[0] in COMMANDS ? [argv[0], argv.slice(1)] : ["corpus", argv];
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({ args: rest, options: COMMANDS[command], allowPositionals: true }));
    const isRight = (NEEDS[command] ?? []).every((name) => values[name]) && positionals.length === (command === "again" ? 1 : 0) && /^\d{1,12}$/.test(values.budget ?? "0");
    if (!isRight) throw new TypeError("These options do not go together.");
  } catch (error) {
    err(`${error.message}\n`);
    return 2;
  }
  const folder = values.corpus ? pathToFileURL(`${resolve(values.corpus)}${sep}`) : REPLAY;
  const manifest = readManifest(folder);
  if (command === "digest") {
    out(`${digestOfAll(manifest, values.reversed)}\n`);
    return 0;
  }
  if (command === "compare") {
    const corpus = readCorpus(folder).filter(({ name }) => values.all || !manifest.corpus.heldOut.includes(name.slice(0, 3)));
    out(`${[`Node ${process.version}, ${process.platform} ${process.arch}, ${RULES}, ${corpusDigest(folder)}`, "", ...comparisonLines(compare(corpus, manifest), manifest.budgets)].join("\n")}\n`);
    return 0;
  }
  if (command === "corpus") {
    if (values.write) {
      const cases = Object.fromEntries([...plannedCorpus(readCorpus(folder), manifest.budgets)].map(({ name, plan }) => [name, recordOf(plan)]));
      writeFileSync(plansOf(folder), `${JSON.stringify({ corpus: corpusDigest(folder), rules: RULES, cases }, null, 1)}\n`);
      out(`Recorded ${Object.keys(cases).length} plans.\n`);
      return 0;
    }
    const found = replayCorpus(readPlans(folder), readCorpus(folder), manifest, corpusDigest(folder));
    const count = (status) => found.filter((one) => one.status === status).length;
    for (const { name, status, said } of found) if (status !== "same") out(`${name}: ${said}\n`);
    out(`${found.length} plans: ${count("same")} the same, ${count("different")} different, ${count("otherRules")} by other rules, ${count("otherInput")} of another corpus.\n`);
    return count("different") > 0 ? 1 : count("otherInput") > 0 ? 3 : 0;
  }
  try {
    if (command === "record") {
      const { session: sessionId, branch: branchId, at: cutoffEntryId, budget, lock = [], exclude = [] } = values;
      const directives = [...lock.map((id) => ({ id, mode: "lock" })), ...exclude.map((id) => ({ id, mode: "exclude" }))];
      out(`${JSON.stringify(await recordSession({ ...values, input: { sessionId, branchId, cutoffEntryId, directives, budget: { window: Number(budget), fixed: 0, reserve: 0 } } }), null, 1)}\n`);
      return 0;
    }
    const before = JSON.parse(readFileSync(positionals[0], "utf8"));
    const now = await recordSession({ ...values, input: before.input });
    const { status, said } = verdictOf({ before, now, rules: [before.rules, now.rules], input: [before.notes, now.notes] });
    out(`${said}\n`);
    return { same: 0, otherRules: 0, different: 1, otherInput: 3 }[status];
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    err(`${error.code}: ${error.message}\n`);
    return 3;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2), { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) });
