// ST-102: publishing into the disk store, from the draft to what another process reads after a crash.
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import test from "node:test";
import { canonicalBytes } from "../src/index.ts";
import { openDiskStore, publishDraft, readReleaseLog, validateDraft } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { race, startWorker, temporaryDirectory } from "./support/databases.mjs";
import { onDiskSteps, withoutFlushes } from "./support/disk-steps.mjs";
import { DAMAGES, STORE_WORKER, assertIntact, heldIn, objectPath, readAll, refOf, storePath } from "./support/disk-stores.mjs";
import { KEY, KINDS, SOURCE, approvedStudio, draftDirectory, stateOf } from "./support/drafts.mjs";
import { systemError } from "./support/fs-faults.mjs";

const { sourceId } = SOURCE;

async function setting(t) {
  const studioRoot = await approvedStudio(t);
  const draft = draftDirectory(t);
  const { tree, manifest } = (await validateDraft(draft)).draft;
  const text = (document) => Buffer.from(canonicalBytes(document)).toString();
  /** Every object of the release with its content, worked out without the store. */
  const objects = [...Object.values(KINDS.skill.files).map((file) => [refOf(file), file]), [refOf(text(tree), "tree"), text(tree)], [refOf(text(manifest), "manifest"), text(manifest)]];
  // A new store each time, as a new process would have.
  const publish = () => publishDraft({ draft, studioRoot, sourceId, store: openDiskStore(studioRoot) });
  return { studioRoot, draft, objects, publish };
}
const records = async (studioRoot) => (await readReleaseLog(studioRoot, KEY)).entries.map((entry) => entry.record);

/** A new process finds one record below each root, this one, and all of its content. */
async function assertPublished(t, releases) {
  const options = { key: KEY, releases: releases.map(({ studioRoot, objects }) => ({ root: studioRoot, refs: objects.map(([ref]) => ref) })) };
  const found = await startWorker(t, "inspect", options, STORE_WORKER).next();
  releases.forEach(({ objects, record, message }, index) => {
    assert.deepEqual(found[index], { records: [record], contents: objects.map(([, text]) => ({ text })) }, message);
    assert.equal(record.revisionDigest, objects.at(-1)[0].digest);
  });
}

async function stepsOf({ studioRoot, publish }, before = () => {}) {
  const steps = [];
  const restore = onDiskSteps(studioRoot, (name) => { steps.push(name); before(name, steps.length - 1); });
  try {
    await publish();
  } finally {
    restore();
  }
  return steps;
}
/** Where each different step happens for the first time. */
const firstOfEach = (steps) => [...new Set(steps)].map((step) => [steps.indexOf(step), step]);

test("R01: a release published to the disk is read by another process, and publishing again changes nothing", async (t) => {
  const found = await setting(t);
  const { status, record } = await found.publish();
  assert.equal(status, "published");
  await assertPublished(t, [{ ...found, record }]);
  for (const [ref, text] of found.objects) assertIntact(found.studioRoot, ref, text);
  const before = stateOf(found.studioRoot);
  assert.deepEqual([(await found.publish()).status, (await found.publish()).record], ["identical", record]);
  assert.deepEqual(stateOf(found.studioRoot), before);
});

test("R02: publishing the same draft again heals whatever happened to its content", async (t) => {
  withoutFlushes(t);
  const found = await setting(t);
  const { studioRoot, objects, publish } = found;
  const { record } = await publish();
  for (const [name, { damage, kept }] of Object.entries(DAMAGES)) {
    const outside = objects.map(() => temporaryDirectory(t));
    objects.forEach(([ref], index) => damage(objectPath(studioRoot, ref), outside[index]));
    const again = await publish();
    assert.deepEqual([again.status, again.record], ["identical", record], name);
    for (const [ref, text] of objects) assertIntact(studioRoot, ref, text, name);
    assert.equal(heldIn(studioRoot, "quarantine").length, kept ? objects.length : 0, name);
    rmSync(storePath(studioRoot, "quarantine"), { recursive: true, force: true });
  }
  rmSync(storePath(studioRoot), { recursive: true });
  assert.equal((await publish()).status, "identical");
  await assertPublished(t, [{ ...found, record }]);
});

