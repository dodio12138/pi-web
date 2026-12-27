// ST-203: one writer per project, whoever dies, and .studio/ out of Git's sight (M2-ADR-0030).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createId } from "../src/index.ts";
import { applyChanges, bindResource, recoverChanges, unbindResource, withProjectLock } from "../src/project/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { race, startWorker, temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { stateOf, writeFiles } from "./support/drafts.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";
import { isLocked, withStudioLock } from "../src/project/write-lock.ts";
import { change, changeOf, dieAt, filesOf, recover, stagedIn, stepsOf } from "./support/project-changes.mjs";
import { projectSetting } from "./support/projects.mjs";

const NOW = { waitMs: 0 };
async function assertInUse(work) {
  const { details, retryable, message } = await assertCodeAsync(work, "SOURCE_UNAVAILABLE");
  assert.deepEqual([details.reason, retryable, message], ["busy", true, "Something else is changing this project. Do it again when that is done."]);
}

test("ST-203: while a process holds a project nobody else can, and when it is killed anybody can at once", async (t) => {
  const root = temporaryDirectory(t);
  const holder = startWorker(t, "run", { studioRoot: root, work: [["hold", {}]] }, REGISTRY_WORKER);
  await holder.next();
  holder.go();
  assert.deepEqual(await holder.next(), { step: "held" });
  const start = performance.now();
  await assertInUse(withProjectLock(root, () => assert.fail("two at once"), NOW));
  await assertInUse(withProjectLock(root, () => assert.fail("two at once"), { waitMs: 300 }));
  assert.ok(performance.now() - start >= 300);
  // Another project is another matter.
  assert.equal(await withProjectLock(temporaryDirectory(t), async () => "free", NOW), "free");
  const waiting = withProjectLock(root, async () => "mine", { waitMs: 60_000 });
  await holder.kill();
  assert.equal(await waiting, "mine");
  assert.equal(await withProjectLock(root, async () => "again", NOW), "again");
  assert.deepEqual(readdirSync(join(root, ".studio")).sort(), [".gitignore", "write-lock.sqlite"]);
});

test("ST-203: calls in one process wait for each other, however a project's path is written, and each is given back whatever happens", async (t) => {
  const root = temporaryDirectory(t);
  const alias = join(temporaryDirectory(t), "alias");
  symlinkSync(root, alias);
  let inside = 0;
  let count = 0;
  await Promise.all(Array.from({ length: 8 }, (_, index) => withProjectLock(index % 2 ? root : alias, async (writer) => {
    assert.deepEqual([inside += 1, writer.root], [1, root]);
    await delay(5);
    inside -= 1;
    count += 1;
    if (index === 3) throw new Error("its own");
  }, { waitMs: 60_000 }).catch((error) => assert.equal(error.message, "its own"))));
  assert.equal(count, 8);
  // One inside the other can never have it, and must not wait for ever.
  await withProjectLock(root, () => assertInUse(withProjectLock(alias, () => assert.fail("two at once"), NOW)));
});

test("ST-203: a writer is good for one operation at a time and only as long as its work runs, and the lock outlasts what nobody waited for", async (t) => {
  withoutFlushes(t);
  const root = temporaryDirectory(t);
  const list = [["a", null, "x"], ["b", null, "y"]].map(changeOf);
  let kept;
  let forgotten;
  await withProjectLock(root, async (writer) => {
    kept = writer;
    const first = applyChanges(writer, list);
    await assert.rejects(applyChanges(writer, []), TypeError);
    await assert.rejects(recoverChanges(writer), TypeError);
    await first;
    forgotten = applyChanges(writer, [changeOf(["c", null, "z"])]);
  });
  assert.deepEqual([Object.keys(filesOf(root)), stagedIn(root)], [["a", "b", "c"], []]);
  await forgotten;
  for (const attempt of [() => applyChanges(kept, list), () => recoverChanges(kept)]) await assert.rejects(attempt(), TypeError);
});

