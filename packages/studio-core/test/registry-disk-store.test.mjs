// ST-102: the content store on disk. An object appears whole and verified or not at all, and damage is never passed on in silence.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { openDiskStore } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { race, startWorker, temporaryDirectory } from "./support/databases.mjs";
import { onDiskSteps, withoutFlushes } from "./support/disk-steps.mjs";
import { DAMAGES, STORE_WORKER, assertIntact, heldIn, objectPath, once, readAll, refOf, storePath } from "./support/disk-stores.mjs";
import { stateOf } from "./support/drafts.mjs";
import { faults, systemError } from "./support/fs-faults.mjs";
import { contentStoreContract } from "./support/content-store-contract.mjs";

const TEXT = "content 内容";
const REF = refOf(TEXT);
const isRoot = process.getuid?.() === 0;

function setting(t) {
  const studioRoot = temporaryDirectory(t);
  const store = openDiskStore(studioRoot);
  return { studioRoot, store, put: (text = TEXT, kind = "blob") => store.put(refOf(text, kind), once(text)) };
}

contentStoreContract("on disk", (t) => {
  const { studioRoot, store } = setting(t);
  return { store, damage: (ref) => DAMAGES["wrong bytes"].damage(objectPath(studioRoot, ref)) };
});

test("ST-102: objects lie where the layout says, read-only, whatever the umask", async (t) => {
  const { studioRoot, put } = setting(t);
  const umask = process.umask(0o077);
  try {
    for (const kind of ["blob", "tree", "manifest"]) await put(TEXT, kind);
  } finally {
    process.umask(umask);
  }
  const hex = REF.digest.slice(7);
  for (const [kind, space] of [["blob", "blobs"], ["tree", "trees"], ["manifest", "manifests"]]) {
    assert.equal(objectPath(studioRoot, { ...REF, kind }), join(studioRoot, `.studio/store/${space}/sha256/${hex.slice(0, 2)}/${hex}`));
    assertIntact(studioRoot, { ...REF, kind }, TEXT);
  }
  assert.deepEqual(readdirSync(storePath(studioRoot)).sort(), ["blobs", "incoming", "manifests", "trees"]);
  assert.deepEqual(heldIn(studioRoot, "incoming"), []);
});

test("ST-102: opening, asking and reading create nothing", async (t) => {
  const { studioRoot, store, put } = setting(t);
  assert.equal(await store.has(REF), false);
  await assertCodeAsync(readAll(store, REF), "SOURCE_UNAVAILABLE");
  assert.deepEqual(readdirSync(studioRoot), []);
  await put();
  const before = stateOf(studioRoot);
  assert.equal(await store.has(REF), true);
  assert.equal(await readAll(store, REF), TEXT);
  await assertCodeAsync(readAll(store, refOf("other")), "SOURCE_UNAVAILABLE");
  assert.deepEqual(stateOf(studioRoot), before);
});

test("ST-102: a root that is missing, a file or read-only is an error that says so", async (t) => {
  const { studioRoot } = setting(t);
  writeFileSync(join(studioRoot, "file"), "x");
  for (const root of [join(studioRoot, "none"), join(studioRoot, "file")]) {
    const store = openDiskStore(root);
    for (const attempt of [() => store.has(REF), () => store.put(REF, once(TEXT)), () => readAll(store, REF)]) await assertCodeAsync(attempt(), "NOT_FOUND_OR_DENIED");
  }
  assert.deepEqual(readdirSync(studioRoot), ["file"]);
  if (isRoot) return;
  mkdirSync(join(studioRoot, "locked"), { mode: 0o555 });
  const store = openDiskStore(join(studioRoot, "locked"));
  assert.equal(await store.has(REF), false);
  const error = await assertCodeAsync(store.put(REF, once(TEXT)), "SOURCE_UNAVAILABLE");
  assert.deepEqual([error.details.reason, error.message], ["unreachable", "The Studio directory cannot be written to."]);
});

