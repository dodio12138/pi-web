// ST-401 to ST-406, RT04: who gets what of a task, of its attempts and their commands, and of workflows. One table of everything that is asked
// for somebody; whatever is not in it has to say that only the owner uses it.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { StudioError, createId } from "../src/index.ts";
import * as execution from "../src/execution/index.ts";
import { grantRead } from "../src/registry/index.ts";
import { attemptSetting } from "./support/attempts.mjs";
import { studio } from "./support/cli.mjs";
import { fakeHost } from "./support/fake-host.mjs";
import { requires, task, taskSetting } from "./support/tasks.mjs";
import { workflowSetting } from "./support/workflows.mjs";

/** Of the task `taskId`, for the project `projectId`. Applied, so that after a refusal nothing may be there. */
const READERS = {
  readTask: (of) => execution.readTask(of),
  reviseTask: (of) => execution.reviseTask({ ...of, task: task({ title: "other" }) }),
  "reviseTask, a preview": (of) => execution.reviseTask({ ...of, task: task({ title: "other" }), apply: false }),
  "reviseTask, another revision": (of) => execution.reviseTask({ ...of, revision: 9, task: task({ title: "other" }) }),
  releaseTask: (of) => execution.releaseTask(of),
  "releaseTask, a preview": (of) => execution.releaseTask({ ...of, apply: false }),
  cancelTask: (of) => execution.cancelTask(of),
  claimTask: (of) => execution.claimTask(of),
  "claimTask, a preview": (of) => execution.claimTask({ ...of, apply: false }),
};
const COMMANDS = {
  show: (id) => [id], "show, a file": (id) => [id, "--yaml"], revise: (id, file) => [id, "--from", file, "--revision", "1", "--apply"], ready: (id) => [id, "--revision", "1", "--apply"], cancel: (id) => [id, "--revision", "1", "--apply"], claim: (id) => [id, "--revision", "1", "--apply"],
};
/** The same of the attempt `attemptId`. */
const ATTEMPT_READERS = {
  readAttempt: (of) => execution.readAttempt(of), giveUpAttempt: (of) => execution.giveUpAttempt(of), "giveUpAttempt, a preview": (of) => execution.giveUpAttempt({ ...of, apply: false }), "giveUpAttempt, by its word": (of) => execution.giveUpAttempt({ ...of, processesGone: true }),
  readRun: (of) => execution.readRun(of), previewRun: (of) => execution.previewRun({ ...of, host: fakeHost([]), model: "one" }), startRun: (of) => execution.startRun({ ...of, host: fakeHost([]), model: "one", runner: "/none" }), stopAttempt: (of) => execution.stopAttempt(of), "stopAttempt, a preview": (of) => execution.stopAttempt({ ...of, apply: false }),
  collectResult: (of) => execution.collectResult(of), "collectResult, a preview": (of) => execution.collectResult({ ...of, apply: false }), readChanges: (of) => execution.readChanges(of), "readChanges, one file": (of) => execution.readChanges({ ...of, path: "project.yaml" }),
  listResultFolder: (of) => execution.listResultFolder(of, ""), withResultFiles: (of) => execution.withResultFiles({ ...of, folder: "a", paths: ["src"] }, () => assert.fail("given to somebody else")),
  readReview: (of) => execution.readReview(of), previewMerge: (of) => execution.previewMerge(of), checkResult: (of) => execution.checkResult({ ...of, digest: "x" }), "checkResult, a preview": (of) => execution.checkResult({ ...of, digest: "x", apply: false }),
  judgeCriterion: (of) => execution.judgeCriterion({ ...of, digest: "x", criterionId: "tests", isPassed: true }), acceptResult: (of) => execution.acceptResult({ ...of, digest: "x", revision: 1 }), "acceptResult, a preview": (of) => execution.acceptResult({ ...of, digest: "x", revision: 1, apply: false }),
  sendBack: (of) => execution.sendBack({ ...of, digest: "x", revision: 1, note: "n", goesOn: true }), takeUpResult: (of) => execution.takeUpResult({ ...of, digest: "x", revision: 1 }),
};
const ATTEMPT_COMMANDS = { attempt: (id) => [id], "give-up": (id) => [id, "--apply"], "show-run": (id) => [id], stop: (id) => [id, "--apply"], run: (id) => [id, "--model", "stub/one", "--apply"],
  collect: (id) => [id, "--apply"], changes: (id) => [id], review: (id) => [id], "merge-preview": (id) => [id], check: (id) => [id, "--digest", "x", "--apply"], judge: (id) => [id, "--digest", "x", "--criterion", "tests", "--passed", "--apply"],
  accept: (id) => [id, "--digest", "x", "--revision", "1", "--apply"], "send-back": (id) => [id, "--digest", "x", "--revision", "1", "--note", "n", "--apply"], "take-up": (id) => [id, "--digest", "x", "--revision", "1", "--apply"],
};
/** The same of the command `operationId`. */
const OPERATION_READERS = {
  readApproval: (of) => execution.readApproval(of), answerApproval: (of) => execution.answerApproval({ ...of, digest: "x", answer: "once" }), "answerApproval, a preview": (of) => execution.answerApproval({ ...of, digest: "x", answer: "no", apply: false }), takeBackApproval: (of) => execution.takeBackApproval(of),
};
const OPERATION_COMMANDS = { approval: (id) => [id], answer: (id) => [id, "--digest", "x", "--yes", "--apply"], "take-back": (id) => [id, "--apply"] };
/** The same of the workflow `workflowId`. */
const WORKFLOW_READERS = {
  readWorkflow: (of) => execution.readWorkflow(of), continueWorkflow: (of) => execution.continueWorkflow({ ...of, driver: "/none" }), "continueWorkflow, a preview": (of) => execution.continueWorkflow({ ...of, apply: false }), pauseWorkflow: (of) => execution.pauseWorkflow(of), "pauseWorkflow, a preview": (of) => execution.pauseWorkflow({ ...of, apply: false }),
  cancelWorkflow: (of) => execution.cancelWorkflow(of), "cancelWorkflow, a preview": (of) => execution.cancelWorkflow({ ...of, apply: false }),
};
const WORKFLOW_COMMANDS = { show: (id) => [id], continue: (id) => [id, "--apply"], pause: (id) => [id, "--apply"], cancel: (id) => [id, "--apply"] };
/** Asked for by whoever was given the fence of an attempt, or a workflow to drive, and not for a project. */
const RUNNERS = ["driveWorkflow", "endAttempt", "renewLease", "runAttempt", "startAttempt"];
/** Take no reader: the person at the machine runs them. */
const OWNERS = ["backupTasks", "beginNewTaskLog", "deleteTask", "readOverviews", "reconcileAttempts", "removeAttemptTree", "restoreTasks", "upgradeTasks"];
const OWNER_COMMANDS = ["backup", "delete", "new-log", "reconcile", "remove-tree", "restore", "upgrade"];
/** Of a whole project, or of no Studio at all. */
const OTHERS = ["createTask", "doOnce", "draftTaskSet", "listApprovals", "listAttempts", "listTasks", "listWorkflows", "lookAtTaskSet", "openTaskSet", "orderTasks", "publishTaskSet", "readOverview", "readTaskFile", "readWorkflowFile", "startWorkflow", "taskFileOf"];
/** Know nothing of any Studio. */
const PURE = ["isFromSet", "listProjectFolder", "isObjectName", "marksOf", "patchBetween", "projectPlace", "shownText", "textOf", "waitsForPerson", "wordsOf"];
const named = (table) => new Set(Object.keys(table).map((name) => name.split(",")[0]));

