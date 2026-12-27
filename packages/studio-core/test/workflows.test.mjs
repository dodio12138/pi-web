// ST-406, T03: workflows from their start to their end, with an agent that asks no model: what is agreed to, what happens by itself, and where it waits for a person.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { cancelTask, readOverview, readWorkflowFile, startWorkflow } from "../src/execution/index.ts";
import { takeDriving } from "../src/execution/workflow-records.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { rawDatabase } from "./support/contexts.mjs";
import { MARK, requires } from "./support/tasks.mjs";
import { LIMITS, counted, manual, until, workflowSetting } from "./support/workflows.mjs";

/** Does `work`, and `before` at the very moment at which its driver first writes something about what it has seen. */
async function atWriting(t, { sql }, before, work) {
  const { exec } = DatabaseSync.prototype;
  t.after(() => { DatabaseSync.prototype.exec = exec; });
  DatabaseSync.prototype.exec = function (statement) {
    if (statement === "BEGIN IMMEDIATE" && sql("SELECT 1 FROM workflows WHERE driver IS NOT NULL").length > 0) {
      DatabaseSync.prototype.exec = exec;
      before();
    }
    return exec.call(this, statement);
  };
  const done = await work();
  assert.equal(DatabaseSync.prototype.exec, exec, "it did come in between");
  return done;
}

test("ST-406: from a start over released tasks to the last acceptance, with a stop wherever a person has to decide", { timeout: 120_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { ready, begin, plan, drive, goOn, show, states, list, sql, git, log, lastOf, review, judge, accept, begun, checked, ledger, projects, studioRoot } = s;
  const criteria = [counted(log), manual()];
  const first = await ready({ title: "GONEWORDS", criteria, limits: LIMITS });
  const second = await ready({ title: "second", criteria, limits: LIMITS, dependencies: requires(first) });
  const other = await ready({ title: "other", criteria: [manual()], limits: LIMITS });
  await s.create({ title: "draft" });

  const shown = await plan();
  assert.deepEqual([shown.isWritten, shown.why, shown.tasks.map(({ task }) => task.title), shown.tasks.map(({ most }) => most.attempts)], [false, null, ["GONEWORDS", "second", "other"], [1, 1, 1]]);
  assert.deepEqual([shown.first.task.taskId, shown.first.why, shown.model.name, shown.content.tasks[0].most], [first, null, "one", { attempts: 1, minutes: 100, tokens: 100_000 }]);
  assert.deepEqual([sql("SELECT * FROM workflows"), existsSync(join(studioRoot, ".studio/local/workflows"))], [[], false]);
  const id = await begin();
  assert.deepEqual(shown.content.definition.steps.map(({ stepId, kind, dependsOn = [] }) => [stepId, kind, ...dependsOn]), [
    ["task-1-work", "agentTask"], ["task-1-checks", "verification", "task-1-work"], ["task-1-review", "humanReview", "task-1-checks"],
    ["task-2-work", "agentTask", "task-1-review"], ["task-2-checks", "verification", "task-2-work"], ["task-2-review", "humanReview", "task-2-checks"], ["task-3-work", "agentTask"], ["task-3-review", "humanReview", "task-3-work"],
  ]);
  assert.throws(() => sql("UPDATE workflows SET content = '{}'"), /never changes/);

  // One after the other, and then it is gone: no process, no lease, and nothing is asked of a model.
  assert.deepEqual(await drive(id), { "task-1-work": "done", "task-1-checks": "done", "task-1-review": "waiting review", "task-2-work": "pending", "task-2-checks": "pending", "task-2-review": "pending", "task-3-work": "done", "task-3-review": "waiting review" });
  assert.deepEqual([begun, checked(), ledger().leases, (await show(id)).state, (await show(id)).driver], [[lastOf(first), lastOf(other)], ["tests"], 0, "waiting", null]);
  assert.equal((await goOn(id)).status, "nothing");
  // Once more changes nothing.
  assert.equal((await drive(id))["task-1-review"], "waiting review");
  assert.deepEqual([begun.length, checked().length], [2, 1]);

  const take = async (taskId) => {
    const attemptId = lastOf(taskId);
    const { result: { digest, commit } } = await review(attemptId);
    await judge(attemptId, digest, "look");
    await accept(attemptId, digest);
    return commit;
  };
  const commit = await take(first);
  assert.equal((await goOn(id)).status, "changed");
  assert.equal((await drive(id))["task-2-work"], "waiting unmerged");
  const { steps } = await show(id);
  assert.deepEqual([steps[3].halt.about, s.numberOf(second)], [[{ attemptId: lastOf(first), commit }], 0], "it names what a person has to merge");
  assert.equal((await list(projects.a))[0].state, "waiting");
  // Nobody has merged it: the same again, and no loop.
  await goOn(id);
  assert.equal((await drive(id))["task-2-work"], "waiting unmerged");
  git("merge", "--quiet", "--no-ff", "-m", "m", commit);
  assert.equal((await goOn(id)).next[0].stepId, "task-2-work");
  assert.equal(states(await show(id))["task-2-work"], "eligible");
  assert.equal((await drive(id))["task-2-review"], "waiting review");
  await take(second);
  await take(other);
  assert.deepEqual([(await show(id)).state, begun.length, checked().length, sql("SELECT count(*) AS count FROM runs")[0].count], ["done", 3, 2, 3]);
  // What becomes of a task later does not undo it, and the tasks are free for another workflow.
  await s.revise(first, 1, { title: "GONEWORDS", objective: "other", criteria, limits: LIMITS });
  assert.deepEqual([(await show(id)).state, (await goOn(id)).status, (await s.cancel(id)).status], ["done", "over", "unchanged"]);
  await s.release(first, 2);
  assert.equal((await plan()).content.tasks[0].revision, 2);
  await s.erase(first, 2);
  assert.deepEqual([(await show(id)).tasks[0].title, (await show(id)).steps[0].state], [null, "stopped"]);
  assert.deepEqual(["workflow_attempts", "workflow_permits"].map((name) => sql(`SELECT count(*) AS count FROM ${name}`)[0].count), [2, 0]);
  assert.ok(!rawDatabase(s.database).includes("GONEWORDS"));
});