test("ST-102: a reference is checked before it becomes a path", async (t) => {
  const { studioRoot, store, put } = setting(t);
  await put();
  const { digest } = REF;
  const wrong = {
    "/kind": ["blobs", "../blob", "constructor", "__proto__", "", null, undefined, ["blob"]],
    "/digest": [digest.toUpperCase(), digest.replace(/[a-f]/, (digit) => digit.toUpperCase()), digest.slice(7), `${digest}\n`, `${digest}/..`, digest.slice(0, -1), `sha256:${"../".repeat(21)}a`, `sha1:${digest.slice(7)}`, "", null, undefined, [digest]],
    "/sizeBytes": [-1, 1.5, NaN, Infinity, 2 ** 53, "12", null, undefined],
  };
  const before = stateOf(studioRoot);
  for (const [pointer, values] of Object.entries(wrong)) {
    for (const value of values) {
      const ref = { ...REF, [pointer.slice(1)]: value };
      for (const attempt of [() => store.has(ref), () => store.put(ref, once(TEXT)), () => readAll(store, ref)]) {
        const error = await assertCodeAsync(attempt(), "INVALID_SCHEMA");
        assert.deepEqual(error.details.issues.map((issue) => issue.pointer), [pointer], String(value));
      }
    }
  }
  for (const ref of [null, undefined, "blob", {}]) await assertCodeAsync(store.has(ref), "INVALID_SCHEMA");
  assert.deepEqual(stateOf(studioRoot), before);
});

test("P03: a link at any level above the objects is refused, and nothing is written through it", async (t) => {
  withoutFlushes(t);
  const fanOut = dirname(objectPath("", REF));
  const parts = fanOut.split("/");
  const levels = [...parts.map((_, index) => parts.slice(0, index + 1).join("/")), ".studio/store/incoming", ".studio/store/quarantine"];
  assert.equal(levels.length, 7);
  for (const level of levels) {
    const { studioRoot, store, put } = setting(t);
    await put();
    DAMAGES["wrong bytes"].damage(objectPath(studioRoot, REF));
    // The real directory is moved, so that following the link would work.
    const outside = join(temporaryDirectory(t), "moved");
    if (existsSync(join(studioRoot, level))) renameSync(join(studioRoot, level), outside);
    else mkdirSync(outside);
    symlinkSync(outside, join(studioRoot, level));
    const before = stateOf(outside);
    await assertCodeAsync(put(), "PERMISSION_DENIED");
    if (fanOut.startsWith(level)) for (const attempt of [() => store.has(REF), () => readAll(store, REF)]) await assertCodeAsync(attempt(), "PERMISSION_DENIED");
    assert.deepEqual(stateOf(outside), before, level);
  }
});

test("ST-102: a file where a directory belongs is an error, not an empty store", async (t) => {
  for (const level of [".studio/store/blobs/sha256", dirname(objectPath("", REF))]) {
    const { studioRoot, store, put } = setting(t);
    mkdirSync(dirname(join(studioRoot, level)), { recursive: true });
    writeFileSync(join(studioRoot, level), "x");
    for (const attempt of [() => put(), () => store.has(REF), () => readAll(store, REF)]) await assert.rejects(attempt(), (error) => ["INTEGRITY_FAILED", "INVALID_SCHEMA"].includes(error.code));
    assert.equal(readFileSync(join(studioRoot, level), "utf8"), "x");
  }
});

test("R02: every kind of damage is noticed, healed by putting again, and kept as evidence", async (t) => {
  withoutFlushes(t);
  const pipe = { "a pipe": { damage: (path) => { rmSync(path); execFileSync("mkfifo", [path]); }, kept: (path) => assert.ok(lstatSync(path).isFIFO()) } };
  for (const [name, { damage, kept, isReadable, isMissing }] of Object.entries({ ...DAMAGES, ...pipe })) {
    const { studioRoot, store, put } = setting(t);
    await put();
    await put("neighbour");
    const outside = temporaryDirectory(t);
    damage(objectPath(studioRoot, REF), outside);
    const isSilent = name === "wrong bytes";
    assert.equal(await store.has(REF), isSilent, `${name}: only a read can find bytes that changed in place`);
    if (isReadable) assert.equal(await readAll(store, REF), TEXT);
    else await assertCodeAsync(readAll(store, REF), isMissing ? "SOURCE_UNAVAILABLE" : "INTEGRITY_FAILED");

    // A source that is not the content heals nothing and disturbs nothing.
    await assertCodeAsync(store.put(REF, once("x".repeat(REF.sizeBytes))), "INTEGRITY_FAILED");
    assert.deepEqual(heldIn(studioRoot, "quarantine"), [], name);

    await put();
    assertIntact(studioRoot, REF, TEXT, name);
    assert.equal(await store.has(REF), true, name);
    assert.equal(await readAll(store, REF), TEXT, name);
    const aside = heldIn(studioRoot, "quarantine");
    assert.equal(aside.length, kept ? 1 : 0, name);
    if (kept) kept(storePath(studioRoot, `quarantine/${aside[0]}`));
    if (name === "a link to the right bytes") assert.equal(readFileSync(join(outside, "elsewhere"), "utf8"), TEXT, "the link's target is untouched");
    assert.deepEqual(heldIn(studioRoot, "incoming"), []);
    assertIntact(studioRoot, refOf("neighbour"), "neighbour");
  }
});

