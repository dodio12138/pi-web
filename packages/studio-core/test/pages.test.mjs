// ST-407: what a page needs of the tasks: one look at everything, a start that also releases, and a request that is done once however often it is sent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createId } from "../src/index.ts";
import { answerApproval, continueWorkflow, createTask, deleteTask, doOnce, readOverview, readTask, sendBack } from "../src/execution/index.ts";
import { keptExecution } from "../src/execution/database.ts";
import { MARK, requires, task, taskSetting } from "./support/tasks.mjs";
import { LIMITS, counted, manual, until, workflowSetting } from "./support/workflows.mjs";

const count = (sql, table) => sql(`SELECT count(*) AS count FROM ${table}`)[0].count;

test("ACTUAL ST-407, A01: a request that is sent twice is done once, with another content refused, and one that changed nothing can be sent again", { timeout: 60_000 }, async (t) => {
  const { studioRoot, projects, at, list, read } = await taskSetting(t, ["a"]);
  const write = (requestId, content, options = {}) => doOnce({ studioRoot, requestId, content }, () => createTask({ studioRoot, projectId: projects.a, by: "human", task: task(content), apply: true, ...options }));
  const id = randomUUID();
  const first = await write(id, { title: "one" });
  assert.deepEqual([first.isRepeated, first.value.isWritten], [false, true]);
  assert.deepEqual(await write(id, { title: "one" }), { isRepeated: true });
  let begun = 0;
  assert.deepEqual([await doOnce({ studioRoot, requestId: id, content: { title: "one" } }, async () => { begun += 1; }), begun], [{ isRepeated: true }, 0], "nothing of it is begun again");
  await assert.rejects(write(id, { title: "two" }), { code: "IDENTITY_CONFLICT" });
  assert.deepEqual((await list()).map(({ title }) => title), ["one"]);
  await assert.rejects(write("short", { title: "x" }), { code: "INVALID_SCHEMA" });

  // At the same moment, from a page and its reload.
  const same = randomUUID();
  const both = await Promise.all([1, 2, 3].map(() => write(same, { title: "three" })));
  assert.deepEqual([both.filter(({ isRepeated }) => !isRepeated).length, (await list()).length], [1, 2]);

  // Refused, or ended in the middle of its first change: nothing is left of it, the ID neither.
  const again = randomUUID();
  const { taskId } = first.value;
  const cancel = (revision) => doOnce({ studioRoot, requestId: again, content: "cancel" }, () => keptExecution.change(studioRoot, (handle) => { handle.run("UPDATE tasks SET state = 'cancelled', state_version = 9 WHERE task_id = ?", taskId); if (revision === 0) throw new Error("killed"); }));
  await assert.rejects(cancel(0), /killed/);
  assert.equal((await read(taskId)).state, "draft");
  assert.equal((await cancel(1)).isRepeated, false);
  // After its first change it is known, whatever became of the rest.
  const half = randomUUID();
  const broken = () => doOnce({ studioRoot, requestId: half, content: 1 }, async () => { await createTask({ studioRoot, projectId: projects.a, by: "human", task: task({ title: "half" }), apply: true }); throw new Error("then"); });
  await assert.rejects(broken(), /then/);
  assert.deepEqual([await broken(), (await list()).filter(({ title }) => title === "half").length], [{ isRepeated: true }, 1]);
  // Whatever is written without a request has nothing to do with one.
  await createTask({ studioRoot, projectId: projects.a, by: "human", task: task(), apply: true });
  const rows = await keptExecution.read(studioRoot, (handle) => handle.all("SELECT * FROM requests"));
  assert.equal(rows.length, 4);
  assert.ok(!JSON.stringify(rows).includes(MARK));

  // The page makes up the ID of a new task, and nobody gets one that is, or was, another's.
  const own = createId("task");
  const make = () => createTask({ studioRoot, projectId: projects.a, by: "human", task: task(), taskId: own, apply: true });
  assert.equal((await make()).taskId, own);
  await assert.rejects(make(), { code: "IDENTITY_CONFLICT" });
  await deleteTask({ ...at(own, 1) });
  await assert.rejects(make(), { code: "IDENTITY_CONFLICT" });
  await assert.rejects(createTask({ studioRoot, projectId: projects.a, by: "human", task: task(), taskId: "task_x", apply: true }), { code: "INVALID_SCHEMA" });
});

