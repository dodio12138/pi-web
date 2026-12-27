// ST-103: from the files on the disk to what the resolver decides (M0-ADR-0015, M1-ADR-0025).
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { canonicalize, createId } from "../src/index.ts";
import { approveSource, changeLifecycle, openDiskStore, publishDraft, readCatalogSnapshot, readReleaseLog, withdrawSource } from "../src/registry/index.ts";
import { resolveProject, snapshotDigest, verifyLock } from "../src/resolver/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { POLICY, key, lockOf, project, request, sourceId as named, versions } from "./support/catalogs.mjs";
import { startWorker, temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { objectPath } from "./support/disk-stores.mjs";
import { draftDirectory, stateOf } from "./support/drafts.mjs";
import { faults } from "./support/fs-faults.mjs";
import { REGISTRY_WORKER, fileName, rewritten } from "./support/logs.mjs";
import { solver, solverTest } from "./support/solver.mjs";

const MAIN = named("main");
const { libraryId } = key("a");
const [EVENTS, RELEASES, SOURCES] = [".studio/catalog/events", ".studio/catalog/releases", ".studio/local/sources"];
const at = (name) => { const [resource, version] = name.split("@"); return { ...key(resource), version }; };
const snapshotOf = (studioRoot, store = openDiskStore(studioRoot)) => readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId: null });
const releaseNames = ({ releases }) => releases.map(({ manifest, lifecycle }) => `${manifest.identity.slug}@${manifest.version} ${lifecycle}`).sort();

/** A Studio in which `main` published these releases, as `{ "a@1.0.0": { b: "^1.0.0" } }` with what each requires. */
async function setting(t, releases) {
  const studioRoot = temporaryDirectory(t);
  await approveSource({ studioRoot, sourceId: MAIN, libraryId, allow: ["publish", "lifecycle"] });
  const add = async (name, requires = {}, { sourceId = MAIN, ...manifest } = {}) => {
    const { version, ...own } = at(name);
    const dependencies = Object.entries(requires).map(([target, range]) => ({ target: key(target), range, type: "required" }));
    const draft = draftDirectory(t, { files: { "SKILL.md": name }, manifest: { identity: { ...own, slug: name.split("@")[0].replace(":", "-") }, version, dependencies, ...manifest } });
    return publishDraft({ studioRoot, draft, sourceId, store: openDiskStore(studioRoot) });
  };
  for (const [name, requires] of Object.entries(releases)) await add(name, requires);
  const set = (name, state, sourceId = MAIN) => changeLifecycle({ studioRoot, sourceId, release: at(name), state });
  return { studioRoot, add, set };
}
const SMALL = { "a@1.0.0": {}, "a@1.1.0": { b: "^1.0.0" }, "b@1.0.0": {} };
const directory = (area, name) => `${area}/${key(name).libraryId}/${key(name).resourceId}`;

test("ST-103: the snapshot holds every release with its state, the same each time, and reading writes nothing", async (t) => {
  withoutFlushes(t);
  const { studioRoot, set } = await setting(t, SMALL);
  await set("a@1.0.0", "deprecated");
  await approveSource({ studioRoot, sourceId: createId("source"), libraryId: createId("library"), allow: ["publish"] });
  const before = stateOf(studioRoot);
  const { snapshot, problems } = await snapshotOf(studioRoot);
  assert.deepEqual([problems, releaseNames(snapshot)], [[], ["a@1.0.0 deprecated", "a@1.1.0 published", "b@1.0.0 published"]]);
  assert.deepEqual(snapshot.sources.find((source) => source.sourceId === MAIN), { sourceId: MAIN, libraryId, generation: 4, complete: true });
  assert.deepEqual(snapshot.sources.filter((source) => source.sourceId !== MAIN).map(({ generation, complete }) => [generation, complete]), [[0, true]]);
  assert.deepEqual(snapshot.policy, POLICY);
  assert.deepEqual(stateOf(studioRoot), before);

  // Another copy, whose files were made in another order.
  const copy = temporaryDirectory(t);
  for (const area of [".studio/store", directory(RELEASES, "b"), directory(RELEASES, "a"), EVENTS, SOURCES]) cpSync(join(studioRoot, area), join(copy, area), { recursive: true });
  assert.equal(JSON.stringify(await snapshotOf(copy)), JSON.stringify({ snapshot, problems }));
  assert.deepEqual((await snapshotOf(temporaryDirectory(t))).snapshot, { sources: [], releases: [], policy: POLICY });
});

