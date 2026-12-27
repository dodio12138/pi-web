// The chat of a run of Studio's is only read here (M5-ADR-0074). The routes are in app/api/studio/task-links.test.mjs, with a real run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() } });
const { runFolderOf } = await jiti.import("./studio-run-folder.ts");
const { assertNoStudioRun, isStudioRunAlive, isStudioRunFolder } = await jiti.import("./studio-run-session.ts");
const { sessionMenuItems } = await jiti.import("./sidebar-menus.ts");
const { deleteEntry, moveEntry } = await jiti.import("./file-manage.ts");
const ATTEMPT = "attempt_1aea95be-4263-427f-8a21-d76cbf0057f2";

test("the folder of a run is told by its name, and leads back to the project's", () => {
  assert.deepEqual(runFolderOf(`/w/game-worktrees/${ATTEMPT}`), { attempt: ATTEMPT, tree: `/w/game-worktrees/${ATTEMPT}`, project: "/w/game" });
  assert.equal(runFolderOf(`/w/repo-worktrees/${ATTEMPT}/games/one`).project, "/w/repo/games/one");
  assert.equal(runFolderOf(`C:\\w\\game-worktrees\\${ATTEMPT}\\one`).project, "C:\\w\\game\\one");
  assert.equal(runFolderOf(`/w/a-worktrees/b-worktrees/${ATTEMPT}`).project, "/w/a-worktrees/b");
  for (const other of [null, undefined, "", "/w/game", "/w/game-worktrees", "/w/game-worktrees/feature", `/w/game/${ATTEMPT}`, `/w/game-worktrees/${ATTEMPT}x`, `/w/game-worktrees/x${ATTEMPT}`, "/w/game-worktrees/attempt_1"]) assert.equal(runFolderOf(other), null, String(other));
});

test("whoever asks for an agent there is refused, also by way of a link, and whether the folder is there or not", (t) => {
  const place = realpathSync(mkdtempSync(join(tmpdir(), "run-session-")));
  t.after(() => rmSync(place, { recursive: true, force: true }));
  const tree = join(place, "game-worktrees", ATTEMPT);
  const refused = (cwd) => assert.throws(() => assertNoStudioRun(cwd), { status: 409, refusal: true, reason: "studio-run" });
  refused(tree);
  mkdirSync(join(tree, "src"), { recursive: true });
  refused(join(tree, "src"));
  symlinkSync(tree, join(place, "short"));
  assert.equal(isStudioRunFolder(join(place, "short")), true);
  refused(join(place, "short/src"));
  for (const cwd of [place, join(place, "game"), undefined, ""]) assertNoStudioRun(cwd);

  // Its session goes only when nobody writes it any more.
  const own = join(place, "game/.git/worktrees", ATTEMPT);
  mkdirSync(own, { recursive: true });
  assert.equal(isStudioRunAlive(tree), false, "nobody was let in");
  writeFileSync(join(tree, ".git"), `gitdir: ${own}\n`);
  const mark = (text) => writeFileSync(join(own, "studio-run.json"), text);
  mark(JSON.stringify({ boot: "b", pid: process.pid, startedAt: "s" }));
  assert.deepEqual([isStudioRunAlive(tree), isStudioRunAlive(join(tree, "src")), isStudioRunAlive(join(place, "game")), isStudioRunAlive(undefined)], [true, true, false, false]);
  mark(JSON.stringify({ boot: "b", pid: spawnSync(process.execPath, ["-e", "0"]).pid, startedAt: "s" }));
  assert.equal(isStudioRunAlive(tree), false);
  for (const bad of ["{", "null", "{\"pid\":0}", "{\"pid\":-1}", "{\"pid\":\"1\"}"]) { mark(bad); assert.equal(isStudioRunAlive(tree), false, bad); }
});

test("its row offers neither a name nor a copy beside it, and any other row has what it had", () => {
  const status = { running: false, unread: false, transient: false };
  const ids = (cwd) => sessionMenuItems({ context: "project", status, ...(cwd ? { family: { root: { cwd } } } : {}) }, (key) => key, () => {}).flatMap(({ id, type }) => (type === "separator" ? [] : [id]));
  assert.deepEqual(ids("/w/game"), ids());
  assert.deepEqual(ids().filter((id) => !ids(`/w/game-worktrees/${ATTEMPT}`).includes(id)), ["rename", "fork"]);
  assert.ok(ids(`/w/game-worktrees/${ATTEMPT}`).includes("continue-in-folder"));
});

test("the explorer neither takes its folder away nor changes what is in it, wherever it may work", async (t) => {
  const place = realpathSync(mkdtempSync(join(tmpdir(), "run-files-")));
  t.after(() => rmSync(place, { recursive: true, force: true }));
  const tree = join(place, "game-worktrees", ATTEMPT);
  mkdirSync(join(tree, "src"), { recursive: true });
  mkdirSync(join(place, "game/src"), { recursive: true });
  const roots = new Set([place]);
  for (const path of [tree, join(tree, "src")]) {
    await assert.rejects(deleteEntry(path, roots), { status: 403 });
    await assert.rejects(moveEntry(path, place, "mine", roots), { status: 403 });
  }
  await assert.rejects(moveEntry(join(place, "game/src"), tree, "src2", roots), { status: 403 });
  await deleteEntry(join(place, "game/src"), roots);
});
