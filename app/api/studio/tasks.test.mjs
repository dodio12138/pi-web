// The tasks of a project over the route (M4-ADR-0067 to 0069): from a sentence to
// an accepted result, with the real process beside the server, the real driver,
// runner and Pi, and a model on 127.0.0.1; and what nobody gets.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { attemptSetting } from "../../../packages/studio-core/test/support/attempts.mjs";
import { until } from "../../../packages/studio-core/test/support/workflows.mjs";
import { modelServer } from "../../../packages/studio-adapter-pi/test/support/model-server.mjs";
import { agentDir, allowFolders, jiti, post, put, send } from "./__fixtures__/studio-routes.mjs";

const { endStudioTasks } = await jiti.import(join(process.cwd(), "lib/studio-tasks.ts"));
const LIMITS = { attempts: 3, minutes: 30, tokens: 300_000 };
const content = (more) => ({ title: "Add a greeting", objective: "Add a greeting\n\nIn src/hello.txt.", allowedChanges: ["src"], limits: LIMITS, criteria: [
  { criterionId: "there", kind: "command", description: "d", run: ["/bin/test", "-f", "src/hello.txt"], timeoutSeconds: 60 }, { criterionId: "nice", kind: "manual", description: "It sounds friendly" },
], ...more });
const ruleOf = ({ error }) => error.details.issues?.[0].rule ?? error.details.reason;

async function setting(t, reply = () => ({ text: "done" })) {
  const s = await attemptSetting(t, ["a", "b"]);
  mkdirSync(agentDir, { recursive: true });
  const server = await modelServer(t, join(s.place, "pi"), reply);
  copyFileSync(join(server.agentDir, "models.json"), join(agentDir, "models.json"));
  const env = { ...server.env };
  delete env.PI_CODING_AGENT_DIR;
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    endStudioTasks();
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    assert.equal(existsSync(env.STUDIO_TEST_OUTSIDE), false, "nothing but this machine was contacted");
  });
  await put({ studioRoot: s.studioRoot, enabled: true });
  const other = join(s.place, "b");
  allowFolders(s.root, other);
  const ask = (action, more, status, cwd = s.root) => post("tasks", { cwd, action, ...more }, status);
  const order = (action, more, status, request = randomUUID()) => ask(action, { request, ...more }, status);
  const row = async (id) => (await ask("list")).rows.find((one) => one.id === id);
  return {
    ...s, ...server, other, ask, order, row,
    seen: (id, moment) => until(async () => { const found = await row(id); return found?.moment === moment ? found : null; }, `it never is ${moment}`),
  };
}