/** What ADR-0015 says for each state: the version newly chosen, and what happens to a lock on a@1.1.0. */
const DECISIONS = {
  published: { chosen: "1.1.0", kept: true, notes: [] },
  deprecated: { chosen: "1.0.0", kept: true, notes: ["releaseNotCurrent"] },
  yanked: { chosen: "1.0.0", kept: true, notes: ["releaseNotCurrent"] },
  archived: { chosen: "1.0.0", kept: true, notes: ["releaseNotCurrent"] },
  revoked: { chosen: "1.0.0", kept: false, notes: ["lockedReleaseReplaced"] },
};
const resolve = (snapshot, manifest, options) => resolveProject(request(snapshot, manifest, options), { solver });
const codes = (result) => result.diagnostics.map(({ code }) => code);

for (const [state, { chosen, kept, notes }] of Object.entries(DECISIONS)) {
  solverTest(`S06: publish, lock, then ${state}: install and frozen do what M0-ADR-0015 says`, async (t) => {
    withoutFlushes(t);
    const { studioRoot, set } = await setting(t, SMALL);
    const manifest = project({ a: "^1.0.0" });
    const first = await resolve((await snapshotOf(studioRoot)).snapshot, manifest);
    assert.deepEqual(versions(first.lock, ["a", "b"]), { a: "1.1.0", b: "1.0.0" });
    const { lock } = first;

    await set("a@1.1.0", state);
    const { snapshot, problems } = await snapshotOf(studioRoot);
    assert.deepEqual(problems, []);
    assert.equal(versions((await resolve(snapshot, manifest)).lock, ["a", "b"]).a, chosen);
    const again = await resolve(snapshot, manifest, { lock });
    assert.deepEqual([versions(again.lock, ["a", "b"]).a, codes(again)], [kept ? "1.1.0" : "1.0.0", notes]);
    const frozen = await resolve(snapshot, manifest, { lock, mode: "frozen" });
    if (kept) assert.equal(canonicalize(frozen.lock), canonicalize(lock));
    else assert.deepEqual([frozen.status, frozen.error.code, frozen.error.details], ["failed", "PERMISSION_DENIED", { reason: "policy" }]);
    const pinned = project({ a: { target: "a", range: "^1.0.0", updateMode: "pinned" } });
    const pin = await resolve(snapshot, pinned, { lock });
    if (kept) assert.equal(versions(pin.lock, ["a", "b"]).a, "1.1.0");
    else assert.deepEqual([pin.status, pin.error.code], ["failed", "PERMISSION_DENIED"]);
  });
}

