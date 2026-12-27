// Which moment a task is in (M4-ADR-0067): one word for each way that tasks, attempts and workflows can stand, and whether it waits for the person.
import assert from "node:assert/strict";
import test from "node:test";
import { MOMENTS, isMoving, isWaiting, momentOf, momentsOf, obstacleOf } from "./studio-task-moments.ts";

const task = (state, more) => ({ state, lacks: [], waitsFor: [], ...more });
const attempt = (status, more) => ({ status, isStopping: false, ...more });
const step = (kind, state, why = null, more) => ({ kind, state, why, action: null, halt: null, ...more });
const done = (kind) => step(kind, "done");
const flow = (state, steps, more) => ({ state, steps, isCurrent: true, driver: state === "running" ? { isSilent: false } : null, ...more });
const review = (...states) => ({ hasResult: true, changes: 1, obstacles: [], standings: states.map((state, index) => ({ criterionId: `c${index}`, kind: "command", state })) });
const of = (standing, now) => { const { moment, why } = momentOf({ attempt: null, workflow: null, review: null, ...standing }, now); return why ? `${moment} ${why}` : moment; };
const work = (state, why, more) => [step("agentTask", state, why, more), step("humanReview", "pending")];

const stopped = [step("agentTask", "stopped", "before"), step("humanReview", "stopped", "before")];

