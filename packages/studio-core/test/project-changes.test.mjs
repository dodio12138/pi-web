// ST-203, M03, O02: many files of a project change together or not at all, whatever stops it, and what somebody else wrote stays (M2-ADR-0030).
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { StudioError, canonicalBytes, createId } from "../src/index.ts";
import { applyChanges, withProjectLock } from "../src/project/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { startWorker, temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { stateOf, writeFiles } from "./support/drafts.mjs";
import { faults, systemError } from "./support/fs-faults.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";
import { change, changeOf, dieAt, digest, filesOf, recover, stagedIn, stepsOf, without } from "./support/project-changes.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

const OLD = { "bin/run": "old run", "bin/other": "other", "old/gone": ["gone", 0o600], same: "same" };
/** A creation in a new directory, a replacement that makes a file executable, a removal, and a file that is there already. */
const LIST = [["assets/hero", null, "hero 英雄"], ["bin/run", "old run", "new run", true], ["old/gone", "gone", null], ["same", null, "same"]];
const WORK = { list: LIST, removableDirectories: ["old"] };

/** A project with these files and its .studio/. */
async function project(t, files = OLD) {
  const root = join(temporaryDirectory(t), "game");
  mkdirSync(root);
  writeFiles(root, files);
  assert.equal(await recover(root), "nothing");
  return root;
}
/** The state before and after LIST, and the steps between. The steps that only flush are no stops: killed before one or before the step after it, a process leaves the same files. */
async function sample(t) {
  withoutFlushes(t);
  const root = await project(t);
  const old = filesOf(root);
  const steps = await stepsOf(root, () => change(root, WORK));
  const next = filesOf(root);
  assert.deepEqual([Object.keys(next).filter((name) => !(name in old)), Object.keys(old).filter((name) => !(name in next))], [["assets", "assets/hero"], ["old", "old/gone"]]);
  assert.deepEqual([next["bin/run"], next["assets/hero"], stagedIn(root)], ["755 new run", `644 ${Buffer.from("hero 英雄").toString("latin1")}`, []]);
  const stops = [...steps.entries()].filter(([, step]) => !step.startsWith("sync"));
  const journal = steps.findIndex((step) => step.endsWith("/journal.json"));
  // Where a stop costs much, those that leave the same files are left out: all but one before the journal, when there are only some that
  // mean nothing, and those before the journal's other name goes, or one that is gone already.
  const late = stops.filter(([at, step]) => at === stops[4][0] || (at >= journal && !/^rm .*\.(tmp|json)$/.test(step)));
  return { old, next, steps, stops, late };
}
const conflictAt = async (work, ...issues) => {
  const error = await assertCodeAsync(work, "DIRTY_CONFLICT");
  assert.deepEqual(error.details.issues.map(({ pointer, rule }) => [pointer, rule]), issues);
  return error;
};
const DONE = "rename .studio/staging/<operation>/journal.json .studio/staging/<operation>/done.json";

test("ST-203: everything is on the disk before the journal, the journal before the first change, and each change before the end is recorded", async (t) => {
  const { steps } = await sample(t);
  const own = ".studio/staging/<operation>";
  const at = (step) => { assert.equal(steps.filter((name) => name === step).length, 1, step); return steps.indexOf(step); };
  const journal = at(`link ${own}/.journal.json.tmp ${own}/journal.json`);
  const flushes = (from, to) => steps.slice(from, to).filter((step) => step.startsWith("sync")).map((step) => step.slice(5));
  for (const index of [0, 1]) assert.ok(at(`sync ${own}/${index}.new`) < journal);
  for (const kept of [`link bin/run ${own}/1.old`, `link old/gone ${own}/2.old`, `mkdir ${own}/0.dir`]) assert.ok(flushes(at(kept), journal).includes(own), kept);
  assert.ok(flushes(0, journal).includes(`${own}/.journal.json.tmp`));
  const exchanges = steps.flatMap((step, index) => (/^(rename|link|rm|unlink|rmdir) /.test(step) && !step.split(" ").at(-1).startsWith(own) ? [index] : []));
  assert.deepEqual(exchanges.map((index) => steps[index]), [
    `rename ${own}/0.dir assets`, `link ${own}/0.put assets/hero`, `rename ${own}/1.new bin/run`, "unlink old/gone", "rmdir old",
  ], "in the order of the list");
  assert.ok(flushes(journal, exchanges[0]).includes(own));
  assert.deepEqual(flushes(exchanges.at(-2), at(DONE)).sort(), ["<root>", "assets", "bin", "old"]);
  // The old files and an old directory go last.
  assert.ok(flushes(at(DONE), exchanges.at(-1)).includes(own));
});

