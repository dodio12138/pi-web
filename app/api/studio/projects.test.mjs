// All projects of a Studio over the route (M5-ADR-0075): the counts are those of
// each project itself, with the real process beside the server; and who is told
// nothing.
import assert from "node:assert/strict";
import { mkdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { createProject } from "../../../packages/studio-core/src/registry/index.ts";
import { writeSession } from "../../../e2e/studio-fixtures.mjs";
import { agentDir, allowFolders, jiti, post, send } from "./__fixtures__/studio-routes.mjs";
import { content, setting } from "./__fixtures__/studio-tasks.mjs";

const { waitingMark } = await jiti.import(join(process.cwd(), "lib/studio-task-moments.ts"));
const { listAllSessions } = await jiti.import(join(process.cwd(), "lib/session-reader.ts"));

test("ACTUAL ST-501, A01: what is counted for each project is what it shows itself, and no project is told of another", { timeout: 240_000 }, async (t) => {
  const { ask, order, seen, other, projects, studioRoot, place } = await setting(t, (_body, number) => (number === 1 ? { calls: [["bash", { command: "curl http://127.0.0.1:9/x" }]] } : { text: "done" }));
  const counts = async () => new Map((await post("projects", { action: "counts" })).map((one) => [one.id, one]));
  const nothing = { waiting: [], only: null, asking: 0, atWork: 0 };
  assert.deepEqual([...await counts()], [projects.a, projects.b].map((id) => [id, { id, ...nothing }]));

  const id = createId("task");
  await order("write", { task: id, revision: null, content: content({ criteria: [content().criteria[1]] }) });
  assert.deepEqual((await counts()).get(projects.a), { id: projects.a, ...nothing }, "what can begin does not wait");
  const { digest } = await ask("plan", { tasks: [{ task: id, revision: 1 }], model: "stub/one" });
  await order("start", { tasks: [{ task: id, revision: 1 }], model: "stub/one", digest });
  const asking = await seen(id, "asking");
  const { waits, project } = await ask("list");
  const all = await counts();
  const own = all.get(project);
  assert.deepEqual([project, waits, own.waiting, own.asking, own.atWork, own.only.moment, own.only.id], [projects.a, 1, [waitingMark(asking)], 1, 0, "asking", id]);
  assert.deepEqual(all.get(projects.b), { id: projects.b, ...nothing });

  // In the other folder nothing says that there is anything here, whatever is asked.
  const theirs = [await ask("list", {}, 200, other), await ask("task", { task: id }, 404, other)];
  for (const name of [projects.a, id, "Add a greeting"]) assert.ok(!JSON.stringify(theirs).includes(name), name);
  // And who does not come from the page, or is in an attempt, gets none of it.
  for (const body of [{ action: "counts" }, { action: "list" }, { action: "open", project: projects.b }]) {
    for (const headers of [{ origin: "" }, { origin: "http://elsewhere.test" }, { "sec-fetch-site": "cross-site" }]) assert.equal((await send("projects", { method: "POST", body, headers })).status, 403);
    assert.equal((await send("projects", { method: "POST", body: { ...body, cwd: other } })).status, 400, "it is asked for nobody");
  }
  process.env.STUDIO_ATTEMPT = "attempt_x";
  try {
    await post("projects", { action: "list" }, 403);
    await post("projects", { action: "open", project: projects.b }, 403);
  } finally {
    delete process.env.STUDIO_ATTEMPT;
  }

  // A result waits as well, but holds nobody up.
  const { questions: [question] } = await ask("list");
  await order("answer", { question: question.id, digest: question.digest, answer: "no" });
  const result = await seen(id, "result");
  const after = (await counts()).get(projects.a);
  assert.deepEqual([after.waiting, after.asking, after.only.moment], [[waitingMark(result)], 0, "result"]);

  // Being registered allows no folder: its name is told, and where it is only to go there.
  mkdirSync(join(place, "never"));
  const never = (await createProject({ studioRoot, root: join(place, "never"), name: "从没打开" })).project.projectId;
  const listed = async () => (await post("projects", { action: "list" })).map(({ id: known, name, state }) => [known, name, state]);
  assert.deepEqual(await listed(), [[projects.a, "a", "ready"], [projects.b, "b", "ready"], [never, "从没打开", "new"]]);
  const roots = () => [...globalThis.__piAllowedRootsCache.roots];
  const before = roots();
  assert.deepEqual(await post("projects", { action: "open", project: never }), { cwd: join(place, "never") });
  assert.deepEqual(roots(), before);
  await post("tasks", { cwd: join(place, "never"), action: "list" }, 403);
  await post("projects", { action: "open", project: createId("project") }, 404);

  // One that is known by the way of a link is opened by that, or Pi Web would take it for another folder.
  symlinkSync(other, join(place, "link"));
  writeSession(agentDir, "linked", join(place, "link"));
  await listAllSessions({ force: true });
  assert.deepEqual(await post("projects", { action: "open", project: projects.b }), { cwd: join(place, "link") });
  allowFolders(...before);

  renameSync(join(place, "never"), join(place, "gone"));
  assert.deepEqual((await listed()).map(([, name, state]) => [name, state]), [["a", "ready"], ["b", "ready"], ["never", "gone"]]);
  await post("projects", { action: "open", project: never }, 404);
});