test("ST-102: a pipe with the size and mode of an empty object is not that object", async (t) => {
  const { studioRoot, store, put } = setting(t);
  await put("");
  const path = objectPath(studioRoot, refOf(""));
  rmSync(path);
  execFileSync("mkfifo", ["-m", "444", path]);
  assert.deepEqual([lstatSync(path).size, lstatSync(path).mode & 0o7777], [0, 0o444]);
  assert.equal(await store.has(refOf("")), false);
  await assertCodeAsync(readAll(store, refOf("")), "INTEGRITY_FAILED");
  await put("");
  assertIntact(studioRoot, refOf(""), "");
});

test("ST-102: a second name outside the store cannot change an object once it was put again", async (t) => {
  const { studioRoot, put } = setting(t);
  await put();
  const second = join(temporaryDirectory(t), "second");
  linkSync(objectPath(studioRoot, REF), second);
  await put();
  chmodSync(second, 0o644);
  writeFileSync(second, "changed from outside");
  assertIntact(studioRoot, REF, TEXT);
});

test("ST-102: a sound object is left as it is, and other processes' files stay", async (t) => {
  const { studioRoot, store, put } = setting(t);
  await put();
  const { ino, mtimeNs } = lstatSync(objectPath(studioRoot, REF), { bigint: true });
  const hex = REF.digest.slice(7);
  // Of a put that may still be running, for this object and another; complete, and still no object.
  const names = [`blob-${hex}.0`, `blob-${refOf("other").digest.slice(7)}.0`];
  writeFileSync(storePath(studioRoot, `incoming/${names[0]}`), TEXT);
  writeFileSync(storePath(studioRoot, `incoming/${names[1]}`), "other");
  await put();
  const after = lstatSync(objectPath(studioRoot, REF), { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs, after.nlink], [ino, mtimeNs, BigInt(1)]);
  assert.deepEqual(heldIn(studioRoot, "incoming").sort(), names.sort());
  assert.deepEqual(heldIn(studioRoot, "quarantine"), []);
  assert.equal(await store.has(refOf("other")), false);
  await assertCodeAsync(readAll(store, refOf("other")), "SOURCE_UNAVAILABLE");
});

test("ST-102: a reader never holds the whole of a wrong object", async (t) => {
  const { studioRoot, store } = setting(t);
  for (const size of [10, 2 ** 18, 2 ** 18 + 1, 2 ** 20]) {
    const text = "a".repeat(size);
    const ref = refOf(text);
    await store.put(ref, once(text));
    DAMAGES["wrong bytes"].damage(objectPath(studioRoot, ref));
    let seen = 0;
    await assertCodeAsync((async () => { for await (const chunk of store.read(ref)) seen += chunk.length; })(), "INTEGRITY_FAILED");
    assert.ok(seen < size, `${seen} of ${size}`);
    if (size === 10) assert.equal(seen, 0);
  }
});

test("ST-102: a source without end is stopped, and told so", async (t) => {
  const { studioRoot, store } = setting(t);
  let given = 0;
  let isClosed = false;
  // It does end, so that a store without the check fails this test instead of filling the disk.
  const endless = async function* () { try { while (given < 1000) { given += 1; yield Buffer.alloc(100); } } finally { isClosed = true; } };
  await assertCodeAsync(store.put(REF, endless()), "INTEGRITY_FAILED");
  assert.equal(given, 1);
  assert.ok(isClosed);
  assert.deepEqual(heldIn(studioRoot, "incoming"), []);
});