test("M03: killed at any step, and again at any step of the recovery, a project is as before or as wanted", async (t) => {
  const { old, next, steps, stops, late } = await sample(t);
  const done = steps.indexOf(DONE);
  let count = 0;
  for (const [at, step] of stops) {
    /** A project in which the change died at this step, and the files that were there before. */
    const dead = async () => {
      const root = await project(t);
      const before = filesOf(root, true);
      assert.ok(await dieAt(root, at, () => change(root, WORK)));
      return { root, before };
    };
    const assertWhole = async ({ root, before }, status, message) => {
      const statuses = at <= done ? ["undone", "nothing"] : ["finished", "nothing"];
      assert.ok(statuses.includes(status), `${message}: ${status}`);
      if (at > done) assert.deepEqual(filesOf(root), next, message);
      else assert.deepEqual(filesOf(root, true), before, `${message}: the very same files`);
      assert.deepEqual([stagedIn(root), await recover(root)], [[], "nothing"], message);
    };
    const first = await dead();
    let status;
    const recovery = await stepsOf(first.root, async () => { status = await recover(first.root); });
    if (at > steps.findIndex((name) => name.endsWith("/journal.json")) && step.includes("<operation>")) assert.notEqual(status, "nothing", step);
    await assertWhole(first, status, `killed before ${step}`);
    for (const [again, name] of late.some(([stop]) => stop === at) ? recovery.entries() : []) {
      if (name.startsWith("sync")) continue;
      const second = await dead();
      assert.ok(await dieAt(second.root, again, () => recover(second.root)));
      await assertWhole(second, await recover(second.root), `killed before ${step}, then before ${name}`);
      count += 1;
    }
    if (![DONE, "unlink old/gone"].includes(step)) continue;
    // At its first step, then at its second, and so on: at last it gets through.
    const third = await dead();
    for (let again = 0; await dieAt(third.root, again, () => recover(third.root)); again += 1) assert.ok(again < 50, "every attempt gets further");
    await assertWhole(third, "nothing", `killed before ${step}, then again and again`);
  }
  assert.ok(count > 30, `${count} pairs`);
  assert.deepEqual(old, filesOf(await project(t)));
});

test("M03: a process killed at a step leaves what the test above assumes, blocks nobody, and the next change does the rest", async (t) => {
  const { next, late, steps } = await sample(t);
  // One after the other: they change what every call in this process does.
  const assumed = new Map();
  for (const [at, step] of late) {
    const root = await project(t);
    await dieAt(root, at, () => change(root, WORK));
    assumed.set(at, [step, filesOf(root), stagedIn(root)]);
  }
  const kill = async ([at, step]) => {
    const root = await project(t);
    const worker = startWorker(t, "run", { studioRoot: root, stopAt: at, work: [["change", WORK]] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.deepEqual(await worker.next(), { step });
    assert.equal((await worker.kill()).signal, "SIGKILL");
    assert.deepEqual([step, filesOf(root), stagedIn(root)], assumed.get(at));
    // Without a call to recover first. The kept `old` directory is no part of it any more.
    await change(root, at > steps.indexOf(DONE) ? { list: LIST.map(([path, , text, isExecutable]) => [path, null, text, isExecutable]) } : WORK);
    assert.deepEqual([filesOf(root), stagedIn(root)], [next, []], step);
  };
  // A few processes at a time: this machine may be busy.
  for (let start = 0; start < late.length; start += 4) await Promise.all(late.slice(start, start + 4).map(kill));
});

test("O02: a step that fails is taken back at once, and an error says which of the two states it is", async (t) => {
  const { next, steps } = await sample(t);
  const done = steps.indexOf(DONE);
  for (const [at, step] of steps.entries()) {
    const root = await project(t);
    const before = filesOf(root, true);
    const code = ["ENOSPC", "EACCES", "EIO"][at % 3];
    const message = `${code} at ${step}`;
    let error = null;
    await stepsOf(root, () => change(root, WORK), (_, index) => { if (index === at) throw systemError(code); }).catch((reason) => { error = reason; });
    if (at > done) {
      // Made is made. Only the flush right after it is worth a word: nobody knows what a power failure would leave.
      assert.equal(error?.code ?? null, at === done + 1 ? "UNKNOWN" : null, message);
      assert.ok(["finished", "nothing"].includes(await recover(root)), message);
      const { old: kept, ...files } = filesOf(root);
      assert.deepEqual([files, kept], [next, step === "rmdir old" ? "755 /" : undefined], message);
    } else if (error) {
      assert.ok(error instanceof StudioError, `${message}: ${error.stack}`);
      assert.deepEqual([error.code, error.details.reason], ["SOURCE_UNAVAILABLE", code === "ENOSPC" ? "storageFull" : "unreachable"], message);
      assert.doesNotMatch(JSON.stringify(error), /private/);
      assert.deepEqual([filesOf(root, true), await recover(root)], [before, "nothing"], message);
    } else assert.deepEqual(filesOf(root), next, message);
    await change(root, { list: [["assets/hero", at > done || !error ? "hero 英雄" : null, "again"]] });
    assert.deepEqual(stagedIn(root), [], message);
  }
  // Taking it back can fail as well. Then that is what the error says, all that can be done is done, and the next call does the rest.
  const dead = async () => {
    const root = await project(t);
    const before = filesOf(root, true);
    assert.ok(await dieAt(root, done, () => change(root, WORK)));
    return { root, before };
  };
  const whole = await dead();
  const recovery = await stepsOf(whole.root, () => recover(whole.root));
  for (const [at, step] of recovery.entries()) {
    const { root, before } = await dead();
    let error = null;
    await stepsOf(root, () => recover(root), (_, index) => { if (index === at) throw systemError("EIO"); }).catch((reason) => { error = reason; });
    const isLast = at === recovery.length - 1;
    if (!isLast) assert.equal(error?.code, at === 0 ? "SOURCE_UNAVAILABLE" : "RECOVERY_REQUIRED", `${step}: ${error?.stack}`);
    assert.doesNotMatch(JSON.stringify(error), /private/);
    await recover(root);
    assert.deepEqual([filesOf(root, true), stagedIn(root)], [before, []], step);
  }
});

/** What somebody else may do to a path; the file that was there, if any, may be open in their editor. */
const OTHERS = {
  "a new file in its place": (path) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(`${path}~`, "theirs"); renameSync(`${path}~`, path); },
  "other bytes in the same file": (path) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, "theirs"); },
};
const PATHS = ["assets/hero", "bin/run", "old/gone"];
/** The only steps of a change, and of taking it back, that can lose something: M2-ADR-0030 says why. */
const isLastStep = (step, path) => step === `unlink ${path}` || (step.startsWith("rename .studio/staging/") && step.endsWith(` ${path}`));

