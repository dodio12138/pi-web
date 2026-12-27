// What a task is connected with (M5-ADR-0074), over the routes: the passage that it was written from, the tasks that come first, and the chats of its
// runs, which this server lets nobody go on in; with the real process, runner and Pi, and a model on 127.0.0.1.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { until } from "../../../packages/studio-core/test/support/workflows.mjs";
import { agentDir, jiti } from "./__fixtures__/studio-routes.mjs";
import { content, ruleOf, setting } from "./__fixtures__/studio-tasks.mjs";

const load = (path) => jiti.import(join(process.cwd(), path));
const { invalidateSessionPathCache, resolveSessionPath } = await load("lib/session-reader.ts");
const { runFolderOf } = await load("lib/studio-run-folder.ts");

/** A chat in a folder, as Pi writes it. */
function chat(id, cwd) {
  const directory = join(agentDir, "sessions", "chats");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `2026-12-27T00-00-00-000Z_${id}.jsonl`);
  const at = { timestamp: "2026-12-27T00:00:00.000Z" };
  writeFileSync(path, `${[{ type: "session", version: 3, id, cwd, ...at }, { type: "message", id: "u1", parentId: null, ...at, message: { role: "user", content: "a bell" } }].map((line) => JSON.stringify(line)).join("\n")}\n`);
  return path;
}

test("ACTUAL ST-504, T01: a task keeps the passage that it is from, and what comes first is Studio's to judge", { timeout: 120_000 }, async (t) => {
  const { ask, order, row, root, other, sql } = await setting(t);
  const file = chat("origin", root);
  chat("elsewhere", other);
  const [first, second] = [createId("task"), createId("task")];
  await order("write", { task: first, revision: null, content: content({ title: "first" }), origin: { session: "origin", entry: "u1" } });
  const shown = await ask("task", { task: first });
  assert.deepEqual([shown.origin, shown.gone, shown.chats, "origin" in shown.content], [{ session: "origin", entry: "u1" }, [], [], false]);
  await order("write", { task: first, revision: 1, content: content({ title: "first, again" }) });
  assert.deepEqual((await ask("task", { task: first })).origin, { session: "origin", entry: "u1" }, "another revision is from there as well");
  // Nobody says where a chat of another folder is, or that there is one.
  assert.equal((await order("write", { task: createId("task"), revision: null, content: content(), origin: { session: "elsewhere", entry: null } }, 404)).error.code, "NOT_FOUND_OR_DENIED");
  assert.equal((await ask("list")).rows.length, 1);
  // Deleted by whatever program, while this server still knows its place.
  rmSync(file);
  assert.deepEqual((await ask("task", { task: first })).gone, ["origin"]);

  await order("write", { task: second, revision: null, content: content({ title: "second", dependencies: [{ taskId: first, type: "requires" }] }) });
  assert.deepEqual(await row(second).then(({ moment, waits, waitsFor }) => [moment, waits, waitsFor]), ["waitsFor", false, [{ id: first, title: "first, again", reason: "notAccepted" }]]);
  // A circle is refused with its place, and never taken for done: the page would throw its draft away.
  const third = createId("task");
  await order("write", { task: third, revision: null, content: content({ title: "third" }) });
  const circle = await order("write", { task: first, revision: 2, content: content({ title: "first, again", dependencies: [{ taskId: third, type: "requires" }, { taskId: second, type: "requires" }] }) }, 409);
  assert.deepEqual(circle.error.details.issues, [{ pointer: "/dependencies/1/taskId", rule: "dependency.cycle" }]);
  assert.ok(!JSON.stringify(circle).includes("second"));
  assert.equal((await ask("task", { task: first })).revision, 2);
  assert.equal(ruleOf(await order("write", { task: second, revision: 1, content: content({ dependencies: [{ taskId: createId("task"), type: "requires" }] }) }, 422)), "dependency.notInProject");
  sql("UPDATE tasks SET state = 'accepted' WHERE task_id = ?", first);
  assert.deepEqual(await row(second).then(({ moment, waitsFor }) => [moment, waitsFor]), ["ready", []], "by itself");
});