test("ST-406: what is agreed to is a copy, exactly what was shown, and a task is in one workflow at a time", async (t) => {
  const s = await workflowSetting(t);
  const { studioRoot, ready, plan, begin, starting, projects, place, revise, release, drive, show, goOn, cancel, lastOf, numberOf, sql } = s;
  assert.equal((await plan()).why, "nothing");
  const [one, two] = [await ready({ title: "one", criteria: [manual()], limits: LIMITS }), await ready({ title: "two", criteria: [manual()], limits: LIMITS })];
  assert.deepEqual([(await plan({ model: "none" })).why, (await plan({ model: "bare" })).why], ["model", "credentials"]);
  await assertCodeAsync(startWorkflow({ ...starting, projectId: projects.b, apply: false, tasks: [{ taskId: one }] }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(startWorkflow({ ...starting, projectId: null }), "INVALID_SCHEMA");
  await assertCodeAsync(startWorkflow({ ...starting, by: "agent" }), "PERMISSION_DENIED");
  for (const more of [{ retries: 6 }, { retries: -1 }, { retries: 0.5 }, { apply: true }, { tasks: [] }, { tasks: [{ taskId: one }, { taskId: one }] }, { tasks: [{ name: "x", taskId: one }] }]) await assertCodeAsync(plan(more), "INVALID_SCHEMA");
  const draft = await s.create({ title: "draft" });
  assert.deepEqual(await plan({ tasks: [{ taskId: one }, { taskId: draft }] }).then(({ why, others }) => [why, others]), ["notReleased", [{ taskId: draft, workflowId: null }]]);

  // The steps as a file, in another order than the tasks have by themselves.
  const file = join(place, "steps.yaml");
  const work = (name, ...dependsOn) => ({ stepId: name, kind: "agentTask", task: name, ...(dependsOn.length > 0 ? { dependsOn } : {}) });
  const look = (name) => ({ stepId: `${name}-look`, kind: "humanReview", task: name, dependsOn: [name] });
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, steps: [work("x"), look("x"), work("y", "x-look"), look("y")] }));
  const definition = await readWorkflowFile(file);
  const tasks = [{ name: "x", taskId: two }, { name: "y", taskId: one }];
  await assertCodeAsync(plan({ definition }), "INVALID_SCHEMA", "tasks.namesDoNotFit");
  await assertCodeAsync(plan({ definition, tasks: [tasks[0], { name: "z", taskId: one }] }), "INVALID_SCHEMA", "tasks.namesDoNotFit");
  await assertCodeAsync(plan({ definition: { ...definition, steps: [work("x"), { stepId: "c", kind: "verification", task: "x", dependsOn: ["x"] }, { ...look("x"), dependsOn: ["c"] }] }, tasks: [tasks[0]] }), "INVALID_SCHEMA", "step.nothingToCheck");
  // Against what the tasks themselves wait for: nothing could ever begin.
  const last = await ready({ criteria: [manual()], limits: LIMITS, dependencies: requires(one) });
  await assertCodeAsync(plan({ definition, tasks: [{ name: "x", taskId: last }, tasks[1]] }), "INVALID_SCHEMA", "step.againstDependencies");
  assert.equal((await plan({ definition, tasks: [{ name: "x", taskId: one }, { name: "y", taskId: last }] })).status, "planned");
  await cancelTask({ studioRoot, projectId: null, taskId: last, revision: 1, by: "human", apply: true });
  const { digest } = await plan({ definition, tasks });
  for (const more of [{ retries: 1 }, { model: "two" }, { tasks: [{ name: "x", taskId: one }, { name: "y", taskId: two }] }]) assert.notEqual((await plan({ definition, tasks, ...more })).digest, digest);

  // Something changes between the look and the yes.
  await revise(one, 1, { title: "new", criteria: [manual()], limits: LIMITS });
  await assertCodeAsync(startWorkflow({ ...starting, definition, tasks, digest }), "DIRTY_CONFLICT", "workflow.changed");
  const id = await begin({ definition, tasks });
  writeFileSync(file, "changed");
  assert.deepEqual(await plan({ tasks: [{ taskId: one }] }).then(({ why, others }) => [why, others]), ["elsewhere", [{ taskId: one, workflowId: id }]]);
  // Of two who see that nobody drives it, one does.
  const [mine, yours] = [1, 2].map((pid) => ({ boot: "b", pid, startedAt: "s" }));
  assert.deepEqual([await takeDriving(studioRoot, id, null, mine), await takeDriving(studioRoot, id, null, yours), await takeDriving(studioRoot, id, mine, yours)], [true, false, true]);
  // Paused after the driver has looked, and right before it claims: it does not.
  await atWriting(t, s, () => sql("UPDATE workflows SET paused_at = 'now'"), () => drive(id));
  assert.deepEqual([(await show(id)).state, numberOf(two), s.ledger().leases], ["paused", 0, 0]);
  await goOn(id);
  assert.deepEqual(await drive(id), { x: "done", "x-look": "waiting review", y: "pending", "y-look": "pending" });
  // Two who start the same at once: one does.
  const third = await ready({ title: "three", criteria: [manual()], limits: LIMITS });
  const { digest: agreed } = await plan({ tasks: [{ taskId: third }] });
  const both = await Promise.all([1, 2].map(() => startWorkflow({ ...starting, tasks: [{ taskId: third }], digest: agreed }).then(({ status, why }) => why ?? status)));
  assert.deepEqual(both.sort(), ["elsewhere", "started"]);

  // Another revision is another task: also one that would only have another title.
  await revise(one, 2, { title: "newer", criteria: [manual()], limits: LIMITS });
  await assertCodeAsync(goOn(id, { again: [one] }), "DIRTY_CONFLICT", "workflow.notAgain");
  await s.review(lastOf(two)).then(({ result }) => s.judge(lastOf(two), result.digest, "look").then(() => s.accept(lastOf(two), result.digest)));
  assert.deepEqual([await drive(id), numberOf(one), (await show(id)).state], [{ x: "done", "x-look": "done", y: "stopped revised", "y-look": "stopped revised" }, 0, "stopped"]);
  assert.equal((await cancel(id)).status, "unchanged", "nothing is left of it");
  assert.equal((await release(one, 3)).status, "unchanged");
  assert.equal((await plan({ tasks: [{ taskId: one }] })).why, null);
  assert.ok(sql("SELECT content FROM workflows").every(({ content }) => !content.includes(MARK) && !content.includes("three")), "no word of a task");
});