/** Runs `work` and returns the names of its disk steps; `fail` may throw at one of them. */
async function stepsOf(studioRoot, work, fail = () => {}) {
  const steps = [];
  const restore = onDiskSteps(studioRoot, (name) => { steps.push(name); fail(steps.length - 1); });
  try {
    await work();
  } finally {
    restore();
  }
  return steps;
}

const WRITE = ["create incoming/<file>", "write incoming/<file>", "write the rest incoming/<file>", "chmod incoming/<file>", "sync incoming/<file>"];
const LINK = "link incoming/<file> blobs/sha256/<object>";
const FLUSH = "sync blobs/sha256/<fan-out>";
const CLEAN = "rm incoming/<file>";
const damaged = (studioRoot, name = "wrong bytes") => DAMAGES[name].damage(objectPath(studioRoot, REF));

test("O02: bytes are flushed before they get their name, and so is every directory with a new name in it", async (t) => {
  const { studioRoot, store, put } = setting(t);
  assert.deepEqual(await stepsOf(studioRoot, put), [
    "mkdir .studio", "sync <root>", "mkdir .studio/store", "sync .studio", "mkdir incoming", "sync .studio/store", ...WRITE,
    "mkdir blobs", "sync .studio/store", "mkdir blobs/sha256", "sync blobs", "mkdir blobs/sha256/<fan-out>", "sync blobs/sha256", LINK, FLUSH, CLEAN,
  ]);
  // Put again: whoever stored it may have been stopped before the flush.
  assert.deepEqual(await stepsOf(studioRoot, put), [...WRITE, LINK, "sync blobs/sha256/<object>", FLUSH, CLEAN]);
  // `has` stands in for a put, also in a process that knows nothing of the earlier ones.
  const others = ["sync <root>", "sync .studio", "sync .studio/store", "sync blobs", "sync blobs/sha256"];
  assert.deepEqual(await stepsOf(studioRoot, () => openDiskStore(studioRoot).has(REF)), [...others, FLUSH]);
  assert.deepEqual(await stepsOf(studioRoot, () => readAll(store, REF)), []);

  damaged(studioRoot);
  assert.deepEqual(await stepsOf(studioRoot, put), [
    ...WRITE, LINK, "mkdir quarantine", "sync .studio/store", "link blobs/sha256/<object> quarantine/<file>", "sync quarantine", "rename incoming/<file> blobs/sha256/<object>", FLUSH, CLEAN,
  ]);
  damaged(studioRoot, "a directory");
  assert.deepEqual(await stepsOf(studioRoot, put), [
    ...WRITE, LINK, "mkdir quarantine/<file>", "rename blobs/sha256/<object> quarantine/<file>", "sync quarantine", LINK, FLUSH, CLEAN,
  ]);
});

/** What a reader may get when `put` stopped halfway. Damage that is no directory is replaced in one step, so the place is never empty. */
const HALFWAY = { "a first put": ["SOURCE_UNAVAILABLE"], "a put over damage": ["INTEGRITY_FAILED"], "a put over a directory": ["INTEGRITY_FAILED", "SOURCE_UNAVAILABLE"] };
async function assertNothingWrong(studioRoot, name, message) {
  const store = openDiskStore(studioRoot);
  const outcome = await readAll(store, REF).catch((error) => error.code);
  assert.ok([TEXT, ...HALFWAY[name]].includes(outcome), `${message}: ${outcome}`);
  if (outcome === TEXT) assert.equal(await store.has(REF), true, message);
  if (outcome === "SOURCE_UNAVAILABLE") assert.equal(await store.has(REF), false, message);
  return outcome;
}
const SCENARIOS = { "a first put": () => {}, "a put over damage": (studioRoot) => damaged(studioRoot), "a put over a directory": (studioRoot) => damaged(studioRoot, "a directory") };
async function scenario(t, name) {
  const found = setting(t);
  if (name !== "a first put") await found.put();
  SCENARIOS[name](found.studioRoot);
  return found;
}