test("M03: what somebody else writes at any step of a change stays, and an error names it", async (t) => {
  const { old, next, steps, stops, late } = await sample(t);
  const done = steps.indexOf(DONE);
  for (const [turn, [at, step]] of stops.entries()) for (const [offset, path] of PATHS.entries()) {
    if (isLastStep(step, path) || (at < late[1][0] && offset !== turn % 3)) continue;
    const [name, write] = Object.entries(OTHERS)[(turn + offset) % 2];
    const root = await project(t);
    const message = `${path}, ${name}, at ${step}`;
    let error = null;
    await stepsOf(root, () => change(root, WORK), (_, index) => { if (index === at) write(join(root, path)); }).catch((reason) => { error = reason; });
    assert.equal(readFileSync(join(root, path), "utf8"), "theirs", message);
    const others = without(filesOf(root), path);
    if (!error) {
      // The change came past it before; now it is an edit like any other.
      assert.deepEqual(without(others, "old"), without(next, path), message);
      continue;
    }
    assert.ok(at <= done, message);
    assert.deepEqual(error.details.issues.map(({ pointer }) => pointer), [path], message);
    // The rest is as before, but for the directory that their file needs.
    const before = { ...without(old, path), ...(path.startsWith("assets/") ? { assets: "755 /" } : {}) };
    assert.deepEqual(others, before, message);
    if (error.code === "DIRTY_CONFLICT") assert.deepEqual([stagedIn(root), await recover(root)], [[], "nothing"], message);
    else {
      assert.equal(error.code, "RECOVERY_REQUIRED", message);
      rmSync(join(root, path));
      assert.deepEqual([await recover(root), filesOf(root)], ["undone", old], message);
    }
  }
});

test("M03: what somebody else writes after a kill, or at any step of the recovery, stays; once it is out of the way the rest is done", async (t) => {
  const { old, next, steps, late } = await sample(t);
  const done = steps.indexOf(DONE);
  const outcomes = {};
  /** Their file is at `path`, and `attempt` is what the recovery said. */
  const settle = async (root, path, attempt, isMade, message) => {
    const error = await attempt.then(() => null, (reason) => reason);
    assert.equal(readFileSync(join(root, path), "utf8"), "theirs", message);
    if (error) {
      assert.equal(error.code, "RECOVERY_REQUIRED", `${message}: ${error.stack}`);
      assert.deepEqual(error.details.issues.map(({ pointer }) => pointer), [path], message);
      assert.match(error.message, /\.studio\/staging\/op_/);
      const before = { ...without(old, path), ...(path.startsWith("assets/") ? { assets: "755 /" } : {}) };
      assert.deepEqual(without(filesOf(root), path), before, `${message}: all else is taken back`);
      // Nothing more happens until it is out of the way: no change, and no other decision either.
      const waiting = stateOf(root);
      for (const again of [() => recover(root), () => change(root, WORK)]) await assertCodeAsync(again(), "RECOVERY_REQUIRED");
      assert.deepEqual(stateOf(root), waiting, message);
      renameSync(join(root, path), join(root, "theirs"));
      assert.deepEqual([await recover(root), readFileSync(join(root, "theirs"), "utf8")], ["undone", "theirs"], message);
      rmSync(join(root, "theirs"));
      assert.deepEqual(filesOf(root), old, message);
    } else {
      const expected = { ...without(isMade ? next : old, path), [dirname(path)]: "755 /" };
      assert.deepEqual(without(filesOf(root), path), expected, message);
    }
    outcomes[error ? "named" : "none"] = (outcomes[error ? "named" : "none"] ?? 0) + 1;
    return error;
  };
  for (const [turn, [at, step]] of late.entries()) for (const [offset, path] of PATHS.entries()) {
    const [name, write] = Object.entries(OTHERS)[(turn + offset) % 2];
    const dead = async () => {
      const root = await project(t);
      assert.ok(await dieAt(root, at, () => change(root, WORK)));
      return root;
    };
    const root = await dead();
    const isTouched = filesOf(root)[path] !== old[path];
    write(join(root, path));
    const message = `${path}, ${name}, after a kill before ${step}`;
    const error = await settle(root, path, recover(root), at > done, message);
    // Named if and only if the change came to it: until then there is nothing to take back, and nothing to ask.
    if (at > done) assert.equal(error, null, message);
    else if (!steps.slice(at - 1, at).some((marked) => /<operation>\/\d\.(put|out)$/.test(marked))) assert.equal(error !== null, isTouched, message);

    // The same during the recovery, where there is one with something to take back.
    if (at <= done && at >= late[2][0]) {
      const whole = await dead();
      const recovery = await stepsOf(whole, () => recover(whole));
      const again = (turn + offset) % recovery.length;
      if (recovery[again].startsWith("sync") || isLastStep(recovery[again], path)) continue;
      const other = await dead();
      const work = stepsOf(other, () => recover(other), (_, index) => { if (index === again) write(join(other, path)); });
      await settle(other, path, work, false, `${path}, ${name}, after a kill before ${step}, at ${recovery[again]}`);
    }
  }
  assert.ok(outcomes.named > 6 && outcomes.none > 20, JSON.stringify(outcomes));
});

