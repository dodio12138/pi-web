// ST-607 over the routes: several tasks begun at once and gone through to the last, with the real driver, runner and Pi and a model on 127.0.0.1; and the same as a workflow of the library, and as drafts of another project.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { until } from "../../../packages/studio-core/test/support/workflows.mjs";
import { get, post, send } from "./__fixtures__/studio-routes.mjs";
import { content, ruleOf, setting } from "./__fixtures__/studio-tasks.mjs";

const LOOKS = { criteria: [{ criterionId: "nice", kind: "manual", description: "It looks right" }], allowedChanges: ["./"] };
/** What the model does for a task: it writes a file with the name of the task, and `first` before that. */
const writes = (first = {}) => ({ messages }) => {
  const said = JSON.stringify(messages.filter(({ role }) => role !== "tool"));
  const [, name] = /Paint the (\w+)/.exec(said);
  const steps = [...(first[name] ? [first[name]] : []), { calls: [["write", { path: `${name}.txt`, content: `${name}\n` }]] }, { text: "done" }];
  return steps[messages.filter(({ role }) => role === "tool").length];
};
async function painting(t, first) {
  const s = await setting(t, writes(first));
  const write = async (name, on = [], more) => {
    const id = createId("task");
    await s.order("write", { task: id, revision: null, content: content({ title: name, objective: `Paint the ${name}.`, ...LOOKS, dependencies: on.map((taskId) => ({ taskId, type: "requires" })), ...more }) });
    return id;
  };
  const moments = (view) => Object.fromEntries(view.rows.map(({ title, moment }) => [title, moment]));
  return {
    ...s, write, moments, now: async () => moments(await s.ask("list")),
    async accept(id) {
      const { review } = await s.ask("task", { task: id });
      await s.order("judge", { attempt: review.attempt, digest: review.digest, criterion: "nice", isPassed: true });
      return s.order("accept", { attempt: review.attempt, digest: review.digest, revision: 1 });
    },
  };
}