test("ST-406, T03: another attempt only after a fault of the model, as often as was agreed, later each time; and otherwise only when a person says so, for one", { timeout: 120_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { ready, begin, plan, drive, goOn, show, sql, numberOf, lastOf, review, sendBack, begun, run, answerNext } = s;
  const id = await ready({ criteria: [manual()], limits: LIMITS });
  assert.deepEqual((await plan({ retries: 2 })).content.tasks[0].most, { attempts: 3, minutes: 300, tokens: 300_000 });
  const workflow = await begin({ retries: 2 });
  const faulty = () => [["ask"], ["end", "failed", "model"]];
  // The pause is counted from the end that is written down.
  const pauses = [];
  const later = async () => {
    const { steps: [{ notBefore, state }] } = await show(workflow);
    const [{ ended_at: ended }] = sql("SELECT ended_at FROM attempts WHERE attempt_id = ?", lastOf(id));
    pauses.push([state, (Date.parse(notBefore) - Date.parse(ended)) / 1000]);
    sql("UPDATE attempts SET ended_at = '2020-01-01T00:00:00.000Z' WHERE attempt_id = ?", lastOf(id));
  };
  const driving = drive(workflow, faulty);
  for (const count of [1, 2]) {
    await until(async () => numberOf(id) === count && (await show(workflow)).steps[0].notBefore);
    await later();
  }
  assert.equal((await driving)["task-1-work"], "waiting ended");
  assert.deepEqual([numberOf(id), pauses], [3, [["eligible", 60], ["eligible", 120]]]);
  assert.deepEqual(sql("SELECT claimed_as FROM workflow_attempts ORDER BY rowid").map((row) => row.claimed_as), ["first", "retry", "retry"]);

  // Every other end waits for the person. Their word is good for one more, however often it is given.
  const ends = {
    limit: [[["ask", { bytes: 1e9 }]], "waiting ended"],
    "a no, and then a fault of the model": [[["run", "echo hello"], ["end", "failed", "model"]], "waiting ended"],
  };
  let count = 3;
  sql("DELETE FROM workflow_attempts WHERE claimed_as = 'retry'");
  for (const [name, [steps, expected]] of Object.entries(ends)) {
    const preview = await goOn(workflow, { again: [id], apply: false });
    assert.ok(preview.again[0].share.tokens > 0 && !preview.isWritten);
    for (let times = 0; times < 2; times += 1) await goOn(workflow, { again: [id] });
    const answering = steps[0][0] === "run" ? answerNext("no") : null;
    const states = await drive(workflow, () => steps);
    await answering;
    assert.deepEqual([states["task-1-work"], numberOf(id)], [expected, count += 1], name);
  }
  assert.equal((await run(lastOf(id))).run.commands[0].state, "denied");
  // Sent back is a no, too. The next attempt is told what they said.
  await goOn(workflow, { again: [id] });
  assert.equal((await drive(workflow))["task-1-review"], "waiting review");
  await sendBack(lastOf(id), (await review(lastOf(id))).result.digest, { note: "The edge is missing." });
  assert.deepEqual([(await goOn(workflow)).status, (await drive(workflow))["task-1-work"], numberOf(id)], ["nothing", "waiting sentBack", count += 1]);
  // They say so at the very moment at which the driver is about to leave, and count on it.
  const said = await atWriting(t, s, () => sql("INSERT INTO workflow_permits VALUES (?, ?, ?, 'now')", workflow, id, `${lastOf(id)} 0`), () => drive(workflow));
  assert.equal(said["task-1-review"], "waiting review");
  assert.deepEqual([(await run(lastOf(id))).run.handoff.text.includes("The edge is missing."), numberOf(id), begun.length], [true, count + 1, count + 1]);
  await assertCodeAsync(goOn(workflow, { again: [id] }), "DIRTY_CONFLICT", "workflow.notAgain");
});

