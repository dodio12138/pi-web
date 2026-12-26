// ST-406, T03: the rules of workflows without a database: which steps a file may have, what follows from each state of a task, and many orders of events in a small model of the world.
import assert from "node:assert/strict";
import test from "node:test";
import { parseDocument } from "../src/index.ts";
import { inStepOrder } from "../src/protocol/workflow.ts";
import { isDue, isOver, keyOf, mostOf, pauseAfter, placeOf, stateOfWorkflow, stepsOf, usualSteps, waitsForPerson } from "../src/execution/workflow-rules.ts";
import { assertCode } from "./helpers.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

const step = (stepId, kind, task, ...dependsOn) => ({ stepId, kind, task, dependsOn });
const [W, C, H] = ["agentTask", "verification", "humanReview"];
const whole = [step("w", W, "a"), step("c", C, "a", "w"), step("h", H, "a", "c")];

test("ST-406: a file names a few kinds of steps and their order, and nothing else", () => {
  const read = (steps, more = {}) => parseDocument("Workflow", { schemaVersion: 1, steps, ...more });
  read(whole);
  read([step("h", H, "a", "w"), step("w", W, "a")]);
  read([...whole, step("w2", W, "b", "c"), step("h2", H, "b", "w2")]);
  const bad = {
    "step.duplicateId": [...whole, step("w", W, "b")], "step.unknownDependency": [step("w", W, "a", "x"), step("h", H, "a", "w")], "step.circle": [step("w", W, "a", "h"), step("h", H, "a", "w")],
    "step.duplicateDependency": [step("w", W, "a"), step("h", H, "a", "w", "w")],
  };
  for (const [rule, steps] of Object.entries(bad)) assertCode(() => read(steps), "INVALID_SCHEMA", rule);
  // Each task is worked on, and ends with a person.
  for (const steps of [[step("w", W, "a")], [step("h", H, "a")], [step("c", C, "a"), step("h", H, "a", "c")], [step("w", W, "a"), step("h", H, "a")], [step("w", W, "a"), step("c", C, "a"), step("h", H, "a", "w")], [step("w", W, "a"), step("c", C, "a", "w"), step("h", H, "a", "w")],
    [...whole, step("w2", W, "a", "h")], [...whole, step("h2", H, "a", "h")]]) assertCode(() => read(steps), "INVALID_SCHEMA", "step.taskNotWhole");
  for (const more of [{ kind: "shell" }, { kind: "manual" }, { run: ["x"] }, { if: "true" }, { stepId: "${x}" }, { stepId: "A" }, { task: "../a" }, { title: "x" }, { loop: 2 }]) assertCode(() => read([{ ...whole[0], ...more }, ...whole.slice(1)]), "INVALID_SCHEMA");
  for (const more of [{ on: "push" }, { title: "x" }, { env: {} }]) assertCode(() => read(whole, more), "INVALID_SCHEMA");
  assertCode(() => read([]), "INVALID_SCHEMA");
  const { steps } = usualSteps([{ name: "a", hasChecks: true, dependsOn: [] }, { name: "b", hasChecks: false, dependsOn: ["a"] }]);
  assert.deepEqual(read(steps).steps.map(({ stepId }) => stepId), ["a-work", "a-checks", "a-review", "b-work", "b-review"]);
  assert.deepEqual(inStepOrder([step("b", W, "a", "a"), step("a", W, "a")]).map(({ stepId }) => stepId), ["a", "b"]);
});

const attempt = (more = {}) => ({ attemptId: "attempt_1", status: "failed", hasBegun: true, endedAt: "2026-01-01T00:00:00.000Z", outcome: "failed", reason: "model", isTreeMade: true, lease: null, isAsking: false, hasNo: false, hasDoubt: false, claimedAs: "first", ...more });
const facts = (more = {}) => ({ task: { state: "ready", revision: 1 }, isAccepted: false, waits: [], attempts: [], isSentBack: false, hasResult: false, checks: [], strangers: 0, permits: new Set(), ...more });
const content = (steps, retries = 0) => ({ definition: { schemaVersion: 1, steps }, retries, tasks: [...new Set(steps.map(({ task }) => task))].map((name) => ({ name, taskId: name, revision: 1, after: 0, most: { attempts: 1, minutes: 1, tokens: 1 } })) });