test("ACTUAL ST-504, RT04: the chat of a run opens, and nobody goes on in it here", { timeout: 180_000 }, async (t) => {
  const { ask, order, row, seen, requests, root, other } = await setting(t, () => ({ hang: true }));
  const id = createId("task");
  await order("write", { task: id, revision: null, content: content({ criteria: [content().criteria[1]] }) });
  const { digest } = await ask("plan", { tasks: [{ task: id, revision: 1 }], model: "stub/one" });
  await order("start", { tasks: [{ task: id, revision: 1 }], model: "stub/one", digest });
  await seen(id, "working");
  await until(() => requests.length > 0);
  const { workflow, attempt } = await row(id);
  const { chats: [run], gone } = await until(async () => { const found = await ask("task", { task: id }); return found.chats.length > 0 && found.gone.length === 0 ? found : null; });
  assert.deepEqual([run.attempt, run.number, gone, (await row(id)).attempts], [attempt.id, 1, [], [attempt.id]]);

  const path = await resolveSessionPath(run.session);
  const { cwd } = JSON.parse(readFileSync(path, "utf8").split("\n")[0]);
  // The folder that the engine made is told by its name, and leads back to the project's.
  assert.deepEqual([runFolderOf(cwd).attempt, runFolderOf(cwd).project], [attempt.id, root]);
  const [agent, fresh, events, name, session, fork] = await Promise.all(["agent/[id]", "agent/new", "agent/[id]/events", "sessions/[id]/auto-name", "sessions/[id]", "sessions/[id]/fork"].map((one) => load(`app/api/${one}/route.ts`)));
  const send = async (work, body, method = "POST", params = { id: run.session }) => {
    const response = await work(new Request("http://localhost/api/x", { method, headers: { host: "localhost", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }), { params: Promise.resolve(params) });
    return { status: response.status, body: await response.json().catch(() => null) };
  };
  const before = readFileSync(path);
  const view = await send(session.GET, null, "GET");
  assert.deepEqual([view.status, view.body.info.cwd, view.body.context.messages.length > 0], [200, cwd, true], "it can be read");
  for (const command of [{ type: "prompt", message: "go on" }, { type: "bash", command: "echo x > y" }, { type: "get_state" }, { type: "set_tools", toolNames: ["bash"] }, { type: "compact" }]) assert.equal((await send(agent.POST, command)).status, 409, command.type);
  assert.equal((await send(fresh.POST, { cwd, type: "prompt", message: "a new one there" })).status, 409);
  assert.equal((await send(fresh.POST, { cwd: join(cwd, "src"), type: "ensure_session" })).status, 409);
  assert.equal((await send(name.POST)).status, 409);
  assert.equal((await send(session.PATCH, { name: "mine" }, "PATCH")).status, 409);
  assert.deepEqual([(await send(fork.POST, {})).status, (await send(fork.POST, { side: true })).status, (await send(fork.POST, { cwd, continue: true })).status], [409, 409, 409]);
  const aborted = new AbortController();
  const stream = await events.GET(new Request(`http://localhost/api/agent/${run.session}/events`, { signal: aborted.signal }), { params: Promise.resolve({ id: run.session }) }).then((response) => response.text().catch(() => ""), () => "");
  aborted.abort();
  assert.ok(!stream.includes('"type":"connected"'), "no agent stands behind it");
  const { createDirectory, deleteEntry } = await load("lib/file-manage.ts");
  await assert.rejects(createDirectory(join(cwd, "src"), "new", new Set([cwd])), { status: 403 });
  await assert.rejects(deleteEntry(join(cwd, "src/a.txt"), new Set([cwd])), { status: 403 });
  assert.deepEqual([(await send(session.DELETE, null, "DELETE")).status, readFileSync(path).equals(before), readFileSync(join(cwd, "src/a.txt"), "utf8")], [409, true, "one\n"], "its runner is still writing");

  // Into a folder of the person's own it goes on as any other chat, and the one here stays.
  const copy = await send(fork.POST, { cwd: other, continue: true });
  assert.deepEqual([copy.status, copy.body.session.cwd], [200, other]);
  await order("cancel", { workflow: workflow.id });
  await until(async () => (await send(session.DELETE, null, "DELETE")).status === 200);
  invalidateSessionPathCache(run.session);
  assert.deepEqual((await ask("task", { task: id })).gone, [run.session]);
});
