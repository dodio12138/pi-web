// ST-603: the one switch, with a Studio that somebody has worked in for long: off, no route opens it or changes a byte of it or of its projects; on again, everything is there.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { stateOf } from "../../../packages/studio-core/test/support/drafts.mjs";
import { oldStudio } from "../../../packages/studio-core/test/support/old-studios.mjs";
import { agentDir, allowFolders, get, post, put, requestsFor, send } from "./__fixtures__/studio-routes.mjs";

const { cache } = createRequire(import.meta.url);

test("off, on, off and on again: nothing is opened or changed while it is off, and nothing is lost", { timeout: 60_000 }, async (t) => {
  const { place, studioRoot, tasks } = oldStudio(t, "m5");
  const bone = join(place, "bone");
  allowFolders(bone);
  // This also ends the process of the tasks.
  t.after(() => put({ enabled: false }));
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "pi-web-studio.json"), JSON.stringify({ schemaVersion: 1, enabled: false, studioRoot }));
  /** Every file with its content, its inode and its times: opening a database leaves files beside it. */
  const isOff = async () => {
    const before = stateOf(place);
    for (const [name, request] of [...requestsFor(bone), ["projects", { method: "POST", body: { action: "counts" } }], ["doctor", { method: "POST", body: { action: "look" } }]]) assert.equal((await send(name, request)).status, 404, name);
    assert.equal((await get("settings")).studio, null);
    assert.deepEqual(stateOf(place), before);
  };
  const all = async () => {
    const project = await get("project", { cwd: bone });
    const { rows } = await post("tasks", { cwd: bone, action: "list" });
    const { resources } = await get("resources", { cwd: bone });
    // What an attempt has used goes by the clock until it is over.
    return { project, rows: rows.map(({ id, title, revision, moment, attempts }) => ({ id, title, revision, moment, attempts })), resources, projects: await post("projects", { action: "list" }) };
  };

  await isOff();
  assert.deepEqual(Object.keys(cache).filter((path) => path.includes("studio-core")), [], "nor is any code of it loaded");
  await put({ enabled: true });
  const then = await all();
  assert.deepEqual([then.project.state, then.project.bindings.length, then.projects.length], ["ready", 4, 2]);
  assert.ok(then.rows.some(({ id, moment }) => id === tasks.accepted && moment === "accepted"));
  await put({ enabled: false });
  await isOff();
  await put({ enabled: true });
  assert.deepEqual(await all(), then);
});