test("ST-406, T03: whatever is written down about a task, another attempt is begun only when that was agreed to, and nothing is done that was not looked at", () => {
  const some = (key, values) => values.map((value) => [key, value]);
  const axes = [
    some("state", ["draft", "ready", "active", "review", "failed", "cancelled"]), some("revision", [1, 2]), some("isAccepted", [false, true]), some("strangers", [0, 1]), some("isPermitted", [false, true]), some("isSentBack", [false, true]), some("hasResult", [false, true]), some("retries", [0, 1]),
    some("last", [null, {}, { reason: "answerCutOff" }, { outcome: "limit" }, { hasNo: true }, { hasDoubt: true }, { claimedAs: null }, { claimedAs: "retry" }, { status: "interrupted", outcome: null }, { hasBegun: false, status: "interrupted", outcome: null }, { lease: { work: "run", isOverdue: true } }, { status: "claimed", endedAt: null }, { status: "running", endedAt: null }, { status: "completed", outcome: "finished", reason: null }]),
    some("checks", [[], ["passed"], ["passed", "open"], ["failed", "passed"], ["couldNotRun"], ["running", "open"]]),
  ];
  let count = 0;
  const each = (index, chosen) => {
    if (index < axes.length) return axes[index].forEach(([key, value]) => each(index + 1, { ...chosen, [key]: value }));
    const { state, revision, isAccepted, strangers, isPermitted, isSentBack, hasResult, retries, last, checks } = chosen;
    // One that has not ended keeps its task active.
    if (last?.endedAt === null && state !== "active") return;
    count += 1;
    const attempts = last ? [attempt(last)] : [];
    const place = placeOf({ attempts, strangers });
    const [work, check, look] = stepsOf(content(whole, retries), () => facts({
      task: { state, revision }, isAccepted, strangers, isSentBack, hasResult, attempts, permits: new Set(isPermitted ? [place] : ["older"]), checks: checks.map((one, at) => ({ criterionId: `c${at}`, state: one, wasUnseen: one === "couldNotRun" })),
    }), new Map());
    const say = () => JSON.stringify([chosen, work, check, look]);
    if (work.action?.kind === "claim") {
      const isRetry = last && !last.reason && !last.hasNo && !last.hasDoubt && !last.lease && last.claimedAs === undefined && last.hasBegun !== false && Object.keys(last).length === 0 && !isSentBack && retries === 1 && strangers === 0;
      assert.ok(state === "ready" && revision === 1 && !isAccepted && (isPermitted || (strangers === 0 && !last) || isRetry), say());
      assert.equal(work.action.as, isPermitted ? "again" : last ? "retry" : "first", say());
    }
    // Success is only what is there and was seen.
    assert.equal(look.state === "done", isAccepted, say());
    if (work.state === "done" && !isAccepted) assert.ok(state === "review" && hasResult && revision === 1, say());
    if (check.state === "done" && !isAccepted) assert.ok(checks.every((one) => one === "passed"), say());
    if (!isAccepted && (revision === 2 || state === "cancelled")) assert.ok(work.state === "stopped" || work.action?.kind === "look", say());
    if (check.action?.kind === "check") assert.equal(checks[Number(check.action.criterionId.slice(1))], "open", say());
    if (look.state === "waiting") assert.ok(!checks.includes("open") && !checks.includes("running") && hasResult, say());
    // It never stands still without a word.
    const steps = [work, check, look];
    const overall = stateOfWorkflow({ isCancelled: false, isCancelling: false, isPaused: false, isDriven: false }, steps);
    assert.ok(isOver(overall) || overall === "idle" || steps.some(waitsForPerson), say());
    // Why trying has failed counts for this very action, and for no other.
    const active = steps.find(({ action }) => action);
    if (active) {
      const halted = (action) => stepsOf(content(whole, retries), () => facts({ task: { state, revision }, isAccepted, strangers, isSentBack, hasResult, attempts, permits: new Set(isPermitted ? [place] : []), checks: checks.map((one, at) => ({ criterionId: `c${at}`, state: one, wasUnseen: false })) }), new Map([[active.stepId, { action, why: "unseen", about: [], error: null }]])).find(({ stepId }) => stepId === active.stepId);
      assert.deepEqual([halted(keyOf(active.action)).state, halted(keyOf(active.action)).action, halted("another").state], ["needsLook", null, active.state], say());
    }
  };
  each(0, {});
  assert.ok(count > 30_000, String(count));
  assert.deepEqual([1, 2, 3, 4, 5, 6, 99].map((faults) => pauseAfter(faults) / 60_000), [1, 2, 4, 8, 16, 30, 30]);
  const at = Date.parse("2026-01-01T00:00:00.000Z");
  assert.deepEqual([[null, 0], ["2026-01-01T00:00:00.000Z", 0], ["2026-01-01T00:01:00.000Z", 0], ["2027-01-01T00:00:00.000Z", 0]].map(([time]) => isDue(time, at)), [true, true, false, true]);
  const limits = { attempts: 4, minutes: 10, tokens: 101 };
  const none = { attempts: 0, minutes: 0, tokens: 0 };
  assert.deepEqual([0, 1, 3, 9].map((attempts) => mostOf(limits, none, attempts)), [none, { attempts: 1, minutes: 2, tokens: 25 }, { attempts: 3, minutes: 7, tokens: 75 }, { attempts: 4, minutes: 10, tokens: 101 }]);
  assert.deepEqual(mostOf(limits, { attempts: 3, minutes: 9, tokens: 1 }, 2), { attempts: 1, minutes: 1, tokens: 100 });
});

