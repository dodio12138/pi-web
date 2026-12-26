// ST-401, T01: what follows from the tasks, without a database: states, circles, the order.
import assert from "node:assert/strict";
import test from "node:test";
import { createId } from "../src/index.ts";
import { isSameContract, taskContent } from "../src/execution/task-content.ts";
import { cycleOf, inOrder, lacksOf, stateAfterRevision, stateOf, stepFrom, waitsOf } from "../src/execution/task-rules.ts";
import { assertCode } from "./helpers.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { criterion, requires, task } from "./support/tasks.mjs";

const STATES = ["draft", "ready", "active", "review", "accepted", "failed", "cancelled"];
const current = (more = {}, content = {}) => ({ taskId: createId("task"), projectId: "p", createdAt: "2026-01-01T00:00:00.000Z", state: "draft", stateVersion: 1, revision: 1, content: taskContent(task(content)), accepted: null, ...more });
const mapOf = (...tasks) => new Map(tasks.map((one) => [one.taskId, one]));

test("ST-401: every step from every state goes where the table says, or nowhere", () => {
  const allowed = {
    release: { draft: "ready", failed: "ready" },
    revise: { draft: "draft", ready: "draft", review: "draft", accepted: "draft", failed: "draft" },
    cancel: { draft: "cancelled", ready: "cancelled", review: "cancelled", failed: "cancelled" },
    delete: { draft: null, ready: null, review: null, accepted: null, failed: null, cancelled: null },
    claim: { ready: "active" },
    giveBack: { active: "ready" },
    interrupt: { active: "ready" },
    exhaust: { active: "failed" },
    finish: { active: "review" },
    accept: { review: "accepted" },
    sendBack: { review: "ready" },
    sendBackLast: { review: "failed" },
    takeUp: { ready: "review", failed: "review" },
  };
  const reached = new Set();
  for (const [step, table] of Object.entries(allowed)) {
    for (const state of STATES) {
      if (state in table) {
        assert.equal(stepFrom(state, step), table[state], `${step} from ${state}`);
        reached.add(table[state]);
      } else assertCode(() => stepFrom(state, step), "DIRTY_CONFLICT", "task.stepNotAllowed");
    }
  }
  assert.deepEqual([...reached].filter(Boolean).sort(), [...STATES].sort());
});

test("ST-401: another objective, input, scope, criterion or dependency is another contract; a title, priority or limits are not", () => {
  const id = createId("task");
  const before = taskContent(task({ inputs: ["a.md"], dependencies: requires(id) }));
  const other = {
    title: "other", priority: "high", limits: { attempts: 9, minutes: 9, tokens: 9 },
    objective: "other", inputs: [], allowedChanges: ["src/", "b/"], criteria: [criterion({ timeoutSeconds: 61 })], dependencies: [],
  };
  assert.deepEqual(Object.keys(other).sort(), Object.keys(before).sort(), "every field is here");
  const free = ["title", "priority", "limits"];
  for (const [field, value] of Object.entries(other)) {
    const after = { ...before, [field]: value };
    assert.equal(isSameContract(before, after), free.includes(field), field);
    for (const state of ["draft", "ready", "review", "accepted", "failed"]) assert.equal(stateAfterRevision(state, before, after), free.includes(field) ? state : "draft", `${field}, ${state}`);
    for (const state of ["active", "cancelled"]) assertCode(() => stateAfterRevision(state, before, after), "DIRTY_CONFLICT");
  }
  // Released, and then without what a released one needs.
  assert.deepEqual(["ready", "accepted"].map((state) => stateAfterRevision(state, before, { ...before, limits: null })), ["draft", "accepted"]);
  assert.ok(isSameContract(taskContent(task({ allowedChanges: ["b", "a"] })), taskContent(task({ allowedChanges: ["a", "b"] }))), "the order of paths means nothing");
});