solverTest("R04: withdrawing a source ends new choices of its releases, and changes no lock", async (t) => {
  withoutFlushes(t);
  const { studioRoot, set } = await setting(t, SMALL);
  const manifest = project({ a: "^1.0.0" });
  const { lock } = await resolve((await snapshotOf(studioRoot)).snapshot, manifest);
  // A deprecated release could still be chosen, too.
  await set("b@1.0.0", "deprecated");
  await withdrawSource({ studioRoot, sourceId: MAIN });
  let { snapshot } = await snapshotOf(studioRoot);
  assert.deepEqual([releaseNames(snapshot), snapshot.sources[0].complete], [["a@1.0.0 yanked", "a@1.1.0 yanked", "b@1.0.0 yanked"], true]);
  const fresh = await resolve(snapshot, manifest);
  assert.deepEqual([fresh.status, fresh.error.code], ["failed", "PERMISSION_DENIED"]);
  for (const mode of ["install", "frozen"]) assert.equal(canonicalize((await resolve(snapshot, manifest, { lock, mode })).lock), canonicalize(lock), mode);

  // Another source of the library can still revoke what it published.
  const other = createId("source");
  await approveSource({ studioRoot, sourceId: other, libraryId, allow: ["lifecycle"] });
  await set("a@1.1.0", "revoked", other);
  await set("a@1.0.0", "archived", other);
  ({ snapshot } = await snapshotOf(studioRoot));
  assert.deepEqual(releaseNames(snapshot), ["a@1.0.0 archived", "a@1.1.0 revoked", "b@1.0.0 yanked"]);
  assert.equal((await resolve(snapshot, manifest, { lock, mode: "frozen" })).error.code, "PERMISSION_DENIED");
  // Less than a withdrawal: it may not publish any more, and its releases stay as they are.
  await approveSource({ studioRoot, sourceId: MAIN, libraryId, allow: ["lifecycle"] });
  assert.deepEqual(releaseNames((await snapshotOf(studioRoot)).snapshot), ["a@1.0.0 archived", "a@1.1.0 revoked", "b@1.0.0 deprecated"]);
});

/** The library is incomplete, what is left is a part of `all`, and nothing new can be chosen from it. */
async function assertIncomplete(studioRoot, all, expected, message, store) {
  const { snapshot, problems } = await snapshotOf(studioRoot, store);
  const main = snapshot.sources.filter((source) => source.libraryId === libraryId);
  assert.ok(main.length > 0 && main.every((source) => !source.complete && source.incompleteReason === "metadata"), message);
  assert.deepEqual(problems.map(({ error }) => error.code), expected, `${message}: ${JSON.stringify(problems)}`);
  assert.doesNotMatch(JSON.stringify(problems), /studio-storage/, message);
  assert.ok(releaseNames(snapshot).every((name) => all.includes(name)), message);
  const fresh = await resolve(snapshot, project({ b: "*" }));
  assert.deepEqual([fresh.status, fresh.error.code], ["failed", "SOURCE_INCOMPLETE"], message);
  return { snapshot, problems };
}

