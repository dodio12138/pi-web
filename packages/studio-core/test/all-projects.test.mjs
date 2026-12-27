// ST-501, A01, P01: what the owner of a Studio sees of all its projects at once, and that nobody else does.
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readOverview, readOverviews } from "../src/execution/index.ts";
import { listProjects } from "../src/project/index.ts";
import { printed } from "./support/cli.mjs";
import { requires, taskSetting } from "./support/tasks.mjs";
import { LIMITS, manual, workflowSetting } from "./support/workflows.mjs";

/** Without what depends on the moment of asking. */
const still = (overview) => JSON.parse(JSON.stringify(overview, (key, value) => (key === "waitedMs" ? 0 : value)));

test("ST-501: every project by its name, and what is wrong with one is said of that one", async (t) => {
  const { studioRoot, projects, place } = await taskSetting(t, ["whole", "moved", "swapped", "broken", "emptied"]);
  const file = (name) => join(place, name, "project.yaml");
  renameSync(join(place, "moved"), join(place, "away"));
  writeFileSync(file("swapped"), readFileSync(file("whole")));
  writeFileSync(file("broken"), "<<<<<<< ours\n");
  rmSync(file("emptied"));
  const found = await listProjects(studioRoot);
  assert.deepEqual(found.map(({ projectId, name, state }) => [projectId, name, state]), [
    [projects.whole, "whole", "there"], [projects.moved, null, "gone"], [projects.swapped, null, "gone"], [projects.broken, null, "unreadable"], [projects.emptied, null, "gone"],
  ]);
  const said = await printed(["project", "list", "--studio", studioRoot]);
  assert.deepEqual(said.trim().split("\n").map((line) => line.split("  ").at(-1)), ["whole", "(not there)", "(not there)", "(cannot be read)", "(not there)"]);
});

test("ACTUAL ST-501, A01: each project has exactly what it has by itself, and a damaged one takes no other with it", { timeout: 120_000 }, async (t) => {
  const { studioRoot, projects, database, sql, create, begin, drive } = await workflowSetting(t);
  const none = { tasks: [], approvals: [] };
  assert.deepEqual([...await readOverviews(studioRoot)], [[projects.a, none], [projects.b, none]]);
  assert.ok(!existsSync(database), "looking makes nothing");

  const first = await create({ title: "first", criteria: [manual()], limits: LIMITS });
  await create({ title: "later", dependencies: requires(first), limits: LIMITS });
  const other = await create({ title: "other's" }, "b");
  await drive(await begin({ tasks: [{ taskId: first }], release: true }));
  const all = await readOverviews(studioRoot);
  for (const id of [projects.a, projects.b]) assert.deepEqual(still(all.get(id)), still(await readOverview({ studioRoot, projectId: id })));
  assert.deepEqual([all.get(projects.a).tasks.map(({ task }) => [task.title, task.state]), all.get(projects.a).tasks[0].review.hasResult], [[["first", "review"], ["later", "draft"]], true]);

  // One at rest is not looked into, and one that is damaged says so.
  sql("UPDATE tasks SET state = 'cancelled' WHERE task_id = ?", other);
  assert.deepEqual((await readOverviews(studioRoot)).get(projects.b), none);
  sql("UPDATE tasks SET state = 'draft' WHERE task_id = ?", other);
  sql("UPDATE task_revisions SET content = '{' WHERE task_id = ?", other);
  const after = await readOverviews(studioRoot);
  assert.deepEqual([after.get(projects.b), after.get(projects.a).tasks.length], [null, 2]);
});

test("ST-501, A01, RT04: whatever an attempt has started is told of no project", async (t) => {
  const { studioRoot } = await taskSetting(t);
  process.env.STUDIO_ATTEMPT = "attempt_x";
  t.after(() => { delete process.env.STUDIO_ATTEMPT; });
  for (const ask of [listProjects, readOverviews]) await assert.rejects(ask(studioRoot), { code: "PERMISSION_DENIED" });
  delete process.env.STUDIO_ATTEMPT;
  assert.equal((await listProjects(studioRoot)).length, 2);
});
