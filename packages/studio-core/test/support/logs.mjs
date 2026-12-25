// What every numbered log must survive: the approved sources, the lifecycle events, and any later one.
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StudioError, blobDigest, canonicalBytes } from "../../src/index.ts";
import { startWorker, temporaryDirectory } from "./databases.mjs";
import { onDiskSteps } from "./disk-steps.mjs";
import { stateOf } from "./drafts.mjs";
import { systemError } from "./fs-faults.mjs";

export const REGISTRY_WORKER = fileURLToPath(new URL("./registry-worker.mjs", import.meta.url));
export const fileName = (sequence) => `${String(sequence).padStart(8, "0")}.json`;

/** An entry's text with other content and a digest that fits it: not damage, but nothing this code would write. */
export function rewritten(text, change) {
  const body = JSON.parse(text);
  delete body.entryDigest;
  change(body);
  return JSON.stringify({ ...body, entryDigest: blobDigest(canonicalBytes(body)) });
}

async function assertRefused(attempts, code, message) {
  for (const attempt of attempts) {
    const error = await attempt().then((value) => assert.fail(`${message}: ${JSON.stringify(value)}`), (reason) => reason);
    assert.ok(error instanceof StudioError, `${message}: ${error?.stack}`);
    assert.equal(error.code, code, `${message}: ${error.stack}`);
    if (code === "INTEGRITY_FAILED") assert.equal(error.details.reason, "corruptRecord", message);
    assert.doesNotMatch(JSON.stringify(error), /studio-storage|private/);
  }
}

/** Damages a log of at least two entries in every way, one after the other. Each time all `attempts` must fail and change nothing. */
export async function assertDamageIsFound(studioRoot, path, attempts) {
  const directory = join(studioRoot, path);
  const [first, second] = [1, 2].map((sequence) => join(directory, fileName(sequence)));
  const [one, two] = [first, second].map((file) => readFileSync(file, "utf8"));
  const texts = {
    empty: "", "cut short": one.slice(0, 200), "not JSON": "x", array: "[]", null: "null", "another entry": two, "too large": one + " ".repeat(70_000),
    "an unknown field": rewritten(one, (body) => { body.extra = 1; }), "another number": rewritten(one, (body) => { body.sequence = 3; }),
  };
  for (const [name, text] of Object.entries(texts)) {
    writeFileSync(first, text);
    const before = stateOf(studioRoot);
    await assertRefused(attempts, "INTEGRITY_FAILED", name);
    assert.deepEqual(stateOf(studioRoot), before, name);
  }
  writeFileSync(first, JSON.stringify({ schemaVersion: 2, anything: true }));
  await assertRefused(attempts, "UNSUPPORTED_VERSION", "a newer version");
  writeFileSync(first, one);

  // One changed bit, wherever it is: an error, or a change that means nothing, such as another kind of space.
  for (let index = 0; index < two.length; index += 7) {
    const bytes = Buffer.from(two);
    bytes[index] ^= 1 << (index % 7);
    writeFileSync(second, bytes);
    let isSame = false;
    try { isSame = JSON.stringify(JSON.parse(bytes)) === JSON.stringify(JSON.parse(two)); } catch { /* Not JSON any more. */ }
    if (!isSame) await assertRefused(attempts.slice(0, 1), JSON.parse(two).schemaVersion === 1 && /"schemaVersion": [2-9]/.test(bytes) ? "UNSUPPORTED_VERSION" : "INTEGRITY_FAILED", `bit at ${index}`);
  }
  writeFileSync(second, two);

  const aside = join(studioRoot, "aside");
  const others = {
    "missing in the middle": [() => renameSync(first, aside), () => renameSync(aside, first)],
    "a directory": [() => { renameSync(first, aside); mkdirSync(first); }, () => { rmSync(first, { recursive: true }); renameSync(aside, first); }],
    "a renamed copy": [() => writeFileSync(join(directory, "00000001 2.json"), one), () => rmSync(join(directory, "00000001 2.json"))],
    "a file for the directory": [() => { renameSync(directory, aside); writeFileSync(directory, "x"); }, () => { rmSync(directory); renameSync(aside, directory); }],
  };
  for (const [name, [damage, repair]] of Object.entries(others)) {
    damage();
    await assertRefused(attempts, "INTEGRITY_FAILED", name);
    repair();
  }
  if (process.getuid?.() !== 0) {
    for (const target of [first, directory]) {
      const { mode } = lstatSync(target);
      chmodSync(target, 0);
      await assertRefused(attempts, "SOURCE_UNAVAILABLE", "not readable");
      chmodSync(target, mode);
    }
  }
}