test("M03: processes that change the same files at once leave one of their results, whole, and the others are told", async (t) => {
  const root = temporaryDirectory(t);
  const names = ["a", "d/b", "d/c"];
  writeFiles(root, Object.fromEntries(names.map((name) => [name, "old"])));
  const list = (text) => [...names.map((name) => [name, "old", text]), ["new/x", null, text]];
  const outcomes = await race(t, 4, "run", (index) => ({ studioRoot: root, work: [["change", { list: list(`from ${index}`) }]] }), REGISTRY_WORKER);
  const winners = outcomes.flatMap(([outcome], index) => (outcome === null ? [index] : []));
  assert.equal(winners.length, 1, JSON.stringify(outcomes));
  // Busy only if this machine is so slow that the wait ends first.
  for (const [outcome] of outcomes) assert.ok(outcome === null || ["DIRTY_CONFLICT", "SOURCE_UNAVAILABLE"].includes(outcome.status), JSON.stringify(outcomes));
  const text = `644 from ${winners[0]}`;
  assert.deepEqual([filesOf(root), stagedIn(root)], [{ a: text, d: "755 /", "d/b": text, "d/c": text, new: "755 /", "new/x": text }, []]);
});

test("ST-203: .studio/ is hidden from Git without a change to the person's own files, and what they put there stays", async (t) => {
  withoutFlushes(t);
  const root = temporaryDirectory(t);
  writeFiles(root, { ".gitignore": "*.import\n", "project.godot": "x" });
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  git("init", "--quiet");
  await change(root, { list: [["assets/hero", null, "x"], [".studio/projection.json", null, "{}"]] });
  assert.equal(git("status", "--porcelain", "--untracked-files=all"), "?? .gitignore\n?? assets/hero\n?? project.godot\n");
  assert.deepEqual([readFileSync(join(root, ".gitignore"), "utf8"), readFileSync(join(root, ".studio/.gitignore"), "utf8")], ["*.import\n", "*\n"]);
  writeFileSync(join(root, ".studio/.gitignore"), "staging\n");
  const before = stateOf(root);
  await withProjectLock(root, async () => {});
  assert.deepEqual(stateOf(root), before, "the lock itself writes nothing");
});

test("ST-203: .studio/ is made whole by the next call when the first one is stopped", async (t) => {
  withoutFlushes(t);
  const first = temporaryDirectory(t);
  const count = (await stepsOf(first, () => recover(first))).length;
  assert.ok(count > 5);
  for (let at = 0; at < count; at += 1) {
    const root = temporaryDirectory(t);
    assert.ok(await dieAt(root, at, () => recover(root)));
    await recover(root);
    assert.equal(readFileSync(join(root, ".studio/.gitignore"), "utf8"), "*\n");
    assert.deepEqual(readdirSync(root), [".studio"]);
  }
});

test("ST-203: a .studio that is a link or a file, or holds one in the place of the lock, is an error, and nothing is written", async (t) => {
  withoutFlushes(t);
  const outside = temporaryDirectory(t);
  writeFiles(outside, { "write-lock.sqlite": "", file: "x" });
  const places = {
    "a link": [(root) => symlinkSync(outside, join(root, ".studio")), "PERMISSION_DENIED"], "a file": [(root) => writeFileSync(join(root, ".studio"), "x"), "INTEGRITY_FAILED"],
    "a link for the lock": [(root) => { mkdirSync(join(root, ".studio")); symlinkSync(join(outside, "write-lock.sqlite"), join(root, ".studio/write-lock.sqlite")); }, "PERMISSION_DENIED"],
    "a directory for the lock": [(root) => mkdirSync(join(root, ".studio/write-lock.sqlite"), { recursive: true }), "SOURCE_UNAVAILABLE"],
    "something else for the lock": [(root) => writeFiles(root, { ".studio/write-lock.sqlite": "not a database at all" }), "INTEGRITY_FAILED"],
    "a link for .gitignore": [(root) => { mkdirSync(join(root, ".studio")); symlinkSync(join(outside, "file"), join(root, ".studio/.gitignore")); }, "PERMISSION_DENIED"],
  };
  const before = stateOf(outside);
  for (const [name, [make, code]] of Object.entries(places)) {
    const root = temporaryDirectory(t);
    make(root);
    const { message } = await assertCodeAsync(change(root, { list: [["x", null, "x"]] }), code);
    assert.match(message, /^\.studio/, name);
    assert.deepEqual([existsSync(join(root, "x")), stateOf(outside)], [false, before], name);
  }
  await assertCodeAsync(withProjectLock(join(outside, "none"), () => assert.fail("no project")), "NOT_FOUND_OR_DENIED");
  if (process.getuid?.() === 0) return;
  const locked = temporaryDirectory(t);
  chmodSync(locked, 0o555);
  assert.equal((await assertCodeAsync(recover(locked), "SOURCE_UNAVAILABLE")).details.reason, "unreachable");
  chmodSync(locked, 0o755);
});

