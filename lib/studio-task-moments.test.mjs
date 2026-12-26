// Which moment a task is in (M4-ADR-0067): one word for each way that tasks, attempts and workflows can stand, and whether it waits for the person.
import assert from "node:assert/strict";
import test from "node:test";
import { MOMENTS, isMoving, isWaiting, momentOf, obstacleOf } from "./studio-task-moments.ts";

const task = (state, more) => ({ state, lacks: [], waitsFor: [], ...more });
const attempt = (status, more) => ({ status, isStopping: false, ...more });
const step = (kind, state, why = null, more) => ({ kind, state, why, action: null, halt: null, ...more });
const done = (kind) => step(kind, "done");
const flow = (state, steps, more) => ({ state, steps, isCurrent: true, driver: state === "running" ? { isSilent: false } : null, ...more });
const review = (...states) => ({ hasResult: true, changes: 1, obstacles: [], standings: states.map((state, index) => ({ criterionId: `c${index}`, kind: "command", state })) });
const of = (standing, now) => { const { moment, why } = momentOf({ attempt: null, workflow: null, review: null, ...standing }, now); return why ? `${moment} ${why}` : moment; };
const work = (state, why, more) => [step("agentTask", state, why, more), step("humanReview", "pending")];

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
  const reached = new Set([...cases.map(([name]) => name.split(" ")[0]), "asking", "stopping"]);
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
