// ST-101: previews and release records. Content goes first, the record last, and no record is ever replaced.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalBytes, blobDigest, createId, parseDocument } from "../src/index.ts";
import { approveSource, previewPublish, publishDraft, readReleaseLog } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { race, startWorker, temporaryDirectory } from "./support/databases.mjs";
import { KEY, KINDS, LIBRARY, RESOURCE, SOURCE, approvedStudio, draftDirectory, manifestOf, newKey, stateOf } from "./support/drafts.mjs";
import { faults, systemError } from "./support/fs-faults.mjs";
import { memoryStore } from "./support/memory-store.mjs";

const WORKER = fileURLToPath(new URL("./support/publish-worker.mjs", import.meta.url));
const releases = (studioRoot, key = KEY) => join(studioRoot, ".studio/catalog/releases", key.libraryId, key.resourceId);
const recordFile = (studioRoot, sequence = 1, key = KEY) => join(releases(studioRoot, key), `${String(sequence).padStart(8, "0")}.json`);
const entries = async (studioRoot, key = KEY) => (await readReleaseLog(studioRoot, key)).entries;
const rules = (findings) => findings.map((finding) => finding.rule);

const { sourceId } = SOURCE;

async function setting(t, draft) {
  const studioRoot = await approvedStudio(t);
  const store = memoryStore();
  const options = { studioRoot, sourceId, store };
  return { ...options, publish: (directory, changes) => publishDraft({ ...options, draft: directory, ...changes }), draft: draftDirectory(t, draft) };
}
const versionOf = (t, version, changes = {}) => draftDirectory(t, { ...changes, manifest: { version, ...changes.manifest } });

test("R01: publishing stores all content and writes one complete record", async (t) => {
  const { studioRoot, store, publish, draft } = await setting(t);
  const before = stateOf(draft);
  const { status, record, draft: published, exclusions } = await publish(draft);
  assert.equal(status, "published");
  assert.deepEqual(stateOf(draft), before, "the draft is only read");
  parseDocument("ReleaseRecord", record);
  const { releaseId, publishedAt, ...rest } = record;
  assert.match(releaseId, /^rel_/);
  assert.ok(Math.abs(Date.parse(publishedAt) - Date.now()) < 600_000);
  assert.deepEqual(rest, { schemaVersion: 1, ...KEY, version: "1.0.0", revisionDigest: published.revisionDigest, sourceId: SOURCE.sourceId });
  assert.deepEqual(rules(exclusions), ["exclude.manifestSource"]);

  const blobs = published.tree.entries.map((entry) => `blob ${entry.blobDigest}`);
  assert.deepEqual([...store.content.keys()].sort(), [...blobs, `manifest ${record.revisionDigest}`, `tree ${published.manifest.treeDigest}`].sort());
  for (const [name, bytes] of store.content) assert.equal(blobDigest(bytes), name.split(" ")[1]);
  assert.deepEqual(JSON.parse(store.content.get(`manifest ${record.revisionDigest}`)), published.manifest);

  assert.deepEqual(readdirSync(releases(studioRoot)), ["00000001.json"]);
  assert.deepEqual((await entries(studioRoot)).map((entry) => entry.record), [record]);
});

test("R01: the same content again gives the same record back, unchanged", async (t) => {
  const { studioRoot, store, publish, draft } = await setting(t);
  const other = createId("source");
  await approveSource({ studioRoot, sourceId: other, libraryId: LIBRARY, allow: ["publish"] });
  const first = await publish(draft);
  const before = stateOf(studioRoot);
  // Another copy, written differently, and from another source of the same library.
  const copy = draftDirectory(t, { source: JSON.stringify(manifestOf()) });
  const again = await publish(copy, { sourceId: other });
  assert.deepEqual([again.status, again.record], ["identical", first.record]);
  assert.deepEqual(stateOf(studioRoot), before);
  // Content that was lost since then is put back.
  const names = [...store.content.keys()];
  store.content.clear();
  assert.equal((await publish(draft)).status, "identical");
  assert.deepEqual([...store.content.keys()].sort(), names.sort());
});

