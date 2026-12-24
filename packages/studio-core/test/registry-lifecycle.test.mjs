// ST-103: what becomes of a release. Its record never changes, every change is an event, and a revoked release never comes back.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../src/index.ts";
import { MAX_REASON_LENGTH, approveSource, changeLifecycle, previewPublish, publishDraft, readResource } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { race } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { KEY, LIBRARY, SOURCE, approvedStudio, draftDirectory, newKey, stateOf } from "./support/drafts.mjs";
import { faults, systemError } from "./support/fs-faults.mjs";
import { REGISTRY_WORKER, assertDamageIsFound, assertLinksAreRefused, assertSurvivesInterruption, fileName, rewritten } from "./support/logs.mjs";
import { memoryStore } from "./support/memory-store.mjs";

const { sourceId } = SOURCE;
const STATES = ["published", "deprecated", "yanked", "archived", "revoked"];
const EVENTS = `.studio/catalog/events/${KEY.libraryId}/${KEY.resourceId}`;
const RELEASES = `.studio/catalog/releases/${KEY.libraryId}/${KEY.resourceId}`;
const release = { ...KEY, version: "1.0.0" };
const versionOf = (t, version) => draftDirectory(t, { manifest: { version } });
const publish = (studioRoot, draft) => publishDraft({ studioRoot, draft, sourceId, store: memoryStore() });
const change = (studioRoot, state, more) => changeLifecycle({ studioRoot, sourceId, release, state, ...more });
const stateIn = async (studioRoot, index = 0) => (await readResource(studioRoot, KEY)).releases[index].lifecycle;
const names = (studioRoot, path) => readdirSync(join(studioRoot, path)).sort();

/** A Studio with one release, brought into these states one after the other. */
async function setting(t, ...states) {
  const studioRoot = await approvedStudio(t);
  const draft = draftDirectory(t);
  const { record } = await publish(studioRoot, draft);
  for (const state of states) await change(studioRoot, state);
  return { studioRoot, draft, record };
}

test("ST-103: every transition: all but revoked can be left again, and repeating one writes nothing", async (t) => {
  withoutFlushes(t);
  for (const from of STATES) {
    for (const to of STATES) {
      const { studioRoot, record } = await setting(t, ...(from === "published" ? [] : [from]));
      const before = stateOf(studioRoot);
      const message = `${from} to ${to}`;
      if (from === "revoked" && to !== "revoked") {
        assert.equal((await assertCodeAsync(change(studioRoot, to), "IDENTITY_CONFLICT")).details.reason, "immutableRelease", message);
        assert.deepEqual([stateOf(studioRoot), await stateIn(studioRoot)], [before, "revoked"], message);
        continue;
      }
      const { status, previous, state, record: same, event } = await change(studioRoot, to, { reason: "because" });
      assert.deepEqual([status, previous, state, same], [from === to ? "unchanged" : "changed", from, to, record], message);
      assert.equal(await stateIn(studioRoot), to, message);
      if (from === to) {
        assert.deepEqual(stateOf(studioRoot), before, message);
        assert.equal(event?.reason, undefined);
      } else {
        const { eventId, recordedAt, ...rest } = event;
        assert.match(`${eventId} ${recordedAt}`, /^evt_\S+ \d{4}-/);
        assert.deepEqual(rest, { sourceId, releaseId: record.releaseId, release: { ...release, revisionDigest: record.revisionDigest }, state: to, reason: "because" }, message);
      }
    }
  }
});

test("ST-103: the history is kept in order, per release, and the record is never touched", async (t) => {
  const { studioRoot, record } = await setting(t);
  await publish(studioRoot, versionOf(t, "1.1.0"));
  const before = stateOf(join(studioRoot, RELEASES));
  const other = createId("source");
  await approveSource({ studioRoot, sourceId: other, libraryId: LIBRARY, allow: ["lifecycle"] });
  await change(studioRoot, "deprecated", { reason: "一" });
  await change(studioRoot, "yanked", { release: { ...KEY, version: "1.1.0" }, sourceId: other });
  await change(studioRoot, "published", { release: { ...release, revisionDigest: record.revisionDigest }, sourceId: other });
  const { releases } = await readResource(studioRoot, KEY);
  assert.deepEqual(releases.map(({ entry, lifecycle, events }) => [entry.record.version, lifecycle, events.map(({ sequence, event }) => [sequence, event.state, event.sourceId, event.reason])]), [
    ["1.0.0", "published", [[1, "deprecated", sourceId, "一"], [3, "published", other, undefined]]],
    ["1.1.0", "yanked", [[2, "yanked", other, undefined]]],
  ]);
  assert.deepEqual(stateOf(join(studioRoot, RELEASES)), before);
});

