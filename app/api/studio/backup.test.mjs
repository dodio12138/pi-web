// The whole Studio over its route (M6-ADR-0077), with the real process beside the server: backed up, lost, looked at, put back while Studio is off, and used again.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { publisher } from "../../../e2e/studio-fixtures.mjs";
import { approveSource } from "../../../packages/studio-core/src/registry/index.ts";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { ROUTES, allowFolders, base, get, post, put, send } from "./__fixtures__/studio-routes.mjs";

const ask = (action, more, status) => post("backup", { action, ...more }, status);
const [studioRoot, stick, game] = ["studio", "stick", "game"].map((name) => join(base, name));
/** Until it has ended, and what it says then. */
async function ended() {
  for (const end = Date.now() + 60_000; ;) {
    const { job } = await ask("status");
    if (!job || !["running", "stopping"].includes(job.state)) return job;
    assert.ok(Date.now() < end, "in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test("ST-601, O01: from the page: back up, lose it, put it back into an empty folder with Studio off, and use that", { timeout: 120_000 }, async () => {
  for (const folder of [stick, game]) mkdirSync(folder);
  allowFolders(game);
  await put({ enabled: true, studioRoot, create: { name: "Mine" } });
  await post("project", { cwd: game, action: "create", name: "Game" });
  const at = { studioRoot, libraryId: createId("library"), sourceId: createId("source") };
  await approveSource({ ...at, allow: ["publish"] });
  await publisher(at)("painter", { name: "Painter" });
  writeFileSync(join(studioRoot, "notes.txt"), "mine");
  assert.deepEqual(await ask("status"), { job: null, last: null });

  const { job } = await ask("backup", { to: stick });
  assert.deepEqual([job.kind, job.folder, job.state], ["backup", stick, "running"]);
  await ask("look", { folder: stick }, 409);
  const made = await ended();
  assert.deepEqual([made.state, made.answer.problems, made.answer.leftOut], ["done", { shown: [], count: 0 }, { shown: [{ name: "notes.txt", why: "unknown" }], count: 1 }]);
  const { last } = await ask("dismiss", { job: made.id });
  assert.equal(last.folder, join(stick, readdirSync(stick)[0]));
  assert.equal(last.startedAt, made.answer.startedAt);

  // The disk is lost, and with it the Studio that the settings name.
  renameSync(studioRoot, join(base, "lost"));
  await put({ enabled: false });
  await ask("look", { folder: stick });
  const { answer: look, folder } = await ended();
  assert.deepEqual([look.kind, look.name, look.studioName, look.counts, look.losses.count, look.knowsSince, folder], ["look", basename(last.folder), "Mine", { resources: 1, releases: 1, projects: 1, chats: 0, tasks: 0 }, 0, false, stick]);
  const rescued = join(base, "rescued");
  mkdirSync(rescued);
  await ask("restore", { folder, name: look.name, into: rescued, isPartly: false });
  const { answer: restored, id } = await ended();
  assert.deepEqual([restored.kind, restored.folder, restored.untold], ["restored", rescued, []]);
  assert.equal((await get("settings")).studioRoot, studioRoot, "nothing is switched over by itself");
  await put({ enabled: true, studioRoot: restored.folder });
  const after = await ask("dismiss", { job: id });
  assert.deepEqual([after.job, after.last.folder], [null, last.folder]);
  assert.deepEqual((await get("resources", { cwd: game })).resources.map(({ name }) => name), ["Painter"], "the project has found it");

  // Two backups in a folder: which one is for the person to say. Into a folder that has something in it, it gets one of its own.
  await ask("backup", { to: stick });
  await ask("dismiss", { job: (await ended()).id });
  await ask("look", { folder: stick });
  const found = await ended();
  assert.deepEqual([found.answer.kind, found.answer.backups.length, Object.keys(found.answer.backups[0]).sort()], ["found", 2, ["name", "sizeBytes", "startedAt", "studioName"]]);
  await ask("restore", { folder: stick, name: found.answer.backups[0].name, into: game, isPartly: false });
  assert.equal((await ended()).answer.folder, join(game, "Mine"));

  // Nothing here, and a damaged one.
  await ask("look", { folder: game });
  assert.deepEqual((await ended()).error.code, "SOURCE_INCOMPLETE");
  const content = join(last.folder, "content-0001.bin");
  const bytes = readFileSync(content);
  writeFileSync(content, Buffer.from(bytes.map((byte) => byte ^ 1)));
  await ask("look", { folder: stick, name: basename(last.folder) });
  assert.ok((await ended()).answer.losses.count > 0);
  await ask("restore", { folder: stick, name: basename(last.folder), into: base, isPartly: false });
  assert.equal((await ended()).error.code, "INTEGRITY_FAILED");
  assert.ok(!existsSync(join(base, "Mine")));
  await ask("dismiss", { job: (await ask("status")).job.id });
});

test("ST-601: only the page may ask, with a folder's whole path, and no name leads out of the folder", async () => {
  for (const headers of [{ origin: "" }, { "sec-fetch-site": "cross-site" }]) assert.equal((await send("backup", { method: "POST", body: { action: "status" }, headers })).status, 403);
  assert.equal(ROUTES.backup.GET, undefined);
  for (const body of [{ action: "backup" }, { action: "backup", to: "stick" }, { action: "look", folder: stick, name: "../lost" }, { action: "look", folder: stick, name: "a\\b" }, { action: "restore", folder: stick, into: game }, { action: "stop" }, { action: "other" }]) assert.equal((await send("backup", { method: "POST", body })).status, 400, JSON.stringify(body));
  assert.equal((await ask("status")).job, null);
});
