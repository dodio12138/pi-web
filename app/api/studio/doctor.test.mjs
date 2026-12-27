// The look at the whole Studio over its route (M6-ADR-0080), with the real process beside the server: the settings learn of damage from what the tab asks for, the person has it looked into, does what stands there, and it is over.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { publisher } from "../../../e2e/studio-fixtures.mjs";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { approveSource } from "../../../packages/studio-core/src/registry/index.ts";
import { ROUTES, allowFolders, base, get, post, put, send } from "./__fixtures__/studio-routes.mjs";

const ask = (action, more, status) => post("doctor", { action, ...more }, status);
const [studioRoot, stick, game] = ["studio", "stick", "game"].map((name) => join(base, name));
async function ended(name = "doctor") {
  for (const end = Date.now() + 60_000; ;) {
    const { job } = await post(name, { action: "status" });
    if (!job || !["running", "stopping"].includes(job.state)) return job;
    assert.ok(Date.now() < end, "in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const manifests = () => readdirSync(join(studioRoot, ".studio/store/manifests"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

test("ST-602, O02: damage is met in the tab, looked into from the settings, and put right by the command that stands there", { timeout: 120_000 }, async () => {
  for (const folder of [stick, game]) mkdirSync(folder);
  allowFolders(game);
  await put({ enabled: true, studioRoot, create: { name: "Mine" } });
  await post("project", { cwd: game, action: "create", name: "Game" });
  const at = { studioRoot, libraryId: createId("library"), sourceId: createId("source") };
  await approveSource({ ...at, allow: ["publish"] });
  await publisher(at)("painter", { name: "Painter" });
  await post("backup", { action: "backup", to: stick });
  await post("backup", { action: "dismiss", job: (await ended("backup")).id });
  assert.equal((await get("resources", { cwd: game })).problems.length, 0);
  assert.deepEqual(await ask("status"), { job: null, isDoubtful: false, isEmpty: false }, "nothing is known to be wrong");

  for (const path of manifests()) rmSync(path);
  rmSync(join(studioRoot, ".studio/db"), { recursive: true });
  assert.equal((await get("resources", { cwd: game })).problems.length, 1);
  assert.equal((await ask("status")).isDoubtful, true);
  assert.equal((await ask("look")).job.state, "running");
  await ask("look", {}, 409);
  const { answer, id } = await ended();
  assert.deepEqual([answer.count, answer.findings.map(({ rule, name }) => `${rule} ${name}`)], [1, ["release.content painter 1.0.0"]]);
  assert.equal((await ask("dismiss", { job: id })).isDoubtful, true, "until it is put right");
  const [{ commands: [command] }] = answer.findings;
  assert.match(execFileSync("sh", ["-c", command], { cwd: "/", encoding: "utf8" }), /^1 file of releases put back, /);
  await ask("look");
  assert.deepEqual((await ended()).answer, { findings: [], count: 0 });
  assert.equal((await ask("status")).isDoubtful, false);

  // So broken that nothing opens: the settings say so themselves, and there is an answer all the same.
  writeFileSync(join(studioRoot, "studio.yaml"), "{");
  assert.equal((await get("settings")).studioError.code, "INVALID_SCHEMA");
  await ask("look");
  const { answer: broken } = await ended();
  assert.deepEqual(broken.findings.map(({ rule }) => rule), ["studio.damaged"]);
  for (const line of broken.findings[0].commands) execFileSync("sh", ["-c", line], { cwd: "/", stdio: "pipe" });
  assert.equal((await get("resources", { cwd: game })).resources[0].name, "Painter", "it is the same Studio for its projects");
  // Another Studio from now on: what was found in this one is no word about that.
  await put({ enabled: true, studioRoot: join(base, "other"), create: { name: "Other" } });
  assert.deepEqual(await ask("status"), { job: null, isDoubtful: false, isEmpty: true });
  await ask("look");
  assert.deepEqual((await ended()).answer.findings.map(({ rule, severity }) => `${rule} ${severity}`), ["studio.empty note"]);
});

test("ST-602: only the page may ask, and only for what there is", async () => {
  for (const headers of [{ origin: "" }, { "sec-fetch-site": "cross-site" }]) assert.equal((await send("doctor", { method: "POST", body: { action: "status" }, headers })).status, 403);
  assert.equal(ROUTES.doctor.GET, undefined);
  for (const body of [{}, { action: "look", studioRoot: "/" }, { action: "stop" }, { action: "mend" }]) assert.equal((await send("doctor", { method: "POST", body })).status, 400, JSON.stringify(body));
});