test("ST-401: no function and no command is missing from the table", async () => {
  const functions = Object.entries(execution).filter(([, value]) => typeof value === "function").map(([name]) => name);
  assert.deepEqual(functions.sort(), [...named(READERS), ...named(ATTEMPT_READERS), ...named(OPERATION_READERS), ...named(WORKFLOW_READERS), ...RUNNERS, ...OWNERS, ...OTHERS, ...PURE].sort());
  const commands = new Set([...(await studio([], 2)).matchAll(/^ {2}studio task (\S+)/gm)].map(([, name]) => name));
  assert.deepEqual([...commands].sort(), [...named(COMMANDS), ...named(ATTEMPT_COMMANDS), ...named(OPERATION_COMMANDS), ...OWNER_COMMANDS, "approvals", "attempts", "create", "list", "order"].sort());
  assert.deepEqual([...new Set([...(await studio([], 2)).matchAll(/^ {2}studio workflow (\S+)/gm)].map(([, name]) => name))].sort(), [...named(WORKFLOW_COMMANDS), "keep", "list", "start", "use"].sort());
  for (const command of OWNER_COMMANDS) assert.match(await studio(["task", command, "--project", createId("project"), "--studio", "/none"], 2), /^Usage:/);
});

test("ST-401, RT04: whoever may not see a task gets one answer, whatever there is", async (t) => {
  const { studioRoot, projects, place, at, create, erase, read, list } = await taskSetting(t, ["a", "other", "granted"]);
  const mine = await create({ title: "mine" });
  const foreign = await create({ title: "foreign" }, "other");
  const gone = await create({ title: "gone" });
  await erase(gone);
  await grantRead({ studioRoot, readerId: projects.granted, ownerId: projects.a });
  const unknown = createId("task");
  const file = join(place, "task.yaml");
  writeFileSync(file, JSON.stringify(task({ title: "other" })));
  const refusedTo = {
    "another project": [projects.other, { mine, gone, unknown }],
    "a project with a grant": [projects.granted, { mine, foreign, gone, unknown }],
    "an unknown project": [createId("project"), { mine, foreign, gone, unknown }],
    "its own project": [projects.a, { foreign, gone, unknown }],
    "the owner": [null, { gone, unknown }],
  };
  const answers = new Set();
  for (const [who, [projectId, tasks]] of Object.entries(refusedTo)) {
    for (const [which, taskId] of Object.entries(tasks)) {
      for (const [name, ask] of Object.entries(READERS)) {
        const error = await ask({ ...at(taskId, 1), projectId }).then(() => assert.fail(`${name} of ${which} for ${who}`), (reason) => reason);
        assert.ok(error instanceof StudioError, `${name} of ${which} for ${who}: ${error.stack}`);
        answers.add(JSON.stringify(error));
      }
      for (const [name, args] of Object.entries(COMMANDS)) {
        const written = await studio(["task", name.split(",")[0], ...args(taskId, file), ...(projectId ? ["--project", projectId] : []), "--studio", studioRoot, "--json"], 3);
        answers.add(JSON.stringify(written.error));
      }
    }
  }
  assert.deepEqual([...answers], [JSON.stringify({ code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed.", details: {} })]);

  // Nor does a dependency tell whether there is a task, also not to the owner, who sees both.
  const naming = new Set();
  for (const taskId of [foreign, gone, unknown]) {
    const dependencies = requires(taskId);
    for (const attempt of [
      () => execution.createTask({ studioRoot, projectId: projects.a, by: "human", task: task({ dependencies }), apply: true }), () => execution.createTask({ studioRoot, projectId: projects.a, by: "human", task: task({ dependencies }) }),
      ...[projects.a, null].map((projectId) => () => execution.reviseTask({ ...at(mine, 1), projectId, task: task({ dependencies }) })),
    ]) naming.add(JSON.stringify(await attempt().then(() => assert.fail("a dependency"), (reason) => reason)));
  }
  assert.deepEqual([...naming].map((text) => JSON.parse(text).details), [{ documentType: "Task", issues: [{ pointer: "/dependencies/0/taskId", rule: "dependency.notInProject" }] }]);

  // Nothing that was refused has left a trace.
  for (const id of [mine, foreign]) assert.deepEqual(await read(id).then(({ state, revision, stateVersion }) => [state, revision, stateVersion]), ["draft", 1, 1]);
  assert.deepEqual([await list("a"), await list("other"), await list("granted"), await list(null)].map((tasks) => tasks.map(({ title }) => title)), [["mine"], ["foreign"], [], ["mine", "foreign"]]);
  assert.deepEqual(await execution.orderTasks({ studioRoot, projectId: projects.granted }), { ready: [], later: [] });
  await assert.rejects(execution.createTask({ studioRoot, projectId: createId("project"), by: "human", task: task(), apply: true }), { code: "NOT_FOUND_OR_DENIED" });
  for (const ask of [execution.listTasks, execution.orderTasks]) await assert.rejects(ask({ studioRoot, projectId: createId("project") }), { code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed." });
  // Left out, wrong or empty, it is an error and not the owner.
  for (const projectId of [undefined, "", 0, false, "null", projects.a.toUpperCase()]) {
    for (const ask of [...Object.values(READERS), execution.listTasks, execution.orderTasks]) await assert.rejects(ask({ ...at(mine, 1), projectId }), { code: "INVALID_SCHEMA" });
  }
  await assert.rejects(execution.createTask({ studioRoot, projectId: null, by: "human", task: task(), apply: true }), { code: "INVALID_SCHEMA" }, "a task is always of one project");

  for (const projectId of [projects.a, null]) for (const name of ["readTask", "reviseTask, a preview", "releaseTask, a preview"]) assert.ok(await READERS[name]({ ...at(mine, 1), projectId }), name);
  assert.equal((await READERS.reviseTask({ ...at(mine, 1), projectId: projects.a })).isWritten, true);
});

test("ST-402, RT04: whoever may not see an attempt gets one answer, and a fence alone opens nothing", async (t) => {
  const { studioRoot, store, projects, ready, claim, attempts, sql } = await attemptSetting(t, ["a", "other", "granted"]);
  const { attempt: { attemptId: mine, fence } } = await claim(await ready());
  await grantRead({ studioRoot, readerId: projects.granted, ownerId: projects.a });
  const unknown = createId("attempt");
  const answers = new Set();
  for (const [projectId, ids] of [[projects.other, [mine, unknown]], [projects.granted, [mine, unknown]], [createId("project"), [mine, unknown]], [projects.a, [unknown]], [null, [unknown, "x", createId("task")]]]) {
    for (const attemptId of ids) {
      for (const [name, ask] of Object.entries(ATTEMPT_READERS)) {
        const error = await ask({ studioRoot, store, projectId, attemptId, by: "human", apply: true }).then(() => assert.fail(name), (reason) => reason);
        assert.ok(error instanceof StudioError, `${name}: ${error.stack}`);
        answers.add(JSON.stringify(error));
      }
      if (!attemptId.startsWith("attempt_")) continue;
      for (const [name, args] of Object.entries(ATTEMPT_COMMANDS)) answers.add(JSON.stringify((await studio(["task", name, ...args(attemptId), ...(projectId ? ["--project", projectId] : []), "--studio", studioRoot, "--json"], 3)).error));
    }
  }
  assert.deepEqual([...answers], [JSON.stringify({ code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed.", details: {} })]);
  assert.deepEqual([(await attempts(projects.other)).length, (await attempts(projects.granted)).length, (await attempts(projects.a)).length], [0, 0, 1]);
  await assert.rejects(attempts(createId("project")), { code: "NOT_FOUND_OR_DENIED" });
  for (const projectId of [undefined, "", 0]) for (const ask of [...Object.values(ATTEMPT_READERS), execution.listAttempts]) await assert.rejects(ask({ studioRoot, store, projectId, attemptId: mine, by: "human", apply: true }), { code: "INVALID_SCHEMA" });
  for (const by of [undefined, "agent"]) for (const ask of [execution.giveUpAttempt, execution.removeAttemptTree, execution.stopAttempt, ATTEMPT_READERS.previewRun, ATTEMPT_READERS.startRun, ...["collectResult", "checkResult", "judgeCriterion", "acceptResult", "sendBack", "takeUpResult"].map((name) => ATTEMPT_READERS[name])]) await assert.rejects(ask({ studioRoot, store, projectId: null, attemptId: mine, by, apply: true }), { code: "PERMISSION_DENIED" });
  // Whoever has a right number but not the attempt, or the attempt but not its number.
  for (const report of [{ attemptId: unknown, fence }, { attemptId: mine, fence: fence + 1 }]) {
    assert.deepEqual([(await execution.startAttempt({ studioRoot, ...report })).heard, await execution.renewLease({ studioRoot, ...report }), await execution.endAttempt({ studioRoot, ...report, outcome: "failed", used: { minutes: 1, tokens: 1 } })], ["late", "late", "late"]);
  }
  assert.deepEqual(sql("SELECT status FROM attempts"), [{ status: "claimed" }]);
});

test("ST-404, RT04: whoever may not see a command gets one answer, also when they know its digest", async (t) => {
  const { studioRoot, projects, ready, claim, begun, question } = await attemptSetting(t, ["a", "other", "granted"]);
  const { wanted, operationId: mine } = await question(await begun((await claim(await ready())).attempt), "echo MARKEDCOMMAND");
  await grantRead({ studioRoot, readerId: projects.granted, ownerId: projects.a });
  const unknown = createId("operation");
  const answers = new Set();
  for (const [projectId, ids] of [[projects.other, [mine, unknown]], [projects.granted, [mine, unknown]], [createId("project"), [mine, unknown]], [projects.a, [unknown]], [null, [unknown, "x", createId("task")]]]) {
    for (const operationId of ids) {
      for (const [name, ask] of [...Object.entries(OPERATION_READERS), ["the right digest", (of) => execution.answerApproval({ ...of, digest: wanted.digest, answer: "once" })]]) {
        const error = await ask({ studioRoot, projectId, operationId, by: "human", apply: true }).then(() => assert.fail(name), (reason) => reason);
        assert.ok(error instanceof StudioError, `${name}: ${error.stack}`);
        answers.add(JSON.stringify(error));
      }
      if (operationId.startsWith("op_")) for (const [name, args] of Object.entries(OPERATION_COMMANDS)) answers.add(JSON.stringify((await studio(["task", name, ...args(operationId), ...(projectId ? ["--project", projectId] : []), "--studio", studioRoot, "--json"], 3)).error));
    }
  }
  assert.deepEqual([...answers], [JSON.stringify({ code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed.", details: {} })]);
  const waiting = (projectId) => execution.listApprovals({ studioRoot, projectId }).then((all) => all.length);
  assert.deepEqual([await waiting(projects.other), await waiting(projects.granted), await waiting(projects.a), await waiting(null)], [0, 0, 1, 1]);
  await assert.rejects(waiting(createId("project")), { code: "NOT_FOUND_OR_DENIED" });
  for (const projectId of [undefined, "", 0]) for (const ask of [...Object.values(OPERATION_READERS), execution.listApprovals]) await assert.rejects(ask({ studioRoot, projectId, operationId: mine, by: "human", apply: true }), { code: "INVALID_SCHEMA" });
  for (const by of [undefined, "agent"]) for (const ask of [execution.answerApproval, execution.takeBackApproval]) await assert.rejects(ask({ studioRoot, projectId: null, operationId: mine, digest: wanted.digest, answer: "once", by, apply: true }), { code: "PERMISSION_DENIED" });
  // An error says nothing of the command.
  const error = await execution.answerApproval({ studioRoot, projectId: null, operationId: mine, digest: "x", answer: "once", by: "human", apply: true }).catch((reason) => reason);
  assert.ok(error.code === "DIRTY_CONFLICT" && !JSON.stringify(error).includes("MARKEDCOMMAND"));
});

test("ST-406, RT04: whoever may not see a workflow gets one answer, and only a person changes one", async (t) => {
  const { studioRoot, store, projects, ready, begin, sql, plan } = await workflowSetting(t);
  await ready({ title: "mine" });
  const mine = await begin();
  await grantRead({ studioRoot, readerId: projects.b, ownerId: projects.a });
  const unknown = createId("workflow");
  const answers = new Set();
  const before = sql("SELECT * FROM workflows");
  for (const [projectId, ids] of [[projects.b, [mine, unknown]], [createId("project"), [mine, unknown]], [projects.a, [unknown]], [null, [unknown, "x", createId("task")]]]) {
    for (const workflowId of ids) {
      for (const [name, ask] of Object.entries(WORKFLOW_READERS)) answers.add(JSON.stringify(await ask({ studioRoot, store, projectId, workflowId, by: "human", apply: true }).then(() => assert.fail(name), (reason) => reason)));
      if (workflowId.startsWith("wf_")) for (const [name, args] of Object.entries(WORKFLOW_COMMANDS)) answers.add(JSON.stringify((await studio(["workflow", name, ...args(workflowId), ...(projectId ? ["--project", projectId] : []), "--studio", studioRoot, "--json"], 3)).error));
    }
  }
  assert.deepEqual([...answers], [JSON.stringify({ code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed.", details: {} })]);
  for (const projectId of [undefined, "", 0]) for (const ask of [...Object.values(WORKFLOW_READERS), execution.listWorkflows]) await assert.rejects(ask({ studioRoot, store, projectId, workflowId: mine, by: "human", apply: true }), { code: "INVALID_SCHEMA" });
  const changing = Object.entries(WORKFLOW_READERS).filter(([name]) => name !== "readWorkflow").map(([, ask]) => ask);
  for (const ask of changing) await assert.rejects(ask({ studioRoot, store, projectId: null, workflowId: mine, by: "agent", apply: true }), { code: "PERMISSION_DENIED" });
  // What an attempt has started is no person, whatever it says.
  process.env.STUDIO_ATTEMPT = createId("attempt");
  try {
    await assert.rejects(execution.driveWorkflow({ studioRoot, store, workflowId: mine, start: () => assert.fail() }), { code: "PERMISSION_DENIED" });
    for (const ask of [...changing, plan]) await assert.rejects(ask({ studioRoot, store, projectId: null, workflowId: mine, by: "human", apply: true }), { code: "PERMISSION_DENIED" });
  } finally {
    delete process.env.STUDIO_ATTEMPT;
  }
  assert.deepEqual(sql("SELECT * FROM workflows"), before);
  assert.deepEqual([(await execution.listWorkflows({ studioRoot, projectId: projects.b })).length, (await studio(["workflow", "list", "--studio", studioRoot, "--json"])).workflows.length], [0, 1]);
});