test("ST-407: every way that a task can stand has one moment", () => {
  const cases = [
    ["accepted", { task: task("accepted"), workflow: flow("running", work("eligible")) }], ["givenUp", { task: task("cancelled") }],
    // Before anything has begun.
    ["incomplete", { task: task("draft", { lacks: ["criterion"] }) }], ["ready", { task: task("draft") }], ["ready", { task: task("ready") }], ["waitsFor", { task: task("blocked", { waitsFor: [{}] }) }],
    ["incomplete", { task: task("draft", { lacks: ["scope"], waitsFor: [{}] }) }],
    // Pi is at it.
    ["working", { task: task("ready"), workflow: flow("running", work("eligible")) }], ["working", { task: task("active"), attempt: attempt("claimed"), workflow: flow("running", work("eligible")) }],
    ["working", { task: task("active"), attempt: attempt("running"), workflow: flow("running", work("running")) }], ["working", { task: task("active"), attempt: attempt("running"), workflow: flow("paused", work("running")) }],
    ["working", { task: task("active"), attempt: attempt("running") }], ["stopping", { task: task("active"), attempt: attempt("running", { isStopping: true }) }],
    // Its driver is gone: what Pi does goes on, and nothing after it.
    ["working", { task: task("active"), attempt: attempt("running"), workflow: flow("idle", work("running")) }],
    ["stalled", { task: task("active"), attempt: attempt("running"), workflow: flow("idle", work("running", null, { action: { kind: "look" } })) }],
    ["stalled", { task: task("active"), attempt: attempt("claimed"), workflow: flow("idle", work("eligible")) }], ["stalled", { task: task("ready"), workflow: flow("idle", work("eligible")) }],
    ["stalled", { task: task("ready"), workflow: flow("running", work("eligible"), { driver: { isSilent: true } }) }],
    ["stuck byHand", { task: task("active"), attempt: attempt("claimed"), workflow: flow("waiting", work("waiting", "byHand")) }], ["stuck model", { task: task("active"), attempt: attempt("claimed"), workflow: flow("waiting", work("waiting", "model")) }],
    // Whoever drove it has given up looking, and nobody can say whether it still runs: that is no work in progress.
    ["stuck unseen", { task: task("active"), attempt: attempt("running"), workflow: flow("needsLook", work("needsLook", "unseen", { halt: {} })) }], ["stuck damaged", { task: task("active"), attempt: attempt("completed"), workflow: flow("needsLook", work("needsLook", "damaged")) }],
    // Paused between two of its steps, with nobody there to go on, or to see that something has ended.
    ["paused", { task: task("active"), attempt: attempt("claimed"), workflow: flow("paused", work("eligible")) }], ["working", { task: task("active"), attempt: attempt("claimed"), workflow: flow("paused", work("eligible"), { driver: { isSilent: false } }) }],
    ["stalled", { task: task("active"), attempt: attempt("running"), workflow: flow("paused", work("running", null, { action: { kind: "look" } })) }],
    // The result.
    ["checking", { task: task("review"), attempt: attempt("completed"), workflow: flow("running", work("eligible")) }], ["checking", { task: task("review"), review: review("open"), workflow: flow("running", [done("agentTask"), step("verification", "eligible"), step("humanReview", "pending")]) }],
    ["checking", { task: task("review"), review: review("open"), workflow: flow("running", [done("agentTask"), step("verification", "running"), step("humanReview", "pending")]) }], ["checking", { task: task("review"), review: review("passed", "running") }],
    ["stalled", { task: task("review"), workflow: flow("idle", work("eligible")) }], ["paused", { task: task("review"), workflow: flow("paused", work("eligible")) }],
    ["result", { task: task("review"), review: review("passed"), workflow: flow("waiting", [done("agentTask"), done("verification"), step("humanReview", "waiting", "review")]) }],
    ["result", { task: task("review"), review: review("failed"), workflow: flow("waiting", [done("agentTask"), step("verification", "failed", "checks"), step("humanReview", "waiting", "review")]) }],
    ["result", { task: task("review"), review: review("couldNotRun"), workflow: flow("needsLook", [done("agentTask"), step("verification", "needsLook", "checkUnseen"), step("humanReview", "waiting", "review")]) }],
    ["result", { task: task("review"), review: review("passed"), workflow: flow("stopped", work("stopped", "revised"), { isCurrent: false }) }], ["result", { task: task("review"), review: review("passed") }],
    ["stuck problems", { task: task("review"), workflow: flow("waiting", work("waiting", "problems", { halt: {} })) }], ["stuck otherTree", { task: task("review"), review: review("open"), workflow: flow("waiting", [done("agentTask"), step("verification", "waiting", "otherTree", { halt: {} }), step("humanReview", "pending")]) }],
    // Another attempt is the person's to say.
    ...["sentBack", "ended", "notMade", "interrupted", "olderDatabase"].map((why) => [`again ${why}`, { task: task("ready"), workflow: flow("waiting", work(["interrupted", "olderDatabase"].includes(why) ? "needsLook" : "waiting", why)) }]),
    ["merge unmerged", { task: task("ready"), workflow: flow("waiting", work("waiting", "unmerged")) }], ["stuck place", { task: task("ready"), workflow: flow("waiting", work("waiting", "place")) }],
    ["waitsFor dependency", { task: task("blocked", { waitsFor: [{}] }), workflow: flow("waiting", work("waiting", "dependency")) }], ["waitsFor", { task: task("blocked", { waitsFor: [{}] }), workflow: flow("waiting", work("pending")) }],
    ["paused", { task: task("ready"), workflow: flow("paused", work("eligible")) }], ["noRoom", { task: task("failed") }],
    // What was agreed to for another revision, or is over, says nothing any more.
    ["ready", { task: task("ready"), workflow: flow("waiting", work("waiting", "ended"), { isCurrent: false }) }], ["ready", { task: task("ready"), workflow: flow("cancelled", work("eligible")) }], ["ready", { task: task("draft"), workflow: flow("stopped", work("stopped", "revised")) }],
    // Stopped for this task alone, while others of the same workflow go on or wait: nobody drives it, so it does not look so.
    ["waitsFor", { task: task("blocked", { waitsFor: [{}] }), workflow: flow("running", stopped) }], ["ready", { task: task("ready"), workflow: flow("waiting", stopped) }],
    // Stopping, whatever else.
    ["stopUnknown", { task: task("active"), attempt: attempt("running", { isStopping: true }), workflow: flow("cancelling", work("running")) }], ["stopUnknown", { task: task("ready"), workflow: flow("cancelling", work("eligible")) }],
  ];
  for (const [expected, standing] of cases) assert.equal(of(standing), expected, JSON.stringify(standing));
  assert.equal(of({ task: task("active"), attempt: attempt("running"), workflow: flow("running", work("running", "answer")) }, { isAsking: true }), "asking");
  assert.equal(of({ task: task("active"), attempt: attempt("running"), workflow: flow("cancelling", work("running")) }, { isAsking: true }), "stopUnknown", "an answer is of no use any more");
  assert.equal(of({ task: task("active"), attempt: attempt("running"), workflow: flow("cancelling", work("running")) }, { isBeingStopped: true }), "stopping");
  const again = { task: task("review"), attempt: attempt("completed"), review: review("running"), workflow: flow("idle", [done("agentTask"), step("verification", "running"), step("humanReview", "pending")]) };
  assert.equal(of(again, { isBeingChecked: true }), "checking", "the person has a check run again, long after the workflow's process has ended");
  assert.equal(of(again), "stalled", "nobody knows of anyone who is at it");
  const reached = new Set([...cases.map(([name]) => name.split(" ")[0]), "asking", "stopping", "queued"]);
  assert.deepEqual(MOMENTS.filter((moment) => !reached.has(moment)), [], "none is there without a way to it");
  assert.deepEqual(MOMENTS.filter((moment) => isWaiting(moment) && isMoving(moment)), []);
});