test("ACTUAL ST-407, A01, U02: from a sentence to an accepted result, and every decision is made once", { timeout: 240_000 }, async (t) => {
  const steps = [
    { calls: [["write", { path: "src/hello.txt", content: "Hey.\n" }]] }, { calls: [["bash", { command: "curl http://127.0.0.1:9/\u202Ex" }]] }, { text: "done" },
    { calls: [["write", { path: "src/hello.txt", content: "Good morning.\n" }]] }, { text: "done" },
  ];
  const { ask, order, row, seen, requests, root, git, other, studioRoot } = await setting(t, (_body, number) => steps[number - 1]);
  const id = createId("task");
  assert.deepEqual(await ask("list"), { rows: [], questions: [], waits: 0, isMoving: false });
  assert.ok(!existsSync(join(studioRoot, ".studio/db/execution.sqlite")), "looking makes nothing");

  // Written down, sent once more, and changed on the ground of what was seen.
  const request = randomUUID();
  const first = await order("write", { task: id, revision: null, content: content({ criteria: [] }) }, 200, request);
  assert.deepEqual([first.isRepeated, first.revision, first.view.rows.map(({ title, moment, lacks, waits }) => [title, moment, lacks, waits])], [false, 1, [["Add a greeting", "incomplete", ["criterion"], false]]]);
  assert.equal((await order("write", { task: id, revision: null, content: content({ criteria: [] }) }, 200, request)).isRepeated, true);
  assert.equal(ruleOf(await order("write", { task: id, revision: null, content: content() }, 409, request)), "duplicateId");
  assert.equal(ruleOf(await order("write", { task: id, revision: null, content: content() }, 409)), "duplicateId", "nor another task with its ID");
  assert.equal((await order("write", { task: id, revision: 1, content: content() })).revision, 2);
  assert.equal(ruleOf(await order("write", { task: id, revision: 1, content: content({ title: "late" }) }, 409)), "task.changed");
  assert.equal((await order("write", { task: id, revision: 2, content: content({ limits: { ...LIMITS, attempts: 0 } }) }, 422)).error.details.issues[0].pointer, "/limits/attempts");
  const shown = await ask("task", { task: id });
  assert.deepEqual([shown.revision, shown.state, shown.content.allowedChanges, shown.review, shown.commands.map(({ text }) => text.lines)], [2, "draft", ["src/"], null, [["/bin/test -f src/hello.txt"]]], "a folder is one, also without its /");

  // What is agreed to: a preview writes nothing and asks no model.
  writeFileSync(join(root, "src/notes.txt"), "mine\n");
  const plan = await ask("plan", { task: id, revision: 2, model: "stub/one" });
  assert.deepEqual([plan.why, plan.model.isPriced, plan.most, plan.first.why, plan.first.branch, plan.first.missing], [null, false, { attempts: 1, minutes: 10, tokens: 100_000 }, null, "main", ["src/notes.txt"]]);
  assert.deepEqual(plan.commands.map(({ id: name, seconds, marks }) => [name, seconds, marks]), [["there", 60, []]]);
  assert.deepEqual([(await ask("plan", { task: id, revision: 2, model: "stub/none" })).why, (await ask("plan", { task: id, revision: 2, model: "bare/one" })).why], ["model", "credentials"]);
  assert.equal(ruleOf(await ask("plan", { task: id, revision: 1, model: "stub/one" }, 409)), "task.changed");
  assert.deepEqual([(await row(id)).moment, requests.length], ["ready", 0]);
  assert.equal(ruleOf(await order("start", { task: id, revision: 2, model: "stub/small", digest: plan.digest }, 409)), "workflow.changed", "with another model it is another start");
  assert.equal((await row(id)).moment, "ready");
  const begin = randomUUID();
  const start = { task: id, revision: 2, model: "stub/one", digest: plan.digest };
  assert.equal((await order("start", start, 200, begin)).driving, "driving");
  assert.equal((await order("start", start, 200, begin)).isRepeated, true);

  // The question: exactly the command, and an answer for just this one.
  const asking = await seen(id, "asking");
  assert.ok(asking.waits && asking.attempt.use.ofTokens === 100_000 && asking.workflow.model === "stub/one");
  const { questions: [question], waits } = await ask("list");
  assert.deepEqual([waits, question.task, question.number, question.text, question.marks, question.mayRepeat], [1, id, 1, { lines: ["curl http://127.0.0.1:9/⟦U+202E⟧x"], unusual: 1 }, ["network"], false]);
  const no = { question: question.id, digest: question.digest, answer: "no", note: "没有网络也能做" };
  assert.equal(ruleOf(await order("answer", { ...no, digest: `sha256:${"0".repeat(64)}` }, 409)), "approval.anotherOperation");
  assert.equal(ruleOf(await order("answer", { ...no, answer: "run" }, 409)), "approval.refused");
  await order("answer", no);
  assert.equal(ruleOf(await order("answer", { ...no, answer: "once" }, 409)), "approval.late", "the first answer counts");

  // The result, and why it cannot be accepted yet.
  const result = await seen(id, "result");
  assert.deepEqual([result.result.standings.map(({ state }) => state), result.result.obstacles, result.result.changes], [["passed", "open"], ["criteria"], 1]);
  const { review } = await ask("task", { task: id });
  const { files, digest } = await ask("changes", { attempt: review.attempt });
  assert.deepEqual([digest, files.map(({ path, kind, added, patch }) => [path, kind, added, patch.includes("+Hey.")])], [review.digest, [["src/hello.txt", "added", 1, true]]]);
  const at = { attempt: review.attempt, digest: review.digest, revision: 2 };
  assert.equal(ruleOf(await order("accept", at, 409)), "result.notAcceptable");
  const judge = { attempt: review.attempt, digest: review.digest, criterion: "nice", isPassed: false, note: "太随便了" };
  await order("judge", judge);
  assert.deepEqual((await ask("task", { task: id })).review.checks.map(({ state, note, exitCode }) => [state, note, exitCode]), [["passed", null, 0], ["failed", "太随便了", null]]);
  // A check once more, by itself.
  await order("check", { ...at, criterion: "there" });
  await until(async () => (await ask("task", { task: id })).review.checks[0].state === "passed");

  // Sent back, once; and then one more attempt, for the one that was seen.
  const back = randomUUID();
  assert.equal((await order("sendBack", { ...at, note: "更正式一点", goesOn: true }, 200, back)).view.rows[0].moment, "again");
  assert.equal((await order("sendBack", { ...at, note: "更正式一点", goesOn: true }, 200, back)).isRepeated, true);
  assert.equal(ruleOf(await order("sendBack", { ...at, note: "other", goesOn: true }, 409)), "task.notInReview");
  const { workflow, attempt, next } = await row(id);
  assert.deepEqual([attempt.id, next], [review.attempt, { attempts: 1, minutes: next.minutes, tokens: next.tokens }]);
  assert.equal(ruleOf(await order("goOn", { workflow: workflow.id, again: { task: id, after: null } }, 409)), "workflow.changed");
  assert.equal(requests.length, 3, "nothing was asked meanwhile");
  await order("goOn", { workflow: workflow.id, again: { task: id, after: attempt.id } });
  await until(async () => { const found = await row(id); return found.moment === "result" && found.attempt.number === 2; });
  assert.match(JSON.stringify(requests[3]), /更正式一点/);

  // Accepted once; it is the person who merges.
  const { review: second, lastNote } = await ask("task", { task: id });
  assert.equal(lastNote, "更正式一点");
  assert.equal(ruleOf(await order("accept", { ...at, attempt: second.attempt }, 409)), "result.another", "the digest of the one before");
  await order("judge", { ...judge, attempt: second.attempt, digest: second.digest, isPassed: true, note: undefined });
  const accept = randomUUID();
  const decided = { attempt: second.attempt, digest: second.digest, revision: 2 };
  assert.deepEqual((await order("accept", decided, 200, accept)).view.rows.map(({ moment, waits: isWaiting }) => [moment, isWaiting]), [["accepted", false]]);
  assert.equal((await order("accept", decided, 200, accept)).isRepeated, true);
  const merge = await ask("merge", { attempt: second.attempt });
  assert.deepEqual([merge.status, merge.branch, merge.inTheWay], ["clean", "main", []]);
  assert.match(merge.command, /^git merge --no-ff [0-9a-f]{40}$/);
  git(...merge.command.split(" ").slice(1), "--quiet");
  assert.equal(readFileSync(join(root, "src/hello.txt"), "utf8"), "Good morning.\n");
  assert.deepEqual(await ask("merge", { attempt: second.attempt }).then(({ status, command }) => [status, command]), ["merged", null]);

  // Another project gets nothing of it, and one answer whatever there is.
  assert.deepEqual((await ask("list", {}, 200, other)).rows, []);
  const none = new Set();
  for (const [action, more] of [["task", { task: id }], ["changes", { attempt: second.attempt }], ["output", { attempt: second.attempt, criterion: "there" }], ["merge", { attempt: second.attempt }], ["plan", { task: id, revision: 2, model: "stub/one" }], ["task", { task: createId("task") }]]) {
    none.add(JSON.stringify(await ask(action, more, 404, other)));
  }
  const orders = { answer: { question: question.id, digest: question.digest, answer: "once" }, judge, check: { ...at, criterion: "there" }, accept: at, sendBack: { ...at, note: "n", goesOn: false }, goOn: { workflow: workflow.id }, pause: { workflow: workflow.id }, cancel: { workflow: workflow.id }, giveUp: { task: id, revision: 2 }, start, write: { task: id, revision: 2, content: content() } };
  for (const [action, more] of Object.entries(orders)) none.add(JSON.stringify(await ask(action, { request: randomUUID(), ...more }, 404, other)));
  assert.equal(none.size, 1, [...none].join("\n"));
});