test("O02: whichever step the disk fails at, the error says so, nothing wrong is left and the next put works", async (t) => {
  withoutFlushes(t);
  const reasons = { ENOSPC: "storageFull", EDQUOT: "storageFull", EACCES: "unreachable", EIO: "unreachable" };
  for (const name of Object.keys(SCENARIOS)) {
    const first = await scenario(t, name);
    const steps = await stepsOf(first.studioRoot, first.put);
    for (const [index, step] of steps.entries()) {
      const code = Object.keys(reasons)[index % 4];
      const message = `${name}: ${code} at ${step}`;
      const { studioRoot, put } = await scenario(t, name);
      let error = null;
      await stepsOf(studioRoot, () => put().catch((reason) => { error = reason; }), (at) => { if (at === index) throw systemError(code); });
      if (step === CLEAN) assert.equal(error, null, message);
      else assert.deepEqual([error?.code, error?.details], ["SOURCE_UNAVAILABLE", { reason: reasons[code] }], message);
      assert.ok(!JSON.stringify(error).includes("private"));
      const outcome = await assertNothingWrong(studioRoot, name, message);
      // Only the last flush and the tidying come after the object is in place.
      assert.equal(outcome === TEXT, index >= steps.length - 2, message);
      if (step !== CLEAN) assert.deepEqual(heldIn(studioRoot, "incoming"), [], message);
      await put();
      assertIntact(studioRoot, REF, TEXT, message);
      assert.deepEqual(heldIn(studioRoot, "incoming"), [], message);
    }
  }
});

test("ST-102: a source's own error is passed on as it is, also when it looks like the disk's", async (t) => {
  const { studioRoot, store } = setting(t);
  const failure = systemError("ENOSPC");
  await assert.rejects(store.put(REF, (async function* () { yield Buffer.from("co"); throw failure; })()), (error) => error === failure);
  assert.deepEqual([heldIn(studioRoot, "incoming"), await store.has(REF)], [[], false]);
});

test("ST-102: an object that cannot be read is not called damaged", async (t) => {
  const { studioRoot, store, put } = setting(t);
  await put();
  for (const code of ["EIO", "EMFILE"]) {
    const restore = faults(t, { open: (real, path, ...rest) => { if (path === objectPath(studioRoot, REF)) throw systemError(code); return real(path, ...rest); } });
    for (const attempt of [() => readAll(store, REF), put]) assert.equal((await assertCodeAsync(attempt(), "SOURCE_UNAVAILABLE")).details.reason, "unreachable");
    restore();
  }
  assertIntact(studioRoot, REF, TEXT);
  assert.deepEqual(heldIn(studioRoot, "quarantine"), []);
});

test("R02: a put killed at any step leaves nothing or a complete object, and the next one finishes", async (t) => {
  withoutFlushes(t);
  const kill = async (name, index, step) => {
    const { studioRoot, store, put } = await scenario(t, name);
    const message = `${name}: killed before ${step}`;
    const worker = startWorker(t, "put", { studioRoot, contents: [[REF, TEXT]], stopAt: index }, STORE_WORKER);
    await worker.next();
    worker.go();
    assert.deepEqual(await worker.next(), { step }, message);
    assert.equal((await worker.kill()).signal, "SIGKILL");
    const left = heldIn(studioRoot, "incoming");
    const outcome = await assertNothingWrong(studioRoot, name, message);
    if (outcome === TEXT) assert.ok(step === FLUSH || step === CLEAN, message);
    await put();
    assertIntact(studioRoot, REF, TEXT, message);
    assert.equal(await readAll(store, REF), TEXT, message);
    // What is not certain to be unused stays; what already is the object does not.
    assert.deepEqual(heldIn(studioRoot, "incoming"), outcome === TEXT ? [] : left, message);
  };
  const jobs = [];
  for (const name of Object.keys(SCENARIOS)) {
    const { studioRoot } = await scenario(t, name);
    // A new store, as the process to be killed has.
    const steps = await stepsOf(studioRoot, () => openDiskStore(studioRoot).put(REF, once(TEXT)));
    // Up to the link nothing depends on what is in the object's place.
    const start = name === "a first put" ? 0 : steps.indexOf(LINK);
    for (const [index, step] of steps.entries()) if (index >= start) jobs.push(() => kill(name, index, step));
  }
  // A few processes at a time: this machine may be busy.
  for (let start = 0; start < jobs.length; start += 4) await Promise.all(jobs.slice(start, start + 4).map((job) => job()));
});