test("R02: whatever cannot be read makes the library incomplete, with the reason, and never a shorter list", async (t) => {
  withoutFlushes(t);
  const { studioRoot, set } = await setting(t, SMALL);
  await set("a@1.0.0", "revoked");
  await set("b@1.0.0", "deprecated");
  const good = await snapshotOf(studioRoot);
  const all = releaseNames(good.snapshot);
  const path = (...parts) => join(studioRoot, ...parts);
  const [record, event, mark] = [path(directory(RELEASES, "a"), fileName(1)), path(directory(EVENTS, "a"), fileName(1)), path(directory(RELEASES, "a"), "00000001.revoked.json")];
  const manifestFile = objectPath(studioRoot, { kind: "manifest", digest: (await readReleaseLog(studioRoot, key("a"))).entries[1].record.revisionDigest });
  const aside = join(temporaryDirectory(t), "aside");
  const lost = (file) => [() => renameSync(file, aside), () => renameSync(aside, file)];
  const planted = (file, content) => [() => (content === null ? mkdirSync(file) : writeFileSync(file, content)), () => rmSync(file, { recursive: true })];
  const damaged = (file) => {
    const bytes = readFileSync(file);
    return [() => { rmSync(file); writeFileSync(file, Buffer.concat([bytes.subarray(0, 60), Buffer.from("~"), bytes.subarray(61)])); }, () => { rmSync(file); writeFileSync(file, bytes, { mode: file === manifestFile ? 0o444 : 0o644 }); }];
  };
  const cases = {
    "a damaged record": [damaged(record), "INTEGRITY_FAILED"], "a damaged event": [damaged(event), "INTEGRITY_FAILED"], "a damaged mark": [damaged(mark), "INTEGRITY_FAILED"],
    "a missing record": [lost(record), "INTEGRITY_FAILED"], "a missing revocation": [lost(event), "INTEGRITY_FAILED"], "no events for a": [lost(path(directory(EVENTS, "a"))), "INTEGRITY_FAILED"],
    "no releases for a": [lost(path(directory(RELEASES, "a"))), "INTEGRITY_FAILED"], "a missing manifest": [lost(manifestFile), "SOURCE_UNAVAILABLE"], "a damaged manifest": [damaged(manifestFile), "INTEGRITY_FAILED"],
    "a renamed resource": [planted(path(RELEASES, libraryId, "res_x"), null), "INTEGRITY_FAILED"], "a renamed library": [planted(path(RELEASES, `${libraryId} 2`), null), "INTEGRITY_FAILED"],
    "a stray file among events": [planted(path(EVENTS, "x.json"), "x"), "INTEGRITY_FAILED"],
    ...(process.getuid?.() === 0 ? {} : { "a forbidden directory": [[() => chmodSync(path(RELEASES, libraryId), 0), () => chmodSync(path(RELEASES, libraryId), 0o755)], "SOURCE_UNAVAILABLE"] }),
  };
  for (const [name, [[damage, repair], code]] of Object.entries(cases)) {
    damage();
    await assertIncomplete(studioRoot, all, [code], name);
    repair();
  }
  assert.deepEqual(await snapshotOf(studioRoot), good, "everything was put back");

  // Finder's files mean nothing, and another library's damage is its own.
  for (const place of [RELEASES, `${EVENTS}/${libraryId}`, directory(RELEASES, "a"), SOURCES]) writeFileSync(path(place, ".DS_Store"), "x");
  assert.deepEqual(await snapshotOf(studioRoot), good);
  mkdirSync(path(directory(RELEASES, "other:x")), { recursive: true });
  writeFileSync(path(directory(RELEASES, "other:x"), fileName(1)), "x");
  const { snapshot, problems } = await snapshotOf(studioRoot);
  assert.deepEqual([snapshot, problems.map((problem) => problem.libraryId)], [good.snapshot, [key("other:x").libraryId]]);

  // Without the sources nothing at all can be said.
  writeFileSync(path(SOURCES, fileName(1)), "x");
  await assertCodeAsync(snapshotOf(studioRoot), "INTEGRITY_FAILED");
});

test("R04: what a source that was never approved here has written is not trusted, and not passed over", async (t) => {
  withoutFlushes(t);
  const { studioRoot, add, set } = await setting(t, SMALL);
  const all = releaseNames((await snapshotOf(studioRoot)).snapshot);
  const sources = join(studioRoot, SOURCES);
  const other = createId("source");
  const kept = cpSyncTo(sources, join(temporaryDirectory(t), "kept"));
  const forget = () => { rmSync(sources, { recursive: true }); cpSync(kept, sources, { recursive: true }); };
  await approveSource({ studioRoot, sourceId: other, libraryId, allow: ["publish", "lifecycle"] });
  await add("c@1.0.0", {}, { sourceId: other });
  forget();
  const { problems, snapshot } = await assertIncomplete(studioRoot, all, ["PERMISSION_DENIED"], "a release");
  assert.deepEqual([problems[0].sourceId, problems[0].resourceId, problems[0].version, releaseNames(snapshot)], [other, key("c").resourceId, "1.0.0", all]);

  // An event could make a yanked release available again.
  await approveSource({ studioRoot, sourceId: other, libraryId, allow: ["lifecycle"] });
  await set("b@1.0.0", "yanked");
  await set("b@1.0.0", "published", other);
  rmSync(join(studioRoot, directory(RELEASES, "c")), { recursive: true });
  forget();
  const { snapshot: rest } = await assertIncomplete(studioRoot, all, ["PERMISSION_DENIED"], "an event");
  assert.ok(!releaseNames(rest).some((name) => name.startsWith("b@")));
  // Approved, but for another library.
  await approveSource({ studioRoot, sourceId: other, libraryId: createId("library"), allow: ["lifecycle"] });
  await assertIncomplete(studioRoot, all, ["PERMISSION_DENIED"], "a source of another library");
  forget();

  const file = join(sources, fileName(1));
  writeFileSync(file, rewritten(readFileSync(file, "utf8"), ({ change }) => { change.type = "git"; }));
  await assertIncomplete(studioRoot, all, ["UNSUPPORTED_CAPABILITY", "PERMISSION_DENIED"], "a source of another type");
});
function cpSyncTo(from, to) {
  cpSync(from, to, { recursive: true });
  return to;
}

