// ST-105: what a project may read (M1-ADR-0027): grants, search, the snapshot, and opening a release.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { StudioError, createId } from "../src/index.ts";
import { grantRead, openRelease, openReleases, readCatalogSnapshot, readGrants, readReleaseLog, readableLibraries, revokeGrant, searchRegistry, withdrawSource } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { POLICY } from "./support/catalogs.mjs";
import { startWorker } from "./support/databases.mjs";
import { objectPath } from "./support/disk-stores.mjs";
import { stateOf } from "./support/drafts.mjs";
import { faults } from "./support/fs-faults.mjs";
import { REGISTRY_WORKER, assertDamageIsFound, assertLinksAreRefused, fileName, rewritten } from "./support/logs.mjs";
import { projectSetting, textOf } from "./support/projects.mjs";

const GRANTS = ".studio/local/grants";

/** What projects read, by name, and how one lets another read. */
function rights({ studioRoot, projects, libraries }) {
  const nameOf = (libraryId) => Object.keys(libraries).find((name) => libraries[name] === libraryId);
  return {
    sees: async (project) => [...await readableLibraries(studioRoot, projects[project])].map(nameOf).sort().join(),
    grant: async (reader, owner, expiresAt) => (await grantRead({ studioRoot, readerId: projects[reader], ownerId: projects[owner], expiresAt })).grant,
    revoke: ({ grantId }) => revokeGrant({ studioRoot, grantId }),
  };
}