test("ST-406, T01: a step waits for what the file says and for what its task depends on, and a check that failed holds up all but the person's look", () => {
  const steps = [...whole, step("w2", W, "b", "c"), step("h2", H, "b", "w2"), step("w3", W, "d"), step("h3", H, "d", "w3")];
  const look = (a, waits = []) => stepsOf(content(steps), (taskId) => facts({ a, d: { waits } }[taskId] ?? {}), new Map()).map(({ state, why }) => why ?? state);
  const checked = (state) => ({ task: { state: "review", revision: 1 }, hasResult: true, attempts: [attempt({ status: "completed", outcome: "finished", reason: null })], checks: [{ criterionId: "c", state, wasUnseen: false }] });
  assert.deepEqual(look({}), ["eligible", "pending", "pending", "pending", "pending", "eligible", "pending"]);
  assert.deepEqual(look(checked("failed")).slice(0, 5), ["done", "checks", "review", "pending", "pending"]);
  assert.deepEqual(look(checked("passed")).slice(0, 5), ["done", "done", "review", "eligible", "pending"]);
  assert.deepEqual(look({ task: null }).slice(0, 5), ["deleted", "deleted", "deleted", "before", "before"]);
  // The file does not say that the last task needs the first, but the task does. Of one that is not in here only a person can say more.
  const on = (taskId, reason = "notAccepted") => look({}, [{ taskId, type: "requires", title: null, reason }])[5];
  assert.deepEqual([on("a"), on("a", "failed"), on("elsewhere"), on("a", "deleted"), on("a", "noArtifact")], ["pending", "pending", "dependency", "dependency", "dependency"]);
});