test("ST-401, T01: a released task is blocked until everything it needs is accepted, and says by what", () => {
  const lacking = { scope: { allowedChanges: [] }, criterion: { criteria: [] }, limits: { limits: undefined } };
  for (const [name, more] of Object.entries(lacking)) assert.deepEqual(lacksOf(taskContent(task(more))), [name]);
  assert.deepEqual(lacksOf(taskContent({ schemaVersion: 1, title: "t", objective: "o" })), ["scope", "criterion", "limits"]);
  assert.deepEqual(lacksOf(taskContent(task())), []);

  const reasons = { draft: "notAccepted", ready: "notAccepted", active: "notAccepted", review: "notAccepted", accepted: null, failed: "failed", cancelled: "cancelled" };
  for (const state of STATES) {
    const on = current({ state });
    for (const [type, artifactKind] of [["requires"], ["consumes", "patch"]]) {
      const wait = current({ state: "ready" }, { dependencies: [{ taskId: on.taskId, type, ...(artifactKind ? { artifactKind } : {}) }] });
      const reason = reasons[state] ?? (type === "consumes" ? "noArtifact" : null);
      assert.deepEqual(waitsOf(wait, mapOf(on, wait)).map((one) => one.reason), reason ? [reason] : [], `${type} ${state}`);
      assert.equal(stateOf(wait, mapOf(on, wait)), reason ? "blocked" : "ready");
      for (const own of STATES.filter((one) => one !== "ready")) assert.equal(stateOf({ ...wait, state: own }, mapOf(on, wait)), own);
    }
  }
  // An accepted result has some kinds, and no others.
  const made = current({ state: "accepted", accepted: { resultId: "r", commit: "c", artifacts: ["patch", "fileTree"] } });
  const reasonsFor = (...kinds) => { const wait = current({ state: "ready" }, { dependencies: kinds.map((artifactKind) => ({ taskId: made.taskId, type: "consumes", artifactKind })) }); return waitsOf(wait, mapOf(made, wait)).map(({ reason, artifactKind }) => `${reason} ${artifactKind}`); };
  assert.deepEqual([reasonsFor("patch", "fileTree"), reasonsFor("patch", "testReport", "document")], [[], ["noArtifact document", "noArtifact testReport"]]);
  const alone = current({ state: "ready" }, { dependencies: requires(createId("task")) });
  assert.deepEqual(waitsOf(alone, mapOf(alone)).map(({ title, reason }) => [title, reason]), [[null, "deleted"]]);
});

test("ST-401, T01: in random graphs, circles and the order are what a slow model says", () => {
  const { below, pick, next } = seededRandom();
  let circles = 0;
  for (let round = 0; round < 400; round += 1) {
    const size = 1 + below(9);
    const tasks = Array.from({ length: size }, () => current({ createdAt: `2026-01-0${1 + below(3)}T00:00:00.000Z` }, { priority: pick(["high", "normal", "low"]) }));
    // Edges are added one by one, and those that would close a circle are not.
    const reaches = tasks.map(() => tasks.map(() => false));
    const edges = tasks.map(() => new Set());
    for (let add = below(size * 3); add > 0; add -= 1) {
      const [from, to] = [below(size), below(size)];
      const wanted = requires(...[...edges[from], to].map((index) => tasks[index].taskId));
      const cycle = cycleOf(tasks[from].taskId, wanted, mapOf(...tasks));
      const isCircle = from === to || reaches[to][from];
      assert.equal(cycle !== null, isCircle, `round ${round}, seed ${SEED}`);
      if (isCircle) {
        circles += 1;
        assert.deepEqual([cycle[0], cycle.at(-1)], [tasks[from].taskId, tasks[from].taskId]);
        const indexes = cycle.map((id) => tasks.findIndex(({ taskId }) => taskId === id));
        for (let at = 1; at < indexes.length; at += 1) assert.ok(at === 1 ? indexes[1] === to || edges[from].has(indexes[1]) : edges[indexes[at - 1]].has(indexes[at]), "each depends on the next");
        assert.equal(new Set(indexes).size, indexes.length - 1, "and none is named twice");
        continue;
      }
      edges[from].add(to);
      tasks[from].content.dependencies = requires(...[...edges[from]].map((index) => tasks[index].taskId));
      for (let one = 0; one < size; one += 1) for (let other = 0; other < size; other += 1) if ((one === from || reaches[one][from]) && (other === to || reaches[to][other])) reaches[one][other] = true;
    }
    const rank = ({ content: { priority }, createdAt, taskId }) => `${{ high: 0, normal: 1, low: 2 }[priority]} ${createdAt} ${taskId}`;
    const chosen = tasks.filter(() => next() < 0.8);
    const expected = [];
    while (expected.length < chosen.length) {
      const free = chosen.filter((one) => !expected.includes(one) && one.content.dependencies.every(({ taskId }) => !chosen.some((other) => other.taskId === taskId) || expected.some((other) => other.taskId === taskId)));
      expected.push(free.reduce((best, one) => (rank(one) < rank(best) ? one : best)));
    }
    assert.deepEqual(inOrder([...chosen].sort(() => next() - 0.5)).map(({ taskId }) => taskId), expected.map(({ taskId }) => taskId), `round ${round}, seed ${SEED}`);
  }
  assert.ok(circles > 50);
  const [one, two] = [current(), current()];
  one.content.dependencies = requires(two.taskId);
  two.content.dependencies = requires(one.taskId);
  assertCode(() => inOrder([one, two]), "INTEGRITY_FAILED");
});

test("ST-401: thousands of tasks in a row and beside each other are ordered at once", () => {
  const row = Array.from({ length: 5000 }, () => current());
  for (let index = 1; index < row.length; index += 1) row[index].content = { ...row[index].content, dependencies: requires(row[index - 1].taskId, row[0].taskId === row[index - 1].taskId ? row[index - 1].taskId : row[0].taskId) };
  const start = performance.now();
  assert.deepEqual(inOrder(row), row);
  assert.equal(cycleOf(row[0].taskId, requires(row.at(-1).taskId), mapOf(...row)).length, 3, "the shortest circle");
  assert.ok(performance.now() - start < 5000);
});