test("ACTUAL ST-407: stopping says what is known, and a page that lost the answer finds it", { timeout: 180_000 }, async (t) => {
  const { ask, order, seen, row, requests } = await setting(t, () => ({ hang: true }));
  const id = createId("task");
  await order("write", { task: id, revision: null, content: content({ criteria: [content().criteria[1]] }) });
  const { digest } = await ask("plan", { task: id, revision: 1, model: "stub/one" });
  await order("start", { task: id, revision: 1, model: "stub/one", digest });
  const { workflow } = await seen(id, "working");
  await until(() => requests.length > 0);
  await order("pause", { workflow: workflow.id });
  assert.deepEqual(await row(id).then(({ moment, workflow: { isPaused } }) => [moment, isPaused]), ["working", true], "what runs goes on");
  const stop = order("cancel", { workflow: workflow.id });
  await seen(id, "stopping");
  const { status, view } = await stop;
  assert.deepEqual([status, view.rows[0].moment, view.rows[0].attempt.end.outcome, view.rows[0].workflow, view.isMoving], ["cancelled", "ready", "cancelled", null, false]);
  assert.equal(requests.length, 1);
  await order("giveUp", { task: id, revision: 1 });
  assert.equal((await row(id)).moment, "givenUp");
});

test("ACTUAL ST-407: a check that the person runs again is at work, not left behind, and stopping it ends nothing else", { timeout: 180_000 }, async (t) => {
  const { ask, order, seen, row, place, other } = await setting(t);
  const id = createId("task");
  await order("write", { task: id, revision: null, content: content({ criteria: [{ criterionId: "slow", kind: "command", description: "d", run: ["/bin/sh", "-c", "[ ! -f ../../slow ] || exec sleep 60"], timeoutSeconds: 90 }] }) });
  const { digest } = await ask("plan", { task: id, revision: 1, model: "stub/one" });
  await order("start", { task: id, revision: 1, model: "stub/one", digest });
  const { workflow, attempt } = await seen(id, "result");
  // The process that drove it has ended: all that is left waits for the person.
  const { review } = await ask("task", { task: id });
  // Beside the folder of the work trees.
  writeFileSync(join(place, "slow"), "");
  const { view } = await order("check", { attempt: attempt.id, digest: review.digest, revision: 1, criterion: "slow" });
  assert.deepEqual([view.rows[0].moment, view.rows[0].isChecked, view.waits, view.isMoving], ["checking", true, 0, true]);
  await ask("stopCheck", { request: randomUUID(), attempt: attempt.id }, 404, other);
  assert.equal((await row(id)).moment, "checking");
  await order("stopCheck", { attempt: attempt.id });
  const stopped = await seen(id, "result");
  assert.deepEqual([stopped.isChecked, stopped.workflow?.id, stopped.result.standings[0].state], [false, workflow.id, "couldNotRun"], "Pi can still be sent on");
  assert.equal((await ask("task", { task: id })).review.checks[0].end, "stopped");
});