test("M03: a file saved again right after it was read for the last time stays, be it for a change or for taking one back", async (t) => {
  const { old, steps } = await sample(t);
  const save = OTHERS["a new file in its place"];
  /** Saves the file at `path` as soon as it was read for the `count`th time. */
  const saveAfterRead = (path, count) => faults(t, {
    open: async (real, name, ...rest) => {
      const handle = await real(name, ...rest);
      if (name === path && (count -= 1) === 0) {
        const close = handle.close.bind(handle);
        handle.close = async () => { await close(); save(path); };
      }
      return handle;
    },
  });
  for (const path of ["bin/run", "old/gone"]) {
    const root = await project(t);
    // First to see what there is to do, then to do it.
    const restore = saveAfterRead(join(root, path), 2);
    await conflictAt(change(root, WORK), [path, "file.changed"]).finally(restore);
    assert.deepEqual([filesOf(root), stagedIn(root)], [{ ...old, [path]: "644 theirs" }, []], path);
  }
  for (const path of ["bin/run", "assets/hero"]) {
    const root = await project(t);
    assert.ok(await dieAt(root, steps.indexOf(DONE), () => change(root, WORK)));
    const restore = saveAfterRead(join(root, path), 1);
    assert.deepEqual((await assertCodeAsync(recover(root), "RECOVERY_REQUIRED").finally(restore)).details.issues, [{ pointer: path, rule: "file.changed" }]);
    assert.equal(filesOf(root)[path], "644 theirs");
  }
  // The same bytes in another file: what would be put back is not what was replaced.
  const root = await project(t);
  let saved = null;
  await conflictAt(stepsOf(root, () => change(root, WORK), (name) => {
    if (!name.endsWith("/journal.json") || saved) return;
    writeFileSync(join(root, "bin/again"), "old run");
    renameSync(join(root, "bin/again"), join(root, "bin/run"));
    saved = lstatSync(join(root, "bin/run")).ino;
  }), ["bin/run", "file.changed"]);
  assert.deepEqual([filesOf(root), lstatSync(join(root, "bin/run")).ino], [old, saved]);
});

test("ST-203: what is not as expected is named, all of it, and nothing is written", async (t) => {
  withoutFlushes(t);
  const root = await project(t, { ...OLD, "a/file": "x", "b/file": "x", "c/file": "x", "d/file": "x", full: "x", Case: "x" });
  const outside = temporaryDirectory(t);
  writeFiles(outside, { file: "x" });
  for (const path of ["link", "dir"]) symlinkSync(path === "dir" ? outside : join(outside, "file"), join(root, path));
  const before = [stateOf(root), stateOf(outside)];
  const list = [["a/file", "y", "z"], ["b/file", null, "z"], ["c/none", "x", "z"], ["d/file", "y", null], ["link", "x", "z"], ["dir/file", "x", "z"], ["full/file", null, "z"], ["old", null, "z"], ["bin/run", "old run", "new"], ["new", null, "new"]];
  const issues = [
    ["a/file", "file.changed"], ["b/file", "file.exists"], ["c/none", "file.missing"], ["d/file", "file.changed"], ["link", "file.notOrdinary"], ["dir/file", "file.notOrdinary"], ["full/file", "path.fileDirectoryConflict"], ["old", "file.directory"],
  ];
  // Where the file system takes both names for one, this one is another file's.
  if (existsSync(join(root, "case"))) { list.push(["case", null, "z"]); issues.push(["case", "path.collision"]); }
  await conflictAt(change(root, { list }), ...issues);
  const { message } = await conflictAt(change(root, { list: [["a/file", "y", "z"], ["none", "x", null]] }), ["a/file", "file.changed"]);
  assert.equal(message, "A file of the project is not as this change expects. Nothing was changed.");
  const many = await assertCodeAsync(change(root, { list: Array.from({ length: 60 }, (_, index) => [`gone/${index}`, "x", "y"]) }), "DIRTY_CONFLICT");
  assert.deepEqual([many.details.issues.length, many.message], [50, "60 files of the project are not as this change expects. Nothing was changed."]);
  assert.deepEqual([stateOf(root), stateOf(outside)], before);
  if (process.getuid?.() === 0) return;
  chmodSync(join(root, "a/file"), 0);
  await conflictAt(change(root, { list: [["a/file", "x", "z"]] }), ["a/file", "file.unreadable"]);
});