test("R04: another project's library is read only while a grant says so, by the one it was given to", async (t) => {
  const setting = await projectSetting(t);
  const { studioRoot, projects } = setting;
  const { sees, grant, revoke } = rights(setting);
  const all = async () => [await sees("a"), await sees("b"), await sees("c")];
  const own = ["a,shared", "b,shared", "c,shared"];
  assert.deepEqual(await all(), own, "nothing by default");
  const first = await grant("b", "a");
  assert.deepEqual(first, { grantId: first.grantId, readerId: projects.b, ownerId: projects.a, status: "inForce" });
  assert.deepEqual(await all(), ["a,shared", "a,b,shared", "c,shared"], "not the other way round");
  const second = await grant("c", "b");
  assert.deepEqual(await all(), ["a,shared", "a,b,shared", "b,c,shared"], "and not handed on");

  const before = stateOf(studioRoot);
  assert.deepEqual([await grant("b", "a"), stateOf(studioRoot)], [first, before], "the same again is the same grant");
  assert.deepEqual([(await revoke(first)).status, await all()], ["changed", ["a,shared", "b,shared", "b,c,shared"]]);
  assert.deepEqual([(await revoke(first)).status, (await readGrants(studioRoot)).map(({ grantId, status }) => [grantId, status])], ["unchanged", [[first.grantId, "withdrawn"], [second.grantId, "inForce"]]]);
  const again = await grant("b", "a");
  assert.notEqual(again.grantId, first.grantId);
  assert.equal(await sees("b"), "a,b,shared");

  const state = stateOf(studioRoot);
  for (const [reader, owner, expiresAt] of [["a", "a"], ["a", "b", "2030-01-01"], ["a", "b", "2020-01-01T00:00:00Z"], ["a", "b", null]]) await assertCodeAsync(grant(reader, owner, expiresAt), "INVALID_SCHEMA");
  for (const options of [{ readerId: createId("project"), ownerId: projects.a }, { readerId: projects.a, ownerId: createId("project") }]) await assertCodeAsync(grantRead({ studioRoot, ...options }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(revoke({ grantId: createId("grant") }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(revoke({ grantId: "grant_1" }), "INVALID_SCHEMA");
  await assertCodeAsync(readableLibraries(studioRoot, createId("project")), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(readableLibraries(studioRoot, undefined), "INVALID_SCHEMA");
  assert.deepEqual(stateOf(studioRoot), state);
});

test("R04: a grant ends with its time, and says nothing more than it says", async (t) => {
  const setting = await projectSetting(t, ["a", "b"]);
  const { studioRoot } = setting;
  const { sees, grant, revoke } = rights(setting);
  const now = Date.parse("2030-01-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const short = await grant("b", "a", "2030-01-01T00:01:00Z");
  t.mock.timers.setTime(now + 59_999);
  assert.equal(await sees("b"), "a,b,shared");
  t.mock.timers.setTime(now + 60_000);
  assert.deepEqual([await sees("b"), (await readGrants(studioRoot))[0].status], ["b,shared", "lapsed"]);
  // Withdrawing one leaves the other.
  const long = await grant("b", "a", "2031-01-01T00:00:00Z");
  await grant("b", "a");
  await revoke(short);
  await revoke(long);
  assert.equal(await sees("b"), "a,b,shared");

  // Sound entries that nobody here writes: they allow nothing about reading.
  const file = join(studioRoot, GRANTS, fileName(3));
  const text = readFileSync(file, "utf8");
  assert.equal(JSON.parse(text).change.action, "grant");
  for (const change of [{ permissions: ["project.read"] }, { permissions: [] }, { permissions: ["scope.readAll"] }, { sourcePolicyDigest: `sha256:${"0".repeat(64)}` }]) {
    writeFileSync(file, rewritten(text, (body) => { Object.assign(body.change.grant, change); }));
    assert.deepEqual([await sees("b"), (await readGrants(studioRoot))[2].status], ["b,shared", "lapsed"], JSON.stringify(change));
  }
});

test("R04: damaged grants are an error, never access, and no grants are none", async (t) => {
  const setting = await projectSetting(t, ["a", "b"]);
  const { studioRoot, store, projects, add } = setting;
  const { sees, grant, revoke } = rights(setting);
  const release = await add("a");
  const given = await grant("b", "a");
  await revoke(given);
  const projectId = projects.b;
  const attempts = [
    () => readableLibraries(studioRoot, projectId), () => readGrants(studioRoot), () => openRelease({ studioRoot, store, projectId, release }), () => searchRegistry({ studioRoot, store, projectId }),
    () => readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId }), () => grant("b", "a"), () => revoke(given),
  ];
  await assertDamageIsFound(studioRoot, GRANTS, attempts);
  await assertLinksAreRefused(t, studioRoot, GRANTS, attempts.slice(0, 3));

  // Entries that cannot follow each other, and a grant for a project that nobody registered.
  const [one, two] = [1, 2].map((sequence) => readFileSync(join(studioRoot, GRANTS, fileName(sequence)), "utf8"));
  const second = join(studioRoot, GRANTS, fileName(2));
  for (const text of [rewritten(one, (body) => { body.sequence = 2; }), rewritten(two, (body) => { body.change.grantId = createId("grant"); })]) {
    writeFileSync(second, text);
    await assertCodeAsync(readableLibraries(studioRoot, projectId), "INTEGRITY_FAILED");
  }
  rmSync(second);
  for (const change of [{ subjectId: createId("actor") }, { scopeId: createId("scope") }]) {
    writeFileSync(join(studioRoot, GRANTS, fileName(1)), rewritten(one, (body) => { Object.assign(body.change.grant, change); }));
    await assertCodeAsync(readableLibraries(studioRoot, projectId), "INTEGRITY_FAILED");
  }
  rmSync(join(studioRoot, GRANTS), { recursive: true });
  assert.equal(await sees("b"), "b,shared");
});

/** Everything a project can ask for about a release, as text. */
const publicError = async (promise) => {
  const error = await promise.then(() => assert.fail("opened"), (reason) => reason);
  assert.ok(error instanceof StudioError, error?.stack);
  return JSON.stringify([error.message, error.toPublic(), Object.keys(error)]);
};

test("R04: what is hidden and what is not there get the same answer, whatever its state", async (t) => {
  const setting = await projectSetting(t, ["a", "b"]);
  const { studioRoot, store, projects, libraries, add, set, open } = setting;
  const [hidden, revoked, damaged] = [await add("a"), await add("a"), await add("a")];
  const mine = await add("shared", { files: { "SKILL.md": "x", "docs/a.md": "x" } });
  await set("a", revoked, "revoked");
  writeFileSync(join(studioRoot, ".studio/catalog/releases", damaged.libraryId, damaged.resourceId, fileName(1)), "x");
  const missing = [
    { ...hidden, libraryId: createId("library") }, { ...hidden, resourceId: createId("resource") }, { ...hidden, version: "9.0.0" },
    { ...mine, resourceId: createId("resource") }, { ...mine, version: "9.0.0" },
  ];
  const expected = await publicError(open("b", missing[0]));
  assert.match(expected, /NOT_FOUND_OR_DENIED/);
  for (const release of [hidden, revoked, damaged, ...missing]) assert.equal(await publicError(open("b", release)), expected);
  const opened = await open("b", mine);
  for (const path of ["none", "docs", "resource.yaml", "../SKILL.md", "", "__proto__", undefined]) assert.equal(await publicError(textOf(opened, path)), expected, path);
  const search = (libraryId) => searchRegistry({ studioRoot, store, projectId: projects.b, libraries: [libraryId], all: true });
  assert.deepEqual([await search(libraries.a), await search(createId("library"))], Array(2).fill({ resources: [], problems: [] }));
  // Its own project, and the owner of the Studio, are told what is wrong.
  for (const reader of ["a", null]) await assertCodeAsync(open(reader, damaged), "INTEGRITY_FAILED");
});

test("R04: nothing that happens in another project's library changes any answer to this one", async (t) => {
  const setting = await projectSetting(t, ["a", "b"]);
  const { studioRoot, store, projects, libraries, add, set } = setting;
  const metadata = (description) => ({ metadata: { name: "Sample", description, tags: [] } });
  await add("shared", { slug: "x", ...metadata("alpha alpha alpha beta") });
  await add("b", { slug: "y", ...metadata("alpha beta beta beta") });
  await add("b", { slug: "z-alpha-beta", ...metadata("") });
  const projectId = projects.b;
  const answers = async () => JSON.stringify([
    await readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId }), await searchRegistry({ studioRoot, store, projectId, text: "alpha beta" }), await searchRegistry({ studioRoot, store, projectId, all: true }),
  ]);
  const everything = (query) => searchRegistry({ studioRoot, store, libraries: Object.values(libraries), text: "alpha beta", ...query });
  const before = await answers();
  const [, found] = JSON.parse(before);
  assert.deepEqual(found.resources.map(({ slug }) => slug), ["z-alpha-beta", "x", "y"], "the name first, then by slug");

  const releases = [];
  for (let count = 0; count < 4; count += 1) releases.push(await add("a", metadata("alpha")));
  // Enough of one word to change what a word is worth over all libraries.
  assert.deepEqual((await everything()).resources.map(({ slug }) => slug).filter((slug) => slug !== "z-alpha-beta"), ["y", "x"]);
  assert.equal(await answers(), before);
  await set("a", releases[0], "revoked");
  await set("a", releases[1], "yanked");
  writeFileSync(join(studioRoot, ".studio/catalog/releases", libraries.a, releases[2].resourceId, fileName(1)), "x");
  mkdirSync(join(studioRoot, ".studio/catalog/releases", libraries.a, "res_x"));
  await withdrawSource({ studioRoot, sourceId: setting.sources.a });
  assert.equal((await everything()).problems.length, 2);
  assert.equal(await answers(), before);

  // What may concern every library names none, and is not kept back.
  mkdirSync(join(studioRoot, ".studio/catalog/releases/lib_x"));
  const { snapshot, problems } = await readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId });
  assert.deepEqual([problems.map((problem) => Object.keys(problem)), snapshot.sources.some(({ complete }) => complete)], [[["error"]], false]);
  assert.deepEqual((await searchRegistry({ studioRoot, store, projectId })).problems, problems);
});