test("R02: a record and its content must agree, whatever the store says", async (t) => {
  withoutFlushes(t);
  const { studioRoot } = await setting(t, SMALL);
  const all = releaseNames((await snapshotOf(studioRoot)).snapshot);
  const real = openDiskStore(studioRoot);
  const [one, two] = (await readReleaseLog(studioRoot, key("a"))).entries;
  const lying = (read) => ({ ...real, read });
  const cases = {
    "another manifest": [lying((ref) => real.read({ ...ref, digest: one.record.revisionDigest })), ["INTEGRITY_FAILED", "INTEGRITY_FAILED"]],
    "nothing": [lying(async function* () {}), Array(3).fill("INTEGRITY_FAILED")],
    "no end": [lying(async function* () { for (let count = 0; count < 20; count += 1) yield Buffer.alloc(2 ** 20); throw new Error("nobody stopped it"); }), Array(3).fill("BUDGET_EXCEEDED")],
    "a failure": [lying(async function* () { throw new Error("secret"); }), Array(3).fill("UNKNOWN")],
  };
  for (const [name, [store, codesFound]] of Object.entries(cases)) await assertIncomplete(studioRoot, all, codesFound, name, store);

  // A sound record that points at the manifest of another version, of which the store has every byte.
  const file = join(studioRoot, directory(RELEASES, "a"), fileName(2));
  const text = readFileSync(file, "utf8");
  for (const apply of [(body) => { body.record.revisionDigest = one.record.revisionDigest; }, (body) => { body.slug = "other"; }]) {
    writeFileSync(file, rewritten(text, apply));
    const { problems } = await assertIncomplete(studioRoot, all, ["INTEGRITY_FAILED"], "a wrong pointer");
    assert.equal(problems[0].version, two.record.version);
  }
});