/** Puts a link in the place of every directory on the way to a log's first file, and of that file. What it leads to is the real thing. */
export async function assertLinksAreRefused(t, studioRoot, path, attempts) {
  const parts = `${path}/${fileName(1)}`.split("/");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const target = join(studioRoot, ...parts.slice(0, depth));
    const outside = join(temporaryDirectory(t), "moved");
    renameSync(target, outside);
    symlinkSync(outside, target);
    const holder = join(outside, "..");
    const before = stateOf(holder);
    await assertRefused(attempts, "PERMISSION_DENIED", `a link at ${parts[depth - 1]}`);
    assert.deepEqual(stateOf(holder), before, "nothing is written through it");
    rmSync(target);
    renameSync(outside, target);
  }
}

async function recordedSteps(studioRoot, work, before = () => {}) {
  const steps = [];
  const restore = onDiskSteps(studioRoot, (name) => { steps.push(name); before(steps.length - 1); });
  try {
    await work(studioRoot);
  } finally {
    restore();
  }
  return steps;
}

/**
 * One change against everything that can interrupt it. `prepare()` gives a new
 * root, `work(root)` makes the change here and `job`, or what it gives for the root, in a worker, `read(root)`
 * gives the state; it must be one of `old` and `next`, and `next` after a repeat. `codes`: how each step fails;
 * `only`: the steps to look at, when others do it for the rest.
 */
export async function assertSurvivesInterruption(t, { prepare, work, job, read, old, next, verify = () => {}, codes = ["ENOSPC", "EACCES", "EIO"], only = /^/ }) {
  const steps = await recordedSteps(await prepare(), work);
  const finish = async (studioRoot, message) => {
    assert.ok([old, next].includes(await read(studioRoot)), message);
    await work(studioRoot);
    assert.equal(await read(studioRoot), next, message);
    await verify(studioRoot, message);
  };
  const chosen = [...steps.entries()].filter(([, step]) => only.test(step));
  for (const [index, step] of chosen) {
    for (const code of codes) {
      const studioRoot = await prepare();
      const error = await recordedSteps(studioRoot, work, (at) => { if (at === index) throw systemError(code); }).then(() => null, (reason) => reason);
      const message = `${code} at ${step}: ${error?.stack}`;
      if (error) {
        assert.ok(error instanceof StudioError, message);
        assert.ok(["SOURCE_UNAVAILABLE", "UNKNOWN"].includes(error.code), message);
        assert.doesNotMatch(JSON.stringify(error), /private/);
        // Only an outcome that is really open may be called unknown, and nothing may be called failed that happened.
        assert.equal(await read(studioRoot), error.code === "UNKNOWN" ? next : old, message);
      } else assert.equal(await read(studioRoot), next, message);
      await finish(studioRoot, message);
    }
  }
  const kill = async ([index, step]) => {
    const studioRoot = await prepare();
    const worker = startWorker(t, "run", { studioRoot, stopAt: index, work: [typeof job === "function" ? job(studioRoot) : job] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.deepEqual(await worker.next(), { step });
    assert.equal((await worker.kill()).signal, "SIGKILL");
    await finish(studioRoot, `killed before ${step}`);
  };
  // Killed before a flush or before the step after it, a process leaves the same files.
  const stops = chosen.filter(([, step]) => !step.startsWith("sync"));
  assert.ok(stops.some(([, step]) => /^(link|rename) /.test(step)));
  // A few processes at a time: this machine may be busy.
  for (let start = 0; start < stops.length; start += 4) await Promise.all(stops.slice(start, start + 4).map(kill));
  return steps;
}