test("R04: a release is opened by its name only, and permission and state are looked at again for each file", async (t) => {
  const setting = await projectSetting(t, ["a", "b"]);
  const { studioRoot, store, projects, sources, add, set, open } = setting;
  const { grant, revoke } = rights(setting);
  const files = { "SKILL.md": "secret of a", "docs/notes.md": "more" };
  const release = await add("a", { files });
  const mine = await add("b", { files: { "SKILL.md": "mine" } });
  const [{ record }] = (await readReleaseLog(studioRoot, release)).entries;
  const own = await open("a", release);
  assert.deepEqual([own.record, own.lifecycle, own.source.projectId, own.manifest.identity.resourceId], [record, "published", projects.a, release.resourceId]);
  assert.deepEqual([own.tree.entries.map(({ path }) => path), await textOf(own, "SKILL.md"), await textOf(own, "docs/notes.md")], [["SKILL.md", "docs/notes.md"], ...Object.values(files)]);

  // No digest helps, neither in place of the name nor put into what was opened.
  const { revisionDigest } = record;
  for (const wrong of [revisionDigest, { revisionDigest }, { ...release, version: revisionDigest }, { ...release, revisionDigest }, { ...mine, version: undefined }, null]) await assertCodeAsync(open("b", wrong), "INVALID_SCHEMA");
  const opened = await open("b", mine);
  opened.tree.entries[0].blobDigest = own.tree.entries[0].blobDigest;
  opened.tree.entries[0].sizeBytes = own.tree.entries[0].sizeBytes;
  assert.equal(await textOf(opened, "SKILL.md"), "mine");
  // Who reads has to be said: leaving it out is not the owner.
  await assertCodeAsync(openRelease({ studioRoot, store, release }), "INVALID_SCHEMA");
  assert.equal(await textOf(await open(null, release), "SKILL.md"), "secret of a");

  const lent = await grant("b", "a");
  const borrowed = await open("b", release);
  const kept = borrowed.read("SKILL.md");
  assert.equal(await textOf(borrowed, "SKILL.md"), "secret of a");
  await revoke(lent);
  await assertCodeAsync(textOf(borrowed, "docs/notes.md"), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(kept.next(), "NOT_FOUND_OR_DENIED");

  // As for a lock (M0-ADR-0015): what is no longer offered can still be read, what is revoked cannot.
  for (const state of ["deprecated", "yanked", "archived"]) {
    await set("a", release, state);
    assert.equal((await open("a", release)).lifecycle, state);
  }
  await set("a", release, "published");
  await withdrawSource({ studioRoot, sourceId: sources.a });
  const withdrawn = await open("a", release);
  assert.deepEqual([withdrawn.lifecycle, withdrawn.source.status, await textOf(withdrawn, "SKILL.md")], ["yanked", "withdrawn", "secret of a"]);
  await set("b", mine, "revoked");
  for (const attempt of [() => open("b", mine), () => textOf(opened, "SKILL.md")]) assert.equal((await assertCodeAsync(attempt(), "PERMISSION_DENIED")).details.reason, "policy");
  assert.equal((await open(null, mine)).lifecycle, "revoked", "the owner can still look at it");
});

test("R04: several releases are opened together or not at all, and all their files are read after one question, until it is asked again", async (t) => {
  const setting = await projectSetting(t, ["a", "b"]);
  const { studioRoot, store, projects, add, set } = setting;
  const { grant, revoke } = rights(setting);
  const [lent, mine] = [await add("a", { files: { "SKILL.md": "a", "docs/more.md": "b" } }), await add("shared", { files: { "SKILL.md": "c" } })];
  const openAll = (...releases) => openReleases({ studioRoot, store, projectId: projects.b, releases });
  const textFrom = (readFile, index, path) => textOf({ read: () => readFile(index, path) }, path);
  await assertCodeAsync(openAll(mine, lent), "NOT_FOUND_OR_DENIED");
  const given = await grant("b", "a");
  const names = [{ ...lent }, { ...mine }];
  const opened = await openAll(...names);
  assert.deepEqual(opened.releases.map(({ manifest }) => manifest.identity.resourceId), [lent.resourceId, mine.resourceId], "in the order of the request");
  const readFile = await opened.permit();
  // Which release is asked about is fixed, and so is what is read.
  Object.assign(names[0], mine);

  let asked = 0;
  faults(t, { open: (real, path, ...rest) => { asked += /\.studio\/(local|catalog)\//.test(path) ? 1 : 0; return real(path, ...rest); } });
  assert.deepEqual([await textFrom(readFile, 0, "SKILL.md"), await textFrom(readFile, 0, "docs/more.md"), await textFrom(readFile, 1, "SKILL.md"), asked], ["a", "b", "c", 0]);
  await assertCodeAsync(textFrom(readFile, 1, "docs/more.md"), "NOT_FOUND_OR_DENIED");
  assert.deepEqual([await textOf(opened.releases[1], "SKILL.md"), asked > 0], ["c", true], "one by one it is asked each time");
  await revoke(given);
  for (const attempt of [() => opened.permit(), () => textOf(opened.releases[0], "SKILL.md"), () => openAll(lent)]) await assertCodeAsync(attempt(), "NOT_FOUND_OR_DENIED");
  await grant("b", "a");
  await opened.permit();
  await set("shared", mine, "revoked");
  await assertCodeAsync(opened.permit(), "PERMISSION_DENIED");
  assert.deepEqual((await openAll()).releases, []);
});

test("R02: what is opened is what was published, whatever the store says, and from a source that was approved", async (t) => {
  const { studioRoot, store, sources, add, open } = await projectSetting(t, ["a"]);
  const release = await add("a", { files: { "SKILL.md": "one", "b.md": "two" } });
  const { tree: { entries: [skill, other] }, manifest } = await open("a", release);
  const lying = (kind, read) => ({ ...store, read: (ref) => (ref.kind === kind ? read(ref) : store.read(ref)) });
  for (const read of [() => store.read({ kind: "blob", digest: other.blobDigest, sizeBytes: other.sizeBytes }), async function* () {}, async function* () { yield Buffer.from("one and more"); }]) {
    await assertCodeAsync(textOf(await open("a", release, lying("blob", read)), "SKILL.md"), "INTEGRITY_FAILED");
    for (const kind of ["tree", "manifest"]) await assertCodeAsync(open("a", release, lying(kind, read)), "INTEGRITY_FAILED");
  }
  const opened = await open("a", release);
  rmSync(objectPath(studioRoot, { kind: "blob", digest: skill.blobDigest }));
  assert.equal((await assertCodeAsync(textOf(opened, "SKILL.md"), "SOURCE_UNAVAILABLE")).details.reason, "missingBlob");
  assert.equal(await textOf(opened, "b.md"), "two");
  rmSync(objectPath(studioRoot, { kind: "tree", digest: manifest.treeDigest }));
  await assertCodeAsync(open("a", release), "SOURCE_UNAVAILABLE");

  // The project's library, but not by a source that anybody approved.
  const file = join(studioRoot, ".studio/local/sources", fileName(1));
  const text = readFileSync(file, "utf8");
  assert.equal(JSON.parse(text).change.sourceId, sources.a);
  writeFileSync(file, rewritten(text, (body) => { body.change.sourceId = createId("source"); }));
  for (const reader of ["a", null]) await assertCodeAsync(open(reader, release), "PERMISSION_DENIED");
});

test("R04: a grant that ends while something is read ends it for what is read, too", async (t) => {
  const setting = await projectSetting(t, ["a", "b"]);
  const { studioRoot, store, projects, add } = setting;
  const { grant, revoke } = rights(setting);
  const release = await add("a");
  /** Withdraws when the first manifest is read. What the reader looks at then may be newer than the withdrawal. */
  const during = async () => {
    const given = await grant("b", "a");
    let isDone = false;
    return {
      ...store,
      async *read(ref) {
        if (!isDone && ref.kind === "manifest") { isDone = true; await revoke(given); }
        yield* store.read(ref);
      },
    };
  };
  const projectId = projects.b;
  const sees = async (from) => (await readCatalogSnapshot({ studioRoot, store: from, policy: POLICY, projectId })).snapshot.releases.length;
  await assertCodeAsync(openRelease({ studioRoot, store: await during(), projectId, release }), "NOT_FOUND_OR_DENIED");
  assert.deepEqual((await searchRegistry({ studioRoot, store: await during(), projectId })).resources, []);
  assert.equal(await sees(await during()), 0);
  await grant("b", "a");
  assert.deepEqual([(await searchRegistry({ studioRoot, store, projectId })).resources.length, await sees(store)], [1, 1], "it would have been there");
});

test("R04: another process opens nothing that it began to open after the withdrawal", async (t) => {
  const setting = await projectSetting(t, ["a", "b"]);
  const { studioRoot, place, projects, add } = setting;
  const { grant, revoke } = rights(setting);
  const release = await add("a");
  const given = await grant("b", "a");
  const marker = join(place, "withdrawn");
  const worker = startWorker(t, "run", { studioRoot, work: [["openUntil", { marker, projectId: projects.b, release }]] }, REGISTRY_WORKER);
  assert.equal(await worker.next(), "ready");
  worker.go();
  assert.equal(await worker.next(), "begun");
  await revoke(given);
  writeFileSync(marker, "");
  const [{ status, attempts }] = await worker.next();
  assert.equal(status, "done");
  assert.equal(attempts[0].outcome, "opened");
  assert.deepEqual(attempts.filter(({ isLate }) => isLate).map(({ outcome }) => outcome), Array(3).fill("NOT_FOUND_OR_DENIED"));
  // Meanwhile it was one or the other, and once refused never opened again.
  const outcomes = attempts.map(({ outcome }) => outcome);
  const end = outcomes.indexOf("NOT_FOUND_OR_DENIED");
  assert.deepEqual(outcomes, outcomes.map((_, index) => (index < end ? "opened" : "NOT_FOUND_OR_DENIED")));
});
