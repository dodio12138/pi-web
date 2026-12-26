// ST-304, C04 to C07: what would go to the model, what would not, and why.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { entry, reply, user, header } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { sizeOf } from "../src/index.ts";
import { addNote, deleteNote, planContext, readGraph, removeSession } from "../src/context/index.ts";
import { graphOf } from "../src/context/graph.ts";
import { planOf } from "../src/context/plan.ts";
import { verifyPlan } from "../src/context/plan-verify.ts";
import { NOTHING, addSizes, sizeOfContent, tokensOf } from "../src/context/tokens.ts";
import { sharedWords, textFinder } from "../src/storage/search-text.ts";
import { assertCode, assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { LINES, contextSetting } from "./support/contexts.mjs";
import { randomSession } from "./support/nodes.mjs";
import { BRANCH, SESSION, checkedPlan, historyOf, idOf, noteId, reasonsOf, slowPlan, tinySession } from "./support/plans-of-sessions.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

/** Nothing kept free, so that all of it is for the conversation. */
const room = (window) => ({ window, fixed: 0, reserve: 0 });
const PLENTY = room(1e9);
const lock = (id) => ({ id, mode: "lock" });
const exclude = (id) => ({ id, mode: "exclude" });
const call = (id, parent, calls, text = "看一下") => reply(id, parent, "", { content: [{ type: "text", text }, ...calls.map((one) => ({ type: "toolCall", id: one, name: "read", arguments: { path: "MARKED" } }))] });
const result = (id, parent, answers, text = "输出") => entry("message", id, parent, { message: { role: "toolResult", toolCallId: answers, toolName: "read", content: [{ type: "text", text }], isError: false } });
const compaction = (id, parent, keeps, more = {}) => entry("compaction", id, parent, { summary: "MARKED 摘要", firstKeptEntryId: keeps, tokensBefore: 1, ...more });
/** The node of an entry whose text begins like this. */
const part = (history, entryId, title) => graphOf(SESSION, BRANCH, history).nodes.findLast((node) => node.entryId === entryId && node.title?.startsWith(title));
const noteOn = (node, number, now = {}, more = {}) => {
  const revision = { revision: 1, recordedAt: "2026-01-01T00:00:00.000Z", author: "human", text: "", kind: null, state: "proposed", followUp: false, supersedes: [], derivedFrom: [], contradicts: [], ...now };
  return { noteId: noteId(number), sessionId: SESSION, branchId: BRANCH, entryId: node.entryId, nodeId: node.nodeId, span: node.span, now: revision, revisions: [revision], state: revision.state, supersededBy: [], conflictsWith: [], ...more };
};

test("ST-304: tiny sessions are planned as trying every set there is would do it", { timeout: 60_000 }, (t) => {
  t.diagnostic(`seed ${SEED}`);
  const random = seededRandom();
  const seen = { planned: 0, tooSmall: 0, conflict: 0 };
  for (let round = 0; round < 600; round += 1) {
    const { lines, path, whole } = tinySession(random);
    const history = historyOf(lines);
    if (path.length === 0) continue;
    const all = checkedPlan({ history, budget: room(null) });
    const tokens = new Map([...all.included, ...all.omitted].map((item) => [item.entryId, item.tokens.upTo]));
    const some = () => new Set(path.filter(() => random.below(8) === 0).map(({ id }) => id));
    const locked = some();
    const excluded = new Set([...some()].filter((id) => !locked.has(id)));
    const window = random.below([...tokens.values()].reduce((sum, one) => sum + one, 0) + 20);
    const directives = [...[...locked].map((id) => lock(idOf(history, id))), ...[...excluded].map((id) => exclude(idOf(history, id))), ...path.filter(({ id }) => !locked.has(id) && !excluded.has(id)).map(({ id }) => ({ id: idOf(history, id), mode: "auto", minFidelity: "raw" }))];
    const plan = checkedPlan({ history, directives, budget: room(window) });
    const expected = slowPlan({ path, whole, tokens, locked, excluded, room: window });
    const context = JSON.stringify({ round, lines, locked: [...locked], excluded: [...excluded], window });
    assert.equal(plan.status, expected.status, context);
    if (expected.status === "planned") assert.deepEqual(plan.included.map(({ entryId }) => entryId), expected.ids, context);
    if (expected.status === "tooSmall") assert.equal(plan.budget.shortBy, expected.shortBy, context);
    seen[plan.status] += 1;
  }
  assert.ok(Object.values(seen).every((count) => count > 40), JSON.stringify(seen));
});

test("ST-304, C04, C05: whatever the session, its notes and the directives are, the checks hold and the answer is the same again", { timeout: 60_000 }, () => {
  const random = seededRandom();
  const { below, pick } = random;
  const seen = {};
  for (let round = 0; round < 500; round += 1) {
    const { lines, made } = randomSession(random, 8 + below(16));
    const history = historyOf(lines, pick(made).id);
    const { nodes } = graphOf(SESSION, BRANCH, history);
    if (nodes.length === 0) continue;
    const quotable = nodes.filter(({ span }) => span);
    const notes = quotable.length === 0 ? [] : Array.from({ length: below(5) }, (_, index) => noteOn(pick(quotable), index, { text: pick(["", "记住这个", "a b c"]), state: pick(["proposed", "confirmed", "confirmed", "confirmed", "invalid", "superseded", "disputed"]) }));
    notes.sort((a, b) => history.findIndex(({ entryId }) => entryId === a.entryId) - history.findIndex(({ entryId }) => entryId === b.entryId));
    for (const [index, one] of notes.entries()) {
      if (index > 0 && below(4) === 0) one.now.derivedFrom.push(notes[below(index)].noteId);
      for (const other of notes.slice(0, index)) if (below(2) === 0 && one.state === "confirmed" && other.state === "confirmed") { one.conflictsWith.push(other.noteId); other.conflictsWith.push(one.noteId); }
    }
    const ids = [...new Set(Array.from({ length: below(5) }, () => (notes.length > 0 && below(4) === 0 ? pick(notes).noteId : pick(nodes).nodeId)))];
    const input = { history, notes, directives: ids.map((id) => pick([lock(id), exclude(id), exclude(id), { id, mode: "auto", priority: below(5) - 2 }])), budget: room(below(3) === 0 ? 1e6 : below(1500)) };
    let plan;
    try {
      plan = checkedPlan(input);
    } catch (error) {
      assert.deepEqual([error.code, [...new Set(error.details.issues.map(({ rule }) => rule))]], ["PLAN_INVALID", ["plan.lockedAndExcluded"]], JSON.stringify([error.details, input]));
      seen.opposed = (seen.opposed ?? 0) + 1;
      continue;
    }
    assert.equal(JSON.stringify(checkedPlan(structuredClone(input))), JSON.stringify(plan));
    assert.doesNotMatch(JSON.stringify(plan), /MARKED/, "nothing that cannot be quoted");
    seen[plan.status] = (seen[plan.status] ?? 0) + 1;
    for (const { reason, fidelity } of [...plan.included, ...plan.omitted]) for (const key of [reason, fidelity ?? "out"]) seen[key] = (seen[key] ?? 0) + 1;
  }
  for (const key of ["opposed", "planned", "tooSmall", "conflict", "excerpt", "raw", "locked", "goesWith", "priority", "note", "recent", "sharedWords", "excluded", "withExcluded", "unfinishedCall", "outdated", "newerSummary", "repeated", "noRoom"]) assert.ok(seen[key] > 0, `${key} in ${JSON.stringify(seen)}`);
});

test("ST-304, C05: the room is what is left beside instructions, answer and margin, and what is not known is said", () => {
  const history = historyOf([header(), user("u", null, "问")]);
  const needs = checkedPlan({ history, budget: PLENTY }).budget.newestMessage;
  const budgetOf = (budget) => checkedPlan({ history, budget });
  const given = budgetOf({ window: 1000, fixed: 100, reserve: 200, margin: 50 });
  assert.deepEqual(given.budget, { window: 1000, fixed: { tokens: 100, from: "given" }, reserve: { tokens: 200, from: "given" }, margin: 50, available: 650, newestMessage: needs, used: needs, shortBy: 0 });
  const assumed = budgetOf({ window: 1000 }).budget;
  assert.deepEqual([assumed.fixed, assumed.reserve, assumed.margin, assumed.available], [{ tokens: 250, from: "assumed" }, { tokens: 250, from: "assumed" }, 0, 500]);
  const none = budgetOf({ window: 0, fixed: 0, reserve: 0 });
  assert.deepEqual([none.status, none.budget.available, none.budget.shortBy, none.included.map(({ reason }) => reason)], ["tooSmall", 0, needs, ["newestMessage"]]);
  assert.equal(budgetOf(room(needs)).status, "planned");
  assert.equal(budgetOf(room(needs - 1)).budget.shortBy, 1);
  assert.equal(budgetOf({ window: 10, fixed: 30, reserve: 0 }).budget.shortBy, needs + 20);
  // Without a window nothing can be said to fit, so only what has to be in is.
  const unknown = checkedPlan({ history: historyOf([header(), reply("a", null), user("u", "a")]), budget: { window: null } });
  assert.deepEqual([unknown.status, unknown.budget.available, reasonsOf(unknown.included), reasonsOf(unknown.omitted)], ["planned", null, { u: "newestMessage" }, { a: "noRoom" }]);
  assert.deepEqual([checkedPlan({ history: [], budget: PLENTY }).cutoffEntryId, checkedPlan({ history: [], budget: PLENTY }).included], [null, []]);
  for (const budget of [{}, { window: -1 }, { window: 1.5 }, { window: "1" }, { window: 1, margin: null }, { window: 1, more: 1 }]) assertCode(() => budgetOf(budget), "INVALID_SCHEMA");

  // Pi writes its instructions into the file, and again into a summary. They are in, and counted once and by themselves.
  const system = (id, parent, content) => entry("message", id, parent, { message: { role: "system", content, sections: { a: "MARKED" }, toolsAdded: [{ name: "read" }] } });
  const lines = [header(), system("s1", null, "旧".repeat(500)), user("u1", "s1"), system("s2", "u1", "新"), compaction("c", "s2", "u1", { systemMessage: { role: "system", content: "合" } }), system("s3", "c", "后"), user("u2", "s3")];
  const written = checkedPlan({ history: historyOf(lines), budget: { window: 100_000, reserve: 0 } });
  assert.equal(written.budget.fixed.from, "session");
  assert.ok(written.budget.fixed.tokens < 200, "what the summary repeats and what came after, not what stood before");
  const { s3, ...rest } = reasonsOf(written.included);
  assert.deepEqual([s3, reasonsOf(written.omitted)], ["fixed", { s1: "newerSummary", s2: "newerSummary", c: "repeated" }]);
  assert.deepEqual(rest, { u1: "recent", u2: "newestMessage" });
  assert.equal(written.budget.used, written.included.filter(({ reason }) => reason !== "fixed").reduce((sum, { tokens }) => sum + tokens.upTo, 0));
  assert.equal(written.host.tokens.upTo, [...written.included, ...written.omitted].filter(({ host, reason }) => host === "sent" && reason !== "fixed").reduce((sum, { tokens }) => sum + tokens.upTo, 0), "nor among what Pi sends of the conversation");
  assert.deepEqual(checkedPlan({ history: historyOf(lines), directives: [exclude(idOf(historyOf(lines), "s3"))], budget: PLENTY }).conflicts.map(({ reason }) => reason), ["excluded"], "nobody plans without the instructions");
});

test("ST-304, C05: a call and all of its results stay together, and an open one is not taken for finished", () => {
  const lines = [header(), user("u1", null), call("a1", "u1", ["x", "y"]), result("r1", "a1", "x"), result("r2", "r1", "y", "很长".repeat(200)), call("a2", "r2", ["z"], "没有结果"), result("r3", "a2", "gone"), user("u2", "r3", "继续")];
  const history = historyOf(lines);
  const plan = (directives, budget = PLENTY) => checkedPlan({ history, directives, budget });
  const open = plan([]);
  assert.deepEqual(reasonsOf(open.included), { u1: "recent", a1: "recent", r1: "goesWith", r2: "goesWith", "a2 没有结果": "recent", u2: "newestMessage" });
  assert.deepEqual(reasonsOf(open.omitted), { "a2 read": "unfinishedCall", r3: "noCall" });
  // One of two results is locked: the message, both calls and the other result come along, or it is said what is missing.
  assert.deepEqual(reasonsOf(plan([lock(idOf(history, "r1"))], room(100)).included), { a1: "goesWith", r1: "locked", r2: "goesWith", u2: "newestMessage" });
  assert.equal(plan([lock(idOf(history, "r1"))], room(100)).status, "tooSmall");
  // One of them is excluded: neither call nor the other result, but what the message says may stay.
  const without = plan([exclude(idOf(history, "r2"))]);
  assert.deepEqual([reasonsOf(without.included)["a1 看一下"], reasonsOf(without.omitted).r1, reasonsOf(without.omitted).r2], ["recent", "withExcluded", "excluded"]);
  const toolCall = part(history, "a1", "read");
  assert.deepEqual(reasonsOf(plan([exclude(toolCall.nodeId)]).omitted).r1, "withExcluded");
  for (const [directives, conflict] of [
    [[lock(idOf(history, "r1")), exclude(idOf(history, "r2"))], ["withExcluded", idOf(history, "r2")]], [[lock(idOf(history, "a2"))], ["unfinishedCall", null]], [[lock(idOf(history, "r3"))], ["noCall", null]], [[lock(part(history, "a2", "read").nodeId)], ["unfinishedCall", null]],
  ]) {
    const { status, conflicts, included } = plan(directives);
    assert.deepEqual([status, conflicts.map(({ id, reason, excluded }) => [id, reason, excluded]), included], ["conflict", [[directives[0].id, ...conflict]], []]);
  }
  // The cut is before the results.
  assert.deepEqual(reasonsOf(checkedPlan({ history: historyOf(lines, "a1"), budget: PLENTY }).omitted), { "a1 read": "unfinishedCall" });
});

test("ST-304, C04: what is excluded is in nothing that was made from it, and a lock against that is said", () => {
  const lines = [header(), user("u1", null, "# 秘密\n\n甲\n\n# 公开\n\n乙"), reply("a1", "u1"), compaction("c1", "a1", "a1"), user("u2", "c1"), compaction("c2", "u2", "u2"), user("u3", "c2", "现在")];
  const history = historyOf(lines);
  const plan = (...directives) => checkedPlan({ history, directives, budget: PLENTY });
  const secret = part(history, "u1", "# 秘密");
  assert.equal(secret.shape, "heading");
  const section = graphOf(SESSION, BRANCH, history).nodes.find(({ shape }) => shape === "section");
  const out = plan(exclude(section.nodeId));
  assert.deepEqual(reasonsOf(out.omitted), { "u1 # 秘密": "excluded", c1: "withExcluded", c2: "withExcluded" });
  assert.equal(reasonsOf(out.included)["u1 # 公开"], "recent");
  // What only the second summary has replaced leaves the first one usable again.
  assert.deepEqual(reasonsOf(checkedPlan({ history, directives: [exclude(idOf(history, "a1"))], budget: PLENTY }).omitted), { a1: "excluded", c1: "repeated", c2: "withExcluded" });
  assert.deepEqual(plan(exclude(secret.nodeId), lock(idOf(history, "c2"))).conflicts, [{ id: idOf(history, "c2"), reason: "withExcluded", excluded: secret.nodeId }]);
  assert.deepEqual(plan(exclude(idOf(history, "u3"))).conflicts.map(({ id, excluded }) => [id, excluded]), [[idOf(history, "u3"), idOf(history, "u3")]]);
  for (const [locked, excluded] of [[section.nodeId, section.nodeId], [section.nodeId, secret.nodeId], [secret.nodeId, section.nodeId], [idOf(history, "u1"), secret.nodeId], [secret.nodeId, idOf(history, "u1")]]) {
    assertCode(() => plan(lock(locked), exclude(excluded)), "PLAN_INVALID", "plan.lockedAndExcluded");
  }
  assert.equal(plan(lock(part(history, "u1", "# 公开").nodeId), exclude(secret.nodeId)).status, "planned", "beside each other they are no contradiction");
  assertCode(() => plan(lock(secret.nodeId), lock(secret.nodeId)), "INVALID_SCHEMA", "plan.namedTwice");
  for (const id of ["", "node1", secret.nodeId.replace("u1", "u9"), secret.nodeId.replace(/\d+-\d+/, "0-1"), secret.nodeId.replace("node1", "node2"), noteId(1), idOf(history, "u1").replace("message", "summary")]) assertCode(() => plan(lock(id)), "NOT_FOUND_OR_DENIED");
  for (const wrong of [{ id: secret.nodeId, mode: "maybe" }, { id: secret.nodeId, mode: "lock", priority: 1 }, { id: secret.nodeId, mode: "auto", priority: 0.5 }, { id: secret.nodeId, mode: "auto", minFidelity: "summary" }]) assertCode(() => plan(wrong), "INVALID_SCHEMA");
});

test("ST-304: notes come with what they stand on, outdated ones do not, and of a conflict nobody picks a side", () => {
  const history = historyOf([header(), reply("a1", null, "用 Rust\n\n别的话"), reply("a2", "a1", "用 C++"), user("u", "a2", "好")]);
  const [rust, cpp] = [part(history, "a1", "用 Rust"), part(history, "a2", "用 C++")];
  const plan = (notes, directives = [], budget = PLENTY) => checkedPlan({ history, notes, directives, budget });
  const both = [noteOn(rust, 1, { state: "confirmed", kind: "decision", contradicts: [noteId(2)] }, { conflictsWith: [noteId(2)] }), noteOn(cpp, 2, { state: "confirmed", kind: "decision" }, { conflictsWith: [noteId(1)] })];
  const needed = plan(both, [lock(noteId(2))], room(0)).budget.shortBy;
  const together = plan(both, [], room(needed));
  assert.deepEqual(reasonsOf(together.included), { "a1 用 Rust": "goesWith", "a2 用 C++": "goesWith", [noteId(1)]: "goesWith", [noteId(2)]: "note", u: "newestMessage" });
  assert.deepEqual(together.included.filter(({ note }) => note).map(({ note }) => [note.kind, note.state, note.conflictsWith]), [["decision", "confirmed", [noteId(2)]], ["decision", "confirmed", [noteId(1)]]]);
  // Room for one of the two only: neither, also not by way of the text.
  const tight = plan(both, [{ id: idOf(history, "a2"), mode: "auto", priority: 9 }], room(needed - 1));
  assert.deepEqual(reasonsOf(tight.included), { u: "newestMessage" });
  assert.deepEqual([reasonsOf(tight.omitted)[noteId(1)], reasonsOf(tight.omitted)[noteId(2)]], ["noRoom", "noRoom"]);
  // The person took one side themselves. The other still says that there is one.
  const chosen = plan(both, [exclude(noteId(1))]);
  assert.deepEqual([reasonsOf(chosen.omitted), chosen.included.find(({ note }) => note).note.conflictsWith], [{ [noteId(1)]: "excluded" }, [noteId(1)]]);

  for (const state of ["invalid", "superseded"]) {
    const old = noteOn(rust, 1, { text: "MARKED".toLowerCase(), state: "confirmed" }, { state });
    const without = plan([old]);
    assert.deepEqual(reasonsOf(without.omitted), { "a1 用 Rust": "outdated", [noteId(1)]: "outdated" });
    assert.equal(reasonsOf(without.included)["a1 别的话"], "recent");
    const forced = plan([old], [lock(idOf(history, "a1"))]);
    assert.deepEqual(forced.included[0].outdatedBy, [noteId(1)], "in, but not as if it held");
    assert.deepEqual(plan([old, noteOn(rust, 2, { state: "confirmed" })]).included[0].outdatedBy, [noteId(1)], "another note still holds it up");
  }
  const proposed = plan([noteOn(rust, 1, { kind: "decision" })]).included.find(({ note }) => note);
  assert.equal(proposed.note.state, "proposed", "never handed over as decided");
  const derived = [noteOn(rust, 1), noteOn(cpp, 2, { derivedFrom: [noteId(1)] }), noteOn(cpp, 3, { derivedFrom: [noteId(2)] })];
  assert.deepEqual(reasonsOf(plan(derived, [exclude(noteId(1))]).omitted), { [noteId(1)]: "excluded", [noteId(2)]: "withExcluded", [noteId(3)]: "withExcluded" });
  assert.deepEqual(plan(derived, [exclude(noteId(1)), lock(noteId(3))]).conflicts.map(({ id, reason }) => [id, reason]), [[noteId(3), "withExcluded"]]);
  // The host's instructions are in anyway, and ask for no note that does not fit.
  const instructed = historyOf([header(), entry("message", "s", null, { message: { role: "system", content: "说明", timestamp: 1 } }), user("u", "s", "好")]);
  const system = graphOf(SESSION, BRANCH, instructed).nodes.find(({ entryId, span }) => entryId === "s" && span);
  const opposed = both.map((note) => ({ ...note, entryId: "s", nodeId: system.nodeId, span: system.span }));
  const instructions = checkedPlan({ history: instructed, notes: opposed, directives: [], budget: room(needed) });
  assert.deepEqual(reasonsOf(checkedPlan({ history: instructed, notes: opposed, directives: [], budget: room(instructions.budget.newestMessage) }).omitted), { [noteId(1)]: "noRoom", [noteId(2)]: "noRoom" });
  assert.equal(reasonsOf(plan([noteOn(rust, 1)], [exclude(rust.nodeId)]).omitted)[noteId(1)], "withExcluded", "it says something about the excluded text");
});

test("ST-304, ST-306: priority goes first, then a quarter for the newest, then what shares the most for its size, and of a long text the pieces that do", () => {
  const long = `# 渲染\n\n${Array.from({ length: 60 }, (_, index) => `- 的 ${index}`).join("\n")}\n- Vulkan 的结论`;
  const said = ["Vulkan 已经测过", long, ...Array.from({ length: 12 }, (_, index) => `嗯，好 ${index}`), "Vulkan 的结论呢"];
  const history = historyOf([header(), ...said.map((text, index) => (index % 2 ? reply : user)(`e${index}`, index ? `e${index - 1}` : null, text))]);
  const at = (window, ...directives) => checkedPlan({ history, directives, budget: room(window) });
  const size = (entryId) => at(1e6).included.find((item) => item.entryId === entryId).tokens.upTo;
  assert.deepEqual([size("e14"), size("e13"), size("e12"), size("e0")], [20, 17, 17, 20]);
  // Beside the question there are 72: a quarter holds the newest, but not the one before it as well.
  const plan = at(92);
  assert.deepEqual(reasonsOf(plan.included), { e0: "sharedWords", "e1 - Vulkan 的结论": "sharedWords", "e1 - 的 0": "sharedWords", e13: "recent", e14: "newestMessage" });
  assert.equal(reasonsOf(plan.omitted)["e1 # 渲染"], "noRoom");
  assert.equal(reasonsOf(at(20 + 4 * 34).included).e12, "recent");
  assert.equal(reasonsOf(at(20 + 4 * 34 - 1).included).e12, undefined);
  const only = (id, more) => reasonsOf(at(92, { id: idOf(history, id), mode: "auto", ...more }).included);
  assert.equal(only("e3", { priority: 1 }).e3, "priority");
  assert.deepEqual(only("e3", { priority: 0 }), reasonsOf(plan.included), "0 is the usual one");
  assert.equal(only("e0", { priority: -1 }).e0, undefined, "after all others");
  assert.equal(only("e1", { minFidelity: "raw" })["e1 - Vulkan 的结论"], undefined);
  // Each of the three shares one word and takes as much room, but only the oldest shares one that no other has.
  const alike = historyOf([header(), user("a", null, "ecs"), user("b", "a", "gpu"), user("c", "b", "gpu"), user("q", "c", "ecs gpu")]);
  assert.deepEqual(reasonsOf(checkedPlan({ history: alike, budget: room(12 + 10) }).included), { a: "sharedWords", q: "newestMessage" });
});

test("ST-304: words are shared where the search would find them", () => {
  const { below, pick } = seededRandom();
  const pieces = ["引擎", "引", "擎", "Vulkan", "vulkan", "Ｖulkan", "vulkans", "渲染", " ", "，", "\n", "x1", "-", "é", "ー"];
  const written = () => Array.from({ length: 1 + below(8) }, () => pick(pieces)).join("");
  let found = 0;
  for (let round = 0; round < 5000; round += 1) {
    const [word, text] = [pick(["引擎", "vulkan", "渲染", "x1", "é", "擎引"]), written()];
    // Of a word in Chinese its first character has the first number, and the pair the next.
    const isShared = sharedWords(word)(text).includes(/^[a-zé]/.test(word) ? 0 : 1);
    assert.equal(isShared, textFinder(word)(text) !== null, JSON.stringify([word, text]));
    found += isShared ? 1 : 0;
  }
  assert.ok(found > 500, `${found}`);
  assert.deepEqual([sharedWords(" 。 "), sharedWords("")], [null, null]);
  // 用, 用引, 引, 引擎, 擎, vulkan.
  const shared = sharedWords("用引擎，用 Vulkan");
  assert.deepEqual([shared("VULKAN 引擎"), shared("擎，引"), shared("用擎"), shared("VULKAN 引擎", [0, 3])], [[2, 3, 4, 5], [2, 4], [0, 4], [3]]);
});

test("ST-304: of long texts without end only the first ones are split", () => {
  const many = Array.from({ length: 80 }, (_, index) => reply(`n${index}`, index ? `n${index - 1}` : null, `${"长".repeat(3000)}\n\n引擎`));
  const plan = checkedPlan({ history: historyOf([header(), ...many, user("u", "n79", "引擎")]), budget: room(5000) });
  const inPieces = plan.included.filter(({ fidelity }) => fidelity === "excerpt").map(({ entryId }) => entryId);
  assert.deepEqual(inPieces, many.slice(-20).map(({ id }) => id), "those whose turn comes first");
  assert.ok(plan.budget.used < 1000, "there was room for more");
});

test("ST-304, C06: tokens are a range whose upper end holds for every script, and what a provider counted is kept apart", () => {
  const tokens = (text) => tokensOf(addSizes(NOTHING, sizeOf(text)));
  assert.deepEqual(sizeOf("aZ \n1{字🦀é"), { letters: 4, signs: 2, wide: 4 });
  // DeepSeek names 0.6 tokens for a Chinese character, and older tokenizers need one or more. Pi takes a quarter.
  assert.deepEqual([tokens("字".repeat(1000)), tokens("a".repeat(1000)), tokens("1".repeat(1000))], [{ estimate: 1000, upTo: 2008 }, { estimate: 250, upTo: 508 }, { estimate: 250, upTo: 1008 }]);
  assert.deepEqual(tokensOf({ ...NOTHING, images: 1 }), { estimate: 1200, upTo: 4792 });
  assert.equal(tokens("").upTo, 8);
  const thinking = historyOf([header(), reply("a", null, "", { content: [{ type: "thinking", thinking: "想".repeat(100) }] })]);
  assert.deepEqual(sizeOfContent(thinking[0].content), { ...NOTHING, wide: 100 });
  const said = (id, parent, totalTokens, more) => reply(id, parent, "答", { usage: { totalTokens }, ...more });
  const counted = (...lines) => checkedPlan({ history: historyOf([header(), user("u", null), ...lines]), budget: PLENTY }).host.counted;
  assert.deepEqual(counted(said("a", "u", 700), user("v", "a")), { entryId: "a", tokens: 700 });
  assert.deepEqual(counted(said("a", "u", 700), said("b", "a", 900, { stopReason: "aborted" })), { entryId: "a", tokens: 700 });
  assert.equal(counted(said("a", "u", 700), compaction("c", "a", "a")), null, "it counted what is not sent any more");
  assert.equal(counted(said("a", "u", 700), entry("context_edit", "e", "a", { targetId: "u", replacement: null })), null);
  assert.equal(counted(said("a", "u", 0)), null);
});

test("ST-304: what the host sends otherwise, or not at all, does not come back by itself", () => {
  const lines = [header(), user("u1", null, "密码"), reply("a1", "u1", "半", { stopReason: "aborted" }), entry("message", "b1", "a1", { message: { role: "bashExecution", command: "MARKED", output: "", excludeFromContext: true } }), entry("something_new", "n1", "b1"), entry("context_edit", "e1", "n1", { targetId: "u1", replacement: null }),
    reply("a2", "e1", "很长"), entry("context_edit", "e2", "a2", { targetId: "a2", replacement: { content: "短" } }), user("u2", "e2")];
  const history = historyOf(lines);
  const plan = (...directives) => checkedPlan({ history, directives, budget: PLENTY });
  assert.deepEqual(plan().omitted.map(({ entryId, reason, host }) => [entryId, reason, host]), [["u1", "edited", "leftOut"], ["a1", "brokenOff", "leftOut"], ["b1", "keptBack", "leftOut"], ["n1", "notKnown", "leftOut"], ["a2", "edited", "edited"]]);
  assert.deepEqual(reasonsOf(plan(...["u1", "b1", "a2"].map((id) => lock(idOf(history, id)))).included), { u1: "locked", b1: "locked", a2: "locked", u2: "newestMessage" });
  assert.deepEqual(plan(lock(idOf(history, "a1"))).conflicts.map(({ reason }) => reason), ["brokenOff"]);
});

test("ST-304: the verifier refuses a plan that breaks a rule, whoever made it", () => {
  const history = historyOf([header(), user("u1", null, "- 甲\n- 乙"), call("a1", "u1", ["x"]), result("r1", "a1", "x"), compaction("c1", "r1", "a1"), reply("a2", "c1", "丙"), user("u2", "a2", "丁")]);
  const first = part(history, "u1", "- 甲");
  const notes = [noteOn(first, 1, { state: "confirmed" }, { conflictsWith: [noteId(2)] }), noteOn(part(history, "a2", "丙"), 2, { state: "confirmed" }, { conflictsWith: [noteId(1)] })];
  const input = { sessionId: SESSION, branchId: BRANCH, history, notes, directives: [lock(idOf(history, "a2"))], budget: room(1000) };
  const good = planOf(input);
  verifyPlan(input, good);
  const item = (plan, id) => plan.included.find(({ entryId, note }) => entryId === id && !note);
  /** Moves an item to the other list, and counts again. */
  const move = (plan, one, reason = "noRoom") => {
    if (plan.included.includes(one)) {
      plan.included.splice(plan.included.indexOf(one), 1);
      plan.omitted.push({ ...one, reason });
      plan.budget.used -= one.tokens.upTo;
    } else {
      plan.omitted.splice(plan.omitted.indexOf(one), 1);
      plan.included.push({ ...one, reason: "recent", fidelity: "raw" });
      plan.budget.used += one.tokens.upTo;
    }
  };
  const breaks = {
    "plan.newestMessage": (plan) => move(plan, item(plan, "u2")),
    "plan.lock": (plan) => move(plan, item(plan, "a2")),
    "plan.callWithoutResult": (plan) => move(plan, item(plan, "r1")),
    "plan.resultWithoutCall": (plan) => move(plan, item(plan, "a1")),
    "plan.halfAConflict": (plan) => move(plan, plan.included.find(({ note }) => note)),
    "plan.noteWithoutSource": (plan) => move(plan, item(plan, "u1")),
    "plan.noteState": (plan) => { plan.included.find(({ note }) => note).note.state = "proposed"; },
    "plan.coverage": (plan) => { plan.omitted.pop(); },
    "plan.listedTwice": (plan) => { plan.included.push(plan.included.find(({ note }) => note)); },
    "plan.tokens": (plan) => { item(plan, "a1").tokens = { estimate: 1, upTo: 1 }; },
    "plan.budget": (plan) => { plan.budget.used -= 1; },
    "plan.status": (plan) => { plan.status = "tooSmall"; },
    "plan.wrongPlace": (plan) => { plan.cutoffEntryId = "a2"; },
    "plan.fidelity": (plan) => { item(plan, "a1").fidelity = "excerpt"; },
  };
  for (const [rule, damage] of Object.entries(breaks)) {
    const plan = structuredClone(good);
    damage(plan);
    assertCode(() => verifyPlan(input, plan), "PLAN_INVALID", rule);
  }
  // The same plan for what somebody else wants.
  const refuses = (more, rule, plan = good) => assertCode(() => verifyPlan({ ...input, ...more }, plan), "PLAN_INVALID", rule);
  refuses({ directives: [exclude(first.nodeId)] }, "plan.exclude");
  refuses({ directives: [exclude(noteId(1))] }, "plan.exclude");
  const hushed = checkedPlan({ ...input, notes: [noteOn(first, 1, { state: "invalid" })], directives: [lock(idOf(history, "u1"))] });
  delete hushed.included[0].outdatedBy;
  refuses({ notes: [noteOn(first, 1, { state: "invalid" })], directives: [lock(idOf(history, "u1"))] }, "plan.outdatedNote", hushed);
  refuses({ budget: room(10) }, "plan.budget");
  const summed = structuredClone(good);
  move(summed, summed.omitted.find(({ entryId }) => entryId === "c1"));
  refuses({ directives: [exclude(first.nodeId)] }, "plan.excludedInSummary", summed);
  refuses({ notes: notes.map((note) => ({ ...note, state: "invalid" })) }, "plan.outdatedNote");
  // The second summary keeps more than the first, which it was made from.
  const twice = historyOf([header(), user("u1", null), user("u2", "u1"), compaction("c1", "u2", "none"), compaction("c2", "c1", "u2"), user("u3", "c2")]);
  const both = planOf({ ...input, history: twice, notes: [], directives: [exclude(idOf(twice, "u2"))] });
  move(both, both.omitted.find(({ entryId }) => entryId === "c2"));
  refuses({ history: twice, notes: [], directives: [exclude(idOf(twice, "u2"))] }, "plan.excludedInSummary", both);
  // A piece of what is locked is not all of it.
  const parted = historyOf([header(), user("u1", null, "# 题\n\n文"), user("u2", "u1")]);
  const [section, heading] = ["section", "heading"].map((shape) => graphOf(SESSION, BRANCH, parted).nodes.find((node) => node.shape === shape).nodeId);
  const piece = planOf({ ...input, history: parted, notes: [], directives: [lock(heading)], budget: room(1) });
  refuses({ history: parted, notes: [], directives: [lock(section)], budget: room(1) }, "plan.lock", piece);
  const open = historyOf([header(), user("u", null), call("a", "u", ["x"])]);
  const faked = planOf({ ...input, history: open, notes: [], directives: [] });
  faked.omitted = [];
  faked.included[1] = { ...faked.included[0], entryId: "a", nodeId: idOf(open, "a"), reason: "recent" };
  refuses({ history: open, notes: [], directives: [] }, "plan.callWithoutResult", { ...faked, included: faked.included.slice(0, 2) });
});

test("ST-304, C02, C07: one branch up to a cut is planned from the file, and nothing is written or asked for", async (t) => {
  const { studioRoot, database, files, at, projects, file, assign, record, read } = await contextSetting(t, ["a"]);
  const { sessionId } = await assign(file([...LINES, compaction("c1", "a2", "u2"), user("u4", "c1", "最后")]), "a");
  await record(sessionId);
  const [main, other] = (await read(sessionId)).branches;
  const of = { ...at, projectId: projects.a, sessionId };
  const { nodes } = await readGraph({ ...of, branchId: main.branchId });
  const { noteId: later } = await addNote({ ...of, by: "human", on: { nodeId: nodes.find(({ entryId }) => entryId === "u4").nodeId }, change: { text: "以后的" }, apply: true });
  const stateOf = () => [studioRoot, files].flatMap((root) => readdirSync(root, { recursive: true, withFileTypes: true }).filter((one) => one.isFile()).map((one) => join(one.parentPath, one.name)).filter((path) => !/-(wal|shm)$/.test(path)).sort().map((path) => [path, statSync(path).mtimeMs, readFileSync(path).toString("base64")]));
  const before = stateOf();
  t.mock.method(globalThis, "fetch", () => assert.fail("a request"));
  const options = { ...of, directives: [], budget: PLENTY };
  const whole = await planContext({ ...options, branchId: main.branchId });
  assert.deepEqual([whole.cutoffEntryId, Object.keys(reasonsOf(whole.included))], ["u4", ["u1", "a1", "u2", "a2", "u4", later]]);
  assert.deepEqual(whole.included.map(({ entryId, host }) => [entryId, host]), [["u1", "replaced"], ["a1", "replaced"], ["u2", "sent"], ["a2", "sent"], ["u4", "sent"], ["u4", "leftOut"]]);
  const cut = await planContext({ ...options, branchId: main.branchId, cutoffEntryId: "a1" });
  assert.deepEqual([cut.cutoffEntryId, Object.keys(reasonsOf(cut.included)), cut.included.every(({ host }) => host === "sent")], ["a1", ["u1", "a1"], true]);
  // On another branch, or after the cut: as if it were not there.
  assert.doesNotMatch(JSON.stringify(await planContext({ ...options, branchId: other.branchId })), /"(u2|a2|u4|c1)"|甲/);
  for (const more of [{ branchId: main.branchId, cutoffEntryId: "u3" }, { branchId: other.branchId, cutoffEntryId: "u2" }, { branchId: main.branchId, cutoffEntryId: "a1", directives: [lock(later)] }, { branchId: other.branchId, directives: [lock(nodes.at(-1).nodeId)] }]) await assertCodeAsync(planContext({ ...options, ...more }), "NOT_FOUND_OR_DENIED");

  const command = (...more) => ["session", "plan", sessionId, "--branch", main.branchId, "--budget", "100000", ...more, "--studio", studioRoot];
  const shown = await studio(command("--project", projects.a, "--exclude", nodes[0].nodeId));
  for (const said of [/A plan only: nothing is sent/, /which nobody told/, /you excluded it.*\n.*u1/, /Pi sends only a summary/, /made from something you excluded/, /What you exclude, Pi may still send/, /later extensions can change it/]) assert.match(shown, said);
  assert.deepEqual((await studio([...command("--fixed", "0", "--reserve", "0", "--at", "a1"), "--json"])).plan.budget.available, 100_000);
  assert.match(await studio([...command(), "--reserve", "100000"], 1), /No plan\. What has to be in needs \d+, which is \d+ too much/);
  assert.match(await studio(command("--lock", nodes.find(({ entryId }) => entryId === "c1").nodeId, "--exclude", nodes[0].nodeId), 1), /made from something you excluded, or inseparable from it: node1/);
  assert.match(await studio(command("--lock", nodes[0].nodeId, "--exclude", nodes[0].nodeId), 1), /PLAN_INVALID/);
  for (const wrong of [["--budget", "-1"], ["--margin", "x"], ["--apply"]]) await studio([...command(), ...wrong], 2);
  assert.deepEqual(stateOf(), before);

  // Meanwhile a note is deleted, or the session taken out.
  const during = (change) => ({ ...at.host, open: async (path) => { const opened = await at.host.open(path); await change(); return opened; } });
  const without = await planContext({ ...options, branchId: main.branchId, host: during(() => deleteNote({ studioRoot, noteId: later, by: "human", apply: true })) });
  assert.doesNotMatch(JSON.stringify(without), new RegExp(`${later}|以后的`));

  // Whatever goes wrong between the two, the plan is checked before it is handed over.
  let grows = 1e9;
  await assertCodeAsync(planContext({ ...options, branchId: main.branchId, budget: { get window() { return grows += 1; } } }), "PLAN_INVALID", "plan.budget");
  // And after the notes were read, while the plan is made: `window` is looked at only then.
  const { noteId: second } = await addNote({ ...of, by: "human", on: { nodeId: nodes[0].nodeId }, change: { text: "短命的" }, apply: true });
  const whilePlanning = (...statements) => ({
    get window() {
      const db = new DatabaseSync(database);
      for (const statement of statements.splice(0)) db.exec(statement);
      db.close();
      return 1e9;
    },
  });
  const last = await planContext({ ...options, branchId: main.branchId, budget: whilePlanning(`DELETE FROM note_revisions WHERE note_id = '${second}'`, `DELETE FROM notes WHERE note_id = '${second}'`) });
  assert.doesNotMatch(JSON.stringify(last), new RegExp(`${second}|短命的`));
  await assertCodeAsync(planContext({ ...options, branchId: main.branchId, budget: whilePlanning("UPDATE sessions SET ended_at = assigned_at, path = NULL") }), "NOT_FOUND_OR_DENIED");
  await assign(join(files, "s.jsonl"), "a");
  await assertCodeAsync(planContext({ ...options, branchId: main.branchId, host: during(() => removeSession({ studioRoot, sessionId, apply: true })) }), "NOT_FOUND_OR_DENIED");
});