test("ST-605, P03: a lock that Studio did not make is never opened: what lies beside it could have SQLite remove any file", async (t) => {
  const outside = join(temporaryDirectory(t), "theirs.txt");
  writeFileSync(outside, "theirs");
  // A journal that names another file as the one that goes with it. An SQLite before 3.54 removes that.
  const [head, page, sizes, magic] = [Buffer.alloc(512), Buffer.alloc(4), Buffer.alloc(8), Buffer.from("d9d505f920a163d7", "hex")];
  magic.copy(head);
  [[2, 16], [512, 20], [4096, 24]].forEach(([value, at]) => head.writeUInt32BE(value, at));
  page.writeUInt32BE(0x40000000 / 4096 + 1);
  sizes.writeUInt32BE(outside.length);
  sizes.writeUInt32BE([...Buffer.from(outside)].reduce((sum, byte) => sum + byte, 0), 4);
  const journal = Buffer.concat([head, page, Buffer.from(outside), sizes, magic]);
  const database = (path) => { const db = new DatabaseSync(path); db.exec("CREATE TABLE t (a)"); db.close(); };
  const NAME = ".studio/write-lock.sqlite";
  const kinds = {
    "a database": (root) => database(join(root, NAME)),
    "a database and its journal": (root) => { database(join(root, NAME)); writeFileSync(join(root, `${NAME}-journal`), journal); },
    "an empty one with a journal": (root) => writeFiles(root, { [NAME]: "", [`${NAME}-journal`]: "x" }),
    "only a journal": (root) => writeFiles(root, { [`${NAME}-journal`]: "" }), "only a log": (root) => writeFiles(root, { [`${NAME}-wal`]: "x" }), "a link for the index": (root) => symlinkSync(outside, join(root, `${NAME}-shm`)),
  };
  for (const [name, make] of Object.entries(kinds)) {
    for (const lock of [withProjectLock, withStudioLock]) {
      const root = temporaryDirectory(t);
      writeFiles(root, { ".studio/.gitignore": "*\n" });
      make(root);
      const before = stateOf(root);
      assert.match((await assertCodeAsync(lock(root, () => assert.fail(name), NOW), "INTEGRITY_FAILED")).message, /Studio did not make .* move them away/, name);
      // Nobody of Studio's can hold it, and looking changes nothing either.
      assert.equal(await isLocked(root), false, name);
      assert.deepEqual([stateOf(root), readFileSync(outside, "utf8")], [before, "theirs"], name);
      for (const file of readdirSync(join(root, ".studio"))) if (file.startsWith("write-lock")) rmSync(join(root, ".studio", file));
      assert.equal(await lock(root, () => isLocked(root), NOW), true, "and without them all is as ever");
      assert.equal(await isLocked(root), false);
    }
  }
});

test("ST-203: bind and unbind write project.yaml as the project's writer; a preview needs no lock and makes no .studio", async (t) => {
  const { add, place, studioRoot, store, projects } = await projectSetting(t, ["a"]);
  const { libraryId, resourceId } = await add("shared");
  const options = { studioRoot, store, projectId: projects.a, target: { libraryId, resourceId } };
  const [root, file] = [join(place, "a"), join(place, "a/project.yaml")];
  await bindResource(options);
  await assertCodeAsync(bindResource({ ...options, target: { libraryId, resourceId: createId("resource") }, apply: true }), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(readdirSync(root), ["project.yaml"]);
  for (const work of [bindResource, unbindResource]) {
    const before = readFileSync(file, "utf8");
    await withProjectLock(root, async () => {
      assert.equal((await work(options)).status, "changed");
      const waiting = work({ ...options, apply: true });
      await delay(200);
      assert.equal(readFileSync(file, "utf8"), before);
      return { waiting };
    }).then(({ waiting }) => waiting);
    assert.notEqual(readFileSync(file, "utf8"), before);
  }
  assert.deepEqual(readdirSync(root).sort(), [".studio", "project.yaml"]);
});