test("R01: other content under a published version is refused and changes nothing", async (t) => {
  const { studioRoot, store, publish, draft } = await setting(t);
  await publish(draft);
  const before = stateOf(studioRoot);
  const held = store.content.size;
  const others = [draftDirectory(t, { files: { ...KINDS.skill.files, "SKILL.md": "# Other\n" } }), draftDirectory(t, { manifest: { permissionsRequested: ["project.read"] } })];
  for (const other of others) {
    const error = await assertCodeAsync(publish(other), "IDENTITY_CONFLICT");
    assert.equal(error.details.reason, "releaseDigest");
  }
  assert.deepEqual(stateOf(studioRoot), before);
  assert.equal(store.content.size, held, "refused before anything is stored");
});

test("R01: versions are independent, in any order, and differ by case", async (t) => {
  const { studioRoot, publish } = await setting(t);
  const versions = ["2.0.0", "1.0.0", "2.1.0-rc.1", "2.1.0-RC.1", `3.0.0-${"x".repeat(250)}`];
  for (const version of versions) assert.equal((await publish(versionOf(t, version))).status, "published");
  assert.deepEqual((await entries(studioRoot)).map((entry) => [entry.sequence, entry.record.version]), versions.map((version, index) => [index + 1, version]));
  for (const version of versions) assert.equal((await publish(versionOf(t, version))).status, "identical");
});

test("R01: a resource keeps its kind; its slug may change or be shared, with a warning", async (t) => {
  const { studioRoot, store, publish, draft } = await setting(t);
  await publish(draft);
  const error = await assertCodeAsync(publish(versionOf(t, "2.0.0", { kind: "asset" })), "IDENTITY_CONFLICT");
  assert.equal(error.details.reason, "duplicateId");
  const preview = await previewPublish({ draft: versionOf(t, "2.0.0", { kind: "asset" }), studioRoot, sourceId });
  assert.deepEqual([preview.outcome.status, preview.outcome.reason], ["conflict", "kind"]);

  const renamed = versionOf(t, "1.1.0", { manifest: { identity: { ...KEY, slug: "renamed" } } });
  assert.deepEqual(rules((await publish(renamed)).warnings), ["slug.changed"]);
  const key = newKey();
  const sharing = draftDirectory(t, { manifest: { identity: { ...key, slug: "renamed" } } });
  const shared = await publish(sharing);
  assert.deepEqual([shared.status, rules(shared.warnings)], ["published", ["slug.shared"]]);
  // The first resource gave this one up, so it is free.
  assert.deepEqual(rules((await publish(draftDirectory(t, { manifest: { identity: { ...newKey(), slug: "sample" } } }))).warnings), []);
  // The same resource ID in another library is another resource.
  const libraryId = createId("library");
  const itsSource = { sourceId: createId("source"), libraryId };
  await approveSource({ studioRoot, ...itsSource, allow: ["publish"] });
  const elsewhere = await publishDraft({ draft: draftDirectory(t, { kind: "asset", manifest: { identity: { libraryId, resourceId: RESOURCE, slug: "renamed" } } }), studioRoot, store, sourceId: itsSource.sourceId });
  assert.deepEqual([elsewhere.status, elsewhere.warnings], ["published", []]);
});

test("R04: only an approved source can publish, and only to its library", async (t) => {
  const { studioRoot, store, publish, draft } = await setting(t);
  const other = createId("source");
  await approveSource({ studioRoot, sourceId: other, libraryId: createId("library"), allow: ["publish"] });
  const before = stateOf(studioRoot);
  for (const refused of [other, createId("source")]) {
    const error = await assertCodeAsync(publish(draft, { sourceId: refused }), "PERMISSION_DENIED");
    assert.equal(error.details.reason, "policy");
    await assertCodeAsync(previewPublish({ draft, studioRoot, sourceId: refused }), "PERMISSION_DENIED");
  }
  for (const malformed of [undefined, null, {}, SOURCE, "src_1", LIBRARY]) await assertCodeAsync(publish(draft, { sourceId: malformed }), "INVALID_SCHEMA", "id.invalid");
  // The caller's word, in the form it had before there was a configuration, counts for nothing.
  await assertCodeAsync(publish(draft, { sourceId: undefined, source: SOURCE }), "INVALID_SCHEMA", "id.invalid");
  assert.deepEqual([stateOf(studioRoot), store.content.size], [before, 0]);
  const unknown = await publish(draftDirectory(t, { manifest: { license: { status: "unknown" } } }));
  assert.deepEqual(rules(unknown.warnings), ["license.unknown"], "never silently");
});