test("ST-203: a list that could not be carried out everywhere, or that reaches for what is not a project's own file, is refused before a look at the disk", async (t) => {
  withoutFlushes(t);
  const root = await project(t);
  const before = stateOf(root);
  const refused = {
    "path.dotComponent": ["../x", "a/../b", "./a"], "path.absolute": ["/etc/x"], "path.reservedName": ["a/CON.txt"], "path.notNfc": ["e\u0301"], "path.empty": [""], "path.notString": [null, 7],
    "path.versionControl": [".git/config", ".GIT/hooks/pre-commit", "sub/.git", "sub/.Git/x"],
    "path.studioState": [".studio/staging/x", ".studio/write-lock.sqlite", ".studio/.gitignore", ".Studio/projection.json", ".studio/projection.json/x", ".studio", ".studio/generations/x"],
  };
  for (const [rule, paths] of Object.entries(refused)) for (const path of paths) {
    const error = await assertCodeAsync(change(root, { list: [["bin/run", "old run", "x"], [path, null, "x"]] }), "INVALID_SCHEMA", rule);
    assert.deepEqual(error.details.issues.map(({ pointer }) => pointer), ["/1/path"], String(path));
    if (typeof path === "string") await assertCodeAsync(change(root, { ...WORK, removableDirectories: [path] }), "INVALID_SCHEMA", rule);
  }
  for (const [rule, first, second] of [["path.duplicate", "a/b", "a/b"], ["path.collision", "a/b", "A/b"], ["path.collision", "straße", "STRASSE"], ["path.fileDirectoryConflict", "a", "a/b"], ["path.fileDirectoryConflict", "a/b", "a"]]) {
    await assertCodeAsync(change(root, { list: [[first, null, "x"], [second, null, null]] }), "INVALID_SCHEMA", rule);
  }
  assert.deepEqual(stateOf(root), before);
});

test("ST-203: content that is not what was announced, or cannot be had, ends the change before it begins", async (t) => {
  withoutFlushes(t);
  const root = await project(t);
  const before = filesOf(root, true);
  const failure = new Error("the source is gone");
  const sources = {
    "other bytes": async function* () { yield Buffer.from("nEw"); }, "too few": async function* () { yield Buffer.from("ne"); }, "too many": async function* () { yield Buffer.from("new"); yield Buffer.from("s"); }, "nothing": async function* () {},
    "an error": async function* () { yield Buffer.from("n"); throw failure; },
  };
  for (const [name, read] of Object.entries(sources)) {
    const changes = [["bin/run", "old run", "new"], ["old/gone", "gone", null], ["x/y", null, "new"]].map(changeOf);
    changes[2].next.read = read;
    const error = await withProjectLock(root, (writer) => applyChanges(writer, changes)).then(() => assert.fail(name), (reason) => reason);
    if (name === "an error") assert.equal(error, failure);
    else assert.deepEqual([error.code, error.details], ["INTEGRITY_FAILED", { reason: "digestMismatch" }], name);
    assert.deepEqual([filesOf(root, true), stagedIn(root)], [before, []], name);
  }
});

test("ST-203: what is there already is neither read, written nor staged, and only whether a file is executable counts beside its bytes", async (t) => {
  withoutFlushes(t);
  const root = await project(t, { plain: ["x", 0o640], tool: ["x", 0o750] });
  const before = stateOf(root);
  const next = { ...changeOf(["x", null, "x"]).next, read: () => assert.fail("nothing has to be read") };
  await withProjectLock(root, (writer) => applyChanges(writer, [{ path: "plain", expected: digest("other"), next }, { path: "tool", expected: null, next: { ...next, executable: true } }, { path: "none", expected: digest("x"), next: null }]));
  assert.deepEqual(stateOf(root), before);
  const umask = process.umask(0o027);
  try {
    await change(root, { list: [["plain", "x", "x", true], ["tool", "x", "x"], ["new", null, "x", true]] });
  } finally {
    process.umask(umask);
  }
  assert.deepEqual(filesOf(root), { new: "750 x", plain: "750 x", tool: "640 x" });
  // Not as wanted and not as expected either.
  await conflictAt(change(root, { list: [["plain", "other", "x"]] }), ["plain", "file.changed"]);
  // One file with two names in the project: each name is changed alone, and taken back alone.
  linkSync(join(root, "new"), join(root, "second"));
  const linked = filesOf(root, true);
  const list = [["new", "x", "1"], ["second", "x", null]];
  const last = (await stepsOf(root, () => change(root, { list }))).indexOf(DONE);
  assert.deepEqual(filesOf(root), { new: "644 1", plain: "750 x", tool: "640 x" });
  await change(root, { list: [["new", "1", null]] });
  writeFiles(root, { new: ["x", 0o750] });
  linkSync(join(root, "new"), join(root, "second"));
  assert.ok(await dieAt(root, last, () => change(root, { list })));
  assert.deepEqual([await recover(root), filesOf(root)], ["undone", Object.fromEntries(Object.entries(linked).map(([name, state]) => [name, state.split(" ").slice(0, 2).join(" ")]))]);
  assert.equal(lstatSync(join(root, "new")).ino, lstatSync(join(root, "second")).ino);
});

test("ST-203: an emptied directory goes only if the caller said so, and one with anything in it never", async (t) => {
  withoutFlushes(t);
  const files = { "a/b/c/file": "x", "a/b/file": "x", "keep/file": "x", "mixed/file": "x", "mixed/theirs": "x", "empty/x": null, "a2/file": "x" };
  const list = [["a/b/c/file", "x", null], ["a/b/file", "x", null], ["keep/file", "x", null], ["mixed/file", "x", null], ["a2/file", "x", null]];
  const root = await project(t, files);
  await change(root, { list, removableDirectories: ["a", "a/b", "a/b/c", "mixed", "empty/x", "a2/file", "none"] });
  assert.deepEqual(Object.keys(filesOf(root)), ["a2", "empty", "empty/x", "keep", "mixed", "mixed/theirs"]);
  // Taken back, a removal gives the directory's old self back: it was never away.
  // It goes when the change is made, not before, so taking the change back need not make another in its place.
  const removal = { list: [["a/file", "x", null]], removableDirectories: ["a"] };
  const whole = await project(t, { "a/file": "x" });
  const last = (await stepsOf(whole, () => change(whole, removal))).indexOf(DONE);
  const other = await project(t, { "a/file": "x" });
  const { ino } = lstatSync(join(other, "a"));
  assert.ok(await dieAt(other, last, () => change(other, removal)));
  assert.deepEqual([await recover(other), Object.keys(filesOf(other)), lstatSync(join(other, "a")).ino], ["undone", ["a", "a/file"], ino]);
});