test("ST-406, T03, W01: what nobody saw end needs a look, and is not done again, neither by itself nor by an older database", { timeout: 120_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { studioRoot, ready, begin, drive, goOn, show, list, sql, numberOf, lastOf, start, attempt, restarted, giveUp, backup, reconcile, log, checked, begun, projects } = s;
  const id = await ready({ criteria: [counted(log)], limits: LIMITS });
  const workflow = await begin({ retries: 5 });
  const before = await backup();
  // Its runner was let in, and is never heard again.
  const silent = async ({ attemptId }) => {
    begun.push(attemptId);
    await start(await attempt(attemptId));
    const other = (text) => JSON.stringify({ ...JSON.parse(text), pid: 999_999 });
    for (const { process } of sql("SELECT process FROM leases WHERE attempt_id = ?", attemptId)) sql("UPDATE leases SET process = ?, expires_at = '2020-01-01T00:00:00.000Z' WHERE attempt_id = ?", other(process), attemptId);
    writeFileSync(s.markOf(attemptId), sql("SELECT process FROM leases WHERE attempt_id = ?", attemptId)[0].process);
    return { status: "unknown", why: null };
  };
  assert.equal((await drive(workflow, undefined, { start: silent }))["task-1-work"], "needsLook unseen");
  assert.deepEqual([(await show(workflow)).state, (await list())[0].state, numberOf(id)], ["needsLook", "needsLook", 1]);
  await goOn(workflow);
  assert.equal((await drive(workflow))["task-1-work"], "needsLook unseen", "asking again proves nothing");
  // After a restart of the computer it is known to be over, but not how far it came.
  restarted(lastOf(id));
  await goOn(workflow);
  assert.deepEqual([(await drive(workflow))["task-1-work"], numberOf(id), (await show(workflow)).state], ["needsLook interrupted", 1, "needsLook"]);

  // Somebody puts a database back in which there was no attempt yet, by hand: with the command it would have ended.
  assert.deepEqual(readdirSync(join(studioRoot, ".studio/local/workflows")), [`${workflow}.${id}.${lastOf(id)}`]);
  for (const suffix of ["-wal", "-shm"]) rmSync(`${s.database}${suffix}`, { force: true });
  copyFileSync(before, s.database);
  assert.deepEqual([(await show(workflow)).steps[0].why, numberOf(id)], ["olderDatabase", 0]);
  assert.equal((await goOn(workflow)).status, "nothing");
  assert.deepEqual([(await drive(workflow))["task-1-work"], numberOf(id)], ["needsLook olderDatabase", 0]);
  await goOn(workflow, { again: [id] });
  assert.equal((await drive(workflow))["task-1-work"], "needsLook unknownTree", "and first it has to be known what is at work there");
  await reconcile();
  await goOn(workflow);
  assert.deepEqual([(await drive(workflow))["task-1-checks"], numberOf(id), begun.length, checked()], ["done", 1, 2, ["tests"]]);

  // Another attempt of the person's has the project.
  const other = await ready({ criteria: [manual()], limits: LIMITS, title: "other" });
  const mine = await ready({ criteria: [manual()], limits: LIMITS, title: "mine" });
  const next = await begin({ tasks: [{ taskId: other }] });
  const { attempt: { attemptId } } = await s.claim(mine);
  assert.equal((await drive(next))["task-1-work"], "waiting place");
  // Nobody has begun that one. As long as somebody is at work there, it waits, and goes on by itself.
  await goOn(next);
  sql("UPDATE leases SET process = '{}', renewed_at = ?, expires_at = ?", new Date().toISOString(), new Date(Date.now() + 60_000).toISOString());
  const waiting = new AbortController();
  const driving = drive(next, undefined, { signal: waiting.signal, timing: { patience: 0 } });
  await delay(1500);
  assert.deepEqual([(await show(next)).state, sql("SELECT count(*) AS count FROM workflow_halts WHERE workflow_id = ?", next)[0].count], ["running", 0]);
  waiting.abort();
  assert.equal(await driving, "ended");
  sql("UPDATE leases SET process = NULL, renewed_at = NULL, expires_at = NULL");
  await goOn(next);
  assert.equal((await drive(next))["task-1-work"], "waiting place");
  assert.deepEqual((await show(next)).steps[0].halt.about, [{ attemptId, commit: null }]);
  await giveUp(attemptId);
  // One of theirs that comes and goes just before the driver claims: then its own is not the first any more, as was decided.
  await goOn(next);
  const attemptsThen = numberOf(other);
  const met = await atWriting(t, s, () => sql("UPDATE attempts SET task_id = ? WHERE attempt_id = ?", other, attemptId), () => drive(next));
  assert.deepEqual([attemptsThen, numberOf(other), met["task-1-work"]], [0, 1, "waiting notMade"]);
  sql("UPDATE attempts SET task_id = ? WHERE attempt_id = ?", mine, attemptId);
  // And one that they claimed for this task themselves is theirs to run.
  const { attempt: own } = await s.claim(other);
  await goOn(next);
  assert.equal((await drive(next))["task-1-work"], "waiting byHand");
  await giveUp(own.attemptId);
  assert.deepEqual([(await drive(next))["task-1-work"], numberOf(other)], ["waiting notMade", 1], "what the person has ended is not begun again behind their back");
  assert.deepEqual([(await list(projects.b)).length, (await list(projects.a)).length], [0, 2]);
  // Cancelled is only what is known to have ended.
  await goOn(next, { again: [other] });
  await drive(next, undefined, { start: silent });
  const open = await s.cancel(next, { waitMs: 0, graceMs: 0 });
  assert.deepEqual([open.status, open.open.map(({ attemptId: one }) => one), open.workflow.state, (await goOn(next)).status], ["unconfirmed", [lastOf(other)], "cancelling", "cancelling"]);
  await giveUp(lastOf(other), { processesGone: true });
  assert.deepEqual([(await s.cancel(next)).status, (await show(next)).state], ["cancelled", "cancelled"]);
});