test("R01: an invalid draft is refused before anything is written", async (t) => {
  const { studioRoot, store, publish } = await setting(t);
  const before = stateOf(studioRoot);
  await assertCodeAsync(publish(draftDirectory(t, { files: { ...KINDS.skill.files, ".env": "A=1" } })), "INVALID_SCHEMA", "secret.fileName");
  await assertCodeAsync(publish(draftDirectory(t, { manifest: { schemaVersion: 2 } })), "UNSUPPORTED_VERSION");
  await assertCodeAsync(publish(versionOf(t, "1.0.0+build")), "INVALID_SCHEMA");
  assert.deepEqual([stateOf(studioRoot), store.content.size], [before, 0]);
});

test("ST-101: a preview tells the outcome and writes nothing at all", async (t) => {
  const { publish, draft } = await setting(t);
  const studioRoot = temporaryDirectory(t);
  faults(t, Object.fromEntries(["mkdir", "writeFile", "link", "rename", "rm", "unlink", "appendFile"].map((name) => [name, () => assert.fail(`${name} during a preview`)])));
  const empty = await previewPublish({ draft, studioRoot });
  assert.deepEqual([empty.outcome, rules(empty.report.warnings)], [{ status: "new" }, ["source.notChecked", "catalog.missing"]]);
  assert.deepEqual(readdirSync(studioRoot), []);
  await assertCodeAsync(previewPublish({ draft, studioRoot: join(studioRoot, "none") }), "NOT_FOUND_OR_DENIED");
  const invalid = await previewPublish({ draft: draftDirectory(t, { source: null }), studioRoot });
  assert.deepEqual([invalid.report.ok, invalid.outcome], [false, null]);
  await assert.rejects(publish(draft), "the traps work");
});

test("ST-101: a preview compares with what is published", async (t) => {
  const { studioRoot, publish, draft } = await setting(t);
  const { record } = await publish(draft);
  writeFileSync(join(releases(studioRoot), `.00000002.json.tmp-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`), "{");
  const before = [stateOf(studioRoot), stateOf(draft)];
  const preview = async (directory) => previewPublish({ draft: directory, studioRoot, sourceId });
  const same = await preview(draft);
  assert.deepEqual([same.outcome, rules(same.report.warnings)], [{ status: "identical", record, lifecycle: "published" }, ["catalog.unfinishedPublish"]]);
  assert.deepEqual((await preview(draftDirectory(t, { files: { "SKILL.md": "other" } }))).outcome, { status: "conflict", reason: "content", record });
  assert.deepEqual((await preview(versionOf(t, "1.0.1"))).outcome, { status: "new" });
  assert.deepEqual([stateOf(studioRoot), stateOf(draft)], before);
});