test("ST-103: a manifest at the limits of a draft can be read again", async (t) => {
  withoutFlushes(t);
  const { studioRoot, add } = await setting(t, {});
  // As YAML just within 1 MiB, as canonical JSON three times that: a bell is two bytes there and six here.
  const draft = draftDirectory(t, { manifest: { identity: { ...key("a"), slug: "a" }, extensions: { "org.example.large": { text: "BELLS" } } } });
  const file = join(draft, "resource.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace("BELLS", "\\a".repeat(520_000)));
  const { draft: { manifest: published } } = await publishDraft({ draft, studioRoot, sourceId: MAIN, store: openDiskStore(studioRoot) });
  assert.ok(canonicalize(published).length > 3_000_000);
  // The most values a draft can have. The finished manifest has a few more, since the draft leaves out its tree.
  let [fits, tooMany] = [99_900, 100_000];
  while (tooMany - fits > 1) {
    const count = (fits + tooMany) >> 1;
    const isPublished = await add(`b@1.0.${count}`, {}, { extensions: { "org.example.wide": Array(count).fill(0) } }).then(() => true, () => false);
    if (isPublished) fits = count;
    else tooMany = count;
  }
  assert.ok(fits > 99_900 && tooMany < 100_000);
  const { snapshot, problems } = await snapshotOf(studioRoot);
  assert.deepEqual([problems, releaseNames(snapshot).slice(0, 1)], [[], ["a@1.0.0 published"]]);
  assert.ok(releaseNames(snapshot).includes(`b@1.0.${fits} published`));
  const manifest = project({ a: "1.0.0" });
  assert.deepEqual(verifyLock({ snapshot, manifest, lock: lockOf(snapshot, manifest, { a: "1.0.0" }) }), []);
});

test("ST-103: snapshots taken while others write are whole, and their generation never falls", async (t) => {
  const { studioRoot, add } = await setting(t, { "a@1.0.0": {}, "b@1.0.0": {} });
  await add("a@1.1.0");
  const states = ["deprecated", "yanked", "published", "archived", "yanked", "published"];
  const work = Array.from({ length: 4 }, () => states).flat().map((state, index) => ["lifecycle", { sourceId: MAIN, release: at(["a@1.0.0", "b@1.0.0"][index % 2]), state }]);
  const worker = startWorker(t, "run", { studioRoot, work: [...work, ["lifecycle", { sourceId: MAIN, release: at("a@1.1.0"), state: "revoked" }]] }, REGISTRY_WORKER);
  await worker.next();
  let isRunning = true;
  worker.go();
  const finished = worker.next().then((outcomes) => { isRunning = false; return outcomes; });
  const seen = [];
  while (isRunning) seen.push(await snapshotOf(studioRoot));
  const outcomes = await finished;
  assert.ok(outcomes.every(({ status }) => status === "changed" || status === "unchanged"));
  seen.push(await snapshotOf(studioRoot));
  // One of them at least was begun while the other process wrote. How many there are says only how fast the machine is.
  assert.ok(seen.length > 1);
  const byGeneration = new Map();
  let last = 0;
  for (const { snapshot, problems } of seen) {
    assert.deepEqual(problems, []);
    const [{ generation, complete }] = snapshot.sources;
    assert.ok(complete && generation >= last);
    last = generation;
    const digest = snapshotDigest(snapshot);
    assert.equal(byGeneration.get(generation) ?? digest, digest, "one generation is one state");
    byGeneration.set(generation, digest);
  }
  assert.equal(last, 3 + outcomes.filter(({ status }) => status === "changed").length);
});

// Each sweep lists the releases of a resource twice, so the third time is the second sweep's first.
for (const [sweep, count] of [["first", 1], ["second", 3]]) test(`ST-103: a snapshot is the state at one moment, not a mixture of two, when a change comes during the ${sweep} sweep`, async (t) => {
  withoutFlushes(t);
  const { studioRoot, set } = await setting(t, { "a@1.0.0": {}, "b@1.0.0": {} });
  // Right after this look at the later resource, the earlier one changes first and then this one.
  const order = [key("a"), key("b")].map(({ resourceId }) => resourceId).sort();
  const nameOf = (resourceId) => (resourceId === key("a").resourceId ? "a@1.0.0" : "b@1.0.0");
  let looks = 0;
  const restore = faults(t, {
    readdir: async (real, path, ...rest) => {
      const names = await real(path, ...rest);
      if (String(path).endsWith(`${RELEASES}/${libraryId}/${order[1]}`) && ++looks === count) {
        await set(nameOf(order[0]), "yanked");
        await set(nameOf(order[1]), "yanked");
      }
      return names;
    },
  });
  const { snapshot } = await snapshotOf(studioRoot);
  restore();
  assert.ok(looks > count);
  // That sweep saw only the later one of the two changes.
  assert.deepEqual([releaseNames(snapshot), snapshot.sources[0].generation], [["a@1.0.0 yanked", "b@1.0.0 yanked"], 4]);
});