test("ST-406: checks run once for a result, in the workflow or by hand, and one that did not pass is said and not repeated", { timeout: 120_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { ready, begin, drive, goOn, show, log, checked, lastOf, review, check, collect, attempt, sql } = s;
  const id = await ready({ criteria: [counted(log, "one"), counted(log, "two", "process.exit(require('node:fs').existsSync('src/right.txt') ? 0 : 1)"), counted(log, "three"), { criterionId: "there", kind: "file", description: "d", path: "src/made.txt" }], limits: LIMITS });
  const workflow = await begin({ retries: 5 });
  const failed = { "task-1-work": "done", "task-1-checks": "failed checks", "task-1-review": "waiting review" };
  assert.deepEqual([await drive(workflow), checked()], [failed, ["one", "two", "three"]]);
  assert.equal((await goOn(workflow)).status, "nothing");
  assert.deepEqual([await drive(workflow), checked().length, sql("SELECT count(*) AS count FROM attempts")[0].count], [failed, 3, 1]);
  // The person runs it again themselves; that is what counts.
  const attemptId = lastOf(id);
  const { digest } = (await review(attemptId)).result;
  await assertCodeAsync(check(attemptId, digest, { revision: 2 }), "DIRTY_CONFLICT", "task.changed");
  await check(attemptId, digest, { criteria: ["two"] });
  assert.deepEqual([(await show(workflow)).steps[1].state, checked().length], ["failed", 4]);
  // They put it right in the work tree. The old result is not checked for it, and a new one is, once.
  writeFileSync(join((await attempt(attemptId)).path, "src/right.txt"), "x");
  await collect(attemptId);
  assert.equal((await goOn(workflow)).next[0].stepId, "task-1-checks");
  assert.deepEqual([(await drive(workflow))["task-1-checks"], checked().slice(4)], ["done", ["one", "two", "three"]]);
  // Something changes in the tree while nothing was checked yet.
  writeFileSync(join((await attempt(attemptId)).path, "src/right.txt"), "y");
  await collect(attemptId);
  writeFileSync(join((await attempt(attemptId)).path, "src/right.txt"), "z");
  await goOn(workflow);
  assert.deepEqual([(await drive(workflow))["task-1-checks"], checked().length], ["waiting otherTree", 7]);

  // Work that is in review already is taken on as it is. By itself there is no other attempt at it.
  await s.cancel(workflow);
  await collect(attemptId);
  assert.deepEqual((await s.plan({ retries: 3, tasks: [{ taskId: id }] })).tasks.map(({ most }) => most.attempts), [0]);
  const next = await begin({ retries: 3, tasks: [{ taskId: id }] });
  assert.deepEqual([await drive(next), checked().length], [{ "task-1-work": "done", "task-1-checks": "done", "task-1-review": "waiting review" }, 10]);
  await s.sendBack(attemptId, (await review(attemptId)).result.digest);
  assert.deepEqual([(await drive(next))["task-1-work"], s.numberOf(id)], ["waiting sentBack", 1]);
});

