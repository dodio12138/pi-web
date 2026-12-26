// ST-305, C09 and the hard gates of M3: the corpus and random sessions, planned
// again and looked at from the session files. Quality is reported by
// scripts/context-replay.mjs and never decides whether this passes.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { digestOfAll, main, readPlans, replayCorpus } from "../scripts/context-replay.mjs";
import { entry, header, reply, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { createSourceSpan } from "../src/index.ts";
import { addNote, planContext, readOutline, removeSession, reviseNote } from "../src/context/index.ts";
import { planOf } from "../src/context/plan.ts";
import { verifyPlan } from "../src/context/plan-verify.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { contextSetting } from "./support/contexts.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { BRANCH, SESSION, noteId } from "./support/plans-of-sessions.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { REPLAY, REPLAY_2, corpusDigest, inputFor, rawEntries, readCorpus, readManifest, wrongMarks } from "./support/replay-corpus.mjs";
import { brokenGates } from "./support/replay-gates.mjs";
import { randomCase } from "./support/replay-random.mjs";
import { digestOf, firstDifference, plannedCorpus, recordOf, rulesText, verdictOf } from "./support/replay-record.mjs";
import { bm25, outcomeOf, strategiesFor, summaryOf } from "./support/replay-strategies.mjs";

const manifest = readManifest();
const corpus = readCorpus();
/** Both sets (M3-ADR-0046), each with a manifest and recorded plans of its own. */
const SETS = [REPLAY, REPLAY_2].map((folder) => ({ folder, corpus: readCorpus(folder), manifest: readManifest(folder) }));
const session = (name) => corpus.find((one) => one.name.startsWith(name));

test("ST-305: every mark of the corpus stands where it says, and the manifest is about this corpus", () => {
  for (const { folder, corpus: sessions, manifest: { corpus: said } } of SETS) {
    assert.deepEqual(wrongMarks(sessions), []);
    assert.equal(said.digest, corpusDigest(folder), "a changed corpus is another version: say so in the manifest's changes");
    assert.deepEqual([sessions.length, ...new Set(sessions.map(({ questions }) => questions.length))], [said.sessions, said.questionsEach]);
  }
  assert.equal(manifest.corpus.heldOut.length * 3, corpus.length);
  const wrongWith = (name, change) => {
    const copy = structuredClone(corpus);
    change(copy.find((one) => one.name.startsWith(name)));
    return wrongMarks(copy).length;
  };
  for (const [name, change] of [
    ["s01", ({ questions }) => { questions[0].gold[0].quote += "x"; }], ["s01", ({ questions }) => { questions[0].gold[0].entryId = "u5"; }], ["s01", ({ questions }) => { questions[0].gold = []; }],
    ["s01", ({ questions }) => { questions[1].ask += questions[1].gold[0].quote; }], ["s02", ({ questions }) => { questions[0].replaced[0].old.entryId = "u8"; }], ["s02", ({ notes }) => { notes[0].quote = "。"; }],
    ["s07", ({ questions }) => { questions[0].not[0].entryId = "u3"; }], ["s07", ({ questions }) => { questions[3].not[1].why = "otherBranch"; }], ["s08", ({ questions }) => { questions[0].not[0].entryId = "s09-two-projects-lantern/u3"; }],
    ["s11", ({ questions }) => { questions[1].directives = []; }],
  ]) assert.ok(wrongWith(name, change) > 0, `${name}: ${change}`);
});

const gatesOf = ({ raw, leaf, input, budget }, plan) => brokenGates({ raw, leaf, notes: input.notes, directives: input.directives, budget, sessionId: SESSION }, plan);

test("ST-305, C02, C04, C05: no plan of the corpus or of a random session breaks a hard gate", { timeout: 60_000 }, (t) => {
  let count = 0;
  for (const { name, session: { lines }, question, budget, input, plan } of SETS.flatMap((set) => [...plannedCorpus(set.corpus, set.manifest.budgets)])) {
    const raw = rawEntries(lines);
    verifyPlan(input, plan);
    assert.deepEqual(gatesOf({ raw, leaf: question.leaf, input, budget }, plan), [], name);
    const without = { ...input, notes: [] };
    assert.deepEqual(gatesOf({ raw, leaf: question.leaf, input: without, budget }, planOf(without)), [], `${name} without notes`);
    // Not even in a title of what is left out, unless the person may see it and only keeps it from the model.
    const text = JSON.stringify(plan);
    for (const { why, quote } of question.not) if (why !== "excluded") assert.ok(!text.includes(quote), `${name}: ${quote}`);
    assert.ok(outcomeOf(question, raw, budget, { ...plan, items: plan.included, ms: 0 }).forbidden.every(({ isIn }) => !isIn), name);
    count += 2;
  }
  assert.equal(count, 2 * 3 * SETS.reduce((sum, set) => sum + set.manifest.corpus.sessions * set.manifest.corpus.questionsEach, 0));

  t.diagnostic(`seed ${SEED}`);
  const random = seededRandom();
  const seen = {};
  for (let round = 0; round < manifest.random.sessions; round += 1) {
    const one = randomCase(random);
    let plan;
    try {
      plan = planOf(one.input);
    } catch (error) {
      // Locked and excluded at once, which is said and gives no plan.
      assert.equal(error.code, "PLAN_INVALID");
      seen.refused = (seen.refused ?? 0) + 1;
      continue;
    }
    verifyPlan(one.input, plan);
    assert.deepEqual(gatesOf({ raw: rawEntries(one.lines), ...one }, plan), [], `round ${round}`);
    seen[plan.status] = (seen[plan.status] ?? 0) + 1;
  }
  assert.ok(["planned", "tooSmall", "conflict", "refused"].every((key) => seen[key] > 5), JSON.stringify(seen));
});

test("ST-305: each hard gate notices a plan that breaks it", () => {
  const { lines, notes } = session("s11");
  const raw = rawEntries(lines);
  const broken = (leaf, directives, change, budget = 2048) => {
    const input = inputFor({ lines, notes }, leaf, directives, budget);
    const plan = planOf(input);
    assert.deepEqual(gatesOf({ raw, leaf, input, budget }, plan), []);
    change(plan);
    return [...new Set(gatesOf({ raw, leaf, input, budget }, plan).map((one) => one.split(":")[0]))];
  };
  const whole = (entryId, shape = "message") => ({ nodeId: `node1:${SESSION}:${entryId}:-:-:${shape}`, entryId, title: null, reason: "recent", tokens: { estimate: 0, upTo: 0 }, host: "sent", fidelity: "raw" });
  const drop = (plan, entryId) => { plan.included = plan.included.filter((item) => item.entryId !== entryId); };
  assert.deepEqual(broken("q-speed", [], (plan) => plan.included.push(whole("q-strike"))), ["scope"], "the question beside it");
  assert.deepEqual(broken("q-speed", [], (plan) => { plan.omitted[0].entryId = "q-strike"; }), ["scope"], "left out, but named");
  assert.deepEqual(broken("q-speed", [], (plan) => { plan.included[0].nodeId = plan.included[0].nodeId.replace("ses_3", "ses_4"); }), ["scope"]);
  assert.deepEqual(broken("q-locked", [{ mode: "lock", entryId: "u4", quote: "减八" }], (plan) => drop(plan, "u4")), ["directives"]);
  const exclude = [{ mode: "exclude", entryId: "u2", quote: null }];
  assert.deepEqual(broken("q-private", exclude, (plan) => plan.included.push(whole("u2"))), ["directives"]);
  assert.deepEqual(broken("q-private", exclude, (plan) => plan.included.push(whole("c1", "summary"))), ["directives"], "a summary of it");
  assert.deepEqual(broken("q-strike", [{ mode: "exclude", entryId: "u7", quote: null }], (plan) => { plan.included.push(plan.omitted.find(({ note, entryId }) => note && entryId === "u7")); }, 1e5), ["directives"], "a note on it");
  assert.deepEqual(broken("q-speed", [], (plan) => { plan.included = [whole("a6")]; }), ["toolGroups"]);
  assert.deepEqual(broken("q-speed", [], (plan) => { plan.included = [whole("r1", "toolResult")]; }), ["toolGroups"]);
  assert.deepEqual(broken("q-speed", [], (plan) => { plan.included.at(-1).tokens.upTo += 2048; }), ["budget"]);
  assert.deepEqual(broken("q-speed", [], (plan) => { plan.included.find(({ title }) => title).title = "没有说过"; }), ["quotes"]);
  const lock = [{ mode: "lock", entryId: "a4w", quote: "以前每次重建" }];
  const other = session("s01");
  const input = inputFor(other, "q-length", lock, 512);
  const piece = (change) => {
    const plan = planOf(input);
    change(plan.included.find(({ entryId, fidelity }) => entryId === "a4w" && fidelity === "excerpt"));
    return gatesOf({ raw: rawEntries(other.lines), leaf: "q-length", input: { ...input, directives: [] }, budget: 512 }, plan).map((one) => one.split(":")[0]);
  };
  assert.deepEqual(piece(() => {}), []);
  for (const change of [(item) => { item.nodeId = item.nodeId.replace(/:0-/, ":1-"); }, (item) => { item.tokens = { estimate: 1, upTo: 1 }; }]) assert.ok(piece(change).includes("quotes"));
});

test("ST-305, C02: at every entry the plan is what it would have been before anything later was written", () => {
  let count = 0;
  for (const { lines, notes } of corpus) {
    for (const [index, { id }] of lines.entries()) {
      if (index === 0) continue;
      const planAt = (some) => planOf(inputFor({ lines: some, notes }, id, [], 2048));
      const plan = planAt(lines);
      assert.equal(JSON.stringify(plan), JSON.stringify(planAt(lines.slice(0, index + 1))), id);
      count += 1;
    }
  }
  assert.ok(count > 600, `${count}`);
});

test("ST-305, C02, C03, C08: read from the Studio, in whatever order it was filled, every plan is the same, and no other project gets one", { timeout: 180_000 }, async (t) => {
  const { studioRoot, at, projects, file, assign, record } = await contextSetting(t, ["harbor", "lantern", "orbit"]);
  // The last first, so that no order of the corpus is that of the database.
  for (const { name, project, lines, notes: own, questions } of corpus.toReversed()) {
    // One more on the first question, a branch of its own that no other plan may know of.
    const notes = [...own, { id: "beside", entryId: questions[0].leaf, quote: questions[0].ask, text: "只在这条分支", kind: null, state: "confirmed" }];
    const { sessionId } = await assign(file(lines, `${name}.jsonl`), project);
    await record(sessionId);
    const of = { ...at, projectId: projects[project], sessionId };
    const ids = new Map();
    const linked = (list = []) => list.map((id) => ids.get(id));
    for (const { id, text, kind, state, supersedes, contradicts, entryId, quote } of notes) {
      const { texts: [said] } = rawEntries(lines).get(entryId);
      const startByte = Buffer.byteLength(said.slice(0, said.indexOf(quote)));
      const span = createSourceSpan(Buffer.from(said), { target: { kind: "sessionText", sessionId, entryId, blockIndex: 0 }, startByte, endByte: startByte + Buffer.byteLength(quote) });
      ids.set(id, (await addNote({ ...of, by: "human", on: { span }, change: { text, kind, state, supersedes: linked(supersedes), contradicts: linked(contradicts) }, apply: true })).noteId);
    }
    /** With the names that the corpus gives, which are the only thing that is random. */
    const named = (plan, branchId) => [[sessionId, SESSION], [branchId, BRANCH], ...[...ids.values()].map((id, index) => [id, noteId(index + 1)])].reduce((text, [from, to]) => text.replaceAll(from, to), JSON.stringify(plan));
    const real = (id) => [...ids.values()].reduce((text, own, index) => text.replaceAll(noteId(index + 1), own), id.replaceAll(SESSION, sessionId));
    // With notes at every entry: one that came later must not say that something is superseded already.
    const cuts = [...questions, ...(own.length > 0 ? lines.slice(1).filter(({ id }) => !id.startsWith("q-")).map(({ id }) => ({ leaf: id, directives: [] })) : [])];
    for (const { leaf, directives } of cuts) {
      const input = inputFor({ lines, notes }, leaf, directives, 2048);
      const { branchId } = await readOutline({ ...of, entryId: leaf });
      const options = { ...of, branchId, cutoffEntryId: leaf, budget: input.budget, directives: input.directives.map(({ id, mode }) => ({ id: real(id), mode })) };
      assert.equal(named(await planContext(options), branchId), JSON.stringify(planOf(input)), `${name} at ${leaf}`);
      if (!leaf.startsWith("q-")) continue;
      for (const [other, projectId] of Object.entries(projects)) if (other !== project) await assertCodeAsync(planContext({ ...options, projectId }), "NOT_FOUND_OR_DENIED");
    }
  }
  assert.ok(studioRoot);
});

test("ST-305, C09: the recorded plans come out the same, here and in another process that takes everything in another order", { timeout: 60_000 }, async () => {
  for (const { folder, corpus: sessions, manifest: said } of SETS) {
    assert.deepEqual(replayCorpus(readPlans(folder), sessions, said, corpusDigest(folder)).filter(({ status }) => status !== "same"), []);
    assert.equal(Object.keys(readPlans(folder).cases).length, said.corpus.sessions * said.corpus.questionsEach * 3);
  }
  const script = fileURLToPath(new URL("../scripts/context-replay.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ["--no-warnings", "--experimental-strip-types", script, "digest", "--reversed"], { env: { ...process.env, TZ: "Asia/Kolkata", LANG: "tr_TR.UTF-8", LC_ALL: "tr_TR.UTF-8" } });
  assert.equal(stdout.trim(), digestOfAll(manifest, false));
  let said = "";
  assert.equal(await main(["corpus", "--corpus", fileURLToPath(REPLAY_2)], { out: (text) => { said += text; }, err: assert.fail }), 0);
  assert.match(said, /^(\d+) plans: \1 the same, /, "the command takes the other set, too");
});

test("ST-305: replaying says the first difference, and takes neither other rules nor another input for a fault", () => {
  const { question, input, plan } = plannedCorpus([session("s02")], [512]).next().value;
  const before = recordOf(plan);
  const now = recordOf(planOf({ ...input, budget: { ...input.budget, window: 600 } }));
  assert.equal(firstDifference(before, before), null);
  assert.match(firstDifference(before, now), /^line 2\n {2}recorded: budget .*"window":512.*\n {2}now: {6}budget .*"window":600/);
  assert.match(firstDifference(before, { ...before, rows: before.rows.slice(0, -1) }), /now: {6}\(nothing\)$/);
  assert.match(firstDifference(before, { ...before, digest: digestOf(1) }), /only a title/);
  const said = (more) => verdictOf({ before, now, rules: ["1", "1"], ...more });
  assert.deepEqual([said({}).status, said({ rules: ["1", "2"] }).status, said({ input: ["a", "b"] }).status, said({ now: before }).status], ["different", "otherRules", "otherInput", "same"]);
  assert.match(said({ rules: ["1", "2"] }).said, /The rules are others now: 1, then 2\. First difference: line 2/);
  // Everything that a plan says is in its rows, apart from titles and text.
  const [changed] = [structuredClone(plan)];
  for (const change of [(one) => { one.included[0].reason = "priority"; }, (one) => { one.included[0].tokens.estimate += 1; }, (one) => { one.omitted[0].host = "edited"; }, (one) => { one.omitted.pop(); }, (one) => { one.included.reverse(); }]) {
    const copy = structuredClone(changed);
    change(copy);
    assert.notDeepEqual(recordOf(copy).rows, before.rows, `${change}`);
  }
  assert.ok(plan.included.some(({ title }) => title === question.ask));
  assert.doesNotMatch(JSON.stringify(before), /[\u4e00-\u9fff]/, "no text of the session");

  const plans = { corpus: corpusDigest(), rules: rulesText(plan.rules), cases: { "s02/format@512": now, gone: before } };
  const statuses = (more) => replayCorpus({ ...plans, ...more }, [{ ...session("s02"), questions: [question] }], { budgets: [512] }).map(({ status }) => status);
  assert.deepEqual([statuses({}), statuses({ rules: "plan 1, nodes 1, counter 1" }), statuses({ corpus: "" })], [["different", "otherInput"], ["otherRules", "otherInput"], ["otherInput", "otherInput"]]);
});

test("ST-305: a session of the Studio is recorded without its text and replayed, as long as it may be read", async (t) => {
  const { studioRoot, at, projects, file, assign, record } = await contextSetting(t, ["harbor"]);
  const { lines } = session("s02");
  const { sessionId } = await assign(file(lines), "harbor");
  await record(sessionId);
  const { branchId } = await readOutline({ ...at, projectId: projects.harbor, sessionId, entryId: "q-format" });
  const run = async (args, code) => {
    let written = "";
    const add = (text) => { written += text; };
    assert.equal(await main([...args, "--studio", studioRoot], { out: add, err: add }), code, written);
    return written;
  };
  const { nodeId } = (await planContext({ ...at, projectId: projects.harbor, sessionId, branchId, cutoffEntryId: "q-format", directives: [], budget: { window: 1e6 } })).included[0];
  const text = await run(["record", "--session", sessionId, "--branch", branchId, "--at", "q-format", "--budget", "2048", "--exclude", nodeId, "--project", projects.harbor], 0);
  assert.doesNotMatch(text, /[\u4e00-\u9fff]|studio-storage/, "neither text nor a path");
  const path = join(temporaryDirectory(t), "record.json");
  writeFileSync(path, text);
  assert.equal(await run(["again", path, "--project", projects.harbor], 0), "The same.\n");
  const kept = JSON.parse(text);
  writeFileSync(path, JSON.stringify({ ...kept, rows: kept.rows.with(3, "+ x") }));
  assert.match(await run(["again", path], 1), /First difference: line 4\n {2}recorded: \+ x\n {2}now: /);
  writeFileSync(path, JSON.stringify({ ...kept, rules: "plan 0", rows: [] }));
  assert.match(await run(["again", path], 0), /The rules are others now: plan 0, then plan 2/);
  writeFileSync(path, text);
  const { noteId: added } = await addNote({ ...at, projectId: projects.harbor, sessionId, by: "human", on: { nodeId }, change: { text: "新的" }, apply: true });
  assert.match(await run(["again", path], 3), /The input is another one now: no notes, then note_/);
  await reviseNote({ studioRoot, projectId: projects.harbor, noteId: added, by: "human", change: { state: "invalid" }, apply: true });
  assert.match(await run(["again", path], 3), /r2 invalid/);
  await removeSession({ studioRoot, sessionId, apply: true });
  assert.match(await run(["again", path, "--project", projects.harbor], 3), /^NOT_FOUND_OR_DENIED/);
  for (const wrong of [["record"], ["again"], ["corpus", "--no-such"], ["record", "--session", sessionId, "--branch", branchId, "--at", "x", "--budget", "-1"]]) await run(wrong, 2);
});

test("ST-305: the simple ways choose as the manifest says, and keep to the same rules", () => {
  const call = (id, parent, name) => reply(id, parent, "", { content: [{ type: "text", text: "看" }, { type: "toolCall", id: name, name: "read", arguments: {} }] });
  const result = (id, parent, name, text) => entry("message", id, parent, { message: { role: "toolResult", toolCallId: name, toolName: "read", content: [{ type: "text", text }], isError: false } });
  const lines = [header(), user("u1", null, "引擎用什么"), reply("a1", "u1", "引擎用 Vulkan 渲染"), call("a2", "a1", "k"), result("r2", "a2", "k", "长".repeat(200)), entry("compaction", "c", "r2", { summary: "丢了", firstKeptEntryId: "a2", tokensBefore: 1 }), reply("a3", "c", "天气不错"), user("q", "a3", "vulkan 吗")];
  const { A, B, C, D, E } = strategiesFor(manifest);
  const input = inputFor({ lines, notes: [] }, "q", [], 0);
  const ids = ({ items }) => items.map(({ entryId }) => entryId).sort();
  assert.deepEqual(ids(A(input)), ["a2", "a3", "c", "q", "r2"], "what the summary replaced is not sent");
  const enough = B(input, 1e6);
  assert.deepEqual(ids(enough), ["a1", "a2", "a3", "c", "q", "r2", "u1"]);
  const cost = (id) => enough.items.find(({ entryId }) => entryId === id).tokens.upTo;
  const room = (...some) => some.reduce((all, id) => all + cost(id), 0);
  assert.deepEqual(ids(B(input, room("q", "a3"))), ["a3", "q"]);
  assert.deepEqual(ids(B(input, room("q", "u1"))), ["a3", "q"], "the newest, not the one that fills it");
  assert.deepEqual(ids(B(input, room("q", "a3", "u1"))), ["a3", "q", "u1"], "what does not fit is skipped, the tool group as one");
  assert.deepEqual(ids(C(input, room("q", "a1"))), ["a1", "q"], "the one with the word");
  assert.deepEqual(ids(C(input, room("q", "a1", "a3"))), ["a1", "a3", "q"], "then the newest");
  for (const choose of [B, C, D, E]) assert.deepEqual([choose(input, cost("q") - 1).status, choose(input, cost("q") - 1).items], ["tooSmall", []]);
  const directed = (mode, entryId) => inputFor({ lines, notes: [] }, "q", [{ mode, entryId, quote: null }], 0);
  for (const choose of [B, C, D, E]) {
    assert.ok(ids(choose(directed("lock", "u1"), room("q", "u1"))).includes("u1"));
    const without = ids(choose(directed("exclude", "u1"), 1e6));
    assert.ok(!without.includes("u1") && !without.includes("c") && without.includes("a1"), `${without}`);
  }
  assert.ok(ids(A(directed("exclude", "a3"))).includes("a3"), "Pi knows no exclusion");
  const noted = inputFor({ lines, notes: [{ id: "n1", entryId: "a1", quote: "Vulkan", state: "invalid" }] }, "q", [], 0);
  assert.deepEqual([A, B, C, D, E].map((choose) => choose(noted, 1e6).items.some(({ entryId }) => entryId === "a1")), [false, true, true, true, false], "only E knows the notes");

  // Worked out by hand: three documents, and one of them has the word.
  const [one, none, twice] = bm25([["x", "y"], ["y", "y"], ["x", "x"]], ["x"], { k1: 1.2, b: 0.75 });
  const idf = Math.log(1 + 1.5 / 2.5);
  assert.deepEqual([one, none, twice].map((score) => score.toFixed(6)), [idf * 2.2 / 2.2, 0, idf * 4.4 / 3.2].map((score) => score.toFixed(6)));
});

test("ST-305: the figures count what is there, over what was asked, and nothing is N/A", () => {
  const lines = [header(), user("u1", null, "旧的是一"), user("u2", "u1", "新的是二"), user("q", "u2", "问")];
  const raw = rawEntries(lines);
  const mark = (entryId, quote) => ({ entryId, quote });
  const question = { name: "x/1", gold: [mark("u1", "是一"), mark("u2", "是二")], not: [{ why: "excluded", ...mark("u1", "旧的") }], replaced: [{ old: mark("u1", "旧的"), now: mark("u2", "新的") }] };
  const item = (entryId, more) => ({ nodeId: `node1:${SESSION}:${entryId}:-:-:message`, entryId, tokens: { estimate: 5, upTo: 10 }, ...more });
  const outcome = (items, status = "planned", one = question) => outcomeOf(one, raw, 15, { status, items, ms: 1 });
  const both = outcome([item("u1"), item("u2")]);
  assert.deepEqual([both.missing, both.isOver, both.tokens, both.forbidden, both.replaced], [[], true, { estimate: 10, upTo: 20 }, [{ why: "excluded", isIn: true }], [{ isCurrent: true, isAlone: false }]]);
  assert.deepEqual(outcome([item("u1")]).replaced, [{ isCurrent: true, isAlone: true }]);
  assert.deepEqual(outcome([item("u1", { outdatedBy: ["n"] })]).replaced, [{ isCurrent: false, isAlone: true }], "in, and said to be outdated");
  assert.deepEqual(outcome([item("u1", { note: {} })]).missing, ["是一", "是二"], "the text of a note is no evidence");
  const piece = { ...item("u2"), nodeId: `node1:${SESSION}:u2:0:0-6:paragraph` };
  assert.deepEqual(outcome([piece]).missing, ["是一", "是二"], "of a piece only its own text");
  const summary = summaryOf([both, outcome([item("u2")]), outcome([], "tooSmall")]);
  assert.deepEqual(summary, {
    fullSupport: { count: 1, of: 3 }, evidence: { count: 3, of: 6 }, forbidden: { otherBranch: null, otherProject: null, later: null, excluded: { count: 1, of: 3 } },
    replacedAsCurrent: { count: 1, of: 3 }, withoutNewOne: { count: 0, of: 3 }, noPlan: { count: 1, of: 3 }, overBudget: { count: 1, of: 3 }, tokens: { estimate: 5, upTo: 10 }, failed: ["x/1", "x/1"],
  });
  assert.deepEqual([summaryOf([]).fullSupport, summaryOf([]).tokens, summaryOf([outcome([], "planned", { ...question, replaced: [] })]).replacedAsCurrent], [null, null, null]);
});
