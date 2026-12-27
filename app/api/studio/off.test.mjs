// While Studio is off, Pi Web is as it was (UI-ADR-0035): nothing of Studio is
// loaded, nothing is made on the disk, and only the routes of the settings are there: the switch, and putting a Studio back.
// A file of its own, because what a process has loaded stays loaded.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fauxSessions, loadLib } from "./__fixtures__/faux-sessions.mjs";
import { agentDir, allowFolders, base, get, post, put, requestsFor, send } from "./__fixtures__/studio-routes.mjs";

const { cache } = createRequire(import.meta.url);
const loaded = () => Object.keys(cache).filter((path) => path.includes("studio-core"));
const usesDatabase = () => process.moduleLoadList.includes("NativeModule sqlite");
const everything = () => readdirSync(base, { recursive: true }).sort();

test("off: nothing is loaded or made, and no route but those of the settings answers", async () => {
  const project = join(base, "project");
  mkdirSync(project);
  allowFolders(project);
  assert.ok(Object.keys(cache).some((path) => path.includes("studio-service")), "the cache shows what was loaded");

  const isOff = async () => {
    const before = everything();
    const view = await get("settings");
    assert.deepEqual([view.enabled, view.studio], [false, null]);
    for (const [name, request] of [...requestsFor(project), ["projects", { method: "POST", body: { action: "counts" } }], ["doctor", { method: "POST", body: { action: "look" } }]]) {
      assert.deepEqual(await send(name, request), { status: 404, body: { error: { code: "NOT_FOUND_OR_DENIED", message: "Studio is off.", details: {} } } }, name);
      if (request.method === "POST") assert.equal((await send(name, { ...request, body: "not JSON" })).status, 404, "whatever the body is");
    }
    // One who has lost the Studio puts it back from here. Asking for that loads nothing either, and there is nothing to back up.
    assert.deepEqual(await post("backup", { action: "status" }), { job: null, last: null });
    assert.equal((await send("backup", { method: "POST", body: { action: "backup", to: base } })).status, 404);
    assert.deepEqual(everything(), before);
    assert.deepEqual(loaded(), []);
    assert.ok(!usesDatabase());
  };
  await isOff();
  assert.equal((await put({ enabled: false })).studioRoot, null, "off already, and nothing to keep");
  assert.deepEqual(everything(), ["project"]);

  // Switched off with a folder that was chosen before is just as off.
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "pi-web-studio.json"), JSON.stringify({ schemaVersion: 1, enabled: true, studioRoot: join(base, "studio") }));
  assert.equal((await put({ enabled: false })).studioRoot, join(base, "studio"));
  await isOff();

  // Nor do a session and the list of Skills ask Studio for any, in a folder where some were applied.
  mkdirSync(join(project, ".studio"));
  writeFileSync(join(project, ".studio/active-generation.json"), "{}");
  const { notes, skills } = await fauxSessions(agentDir).start(project);
  const { loadSkillsWithInstallInfo } = await loadLib("skills-service");
  assert.deepEqual([notes, skills(), (await loadSkillsWithInstallInfo(project)).diagnostics], [[], { skills: [], diagnostics: [] }, []]);
  assert.deepEqual(readdirSync(join(project, ".studio")), ["active-generation.json"]);
  await isOff();

  // And this test would notice.
  await put({ enabled: true, studioRoot: join(base, "studio"), create: { name: "Mine" } });
  assert.ok(loaded().length > 30);
  assert.equal((await send("project", { method: "POST", body: { cwd: project, action: "create", name: "Game" } })).status, 200);
  assert.equal((await send("resources", { query: { cwd: project } })).status, 200);
  assert.ok(usesDatabase());
});