test("ST-103: a change names a release that exists, exactly, and says why within a limit", async (t) => {
  const { studioRoot } = await setting(t);
  const before = stateOf(studioRoot);
  await assertCodeAsync(change(studioRoot, "yanked", { release: { ...KEY, version: "1.0.1" } }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(change(studioRoot, "yanked", { release: { ...newKey(), version: "1.0.0" } }), "NOT_FOUND_OR_DENIED");
  const digest = `sha256:${"0".repeat(64)}`;
  for (const state of STATES) assert.equal((await assertCodeAsync(change(studioRoot, state, { release: { ...release, revisionDigest: digest } }), "IDENTITY_CONFLICT")).details.reason, "releaseDigest");
  const wrong = [
    { state: "gone" }, { state: undefined }, { release: KEY }, { release: { ...release, version: "latest" } }, { release: { ...release, version: "^1.0.0" } }, { release: { ...release, extra: 1 } }, { release: undefined },
    { release: { ...release, libraryId: ".." } }, { sourceId: "src_1" }, { reason: "" }, { reason: 1 }, { reason: "x".repeat(MAX_REASON_LENGTH + 1) }, { reason: "👍".repeat(MAX_REASON_LENGTH + 1) },
    // One character to a reader, and larger than an entry may be: written once, it would close the log for good.
    { reason: `e${"\u0301".repeat(50_000)}` }, { reason: `e${"\u0301".repeat(MAX_REASON_LENGTH)}` }, { reason: "\ud800" },
  ];
  for (const options of wrong) await assertCodeAsync(change(studioRoot, "yanked", options), "INVALID_SCHEMA");
  assert.deepEqual(stateOf(studioRoot), before);
  for (const [state, reason] of [["yanked", "👍".repeat(MAX_REASON_LENGTH)], ["archived", "\u0001".repeat(MAX_REASON_LENGTH)]]) {
    await change(studioRoot, state, { reason });
    assert.equal((await readResource(studioRoot, KEY)).releases[0].events.at(-1).event.reason, reason);
  }
});

test("R01: publishing again brings nothing back, and says how the release stands", async (t) => {
  withoutFlushes(t);
  for (const state of STATES) {
    const { studioRoot, draft, record } = await setting(t, ...(state === "published" ? [] : [state]));
    const before = stateOf(studioRoot);
    const again = await publish(studioRoot, draft);
    assert.deepEqual([again.status, again.record, again.lifecycle], ["identical", record, state]);
    assert.deepEqual((await previewPublish({ studioRoot, draft, sourceId })).outcome, { status: "identical", record, lifecycle: state });
    assert.deepEqual([stateOf(studioRoot), await stateIn(studioRoot)], [before, state]);
    // Another version is another release.
    assert.equal((await publish(studioRoot, versionOf(t, "1.0.1"))).lifecycle, "published");
    assert.deepEqual([await stateIn(studioRoot), await stateIn(studioRoot, 1)], [state, "published"]);
  }
});

test("ST-103: a catalog from before there were events reads as published throughout", async (t) => {
  const { studioRoot } = await setting(t);
  assert.ok(!existsSync(join(studioRoot, ".studio/catalog/events")));
  assert.deepEqual([await stateIn(studioRoot), (await change(studioRoot, "published")).event], ["published", null]);
  assert.ok(!existsSync(join(studioRoot, ".studio/catalog/events")), "and asking changes nothing");
});

test("R02: a damaged event is an error, never a state", async (t) => {
  const { studioRoot, draft } = await setting(t, "deprecated", "revoked");
  const next = versionOf(t, "1.1.0");
  const attempts = [() => readResource(studioRoot, KEY), () => change(studioRoot, "revoked"), () => change(studioRoot, "published"), () => publish(studioRoot, draft), () => publish(studioRoot, next), () => previewPublish({ studioRoot, draft, sourceId })];
  await assertDamageIsFound(studioRoot, EVENTS, attempts);
  await assertLinksAreRefused(t, studioRoot, EVENTS, attempts);
  assert.equal(await stateIn(studioRoot), "revoked", "everything was put back");

  // Sound entries that say something impossible.
  const files = [1, 2].map((sequence) => join(studioRoot, EVENTS, fileName(sequence)));
  const [one, two] = files.map((file) => readFileSync(file, "utf8"));
  const digest = `sha256:${"0".repeat(64)}`;
  const changes = {
    "a release that does not exist": (body) => { body.event.releaseId = createId("release"); }, "another digest": (body) => { body.event.release.revisionDigest = digest; },
    "another version": (body) => { body.event.release.version = "1.0.1"; }, "another resource": (body) => { body.event.release.resourceId = createId("resource"); }, "an unknown state": (body) => { body.event.state = "gone"; },
  };
  for (const [name, apply] of Object.entries(changes)) {
    writeFileSync(files[0], rewritten(one, apply));
    for (const attempt of attempts) await assertCodeAsync(attempt(), "INTEGRITY_FAILED").catch((error) => assert.fail(`${name}: ${error.stack}`));
  }
  writeFileSync(files[0], one);
  writeFileSync(join(studioRoot, EVENTS, fileName(3)), rewritten(one, (body) => { body.sequence = 3; body.event.state = "published"; }));
  for (const attempt of attempts) await assertCodeAsync(attempt(), "INTEGRITY_FAILED");
  assert.equal(readFileSync(files[1], "utf8"), two);
});

test("R02: a revocation that lost its event is an error, not a published release", async (t) => {
  const { studioRoot, draft } = await setting(t, "deprecated", "revoked");
  await publish(studioRoot, versionOf(t, "1.1.0"));
  const mark = join(studioRoot, RELEASES, "00000001.revoked.json");
  assert.deepEqual(names(studioRoot, RELEASES), [fileName(1), "00000001.revoked.json", fileName(2)]);
  const aside = join(studioRoot, "aside");
  const attempts = [() => readResource(studioRoot, KEY), () => change(studioRoot, "revoked"), () => publish(studioRoot, draft)];
  const assertFound = async (message) => { for (const attempt of attempts) await assertCodeAsync(attempt(), "INTEGRITY_FAILED").catch((error) => assert.fail(`${message}: ${error.stack}`)); };
  for (const lost of [`${EVENTS}/${fileName(2)}`, EVENTS, ".studio/catalog/events"]) {
    renameSync(join(studioRoot, lost), aside);
    await assertFound(lost);
    // Nor can other events take its place.
    renameSync(aside, join(studioRoot, lost));
  }
  const text = readFileSync(mark, "utf8");
  const wrong = { "not JSON": "x", "the other event": readFileSync(join(studioRoot, EVENTS, fileName(1))), "one of its own": rewritten(text, (body) => { body.event.reason = "x"; }) };
  for (const [name, content] of Object.entries(wrong)) {
    // A new file: the mark and its event may be one.
    rmSync(mark);
    writeFileSync(mark, content);
    await assertFound(name);
  }
  rmSync(mark);
  writeFileSync(join(studioRoot, RELEASES, "00000002.revoked.json"), text);
  await assertFound("the mark of another release");
  renameSync(join(studioRoot, RELEASES, "00000002.revoked.json"), join(studioRoot, RELEASES, "00000003.revoked.json"));
  await assertFound("the mark of a release that was lost");
  rmSync(join(studioRoot, RELEASES, "00000003.revoked.json"));

  // Without its mark a release is revoked all the same, and revoking it again brings the mark back. As a copy it is as good.
  assert.equal(await stateIn(studioRoot), "revoked");
  assert.equal((await change(studioRoot, "revoked")).status, "unchanged");
  assert.equal(readFileSync(mark, "utf8"), text);
  rmSync(mark);
  writeFileSync(mark, text);
  assert.equal(await stateIn(studioRoot), "revoked");
});

test("R02: a release that lost its record is noticed by its events; the last of any other event is not (M1-ADR-0025)", async (t) => {
  const { studioRoot } = await setting(t, "deprecated");
  renameSync(join(studioRoot, RELEASES, fileName(1)), join(studioRoot, "aside"));
  await assertCodeAsync(readResource(studioRoot, KEY), "INTEGRITY_FAILED");
  renameSync(join(studioRoot, "aside"), join(studioRoot, RELEASES, fileName(1)));
  rmSync(join(studioRoot, EVENTS, fileName(1)));
  assert.equal(await stateIn(studioRoot), "published", "the known limit");
});

test("O02: a change of state that is interrupted anywhere happened or did not", async (t) => {
  withoutFlushes(t);
  // The first event and a revocation: every step that any change takes, and the mark's besides.
  const steps = await assertSurvivesInterruption(t, {
    prepare: async () => (await setting(t)).studioRoot, work: (studioRoot) => change(studioRoot, "revoked"), job: ["lifecycle", { sourceId, release, state: "revoked" }],
    read: (studioRoot) => stateIn(studioRoot), old: "published", next: "revoked",
    verify: (studioRoot, message) => assert.deepEqual([names(studioRoot, EVENTS), names(studioRoot, RELEASES)], [[fileName(1)], [fileName(1), "00000001.revoked.json"]], message),
  });
  const links = steps.filter((step) => /^link|^sync (events|releases)\/<library>\/<resource>$/.test(step));
  assert.deepEqual(links, [
    "link events/<library>/<resource>/.00000001.json.tmp events/<library>/<resource>/00000001.json", "sync events/<library>/<resource>",
    "link events/<library>/<resource>/00000001.json releases/<library>/<resource>/00000001.revoked.json", "sync releases/<library>/<resource>",
  ], "the event is on the disk before its mark");
});

test("O02: a change that may not survive a power failure is not reported as done, nor when it is repeated", async (t) => {
  for (const state of ["yanked", "revoked"]) {
    const { studioRoot } = await setting(t);
    let isLinked = false;
    const restore = faults(t, {
      link: async (real, ...args) => { await real(...args); isLinked = true; },
      open: async (real, path, ...rest) => {
        const handle = await real(path, ...rest);
        if (isLinked && path === join(studioRoot, EVENTS)) handle.sync = async () => { throw systemError("EIO"); };
        return handle;
      },
    });
    for (let count = 0; count < 2; count += 1) assert.equal((await assertCodeAsync(change(studioRoot, state), "UNKNOWN")).retryable, true);
    restore();
    assert.equal((await change(studioRoot, state)).status, "unchanged");
  }
});

test("O02: a revocation whose mark cannot be written is not reported as done, though it holds", async (t) => {
  const { studioRoot } = await setting(t);
  const restore = faults(t, { link: async (real, from, to) => { if (String(to).endsWith(".revoked.json")) throw systemError("EIO"); return real(from, to); } });
  for (let count = 0; count < 2; count += 1) assert.equal((await assertCodeAsync(change(studioRoot, "revoked"), "UNKNOWN")).retryable, true);
  restore();
  assert.equal(await stateIn(studioRoot), "revoked");
  assert.equal((await change(studioRoot, "revoked")).status, "unchanged");
  assert.ok(names(studioRoot, RELEASES).includes("00000001.revoked.json"));
});

test("ST-103: a release published and revoked in the middle of a read is no damage", async (t) => {
  withoutFlushes(t);
  const next = versionOf(t, "1.1.0");
  let isOver = false;
  for (let after = 1; !isOver; after += 1) {
    const { studioRoot } = await setting(t, "yanked");
    let count = 0;
    const restore = faults(t, {
      readdir: async (real, path, ...rest) => {
        const found = await real(path, ...rest);
        if (++count === after) {
          restore();
          await publish(studioRoot, next);
          await change(studioRoot, "revoked", { release: { ...KEY, version: "1.1.0" } });
        }
        return found;
      },
    });
    const { releases } = await readResource(studioRoot, KEY);
    restore();
    isOver = count < after;
    assert.ok(["yanked", "yanked published", "yanked revoked"].includes(releases.map(({ lifecycle }) => lifecycle).join(" ")), `after listing ${after}`);
    if (isOver) assert.equal(after, 4, "three listings");
  }
});

test("ST-103: processes changing one release at once: every event follows from the one before, and nothing follows a revocation", async (t) => {
  const { studioRoot } = await setting(t);
  const plans = [["deprecated", "yanked", "published", "archived", "yanked"], ["yanked", "published", "deprecated", "published", "archived"], ["archived", "deprecated", "archived", "revoked", "published"], ["published", "deprecated", "yanked", "deprecated", "revoked"]];
  const results = await race(t, 4, "run", (index) => ({ studioRoot, work: plans[index].map((state) => ["lifecycle", { sourceId, release, state }]) }), REGISTRY_WORKER);
  const { releases: [{ lifecycle, events }] } = await readResource(studioRoot, KEY);
  assert.equal(lifecycle, "revoked");
  assert.equal(events.filter(({ event }) => event.state === "revoked").length, 1);
  const outcomes = results.flat();
  const changed = new Map(outcomes.filter(({ status }) => status === "changed").map((outcome) => [outcome.event.eventId, outcome]));
  assert.equal(changed.size, events.length, "every event was reported to exactly one process");
  events.forEach(({ event }, index) => assert.equal(changed.get(event.eventId).previous, events[index - 1]?.event.state ?? "published"));
  assert.ok(outcomes.every(({ status }) => ["changed", "unchanged", "IDENTITY_CONFLICT"].includes(status)), JSON.stringify(outcomes));
  assert.equal(results[2][4].status, "IDENTITY_CONFLICT", "after its own revocation");
});