test("ACTUAL ST-407: a draft is released by the very start that a person agreed to, and one look tells how everything stands", { timeout: 120_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { studioRoot, projects, sql, log, plan, begin, drive, create, review, judge, accept, goOn, lastOf, runAlone, ready, claim, starting } = s;
  const look = () => readOverview({ studioRoot, projectId: projects.a });
  assert.deepEqual(await look(), { tasks: [], approvals: [] });
  const taskId = await create({ title: "first", criteria: [counted(log), manual()], limits: LIMITS });
  const later = await create({ title: "later", dependencies: requires(taskId), limits: LIMITS });
  const bare = await create({ title: "bare", criteria: [], limits: undefined });
  const of = async (id = taskId) => (await look()).tasks.find((one) => one.task.taskId === id);
  assert.deepEqual((await look()).tasks.map(({ task: { title, state, lacks, waitsFor }, attempt, workflow, review: shown }) => [title, state, lacks, waitsFor.length, attempt, workflow, shown]),
    [["first", "draft", [], 0, null, null, null], ["later", "draft", [], 1, null, null, null], ["bare", "draft", ["criterion", "limits"], 0, null, null, null]]);

  const only = { tasks: [{ taskId }], release: true };
  assert.equal((await plan({ tasks: [{ taskId }] })).why, "notReleased");
  assert.equal((await plan({ tasks: [{ taskId: bare }], release: true })).why, "notReleased", "nobody can agree to what is not there");
  const shown = await plan(only);
  assert.deepEqual([shown.why, shown.first.why, shown.first.task.taskId, shown.tasks[0].task.state], [null, null, taskId, "ready"]);
  assert.deepEqual([(await of()).task.state, count(sql, "workflows")], ["draft", 0], "a preview writes nothing");
  // Something else was shown: nothing is released either.
  await assert.rejects(begin({ ...only, digest: "sha256:0" }), { code: "DIRTY_CONFLICT" });
  assert.equal((await of()).task.state, "draft");
  const id = await begin(only);
  const begun = await of();
  assert.deepEqual([begun.task.state, begun.task.stateVersion, begun.workflow.workflowId, begun.workflow.state, begun.workflow.isCurrent, begun.workflow.tasks], ["ready", 2, id, "idle", true, 1]);
  assert.equal((await of(later)).workflow, null);

  await drive(id);
  const worked = await of();
  assert.deepEqual([worked.task.state, worked.attempt.number, worked.attempt.status, worked.attempt.outcome, worked.attempt.minutes], ["review", 1, "completed", "finished", 100]);
  assert.deepEqual(worked.review, { hasResult: true, changes: 1, standings: [{ criterionId: "tests", kind: "command", state: "passed" }, { criterionId: "look", kind: "manual", state: "open" }], obstacles: ["criteria"] });
  assert.deepEqual(worked.workflow.steps.map(({ state, why }) => [state, why]), [["done", null], ["done", null], ["waiting", "review"]]);
  assert.equal((await readTask({ studioRoot, projectId: projects.a, taskId })).worked, worked.attempt.attemptId);

  // Sent back: one more attempt, for the one that the person has seen, and for no later one.
  const attemptId = lastOf(taskId);
  const { result } = await review(attemptId);
  await sendBack({ studioRoot, projectId: projects.a, attemptId, by: "human", revision: 1, digest: result.digest, note: "Once more.", goesOn: true, apply: true });
  const again = (after) => continueWorkflow({ studioRoot, projectId: projects.a, workflowId: id, by: "human", driver: starting.driver, again: [{ taskId, after }], apply: true });
  await assert.rejects(again("attempt_00000000-0000-4000-8000-000000000000"), { code: "DIRTY_CONFLICT" });
  await assert.rejects(again(null), { code: "DIRTY_CONFLICT" });
  assert.equal(count(sql, "workflow_permits"), 0);
  assert.equal((await again(attemptId)).isWritten, true);
  await drive(id);
  assert.equal((await of()).attempt.number, 2);
  const second = lastOf(taskId);
  const last = await review(second);
  await judge(second, last.result.digest, "look");
  await accept(second, last.result.digest);
  const done = await of();
  assert.deepEqual([done.task.state, done.attempt, done.workflow, done.review], ["accepted", null, null, null], "what is at rest is not looked at any more");
  assert.equal((await readTask({ studioRoot, projectId: projects.a, taskId })).worked, second);
  await goOn(id);

  // Begun, cancelled and begun again: the newest one tells how it stands.
  const twice = await ready({ title: "twice", limits: LIMITS, criteria: [manual()] });
  const old = await begin({ tasks: [{ taskId: twice }] });
  assert.equal((await s.cancel(old)).status, "cancelled");
  assert.equal((await of(twice)).workflow.state, "cancelled");
  const fresh = await begin({ tasks: [{ taskId: twice }] });
  assert.deepEqual(await of(twice).then(({ workflow }) => [workflow.workflowId, workflow.state]), [fresh, "idle"]);
  await s.cancel(fresh);

  // A question, with its turn in the run, and the time that is waited for the person.
  const asking = await ready({ title: "asking", limits: LIMITS, criteria: [manual()] });
  const { attempt } = await claim(asking);
  await runAlone(attempt, [["ask"], ["run", "echo one"], ["run", "echo one"]]);
  const question = await until(async () => (await look()).approvals[0]);
  assert.deepEqual([question.number, question.taskId, question.marks], [1, asking, []]);
  const waiting = (await of(asking)).attempt;
  assert.deepEqual([waiting.status, waiting.waitedMs > 0, waiting.requests.sent], ["running", true, 1]);
  await answerApproval({ studioRoot, projectId: projects.a, operationId: question.operationId, digest: question.digest, answer: "once", by: "human", apply: true });
  const next = await until(async () => (await look()).approvals[0]);
  assert.deepEqual([next.number, next.digest === question.digest, next.operationId === question.operationId], [2, true, false], "the same words, and another question");
  await answerApproval({ studioRoot, projectId: projects.a, operationId: next.operationId, digest: next.digest, answer: "no", by: "human", apply: true });
  await until(async () => (await of(asking)).task.state !== "active");
  assert.deepEqual((await look()).approvals, []);

  for (const projectId of [createId("project"), undefined, null, ""]) await assert.rejects(readOverview({ studioRoot, projectId }), ({ code }) => ["NOT_FOUND_OR_DENIED", "INVALID_SCHEMA"].includes(code), String(projectId));
  assert.deepEqual((await readOverview({ studioRoot, projectId: projects.b })).tasks, []);
});