test("ST-406, T03: in any order of what the driver, the person and accidents do, a task gets no attempt that nobody agreed to, and no check twice", () => {
  const { below, pick, next } = seededRandom();
  let [finished, claims] = [0, 0];
  for (let round = 0; round < 400; round += 1) {
    const names = ["a", "b", "c"].slice(0, 1 + below(3));
    const needs = Object.fromEntries(names.map((name, index) => [name, names.slice(0, index).filter(() => next() < 0.4)]));
    const retries = below(3);
    const agreed = content(usualSteps(names.map((name) => ({ name, hasChecks: true, dependsOn: needs[name] }))).steps, retries);
    const world = Object.fromEntries(names.map((name) => [name, { ...facts(), permits: new Set(), checks: [], asked: 0, faults: 0, checked: 0 }]));
    const see = (name) => ({ ...world[name], waits: needs[name].filter((other) => !world[other].isAccepted).map((taskId) => ({ taskId, reason: "notAccepted" })) });
    const look = () => stepsOf(agreed, see, new Map());
    let id = 0;
    const end = (one, status, outcome, reason) => { const last = one.attempts.at(-1); Object.assign(last, { status, outcome, reason, endedAt: "2026-01-01T00:00:00.000Z", lease: { work: "run", isOverdue: false } }); one.task = { ...one.task, state: outcome === "finished" ? "review" : "ready" }; };
    const act = (name, action) => {
      const one = world[name];
      const last = one.attempts.at(-1);
      if (action.kind === "claim") {
        claims += 1;
        assert.ok(!Object.values(world).some(({ attempts }) => attempts.at(-1)?.lease?.work === "run"), "the place is free");
        // Those that a person asked for, the first, and one after each fault, as far as was agreed.
        assert.ok(one.attempts.length + 1 <= 1 + one.asked + Math.min(one.faults, retries), `round ${round}, seed ${SEED}`);
        one.attempts.push(attempt({ attemptId: `${name}${id += 1}`, status: "claimed", hasBegun: false, endedAt: null, outcome: null, reason: null, claimedAs: action.as, lease: { work: "run", isOverdue: false } }));
        Object.assign(one, { task: { ...one.task, state: "active" }, isSentBack: false, hasResult: false, checks: [] });
      } else if (action.kind === "start") {
        Object.assign(last, { status: "running", hasBegun: true });
        const ending = below(5);
        if (ending < 3) end(one, "completed", "finished", null);
        else if (ending === 3) { end(one, "failed", "failed", "model"); one.faults += 1; } else end(one, "interrupted", null, null);
      } else if (action.kind === "look") last.lease = null;
      else if (action.kind === "collect") { assert.ok(!one.hasResult); last.lease = null; Object.assign(one, { hasResult: true, checks: [0, 1].map((at) => ({ criterionId: `c${at}`, state: "open", wasUnseen: false })) }); } else {
        const check = one.checks.find(({ criterionId }) => criterionId === action.criterionId);
        assert.equal(check.state, "open");
        check.state = pick(["passed", "passed", "passed", "failed", "couldNotRun"]);
        check.wasUnseen = check.state === "couldNotRun";
      }
    };
    const person = (name) => {
      const one = world[name];
      const step = look().find(({ taskId, kind }) => taskId === name && kind === W);
      if (one.task.state === "review" && one.hasResult) {
        if (one.checks.every(({ state }) => state === "passed") && next() < 0.7) Object.assign(one, { isAccepted: true, task: { ...one.task, state: "accepted" } });
        else if (next() < 0.5) Object.assign(one, { isSentBack: true, task: { ...one.task, state: "ready" } });
      } else if (["sentBack", "ended", "interrupted"].includes(step.why) && next() < 0.6) {
        for (let times = 0; times < 2; times += 1) one.permits.add(placeOf(one));
        one.asked += 1;
      } else if (one.task.state === "ready" && next() < 0.05) one.task = { ...one.task, revision: 2 };
    };
    for (let turn = 0; turn < 60; turn += 1) {
      if (next() < 0.5) person(pick(names));
      const steps = look();
      const doing = steps.find(({ state, action }) => state === "eligible" && action.kind !== "claim") ?? steps.find(({ state }) => state === "eligible");
      if (doing) act(doing.taskId, doing.action);
    }
    const steps = look();
    if (steps.every(({ state }) => state === "done")) { finished += 1; assert.ok(names.every((name) => world[name].isAccepted)); }
    // A task whose dependency is not accepted was never begun.
    for (const name of names) if (needs[name].some((other) => !world[other].isAccepted)) assert.equal(world[name].attempts.length, 0);
  }
  assert.ok(finished > 50 && claims > 400, `${finished} finished, ${claims} claims, seed ${SEED}`);
});