test("ST-407, RT03: only the page may ask, and nothing that is not said is taken for a yes", async (t) => {
  const { root, ask, order, other } = await setting(t);
  const body = { cwd: root, action: "list" };
  const by = async (headers) => (await send("tasks", { method: "POST", body, headers })).status;
  assert.deepEqual([await by({}), await by({ "sec-fetch-site": "same-origin" }), await by({ origin: "" }), await by({ origin: "null" }), await by({ origin: "http://localhost:3000" }), await by({ origin: "http://evil.test" }), await by({ "sec-fetch-site": "cross-site" }), await by({ "sec-fetch-site": "none" })],
    [200, 200, 403, 403, 403, 403, 403, 403]);
  assert.equal((await send("tasks", { method: "POST", body, headers: { "content-type": "text/plain" } })).status, 415);
  const id = createId("task");
  for (const [action, more] of [["upgrade", {}], ["write", { task: id, revision: null, content: {} }], ["write", { request: "short", task: id, revision: null, content: {} }], ["list", { all: true }], ["delete", { task: id }], ["accept", { request: randomUUID(), attempt: id, revision: 1 }], ["plan", { task: id, revision: 1 }]]) {
    assert.equal((await ask(action, more, 400)).error.code, "INVALID_SCHEMA", action);
  }
  // Whatever a task says is in no error.
  const refused = await order("write", { task: id, revision: null, content: { title: "MARKED", objective: "MARKED", allowedChanges: ["../MARKED"] } }, 422);
  assert.ok(!JSON.stringify(refused).includes("MARKED"));
  await ask("list", {}, 200, other);
});

test("ACTUAL ST-407, A01: tasks of an older Studio are upgraded by the person only, with a backup, and tasks of a folder that is not the registered one stay shut", async (t) => {
  const { studioRoot, sql, ask, order, root, git, place } = await setting(t);
  await order("write", { task: createId("task"), revision: null, content: content() });
  endStudioTasks();
  sql("DROP TABLE requests");
  sql("DELETE FROM studio_migrations WHERE version = 7");
  sql("PRAGMA user_version = 6");
  assert.equal((await ask("list", {}, 422)).error.details.direction, "older");
  assert.deepEqual(await ask("upgrade", { apply: false }), { status: "changed", from: 6, to: 7, backup: null });
  assert.ok(!existsSync(join(studioRoot, "backups")));
  const { backup, status } = await ask("upgrade", { apply: true });
  assert.deepEqual([status, existsSync(join(studioRoot, backup)), backup.startsWith("backups/")], ["changed", true, true]);
  assert.equal((await ask("list")).rows.length, 1);
  assert.equal((await ask("upgrade", { apply: true })).status, "unchanged");

  const tree = join(place, "tree");
  git("worktree", "add", "--quiet", tree);
  allowFolders(root, tree);
  assert.equal(ruleOf(await ask("list", {}, 409, tree)), "project.elsewhere");
});