test("O02: no record is written before all of its content is on the disk", async (t) => {
  withoutFlushes(t);
  const found = await setting(t);
  const steps = await stepsOf(found);
  const isRecord = (step) => step.includes(".json");
  const flushes = steps.slice(0, steps.findIndex(isRecord));
  for (const [space, count] of [["blobs", 2], ["trees", 1], ["manifests", 1]]) {
    const links = flushes.flatMap((step, index) => (step === `link incoming/<file> ${space}/sha256/<object>` ? [index] : []));
    assert.equal(links.length, count, space);
    for (const index of links) assert.equal(flushes[index + 1], `sync ${space}/sha256/<fan-out>`);
  }
  // Content another process stored may not have been flushed by it, so this one does it before its record.
  const second = await setting(t);
  await second.publish();
  rmSync(storePath(second.studioRoot, "../catalog"), { recursive: true });
  const again = await stepsOf(second);
  const before = again.slice(0, again.findIndex(isRecord));
  assert.equal(before.filter((step) => /^sync (blobs|trees|manifests)\/sha256\/<fan-out>$/.test(step)).length, 4);
  assert.ok(!before.some((step) => step.startsWith("link")));
});

test("O02: a full disk while content is stored is storageFull, without a record", async (t) => {
  withoutFlushes(t);
  const isStoring = (step) => !/catalog|releases|<library>|<resource>|\.json|^rm /.test(step);
  const steps = firstOfEach(await stepsOf(await setting(t))).filter(([, step]) => isStoring(step));
  assert.ok(steps.length > 20);
  for (const [index, step] of steps) {
    const found = await setting(t);
    const error = await assertCodeAsync(stepsOf(found, (_, at) => { if (at === index) throw systemError("ENOSPC"); }), "SOURCE_UNAVAILABLE");
    assert.deepEqual(error.details, { reason: "storageFull" }, step);
    assert.deepEqual(await records(found.studioRoot), [], step);
    assert.deepEqual(heldIn(found.studioRoot, "incoming"), [], step);
  }
  const found = await setting(t);
  await assertCodeAsync(stepsOf(found, (step) => { if (step.startsWith("write ")) throw systemError("ENOSPC"); }), "SOURCE_UNAVAILABLE");
  assert.equal((await found.publish()).status, "published", "and it works once there is room");
});

test("R02: a publish killed at any step ends, after a restart, with one record and all of its content", async (t) => {
  withoutFlushes(t);
  const kill = async ([index, step]) => {
    const found = await setting(t);
    const options = { studioRoot: found.studioRoot, draft: found.draft, sourceId };
    const worker = startWorker(t, "publish", { ...options, stopAt: index }, STORE_WORKER);
    await worker.next();
    worker.go();
    assert.deepEqual(await worker.next(), { step });
    assert.equal((await worker.kill()).signal, "SIGKILL");
    // A record that is there already must have its content now, before anything is repaired.
    const [early] = await records(found.studioRoot);
    if (early) for (const [ref, text] of found.objects) assert.equal(await readAll(openDiskStore(found.studioRoot), ref), text, step);
    const { status, record } = await found.publish();
    assert.equal(status, early ? "identical" : "published", step);
    if (early) assert.deepEqual(record, early);
    return { ...found, record, message: step };
  };
  // Killed before a flush or before the step after it, a process leaves the same files.
  const steps = firstOfEach(await stepsOf(await setting(t))).filter(([, step]) => !step.startsWith("sync"));
  for (const part of ["create incoming", "blobs", "trees", "manifests", "json"]) assert.ok(steps.some(([, step]) => step.includes(part)), part);
  // A few processes at a time: this machine may be busy.
  const releases = [];
  for (let start = 0; start < steps.length; start += 4) releases.push(...await Promise.all(steps.slice(start, start + 4).map(kill)));
  await assertPublished(t, releases);
});

test("R01: processes publishing the same draft over a damaged store agree on one record and heal it", async (t) => {
  const found = await setting(t);
  const { studioRoot, draft, objects, publish } = found;
  await publish();
  rmSync(storePath(studioRoot, "../catalog"), { recursive: true });
  const kinds = ["wrong bytes", "cut short", "a directory", "a link to nothing"];
  objects.forEach(([ref], index) => DAMAGES[kinds[index]].damage(objectPath(studioRoot, ref)));
  const results = (await race(t, 4, "publish", () => ({ studioRoot, draft, sourceId }), STORE_WORKER)).flat();
  assert.deepEqual(results.map((result) => result.status).sort(), ["identical", "identical", "identical", "published"], JSON.stringify(results));
  await assertPublished(t, [{ ...found, record: results[0].record }]);
  for (const [ref, text] of objects) assertIntact(studioRoot, ref, text);
});

test("R04: a draft that is refused stores nothing", async (t) => {
  const { studioRoot, draft } = await setting(t);
  const before = stateOf(studioRoot);
  mkdirSync(`${draft}/.env`);
  await assertCodeAsync(publishDraft({ draft, studioRoot, sourceId, store: openDiskStore(studioRoot) }), "INVALID_SCHEMA");
  assert.deepEqual(stateOf(studioRoot), before);
});