test("ACTUAL ST-607, T01, T03, U02: several begun with one press, one after the other; what waits for an acceptance goes on by that very press, but not when all was paused; and what is stopped is free", { timeout: 240_000 }, async (t) => {
  const s = await painting(t, { wall: { calls: [["bash", { command: "curl http://127.0.0.1:9/" }]] } });
  const { ask, order, write, now, seen, row, git, requests, accept, moments } = s;
  const wall = await write("wall", [], { priority: "high", criteria: [...LOOKS.criteria, { criterionId: "there", kind: "command", description: "d", run: ["/bin/test", "-f", "wall.txt"], timeoutSeconds: 60 }] });
  const lamps = await write("lamps", [wall]);
  const flag = await write("flag");
  const bell = await write("bell", [lamps]);
  const tasks = [lamps, bell, wall, flag].map((task) => ({ task, revision: 1 }));
  const plan = await ask("plan", { tasks, model: "stub/one" });
  const [first, ...others] = plan.tasks;
  assert.deepEqual([first.id, first.after, first.commands.map(({ text }) => text.lines), others.map(({ id, after }) => [id, after]).sort()], [wall, [], [["/bin/test -f wall.txt"]], [[lamps, [wall]], [flag, []], [bell, [lamps]]].sort()]);
  assert.deepEqual([plan.most, first.most, plan.about, plan.merge, plan.first.why], [{ attempts: 4, minutes: 40, tokens: 400_000 }, { attempts: 1, minutes: 10, tokens: 100_000 }, [], [], null]);
  // Something of it is another by now: nothing begins.
  await order("write", { task: flag, revision: 1, content: content({ title: "flag", objective: "Paint the flag.", ...LOOKS, limits: { attempts: 1, minutes: 20, tokens: 50_000 } }) });
  assert.equal(ruleOf(await order("start", { tasks, model: "stub/one", digest: plan.digest }, 409)), "task.changed");
  const latest = tasks.map((one) => (one.task === flag ? { ...one, revision: 2 } : one));
  assert.equal(ruleOf(await order("start", { tasks: latest, model: "stub/one", digest: plan.digest }, 409)), "workflow.changed");
  assert.deepEqual([await now(), requests.length], [{ wall: "ready", lamps: "waitsFor", flag: "ready", bell: "waitsFor" }, 0]);
  const again = await ask("plan", { tasks: latest, model: "stub/one" });
  assert.equal(again.most.minutes, 50);
  const request = randomUUID();
  const start = { tasks: latest, model: "stub/one", digest: again.digest };
  assert.equal((await order("start", start, 200, request)).driving, "driving");
  assert.equal((await order("start", start, 200, request)).isRepeated, true);
  assert.deepEqual(await ask("plan", { tasks: latest.slice(0, 1), model: "stub/one" }).then(({ why, about }) => [why, about]), ["elsewhere", [lamps]]);

  // One asks, so the next one stands in line and does not look as if it were at work.
  await seen(wall, "asking");
  assert.deepEqual(await now(), { wall: "asking", lamps: "waitsFor", flag: "queued", bell: "waitsFor" });
  const { questions: [question], rows } = await ask("list");
  assert.deepEqual(rows.map(({ workflow: { tasks: count, left } }) => [count, left]), Array(4).fill([4, 4]));
  await order("answer", { question: question.id, digest: question.digest, answer: "no" });
  await seen(flag, "result");
  await until(async () => (await now()).wall === "result");
  assert.equal((await now()).lamps, "waitsFor");

  // Accepted: what builds on it is tried without another press, and says what only the person can do.
  const count = requests.length;
  const done = await accept(wall);
  assert.equal(done.driving, "driving");
  assert.equal(moments(done.view).wall, "accepted");
  const waiting = await seen(lamps, "merge");
  assert.deepEqual([waiting.workflow.left, waiting.workflow.merge.length, requests.length], [3, 1, count]);
  git(...waiting.workflow.merge[0].split(" ").slice(1), "--quiet");
  await order("goOn", { workflow: waiting.workflow.id });
  await seen(lamps, "result");
  const { review } = await ask("task", { task: flag });
  await order("judge", { attempt: review.attempt, digest: review.digest, criterion: "nice", isPassed: true });
  assert.equal((await order("accept", { attempt: review.attempt, digest: review.digest, revision: 2 })).driving, undefined, "nothing waited for it");

  // Paused, an acceptance sets nothing going.
  await order("pause", { workflow: waiting.workflow.id });
  assert.equal((await accept(lamps)).driving, undefined);
  assert.deepEqual(await now(), { wall: "accepted", lamps: "accepted", flag: "accepted", bell: "paused" });
  // It is accepted no more, and can be begun by itself; what builds on it keeps its place and waits for that.
  await order("write", { task: lamps, revision: 1, content: content({ title: "lamps", objective: "Paint the lamps twice.", ...LOOKS }) });
  assert.deepEqual([(await now()).bell, (await row(lamps)).workflow, (await row(bell)).workflow.left], ["waitsFor", null, 1]);
  const planned = (...all) => ask("plan", { tasks: all, model: "stub/one" }).then(({ why, about }) => [why, about]);
  const [once, both] = [[{ task: lamps, revision: 2 }], [{ task: lamps, revision: 2 }, { task: bell, revision: 1 }]];
  assert.deepEqual([await planned(...once), await planned(...both)], [[null, []], ["elsewhere", [bell]]]);
  await order("cancel", { workflow: waiting.workflow.id });
  assert.deepEqual([(await now()).bell, await planned(...both)], ["waitsFor", [null, []]]);
  assert.equal(requests.length, 7, "three were worked on, and nothing else was asked for");
});