test("ST-203: the two files of Studio's own that a change may hold are made and taken back like the others", async (t) => {
  withoutFlushes(t);
  const root = await project(t, { a: "x", ".studio/projection.json": "1" });
  const before = filesOf(root, true);
  const work = { list: [["a", "x", "y"], [".studio/projection.json", "1", "2"], [".studio/active-generation.json", null, "{}"]] };
  for (const stop of ["/2.put .studio/active-generation.json", "/done.json"]) {
    let at = -1;
    await stepsOf(root, () => change(root, work), (name) => { if (at >= 0 || name.endsWith(stop)) { at = 0; throw systemError("EIO"); } }).catch(() => {});
    assert.deepEqual([filesOf(root).a, filesOf(root)[".studio/projection.json"], await recover(root), filesOf(root, true)], ["644 y", "644 2", "undone", before], stop);
  }
  await change(root, work);
  assert.deepEqual(filesOf(root), { ".studio/active-generation.json": "644 {}", ".studio/projection.json": "644 2", a: "644 y" });
});

/** A project whose change died when all of it but the end was made. */
async function interrupted(t) {
  const { old, steps } = await sample(t);
  const root = await project(t);
  assert.ok(await dieAt(root, steps.indexOf(DONE), () => change(root, WORK)));
  const [name] = readdirSync(join(root, ".studio/staging"));
  return { root, old, name, directory: join(root, ".studio/staging", name) };
}

test("ST-203: a project that was moved or copied between the interruption and the recovery recovers there", async (t) => {
  const { root, old } = await interrupted(t);
  const [moved, copy] = [join(temporaryDirectory(t), "moved"), join(temporaryDirectory(t), "copy")];
  cpSync(root, copy, { recursive: true, preserveTimestamps: true });
  renameSync(root, moved);
  // The second is as if it came from another disk: the kept files are files of their own.
  for (const place of [moved, copy]) assert.deepEqual([await recover(place), filesOf(place), stagedIn(place)], ["undone", old, []]);
});

test("ST-203: files and directories that somebody took away after the interruption come back if they were there before", async (t) => {
  const { root, old } = await interrupted(t);
  for (const path of ["bin", "old", "assets"]) rmSync(join(root, path), { recursive: true });
  assert.equal(await recover(root), "undone");
  assert.deepEqual(filesOf(root), without(old, "bin/other"));
  // A file with the old bytes in the place of the new one is as good as the old one.
  const { root: other, old: before } = await interrupted(t);
  writeFileSync(join(other, "bin/run"), "old run");
  chmodSync(join(other, "bin/run"), 0o644);
  assert.deepEqual([await recover(other), filesOf(other)], ["undone", before]);
  // Even its mode is somebody's change.
  const { root: third } = await interrupted(t);
  chmodSync(join(third, "bin/run"), 0o600);
  assert.deepEqual((await assertCodeAsync(recover(third), "RECOVERY_REQUIRED")).details.issues, [{ pointer: "bin/run", rule: "file.changed" }]);
});

test("ST-203: several files of somebody else's are all named, and links and directories in the way are neither followed nor removed", async (t) => {
  const { root, old } = await interrupted(t);
  const outside = temporaryDirectory(t);
  writeFiles(outside, { hero: "hero 英雄" });
  rmSync(join(root, "assets"), { recursive: true });
  symlinkSync(outside, join(root, "assets"));
  rmSync(join(root, "bin/run"));
  writeFiles(root, { "bin/run/theirs": "x" });
  writeFiles(root, { "old/gone": "theirs" });
  const before = stateOf(outside);
  const { details } = await assertCodeAsync(recover(root), "RECOVERY_REQUIRED");
  assert.deepEqual(details.issues, [{ pointer: "assets/hero", rule: "file.notOrdinary" }, { pointer: "bin/run", rule: "file.directory" }, { pointer: "old/gone", rule: "file.changed" }]);
  assert.deepEqual([stateOf(outside), filesOf(root)["bin/run/theirs"]], [before, "644 x"]);
  // One after the other. What was taken back is theirs to work with from then on, and is not asked about again.
  rmSync(join(root, "assets"));
  const named = async () => (await assertCodeAsync(recover(root), "RECOVERY_REQUIRED")).details.issues.map(({ pointer }) => pointer);
  assert.deepEqual(await named(), ["bin/run", "old/gone"]);
  writeFiles(root, { "assets/hero": "theirs" });
  assert.deepEqual(await named(), ["bin/run", "old/gone"]);
  rmSync(join(root, "old/gone"));
  assert.deepEqual(await named(), ["bin/run"]);
  assert.equal(filesOf(root)["old/gone"], "600 gone");
  OTHERS["a new file in its place"](join(root, "old/gone"));
  assert.deepEqual(await named(), ["bin/run"]);
  rmSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "old/gone"), "gone");
  chmodSync(join(root, "old/gone"), 0o600);
  rmSync(join(root, "bin/run"), { recursive: true });
  assert.deepEqual([await recover(root), filesOf(root)], ["undone", old]);
});