test("R01: processes putting the same and different objects at once all succeed", async (t) => {
  const { studioRoot } = setting(t);
  const shared = Array.from({ length: 5 }, (_, index) => `shared ${index} ${"x".repeat(5000)}`);
  const contentsOf = (index) => [...shared, `own ${index}`].map((text) => [refOf(text), text]);
  const results = await race(t, 4, "put", (index) => ({ studioRoot, contents: contentsOf(index) }), STORE_WORKER);
  assert.deepEqual(new Set(results.flat()), new Set(["ok"]));
  for (const index of [0, 1, 2, 3]) for (const [ref, text] of contentsOf(index)) assertIntact(studioRoot, ref, text);
  assert.deepEqual([heldIn(studioRoot, "incoming"), heldIn(studioRoot, "quarantine")], [[], []]);
});

test("R02: processes healing the same objects at once agree, and what they repaired stays", async (t) => {
  withoutFlushes(t);
  const { studioRoot, store } = setting(t);
  const names = Object.keys(DAMAGES);
  const contents = names.map((name) => [refOf(name), name]);
  for (const [ref, text] of contents) await store.put(ref, once(text));
  const outside = names.map(() => temporaryDirectory(t));
  names.forEach((name, index) => DAMAGES[name].damage(objectPath(studioRoot, contents[index][0]), outside[index]));
  const results = await race(t, 4, "put", () => ({ studioRoot, contents, rounds: 2 }), STORE_WORKER);
  assert.deepEqual(new Set(results.flat()), new Set(["ok"]));
  for (const [ref, text] of contents) assertIntact(studioRoot, ref, text, text);
  assert.deepEqual(heldIn(studioRoot, "incoming"), []);
  const kept = heldIn(studioRoot, "quarantine");
  for (const [index, name] of names.entries()) {
    const files = kept.filter((file) => file.startsWith(`blob-${contents[index][0].digest.slice(7)}.`));
    assert.equal(files.length > 0, Boolean(DAMAGES[name].kept), name);
    for (const file of files) DAMAGES[name].kept?.(storePath(studioRoot, `quarantine/${file}`));
  }
});

test("R02: a healer that comes late takes nothing away from the one before it", async (t) => {
  withoutFlushes(t);
  // The first healer stands still at each of its steps while a second one does all of the work.
  for (const name of ["wrong bytes", "a directory", "a link to nothing"]) {
    const start = async () => {
      const found = setting(t);
      await found.put();
      damaged(found.studioRoot, name);
      return found;
    };
    const first = await start();
    const count = (await stepsOf(first.studioRoot, first.put)).length;
    for (let index = 0; index < count; index += 1) {
      const { studioRoot, store, put } = await start();
      let steps = 0;
      let isHealed = false;
      const restore = onDiskSteps(studioRoot, async (step) => {
        if (isHealed) assert.equal(readFileSync(objectPath(studioRoot, REF), "utf8"), TEXT, `${name}: gone before ${step}`);
        if (steps++ !== index) return;
        // The second healer's own steps come through here too, so they must not count.
        steps = Infinity;
        await store.put(REF, once(TEXT));
        isHealed = true;
      });
      try {
        await put();
      } finally {
        restore();
      }
      assert.ok(isHealed);
      assertIntact(studioRoot, REF, TEXT, `${name}, step ${index}`);
      assert.deepEqual(heldIn(studioRoot, "incoming"), []);
      for (const file of heldIn(studioRoot, "quarantine")) DAMAGES[name].kept(storePath(studioRoot, `quarantine/${file}`));
    }
  }
});

test("ST-102: memory does not grow with the size of an object", async (t) => {
  const sizeBytes = 160 * 2 ** 20;
  const worker = startWorker(t, "large", { studioRoot: temporaryDirectory(t), sizeBytes }, STORE_WORKER);
  const { length, before, after } = await worker.next();
  assert.equal(length, sizeBytes);
  assert.ok(after - before < sizeBytes / 2, `${Math.round((after - before) / 2 ** 20)} MiB more`);
});