test("ST-407: what keeps a result from being accepted is said by the thing that matters most", () => {
  const one = (criterionId, kind, state) => ({ criterionId, kind, state });
  const [passed, look, broken, open, unknown] = [one("a", "command", "passed"), one("b", "manual", "open"), one("c", "command", "failed"), one("d", "command", "open"), one("e", "command", "couldNotRun")];
  assert.equal(obstacleOf([passed], []), null);
  assert.deepEqual(obstacleOf([passed, look], ["criteria"]), { why: "unjudged", criterion: "b", more: 0 });
  assert.deepEqual(obstacleOf([look, open, unknown, broken], ["criteria"]), { why: "failed", criterion: "c", more: 3 });
  assert.deepEqual(obstacleOf([look, one("f", "command", "running"), broken], ["criteria"]), { why: "running", criterion: "f", more: 2 });
  assert.deepEqual(obstacleOf([look, broken], ["criteria", "outside"]), { why: "outside" });
  assert.deepEqual(obstacleOf([one("b", "manual", "failed")], ["criteria"]), { why: "failed", criterion: "b", more: 0 });
});

test("ST-607, T03: of several that were begun together one is at work, and the others say that their turn comes", () => {
  const next = { task: task("ready"), attempt: null, review: null, workflow: flow("running", work("eligible")) };
  const busy = { task: task("active"), attempt: attempt("running"), review: null, workflow: flow("running", work("running")) };
  const checked = { task: task("review"), attempt: attempt("completed"), review: review("running"), workflow: null };
  const result = { task: task("review"), attempt: attempt("completed"), review: review("passed"), workflow: null };
  const all = (tasks, now = () => ({})) => momentsOf(tasks, now).map(({ moment }) => moment);
  assert.deepEqual(all([busy, next, next]), ["working", "queued", "queued"]);
  assert.deepEqual(all([next, busy]), ["queued", "working"], "whatever the order of the list");
  assert.deepEqual(all([next, next]), ["working", "queued"], "the first is about to begin");
  assert.deepEqual(all([next, checked]), ["queued", "checking"]);
  assert.deepEqual(all([busy, next], (one) => ({ isAsking: one === busy })), ["asking", "queued"]);
  assert.deepEqual(all([result, next]), ["result", "working"], "what waits for the person holds nobody up");
  // Nobody drives them: then none of them is in a line.
  const alone = { ...next, workflow: flow("idle", work("eligible")) };
  assert.deepEqual(all([busy, alone]), ["working", "stalled"]);
  assert.ok(!isWaiting("queued"));
});