test("R02: a damaged record is an error, never an unpublished version", async (t) => {
  const { studioRoot, publish, draft } = await setting(t);
  await publish(draft);
  const next = versionOf(t, "1.1.0");
  await publish(next);
  const [one, two] = [1, 2].map((sequence) => readFileSync(recordFile(studioRoot, sequence), "utf8"));
  const flip = (text, pattern) => text.replace(pattern, (match) => match.slice(0, -1) + (match.endsWith("0") ? "1" : "0"));
  const damages = {
    empty: "", "cut short": one.slice(0, 200), "not JSON": "x", array: "[]", "one digest digit": flip(one, /"revisionDigest": "sha256:[0-9a-f]{64}/),
    "another version": one.replace('"version": "1.0.0"', '"version": "1.0.9"'), "another kind": one.replace('"skill"', '"asset"'), "another time": flip(one, /"publishedAt": "\d{4}/),
    "unknown field": one.replace("{", '{"extra": 1,'), "another record": two, "too large": one + " ".repeat(70_000),
  };
  const third = versionOf(t, "1.2.0");
  for (const [name, text] of Object.entries(damages)) {
    writeFileSync(recordFile(studioRoot), text);
    const before = stateOf(studioRoot);
    for (const attempt of [() => entries(studioRoot), () => publish(draft), () => publish(third), () => previewPublish({ draft, studioRoot })]) {
      const error = await assertCodeAsync(attempt(), "INTEGRITY_FAILED");
      assert.equal(error.details.reason, "corruptRecord", name);
      assert.ok(!JSON.stringify(error).includes(studioRoot));
    }
    assert.deepEqual(stateOf(studioRoot), before, name);
  }
  writeFileSync(recordFile(studioRoot), one);
  assert.equal((await publish(draft)).status, "identical");

  // The same records, in ways a listing alone would not notice.
  const planted = {
    "a gap": () => renameSync(recordFile(studioRoot), join(studioRoot, "aside")),
    "a renamed copy": () => writeFileSync(join(releases(studioRoot), "00000001 2.json"), one),
    "a version twice": () => {
      const { entryDigest, ...body } = JSON.parse(one);
      assert.match(entryDigest, /^sha256:/);
      const copy = { ...body, sequence: 3 };
      writeFileSync(recordFile(studioRoot, 3), JSON.stringify({ ...copy, entryDigest: blobDigest(canonicalBytes(copy)) }));
    },
  };
  for (const [name, plant] of Object.entries(planted)) {
    plant();
    await assertCodeAsync(publish(draft), "INTEGRITY_FAILED");
    await assertCodeAsync(entries(studioRoot), "INTEGRITY_FAILED");
    if (name === "a gap") renameSync(join(studioRoot, "aside"), recordFile(studioRoot));
    else rmSync(join(releases(studioRoot), name === "a version twice" ? "00000003.json" : "00000001 2.json"));
  }
  assert.equal((await entries(studioRoot)).length, 2);

  // Sound records in the wrong place: swapped, and in another resource's directory.
  writeFileSync(recordFile(studioRoot, 1), two);
  writeFileSync(recordFile(studioRoot, 2), one);
  await assertCodeAsync(entries(studioRoot), "INTEGRITY_FAILED");
  writeFileSync(recordFile(studioRoot, 1), one);
  writeFileSync(recordFile(studioRoot, 2), two);
  const other = newKey();
  mkdirSync(releases(studioRoot, other));
  copyFileSync(recordFile(studioRoot), recordFile(studioRoot, 1, other));
  await assertCodeAsync(entries(studioRoot, other), "INTEGRITY_FAILED");

  writeFileSync(recordFile(studioRoot), JSON.stringify({ schemaVersion: 2, anything: true }));
  await assertCodeAsync(publish(draft), "UNSUPPORTED_VERSION");
  if (process.getuid?.() !== 0) {
    chmodSync(recordFile(studioRoot), 0);
    await assertCodeAsync(publish(draft), "SOURCE_UNAVAILABLE");
  }
});

test("P03: a catalog that leads elsewhere through a link is refused", async (t) => {
  const { studioRoot, publish, draft } = await setting(t);
  const outside = temporaryDirectory(t);
  symlinkSync(outside, join(studioRoot, ".studio/catalog"));
  await assertCodeAsync(publish(draft), "PERMISSION_DENIED");
  await assertCodeAsync(previewPublish({ draft, studioRoot }), "PERMISSION_DENIED");
  assert.deepEqual(readdirSync(outside), []);
});

test("O02: a store that lies, loses, refuses or hides an error never leads to a record", async (t) => {
  const { studioRoot, draft } = await setting(t);
  const isBlob = (ref) => ref.kind === "blob";
  const drain = async (chunks) => { for await (const chunk of chunks) void chunk; };
  const cases = {
    "says it has everything": [(real) => ({ ...real, has: async () => true }), "SOURCE_UNAVAILABLE"],
    "drops what it is given": [(real) => ({ ...real, put: (_ref, chunks) => drain(chunks) }), "SOURCE_UNAVAILABLE"],
    "loses only the manifest": [(real) => ({ ...real, put: (ref, chunks) => (ref.kind === "manifest" ? drain(chunks) : real.put(ref, chunks)) }), "SOURCE_UNAVAILABLE"],
    "loses only the tree": [(real) => ({ ...real, put: (ref, chunks) => (ref.kind === "tree" ? drain(chunks) : real.put(ref, chunks)) }), "SOURCE_UNAVAILABLE"],
    "keeps other bytes": [(real) => ({ ...real, read: async function* (ref) { for await (const chunk of real.read(ref)) yield isBlob(ref) ? chunk.map((byte) => byte ^ 1) : chunk; } }), "INTEGRITY_FAILED"],
    "gives back too little": [(real) => ({ ...real, read: async function* (ref) { for await (const chunk of real.read(ref)) yield chunk.subarray(1); } }), "INTEGRITY_FAILED"],
    "gives back without end": [(real) => ({ ...real, read: async function* () { for (;;) yield Buffer.alloc(1000); } }), "INTEGRITY_FAILED"],
    "gives back nothing": [(real) => ({ ...real, read: async function* () {} }), "INTEGRITY_FAILED"],
    "refuses": [(real) => ({ ...real, put: async () => { throw systemError("ENOSPC"); } }), "SOURCE_UNAVAILABLE"],
    "breaks": [(real) => ({ ...real, has: async () => { throw new Error("secret detail"); } }), "UNKNOWN"],
  };
  for (const [name, [wrap, code]] of Object.entries(cases)) {
    const error = await publishDraft({ draft, studioRoot, sourceId, store: wrap(memoryStore()) }).then(() => assert.fail(name), (reason) => reason);
    assert.equal(error.code, code, `${name}: ${error.stack}`);
    assert.ok(!/secret detail|private/.test(JSON.stringify(error)));
    assert.ok(!existsSync(releases(studioRoot)), name);
  }
});

test("O02: content that is held but damaged is found on the next publish, and stored again", async (t) => {
  const { store, publish, draft } = await setting(t);
  await publish(draft);
  for (const name of [...store.content.keys()]) {
    const good = store.content.get(name);
    const bad = Buffer.concat([good.subarray(1), Buffer.from("x")]);
    store.content.set(name, bad);
    // A store that cannot repair it: taking the content is not enough, reading it back decides.
    const stubborn = { ...store, async put(ref, chunks) { await store.put(ref, chunks); store.content.set(name, bad); } };
    await assertCodeAsync(publish(draft, { store: stubborn }), "INTEGRITY_FAILED");
    assert.ok(store.content.get(name).equals(bad));
    assert.equal((await publish(draft)).status, "identical");
    assert.ok(store.content.get(name).equals(good));
  }
});

test("P03: a draft that changes between validation and storing is not published", async (t) => {
  const { studioRoot, store } = await setting(t);
  const outside = temporaryDirectory(t);
  writeFileSync(join(outside, "x"), "# Skill\n");
  const changes = {
    "other bytes": [(path) => writeFileSync(path, "# Skull\n"), "PLAN_STALE"],
    "shorter": [(path) => truncateSync(path, 2), "PLAN_STALE"],
    "endless": [(path) => writeFileSync(path, "x".repeat(2 ** 20)), "PLAN_STALE"],
    "gone": [(path) => rmSync(path), "PLAN_STALE"],
    // Even with the right bytes behind it.
    "a link": [(path) => { rmSync(path); symlinkSync(join(outside, "x"), path); }, "PLAN_STALE"],
    "another name": [(path) => linkSync(path, join(outside, "second-name")), "PLAN_STALE"],
  };
  for (const [name, [change, code]] of Object.entries(changes)) {
    const draft = draftDirectory(t, { files: { "SKILL.md": "# Skill\n" } });
    let isDone = false;
    // The first question to the store comes right after validation. A store that ignores a failing source is no way around.
    const careless = { ...store, async has(ref) { if (!isDone) { isDone = true; change(join(draft, "SKILL.md")); } return store.has(ref); } };
    const error = await publishDraft({ draft, studioRoot, sourceId, store: careless }).then(() => assert.fail(name), (reason) => reason);
    assert.equal(error.code, code, `${name}: ${error.stack}`);
    assert.ok(!existsSync(releases(studioRoot)), name);
  }
});

test("O02: when the disk fails, there is no record, or the failure is known not to matter", async (t) => {
  const isTemporary = (path) => String(path).includes(".json.tmp-");
  const failing = (method, code) => ({
    open: async (real, path, ...rest) => {
      const handle = await real(path, ...rest);
      if (isTemporary(path)) handle[method] = async () => { throw systemError(code); };
      return handle;
    },
  });
  const cases = {
    "full before the file": [{ open: (real, path, ...rest) => { if (isTemporary(path)) throw systemError("ENOSPC"); return real(path, ...rest); } }, "storageFull"],
    "full while writing": [{
      open: async (real, path, ...rest) => {
        const handle = await real(path, ...rest);
        if (isTemporary(path)) handle.writeFile = async (text) => { await handle.write(text.slice(0, 100)); throw systemError("ENOSPC"); };
        return handle;
      },
    }, "storageFull"],
    "flush fails": [failing("sync", "EIO"), "unreachable"],
    "link fails": [{ link: async () => { throw systemError("EIO"); } }, "unreachable"],
    "no directory": [{ mkdir: async () => { throw systemError("EACCES"); } }, "unreachable"],
  };
  for (const [name, [replacements, reason]] of Object.entries(cases)) {
    const { studioRoot, publish, draft } = await setting(t);
    const restore = faults(t, replacements);
    const error = await publish(draft).then(() => assert.fail(name), (failure) => failure);
    restore();
    assert.deepEqual([error.code, error.details], ["SOURCE_UNAVAILABLE", { reason }], `${name}: ${error.stack}`);
    assert.ok(!JSON.stringify(error).includes("private"));
    assert.deepEqual(existsSync(releases(studioRoot)) ? readdirSync(releases(studioRoot)) : [], [], name);
    assert.equal((await publish(draft)).status, "published", "and it works once the disk does");
  }

  // The record is in place, only its temporary name could not be removed.
  const { studioRoot, publish, draft } = await setting(t);
  const restore = faults(t, { rm: async () => { throw systemError("EIO"); } });
  const { status, record } = await publish(draft);
  restore();
  assert.equal(status, "published");
  assert.equal(readdirSync(releases(studioRoot)).length, 2);
  assert.deepEqual((await publish(draft)).record, record);
  assert.deepEqual(readdirSync(releases(studioRoot)), ["00000001.json"], "the next publish tidies up");
});

test("O02: a record that may not survive a power failure is not reported as published", async (t) => {
  const { studioRoot, publish, draft } = await setting(t);
  let isLinked = false;
  const restore = faults(t, {
    link: async (real, ...args) => { await real(...args); isLinked = true; },
    open: async (real, path, ...rest) => {
      const handle = await real(path, ...rest);
      if (isLinked && path === releases(studioRoot)) handle.sync = async () => { throw systemError("EIO"); };
      return handle;
    },
  });
  const error = await assertCodeAsync(publish(draft), "UNKNOWN");
  assert.equal(error.retryable, true);
  await assertCodeAsync(publish(draft), "UNKNOWN");
  restore();
  const [entry] = await entries(studioRoot);
  assert.deepEqual([(await publish(draft)).status, (await publish(draft)).record], ["identical", entry.record]);
});

test("O02: every step to the record is flushed, its text before it gets its name", async (t) => {
  const { studioRoot, publish, draft } = await setting(t);
  const events = [];
  const restore = faults(t, {
    link: async (real, ...args) => { await real(...args); events.push("link"); },
    open: async (real, path, ...rest) => {
      const handle = await real(path, ...rest);
      const flush = handle.sync.bind(handle);
      handle.sync = async () => { await flush(); events.push(String(path).includes(".json.tmp-") ? "text" : String(path)); };
      return handle;
    },
  });
  await publish(draft);
  restore();
  const parents = ["", ".studio", ".studio/catalog", ".studio/catalog/releases", `.studio/catalog/releases/${LIBRARY}`].map((path) => join(studioRoot, path));
  assert.deepEqual(events, [...parents, "text", "link", releases(studioRoot)]);
});

test("R01: processes publishing the same content at once agree on one record", async (t) => {
  const { studioRoot, draft } = await setting(t);
  const options = { studioRoot, sourceId, drafts: [draft] };
  const results = (await race(t, 4, "publish", () => options, WORKER)).flat();
  assert.deepEqual(results.map((result) => result.status).sort(), ["identical", "identical", "identical", "published"]);
  assert.equal(new Set(results.map((result) => result.record.releaseId)).size, 1);
  assert.deepEqual(readdirSync(releases(studioRoot)), ["00000001.json"]);
});

test("R01: processes publishing different content under one version: one wins, the others conflict", async (t) => {
  const { studioRoot } = await setting(t);
  const drafts = Array.from({ length: 4 }, (_, index) => draftDirectory(t, { files: { "SKILL.md": `# ${index}\n` } }));
  const results = (await race(t, 4, "publish", (index) => ({ studioRoot, sourceId, drafts: [drafts[index]] }), WORKER)).flat();
  assert.deepEqual(results.map((result) => result.status).sort(), [...Array(3).fill("IDENTITY_CONFLICT"), "published"]);
  assert.deepEqual((await entries(studioRoot)).map((entry) => entry.record), [results.find((result) => result.record).record]);
});

test("R01: processes publishing many versions at once lose none and cross none", async (t) => {
  const { studioRoot } = await setting(t);
  // Each process has four versions of its own. They disagree on the kind, and only one kind can win.
  const kinds = ["skill", "asset", "skill", "asset"];
  const drafts = kinds.map((kind, process) => [0, 1, 2, 3].map((patch) => versionOf(t, `${process}.0.${patch}`, { kind })));
  const results = await race(t, 4, "publish", (index) => ({ studioRoot, sourceId, drafts: drafts[index] }), WORKER);
  const all = await entries(studioRoot);
  const winner = all[0].kind;
  assert.ok(all.every((entry) => entry.kind === winner));
  results.forEach((outcomes, index) => assert.deepEqual(outcomes.map((outcome) => outcome.status), Array(4).fill(kinds[index] === winner ? "published" : "IDENTITY_CONFLICT")));
  assert.equal(all.length, 8);
  assert.deepEqual(all.map((entry) => entry.record.releaseId).sort(), results.flat().flatMap((outcome) => outcome.record?.releaseId ?? []).sort());
});

const STEPS_BEFORE_RECORD = [
  "before blob", "inside blob", "after blob", "after tree", "after manifest", "checking manifest", "made catalog", "made res", "temporary file created", "record half written", "before the link",
];
const STEPS_AFTER_RECORD = ["after the link", "temporary file removed", "before the directory is flushed"];

test("R02: a publish killed at any step leaves no record or a complete one, and a restart finishes it", async (t) => {
  const kill = async (stopAt) => {
    const { studioRoot, publish, draft } = await setting(t);
    const worker = startWorker(t, "publish", { studioRoot, sourceId, drafts: [draft], stopAt }, WORKER);
    await worker.next();
    worker.go();
    assert.equal(await worker.next(), stopAt);
    assert.equal((await worker.kill()).signal, "SIGKILL");
    const isRecorded = STEPS_AFTER_RECORD.includes(stopAt);
    const { entries: found, leftovers } = await readReleaseLog(studioRoot, KEY);
    assert.equal(found.length, isRecorded ? 1 : 0, stopAt);
    const leavesFile = ["temporary file created", "record half written", "before the link", "after the link"].includes(stopAt);
    assert.equal(leftovers.length, leavesFile ? 1 : 0, stopAt);
    const { status, record } = await publish(draft);
    assert.equal(status, isRecorded ? "identical" : "published", stopAt);
    if (isRecorded) assert.deepEqual(record, found[0].record);
    assert.deepEqual(readdirSync(releases(studioRoot)), ["00000001.json"], stopAt);
  };
  const steps = [...STEPS_BEFORE_RECORD, ...STEPS_AFTER_RECORD];
  // A few processes at a time: this machine may be busy.
  for (let start = 0; start < steps.length; start += 4) await Promise.all(steps.slice(start, start + 4).map(kill));
});

test("R02: a temporary file whose number is still free may be in use, and stays", async (t) => {
  const { studioRoot, publish, draft } = await setting(t);
  await publish(draft);
  const name = (sequence) => `.0000000${sequence}.json.tmp-01234567-89ab-4cde-8f01-23456789abcd`;
  // Complete and valid-looking, and still not a release.
  for (const sequence of [1, 2, 3]) writeFileSync(join(releases(studioRoot), name(sequence)), readFileSync(recordFile(studioRoot)));
  assert.equal((await entries(studioRoot)).length, 1);
  await publish(draft);
  assert.deepEqual(readdirSync(releases(studioRoot)).sort(), [name(2), name(3), "00000001.json"]);
  await publish(versionOf(t, "1.0.1"));
  assert.deepEqual(readdirSync(releases(studioRoot)).sort(), [name(3), "00000001.json", "00000002.json"]);
});

test("R02: damage in another resource does not stop a release, and is not passed over in silence", async (t) => {
  const { studioRoot, publish, draft } = await setting(t);
  await publish(draft);
  writeFileSync(recordFile(studioRoot), "{}");
  const result = await publish(draftDirectory(t, { manifest: { identity: { ...newKey(), slug: "other" } } }));
  assert.deepEqual([result.status, rules(result.warnings)], ["published", ["slug.notChecked"]]);
});