test("ST-607, T03: what a revision has taken out of a workflow is free for another start while the rest goes on, and what is not merged is told for each that could begin", { timeout: 120_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { ready, begin, plan, drive, show, lastOf, review, judge, accept, revise, studioRoot, projects } = s;
  const make = (title, more) => ready({ title, criteria: [manual()], limits: LIMITS, ...more });
  const [first, other] = [await make("first", { priority: "high" }), await make("other")];
  const second = await make("second", { dependencies: requires(first) });
  const id = await begin();
  assert.deepEqual(await drive(id), { "task-1-work": "done", "task-1-review": "waiting review", "task-2-work": "done", "task-2-review": "waiting review", "task-3-work": "pending", "task-3-review": "pending" });
  const inWay = async (...tasks) => plan({ release: true, tasks: tasks.map((taskId) => ({ taskId })) }).then(({ why, others }) => [why, others.map(({ taskId }) => taskId)]);
  assert.deepEqual(await inWay(first, second), ["elsewhere", [first, second]]);
  await revise(first, 1, { title: "first", objective: "otherwise", criteria: [manual()], limits: LIMITS });
  const steps = (await show(id)).steps.map(({ state, why }) => `${state} ${why}`);
  assert.deepEqual([(await show(id)).state, steps[0], steps[4]], ["waiting", "stopped revised", "stopped before"]);
  const overview = await readOverview({ studioRoot, projectId: projects.a });
  assert.deepEqual([...new Set(overview.tasks.map(({ workflow }) => workflow.left))], [1]);
  assert.deepEqual([await inWay(first, second), await inWay(other), await inWay(first, other)], [[null, []], ["elsewhere", [other]], ["elsewhere", [other]]]);

  // Accepted there, that one is free, too; the workflow is done with it.
  const { result: { digest, commit } } = await review(lastOf(other));
  await judge(lastOf(other), digest, "look");
  await accept(lastOf(other), digest);
  const [quick, builds] = [await make("quick", { priority: "high" }), await make("builds", { dependencies: requires(other) })];
  const both = await plan({ tasks: [{ taskId: builds }, { taskId: quick }] });
  assert.deepEqual([both.first.task.taskId, both.first.why, both.unmerged.map(({ task: { taskId }, why, basis }) => [taskId, why, basis.standsOn.map(({ isIn }) => isIn)])], [quick, null, [[builds, "unmerged", [false]]]]);
  const one = await plan({ tasks: [{ taskId: builds }] });
  assert.deepEqual([one.first.why, one.unmerged], ["unmerged", []]);
  s.git("merge", "--quiet", "--no-ff", "-m", "m", commit);
  assert.deepEqual((await plan({ tasks: [{ taskId: builds }, { taskId: quick }] })).unmerged, []);
});