test("ST-203: a journal that is damaged, cut short, foreign or not alone is an error that touches nothing", async (t) => {
  const { root, old, name, directory } = await interrupted(t);
  const file = join(directory, "journal.json");
  const text = readFileSync(file, "utf8");
  const signed = (edit, body = JSON.parse(text)) => {
    delete body.journalDigest;
    edit(body);
    return JSON.stringify({ ...body, journalDigest: digest(canonicalBytes(body)) });
  };
  const outside = temporaryDirectory(t);
  writeFiles(outside, { "journal.json": text });
  const assertStops = async (message, pointer = `.studio/staging/${name}/journal.json`) => {
    const before = stateOf(root);
    for (const attempt of [() => recover(root), () => change(root, { list: [["x", null, "x"]] })]) {
      const { details } = await assertCodeAsync(attempt(), "RECOVERY_REQUIRED");
      assert.deepEqual(details.issues, [{ pointer, rule: "recovery.damaged" }], message);
    }
    assert.deepEqual(stateOf(root), before, message);
  };
  const texts = {
    empty: "", "not JSON": "x", null: "null", "an extra field": signed((body) => { body.extra = 1; }), "a newer version": signed((body) => { body.schemaVersion = 2; }), "of another operation": signed((body) => { body.operationId = createId("operation"); }),
    "a path out of the project": signed((body) => { body.changes[0].path = "../x"; }), "a path into Git": signed((body) => { body.changes[1].path = ".git/config"; }), "one path twice": signed((body) => { body.changes.push(body.changes[0]); }),
    "a replaced file that would go": signed((body) => { body.removable = [`.studio/replaced/20261225T101112131Z-${"0".repeat(8)}`]; }), "a new file among the replaced ones": signed((body) => { body.changes[0].path = `.studio/replaced/20261225T101112131Z-${"0".repeat(8)}/x`; }),
    "a directory out of the project": signed((body) => { body.directories.push("../x"); }), "a directory of Studio": signed((body) => { body.removable.push(".studio"); }),
  };
  for (const [message, damage] of Object.entries(texts)) {
    writeFileSync(file, damage);
    await assertStops(message);
  }
  for (let length = 1; length < text.length - 1; length += 97) {
    writeFileSync(file, text.slice(0, length));
    await assertStops(`${length} bytes`);
  }
  for (let index = 3; index < text.length - 1; index += 41) {
    const bytes = Buffer.from(text);
    bytes[index] ^= 1;
    writeFileSync(file, bytes);
    await assertStops(`the byte at ${index}`);
  }
  const others = {
    "a link to it": () => { rmSync(file); symlinkSync(join(outside, "journal.json"), file); }, "a directory": () => { rmSync(file); mkdirSync(file); },
    "both ends of it": () => { rmSync(file, { recursive: true }); writeFileSync(file, text); writeFileSync(join(directory, "done.json"), text); },
  };
  for (const [message, damage] of Object.entries(others)) {
    damage();
    await assertStops(message);
  }
  rmSync(join(directory, "done.json"));
  // One that is sound waits until all are: nobody knows what the other one was.
  const second = createId("operation");
  writeFiles(root, { [`.studio/staging/${second}/journal.json`]: "x" });
  await assertStops("a second one", `.studio/staging/${second}/journal.json`);
  rmSync(join(root, ".studio/staging", second), { recursive: true });
  assert.deepEqual([await recover(root), filesOf(root)], ["undone", old]);
});

test("ST-203: leftovers without a journal go, links in them or in their place are not followed, and other things in the directory stay", async (t) => {
  const { root, old, directory } = await interrupted(t);
  const outside = temporaryDirectory(t);
  writeFiles(outside, { "keep/file": "x", run: "from outside" });
  const before = stateOf(outside);
  const staging = join(root, ".studio/staging");
  const leftover = join(staging, createId("operation"));
  mkdirSync(leftover);
  symlinkSync(join(outside, "keep"), join(leftover, "0.dir"));
  symlinkSync(join(outside, "run"), join(leftover, "0.old"));
  writeFiles(staging, { "notes.txt": "mine", "op_1/file": "mine" });
  // A kept file that is a link now is not what was kept.
  renameSync(join(directory, "1.old"), join(directory, "aside"));
  symlinkSync(join(outside, "run"), join(directory, "1.old"));
  const { details } = await assertCodeAsync(recover(root), "RECOVERY_REQUIRED");
  assert.deepEqual([details.issues, filesOf(root)["bin/run"]], [[{ pointer: "bin/run", rule: "recovery.oldFileMissing" }], "755 new run"]);
  renameSync(join(directory, "aside"), join(directory, "1.old"));
  assert.deepEqual([await recover(root), filesOf(root)], ["undone", old]);
  assert.deepEqual([stagedIn(root), stateOf(outside)], [["staging/notes.txt", "staging/op_1", "staging/op_1/file"], before]);

  const place = join(staging, createId("operation"));
  for (const [make, code] of [[() => symlinkSync(outside, place), "RECOVERY_REQUIRED"], [() => writeFileSync(place, "x"), "RECOVERY_REQUIRED"]]) {
    make();
    for (const attempt of [() => recover(root), () => change(root, WORK)]) await assertCodeAsync(attempt(), code);
    rmSync(place);
  }
  rmSync(staging, { recursive: true });
  symlinkSync(outside, staging);
  await assertCodeAsync(change(root, WORK), "PERMISSION_DENIED");
  rmSync(staging);
  writeFileSync(staging, "x");
  await assertCodeAsync(change(root, WORK), "RECOVERY_REQUIRED");
  assert.deepEqual([stateOf(outside), filesOf(root)], [before, old]);
});

