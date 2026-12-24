// ST-103: who may publish. The answer comes from this machine's configuration, and whatever is wrong with that means no.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../src/index.ts";
import { approveSource, changeLifecycle, previewPublish, publishDraft, readReleaseLog, readResource, readSources, withdrawSource } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { race, temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { KEY, LIBRARY, SOURCE, approvedStudio, draftDirectory, stateOf, writeFiles } from "./support/drafts.mjs";
import { faults, systemError } from "./support/fs-faults.mjs";
import { REGISTRY_WORKER, assertDamageIsFound, assertLinksAreRefused, assertSurvivesInterruption, fileName, rewritten } from "./support/logs.mjs";
import { memoryStore } from "./support/memory-store.mjs";

const { sourceId } = SOURCE;
const PATH = ".studio/local/sources";
const files = (studioRoot) => readdirSync(join(studioRoot, PATH)).sort();
const publish = (studioRoot, draft, changes) => publishDraft({ studioRoot, draft, sourceId, store: memoryStore(), ...changes });
const published = async (studioRoot) => (await readReleaseLog(studioRoot, KEY)).entries.length;
const isTemporary = (path, area) => String(path).includes(`/${area}/`) && String(path).includes(".json.tmp-");

test("R04: approving, changing and withdrawing a source", async (t) => {
  const studioRoot = temporaryDirectory(t);
  assert.deepEqual([await readSources(studioRoot), readdirSync(studioRoot)], [[], []]);
  const first = await approveSource({ studioRoot, ...SOURCE, allow: ["publish", "lifecycle"] });
  const { changedAt, ...source } = first.source;
  assert.ok(Math.abs(Date.parse(changedAt) - Date.now()) < 600_000);
  assert.deepEqual([first.status, source], ["changed", { ...SOURCE, type: "local", status: "approved", allow: ["lifecycle", "publish"] }]);
  const before = stateOf(studioRoot);
  const again = await approveSource({ studioRoot, ...SOURCE, allow: ["lifecycle", "publish"] });
  assert.deepEqual([again, stateOf(studioRoot)], [{ ...first, status: "unchanged" }, before]);

  // The new list replaces the old one.
  assert.deepEqual((await approveSource({ studioRoot, ...SOURCE, allow: ["publish"] })).source.allow, ["publish"]);
  const withdrawn = await withdrawSource({ studioRoot, sourceId });
  assert.deepEqual([withdrawn.status, withdrawn.source.status, withdrawn.source.allow], ["changed", "withdrawn", []]);
  assert.equal((await withdrawSource({ studioRoot, sourceId })).status, "unchanged");
  assert.equal((await approveSource({ studioRoot, ...SOURCE, allow: ["publish"] })).status, "changed");
  assert.deepEqual(files(studioRoot), [1, 2, 3, 4].map(fileName));
  const entry = JSON.parse(readFileSync(join(studioRoot, PATH, fileName(3))));
  assert.deepEqual([entry.change.action, entry.change.sourceId, entry.change.eventId.slice(0, 4)], ["withdraw", sourceId, "evt_"]);
});

test("R04: a source keeps its library, and remote sources cannot be approved", async (t) => {
  const studioRoot = await approvedStudio(t);
  const before = stateOf(studioRoot);
  const error = await assertCodeAsync(approveSource({ studioRoot, sourceId, libraryId: createId("library"), allow: ["publish"] }), "IDENTITY_CONFLICT");
  assert.equal(error.details.reason, "duplicateId");
  for (const type of ["git", "oci"]) {
    const unsupported = await assertCodeAsync(approveSource({ studioRoot, sourceId: createId("source"), libraryId: LIBRARY, type, allow: ["publish"] }), "UNSUPPORTED_CAPABILITY");
    assert.deepEqual(unsupported.details, { capability: `source.${type}` });
  }
  const good = { sourceId: createId("source"), libraryId: LIBRARY, allow: ["publish"] };
  for (const wrong of [{ allow: [] }, { allow: ["all"] }, { allow: ["publish", "publish"] }, { allow: "publish" }, { allow: undefined }, { type: "ftp" }, { type: null }, { type: "project" }, { libraryId: sourceId }, { libraryId: undefined }, { sourceId: "../x" }, { sourceId: undefined }]) {
    await assertCodeAsync(approveSource({ studioRoot, ...good, ...wrong }), "INVALID_SCHEMA");
  }
  await assertCodeAsync(withdrawSource({ studioRoot, sourceId: "src_1" }), "INVALID_SCHEMA");
  await assertCodeAsync(withdrawSource({ studioRoot, sourceId: createId("source") }), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(stateOf(studioRoot), before);
  await assertCodeAsync(readSources(join(studioRoot, "none")), "NOT_FOUND_OR_DENIED");
});

test("R04: what a source may do is decided on the disk, before anything is written", async (t) => {
  const studioRoot = temporaryDirectory(t);
  const store = memoryStore();
  const draft = draftDirectory(t);
  const release = { ...KEY, version: "1.0.0" };
  const attempts = {
    publish: () => publish(studioRoot, draft, { store }),
    preview: () => previewPublish({ studioRoot, draft, sourceId }),
    lifecycle: () => changeLifecycle({ studioRoot, sourceId, release, state: "yanked" }),
  };
  const assertDenied = async (names) => {
    const before = stateOf(studioRoot);
    for (const name of names) assert.equal((await assertCodeAsync(attempts[name](), "PERMISSION_DENIED")).details.reason, "policy", name);
    assert.deepEqual([stateOf(studioRoot), store.content.size], [before, 0]);
  };
  await assertDenied(["publish", "preview", "lifecycle"]);
  // Another source's approval is nobody else's.
  await approveSource({ studioRoot, sourceId: createId("source"), libraryId: LIBRARY, allow: ["publish", "lifecycle"] });
  await assertDenied(["publish", "preview", "lifecycle"]);
  // Nor is an approval for another library.
  const elsewhere = createId("source");
  await approveSource({ studioRoot, sourceId: elsewhere, libraryId: createId("library"), allow: ["publish", "lifecycle"] });
  await assertCodeAsync(changeLifecycle({ studioRoot, sourceId: elsewhere, release, state: "yanked" }), "PERMISSION_DENIED");
  await approveSource({ studioRoot, ...SOURCE, allow: ["lifecycle"] });
  await assertDenied(["publish", "preview"]);
  await assertCodeAsync(attempts.lifecycle(), "NOT_FOUND_OR_DENIED");
  await approveSource({ studioRoot, ...SOURCE, allow: ["publish"] });
  await assertDenied(["lifecycle"]);
  await withdrawSource({ studioRoot, sourceId });
  await assertDenied(["publish", "preview", "lifecycle"]);
  await approveSource({ studioRoot, ...SOURCE, allow: ["publish"] });
  assert.equal((await attempts.publish()).status, "published");
  // Not even to say that nothing would change.
  await withdrawSource({ studioRoot, sourceId });
  await assertCodeAsync(attempts.publish(), "PERMISSION_DENIED");
});

test("R04: nothing in a draft or the catalog approves anything", async (t) => {
  const approved = await approvedStudio(t);
  const text = readFileSync(join(approved, PATH, fileName(1)), "utf8");
  const studioRoot = temporaryDirectory(t);
  writeFiles(studioRoot, { [`.studio/catalog/local/sources/${fileName(1)}`]: text, [`library/${PATH}/${fileName(1)}`]: text });
  const draft = draftDirectory(t, { files: { "SKILL.md": "x", [`${PATH}/${fileName(1)}`]: text } });
  await assertCodeAsync(publish(studioRoot, draft), "PERMISSION_DENIED");
  assert.deepEqual(await readSources(studioRoot), []);
});

test("R04: a source of another type, however it got there, is unsupported", async (t) => {
  const studioRoot = await approvedStudio(t);
  const file = join(studioRoot, PATH, fileName(1));
  for (const type of ["git", "oci"]) {
    writeFileSync(file, rewritten(readFileSync(file, "utf8"), ({ change }) => { change.type = type; }));
    assert.deepEqual((await assertCodeAsync(publish(studioRoot, draftDirectory(t)), "UNSUPPORTED_CAPABILITY")).details, { capability: `source.${type}` });
  }
  // One that belongs to a project has to say to which.
  writeFileSync(file, rewritten(readFileSync(file, "utf8"), ({ change }) => { change.type = "project"; }));
  await assertCodeAsync(publish(studioRoot, draftDirectory(t)), "INTEGRITY_FAILED");
});

test("R04: a damaged configuration is an error, never an empty or a generous one", async (t) => {
  const studioRoot = await approvedStudio(t, { sourceId: createId("source"), libraryId: LIBRARY });
  const draft = draftDirectory(t);
  const attempts = [
    () => readSources(studioRoot), () => publish(studioRoot, draft), () => previewPublish({ studioRoot, draft, sourceId }), () => withdrawSource({ studioRoot, sourceId }),
    () => approveSource({ studioRoot, ...SOURCE, allow: ["publish"] }), () => changeLifecycle({ studioRoot, sourceId, release: { ...KEY, version: "1.0.0" }, state: "yanked" }),
  ];
  await assertDamageIsFound(studioRoot, PATH, attempts);
  await assertLinksAreRefused(t, studioRoot, PATH, attempts);
  assert.equal((await readSources(studioRoot)).length, 2, "everything was put back");

  // Entries that contradict each other: a withdrawal of nothing, and a source that moves to another library.
  const [first, second] = [1, 2].map((sequence) => join(studioRoot, PATH, fileName(sequence)));
  const [one, two] = [first, second].map((file) => readFileSync(file, "utf8"));
  writeFileSync(second, rewritten(two, (body) => { const { eventId, recordedAt } = body.change; body.change = { eventId, recordedAt, action: "withdraw", sourceId: createId("source") }; }));
  await assertCodeAsync(readSources(studioRoot), "INTEGRITY_FAILED");
  writeFileSync(second, rewritten(one, (body) => { body.sequence = 2; body.change.libraryId = createId("library"); }));
  await assertCodeAsync(readSources(studioRoot), "INTEGRITY_FAILED");
  writeFileSync(second, two);

  // Without any of it, nobody may do anything.
  rmSync(join(studioRoot, ".studio/local"), { recursive: true });
  await assertCodeAsync(publish(studioRoot, draft), "PERMISSION_DENIED");
});

test("O02: a change of the sources that is interrupted anywhere happened or did not", async (t) => {
  withoutFlushes(t);
  const read = async (studioRoot) => JSON.stringify((await readSources(studioRoot)).map(({ status, allow }) => [status, allow]));
  const approval = { ...SOURCE, allow: ["publish"] };
  const log = (count) => (studioRoot, message) => assert.deepEqual(files(studioRoot), Array.from({ length: count }, (_, index) => fileName(index + 1)), message);
  const steps = await assertSurvivesInterruption(t, {
    prepare: () => temporaryDirectory(t), work: (studioRoot) => approveSource({ studioRoot, ...approval }), job: ["approve", approval], read, old: "[]", next: '[["approved",["publish"]]]', verify: log(1),
  });
  assert.deepEqual(steps, [
    "mkdir .studio", "sync <root>", "mkdir .studio/local", "sync .studio", "mkdir sources", "sync .studio/local", "create sources/.00000001.json.tmp", "write sources/.00000001.json.tmp", "write the rest sources/.00000001.json.tmp",
    "sync sources/.00000001.json.tmp", "link sources/.00000001.json.tmp sources/00000001.json", "rm sources/.00000001.json.tmp", "sync sources",
  ]);
  await assertSurvivesInterruption(t, {
    prepare: () => approvedStudio(t), work: (studioRoot) => withdrawSource({ studioRoot, sourceId }), job: ["withdraw", { sourceId }], read, old: '[["approved",["lifecycle","publish"]]]', next: '[["withdrawn",[]]]', verify: log(2),
  });
});

test("O02: a withdrawal that may not survive a power failure is not reported as done", async (t) => {
  const studioRoot = await approvedStudio(t);
  let isLinked = false;
  const restore = faults(t, {
    link: async (real, ...args) => { await real(...args); isLinked = true; },
    open: async (real, path, ...rest) => {
      const handle = await real(path, ...rest);
      if (isLinked && path === join(studioRoot, PATH)) handle.sync = async () => { throw systemError("EIO"); };
      return handle;
    },
  });
  for (let count = 0; count < 2; count += 1) assert.equal((await assertCodeAsync(withdrawSource({ studioRoot, sourceId }), "UNKNOWN")).retryable, true);
  restore();
  assert.equal((await withdrawSource({ studioRoot, sourceId })).status, "unchanged");
});

test("R04: processes changing the sources at once lose no change", async (t) => {
  const studioRoot = await approvedStudio(t);
  const own = Array.from({ length: 4 }, () => Array.from({ length: 3 }, () => createId("source")));
  const results = await race(t, 4, "run", (index) => ({
    studioRoot,
    work: own[index].flatMap((id, round) => [
      ["approve", { sourceId: id, libraryId: LIBRARY, allow: ["publish"] }],
      // All of them also pull at the same source.
      index % 2 === 0 ? ["withdraw", { sourceId }] : ["approve", { ...SOURCE, allow: ["publish"] }],
      ...(round === 0 ? [["withdraw", { sourceId: id }]] : []),
    ]),
  }), REGISTRY_WORKER);
  const outcomes = results.flat();
  assert.ok(outcomes.every(({ status }) => status === "changed" || status === "unchanged"), JSON.stringify(outcomes));
  assert.equal(files(studioRoot).length, 1 + outcomes.filter(({ status }) => status === "changed").length);
  const sources = new Map((await readSources(studioRoot)).map((source) => [source.sourceId, source.status]));
  assert.equal(sources.size, 13);
  for (const ids of own) assert.deepEqual(ids.map((id) => sources.get(id)), ["withdrawn", "approved", "approved"]);
});

test("R04: an approval withdrawn while a release or an event is being written stops it", async (t) => {
  const draft = draftDirectory(t);
  const release = { ...KEY, version: "1.0.0" };
  const next = draftDirectory(t, { manifest: { version: "1.1.0" } });
  const cases = [
    ["releases", (studioRoot) => publish(studioRoot, next), async (studioRoot) => await published(studioRoot) === 2],
    ["events", (studioRoot) => changeLifecycle({ studioRoot, sourceId, release, state: "revoked" }), async (studioRoot) => (await readResource(studioRoot, KEY)).releases[0].lifecycle === "revoked"],
  ];
  for (const [area, work, isDone] of cases) {
    // Everything is written and flushed under its temporary name; only the link is left.
    const early = await approvedStudio(t);
    await publish(early, draft);
    let restore = faults(t, {
      open: async (real, path, ...rest) => {
        const handle = await real(path, ...rest);
        if (isTemporary(path, area) && rest[0] === "r") { restore(); await withdrawSource({ studioRoot: early, sourceId }); }
        return handle;
      },
    });
    await assertCodeAsync(work(early), "PERMISSION_DENIED");
    assert.equal(await isDone(early), false, area);
    const directory = join(early, ".studio/catalog", area, KEY.libraryId, KEY.resourceId);
    assert.deepEqual(readdirSync(directory), area === "releases" ? [fileName(1)] : [], "no trace of it");

    // The window that remains (M1-ADR-0024): within the last step it is too late.
    const late = await approvedStudio(t);
    await publish(late, draft);
    restore = faults(t, { link: async (real, from, to) => { if (isTemporary(from, area)) { restore(); await withdrawSource({ studioRoot: late, sourceId }); } return real(from, to); } });
    await work(late);
    assert.equal(await isDone(late), true, area);
  }
});

test("R04: processes publishing while the approval is withdrawn: all before, none after", async (t) => {
  const studioRoot = await approvedStudio(t);
  const drafts = Array.from({ length: 3 }, (_, process) => Array.from({ length: 6 }, (_, patch) => draftDirectory(t, { manifest: { version: `${process}.0.${patch}` } })));
  const results = await race(t, 4, "run", (index) => ({
    // The fourth lets them get going by approving others first.
    studioRoot, work: index < 3 ? drafts[index].map((draft) => ["publish", { sourceId, draft }])
      : [...Array.from({ length: 4 }, () => ["approve", { sourceId: createId("source"), libraryId: LIBRARY, allow: ["publish"] }]), ["withdraw", { sourceId }]],
  }), REGISTRY_WORKER);
  assert.equal(results[3].at(-1).status, "changed");
  let count = 0;
  for (const outcomes of results.slice(0, 3)) {
    const statuses = outcomes.map(({ status }) => status);
    const done = statuses.filter((status) => status === "published").length;
    assert.deepEqual(statuses, [...Array(done).fill("published"), ...Array(6 - done).fill("PERMISSION_DENIED")]);
    count += done;
  }
  assert.equal(existsSync(join(studioRoot, ".studio/catalog")) ? await published(studioRoot) : 0, count);
  await assertCodeAsync(publish(studioRoot, drafts[0][5]), "PERMISSION_DENIED");
});