test("ST-607, U02, A01, P03: tasks as a workflow over the route, and drafts of it in another project, once for one press", async (t) => {
  const { write, root, other, ask, order, studioRoot, requests } = await painting(t);
  const wall = await write("wall", [], { criteria: [...LOOKS.criteria, { criterionId: "net", kind: "command", description: "d", run: ["curl", "x\u202ey"], timeoutSeconds: 60 }] });
  const lamps = await write("lamps", [wall]);
  const set = (body, status, cwd = root) => post("workflow", { cwd, ...body }, status);
  const look = await set({ action: "look", tasks: [lamps, wall] });
  assert.deepEqual([look.tasks.map(({ title }) => title), look.problems, look.known, look.last], [["wall", "lamps"], [], [], null]);
  assert.equal((await set({ action: "look", tasks: [lamps] })).outside[0].title, "wall");
  const publish = { action: "publish", tasks: [wall, lamps], target: null, resource: createId("resource"), words: { name: "Harbour", description: "d", version: "1.0.0" }, tree: look.tree, basis: look.basis, leaveOut: false };
  for (const wrong of [{ ...publish, leaveOut: undefined }, { ...publish, tasks: [] }, { ...publish, basis: "x" }, { action: "look", tasks: [wall], also: [] }, { action: "delete" }]) await set(wrong, 400);
  assert.equal((await send("workflow", { method: "POST", body: { cwd: root, ...publish }, headers: { origin: "null" } })).status, 403);
  assert.equal((await set({ ...publish, tasks: [wall] }, 409)).error.code, "PLAN_STALE");
  const done = await set(publish);
  assert.deepEqual([done.status, done.version, await set(publish)], ["published", "1.0.0", { ...done, status: "unchanged" }]);
  await set({ action: "look", tasks: [wall] }, 404, other);
  const { resources } = await get("resources", { cwd: other });
  assert.deepEqual(resources.map(({ name, kind }) => [name, kind]), [["Harbour", "workflow"]]);

  // What it holds, with whatever cannot be seen, and its commands beside it.
  const { resource, version } = done;
  const shown = await set({ action: "read", resource, version }, 200, other);
  assert.deepEqual(shown.tasks.map(({ content: { title, criteria }, after, commands }) => [title, criteria.length, after, commands.map(({ text, marks }) => [text.lines, marks])]), [["wall", 1, [], [[["curl 'x⟦U+202E⟧y'"], ["network"]]]], ["lamps", 1, ["task-1"], []]]);
  assert.deepEqual(shown.made, []);
  assert.deepEqual((await ask("list", {}, 200, other)).rows, [], "looking makes nothing");
  const request = randomUUID();
  const use = (more, status) => ask("use", { request, resource, version, ...more }, status, other);
  const made = await use();
  assert.deepEqual([made.made, made.view.rows.map(({ title, moment }) => [title, moment])], [made.view.rows.map(({ id }) => id), [["wall", "ready"], ["lamps", "waitsFor"]]]);
  const repeated = await use();
  assert.deepEqual([repeated.isRepeated, repeated.made, repeated.view.rows.length], [true, undefined, 2]);
  assert.equal(ruleOf(await use({ version: "9.9.9" }, 409)), "duplicateId");
  await use({ request: randomUUID(), version: "9.9.9" }, 404);
  assert.deepEqual((await set({ action: "read", resource, version }, 200, other)).made.map((one) => [one.version, one.tasks]), [["1.0.0", 2]]);
  const [first] = made.made;
  const { source, origin, state } = await ask("task", { task: first }, 200, other);
  assert.deepEqual([source, origin, state], [{ resource, version, name: "Harbour" }, null, "draft"]);
  // On its own page, too, nothing hides, and what the form begins with is as it was written.
  const odd = { title: "od\u202ed", objective: "o\u200bdd", inputs: ["a\u200d.md"], criteria: [{ criterionId: "own", kind: "command", description: "npm\u200b test", run: ["node", "x\u202e"], directory: "w\u0435b", timeoutSeconds: 60 }, { criterionId: "nice", kind: "manual", description: "\u202eOK" }] };
  const hiding = await write("odd", [], odd);
  const { title, content: written, words, commands } = await ask("task", { task: hiding });
  assert.deepEqual([title, words.title, words.objective, words.inputs, words.criteria.map(({ description }) => description)], ["od⟦U+202E⟧d", "od⟦U+202E⟧d", "o⟦U+200B⟧dd", ["a⟦U+200D⟧.md"], ["⟦U+202E⟧OK"]]);
  assert.deepEqual(commands.map(({ text, directory }) => [text.lines, directory.lines]), [[["node 'x⟦U+202E⟧'"], ["w⟦U+0435⟧b"]]]);
  assert.deepEqual([written.title, written.inputs, written.criteria], [odd.title, odd.inputs, odd.criteria]);
  assert.deepEqual([(await ask("list")).rows.find(({ id }) => id === hiding).title, (await set({ action: "look", tasks: [hiding] })).tasks[0].title], ["od⟦U+202E⟧d", "od⟦U+202E⟧d"]);
  // A new version of it is what they become, unless the person says otherwise.
  assert.equal((await set({ action: "look", tasks: made.made }, 200, other)).last.resource, resource);
  assert.equal((await set({ action: "look", tasks: made.made, resource: null }, 200, other)).last, null);
  assert.equal(requests.length, 0);
  assert.ok(!existsSync(join(studioRoot, ".studio/local/workflows")), "and nothing has begun");
  assert.equal(await order("use", { resource: "x", version }, 422).then(({ error }) => error.code), "INVALID_SCHEMA");
});