test("ST-203: without hard links, or for a file that gets no second name, nothing is changed and the error says so", async (t) => {
  withoutFlushes(t);
  const root = await project(t);
  const before = filesOf(root, true);
  for (const code of ["ENOTSUP", "EPERM", "EXDEV"]) for (const isNoLink of [(to) => to.includes("journal.json"), (to) => to.endsWith("1.old"), (to) => to.endsWith("hero")]) {
    const restore = faults(t, { link: async (real, from, to) => { if (isNoLink(to)) throw systemError(code); return real(from, to); } });
    const { details } = await assertCodeAsync(change(root, WORK), "UNSUPPORTED_CAPABILITY").finally(restore);
    assert.deepEqual([details, filesOf(root, true), stagedIn(root)], [{ capability: "filesystem.hardLinks" }, before, []]);
  }
  // A new directory on another disk, too.
  const restore = faults(t, { rename: async (real, from, to) => { if (from.endsWith(".dir")) throw systemError("EXDEV"); return real(from, to); } });
  await assertCodeAsync(change(root, WORK), "UNSUPPORTED_CAPABILITY").finally(restore);
  assert.deepEqual([filesOf(root, true), stagedIn(root)], [before, []]);
});

test("M03: random lists on random projects, stopped anywhere, sometimes with somebody else in between, against a model of names and texts", async (t) => {
  withoutFlushes(t);
  const random = seededRandom();
  const chance = (percent) => random.below(100) < percent;
  const names = ["a", "b", "c/a", "c/b", "c/d/a", "c/d/b", "e/f/g/a", "e/b", "骨/x"];
  const texts = ["", "1", "22", "333"];
  const seen = {};
  for (let round = 0; round < 50; round += 1) {
    const files = Object.fromEntries(names.filter(() => chance(55)).map((name) => [name, [random.pick(texts), random.pick([0o644, 0o755, 0o600])]]));
    const root = await project(t, files);
    const before = filesOf(root, true);
    const list = names.filter(() => chance(60)).sort(() => random.next() - 0.5).map((name) => {
      const next = chance(30) ? null : random.pick(texts);
      return [name, name in files ? files[name][0] : null, next, next !== null && chance(30)];
    });
    const wanted = { ...Object.fromEntries(Object.entries(files).map(([name, [text]]) => [name, text])), ...Object.fromEntries(list.map(([name, , next]) => [name, next])) };
    const message = `seed ${SEED}, round ${round}: ${JSON.stringify({ files, list })}`;
    const read = () => Object.fromEntries(names.filter((name) => existsSync(join(root, name))).map((name) => [name, readFileSync(join(root, name), "utf8")]));
    const isNew = () => assert.deepEqual(read(), Object.fromEntries(names.filter((name) => (wanted[name] ?? null) !== null).map((name) => [name, wanted[name]])), message);

    // Most of the time after the journal.
    if (!await dieAt(root, chance(10) ? Infinity : (chance(80) ? list.length * 4 + 8 : 0) + random.below(list.length * 2 + 8), () => change(root, { list }))) {
      isNew();
      seen.whole = (seen.whole ?? 0) + 1;
      continue;
    }
    const isDone = stagedIn(root).some((name) => name.endsWith("done.json"));
    const touched = names.filter((name) => (existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : null) !== (files[name]?.[0] ?? null));
    const theirs = chance(40) && !isDone ? random.pick(chance(70) && touched.length > 0 ? touched : names) : null;
    if (theirs) {
      if (existsSync(join(root, theirs)) && !lstatSync(join(root, theirs)).isFile()) continue;
      try { mkdirSync(dirname(join(root, theirs)), { recursive: true }); } catch { continue; }
      writeFileSync(join(root, theirs), "theirs");
    }
    while (chance(40)) await dieAt(root, random.below(8), () => recover(root).catch((error) => { if (error.code !== "RECOVERY_REQUIRED") throw error; }));
    const outcome = await recover(root).catch((error) => { assert.equal(error.code, "RECOVERY_REQUIRED", `${message}: ${error.stack}`); return error; });
    seen[outcome.code ?? outcome] = (seen[outcome.code ?? outcome] ?? 0) + 1;
    if (theirs) {
      assert.equal(readFileSync(join(root, theirs), "utf8"), "theirs", message);
      if (outcome instanceof Error) assert.deepEqual(outcome.details.issues.map(({ pointer }) => pointer), [theirs], message);
      const others = Object.fromEntries(Object.entries(read()).filter(([name]) => name !== theirs));
      assert.deepEqual(others, Object.fromEntries(Object.entries(files).filter(([name]) => name !== theirs).map(([name, [text]]) => [name, text])), message);
    } else if (isDone) isNew();
    else assert.deepEqual(filesOf(root, true), before, message);
  }
  assert.ok(seen.whole > 0 && seen.undone > 10 && seen.RECOVERY_REQUIRED > 0, JSON.stringify(seen));
});
