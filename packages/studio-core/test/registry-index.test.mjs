// ST-104: the registry index and searching it (M1-ADR-0026).
import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createId } from "../src/index.ts";
import { approveSource, catalogLibraries, changeLifecycle, openDiskStore, publishDraft, readCatalogSnapshot, rebuildRegistryIndex, searchRegistry, withdrawSource } from "../src/registry/index.ts";
import { assertCodeAsync, fixtureJson } from "./helpers.mjs";
import { race, startWorker, temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { DAMAGES, objectPath } from "./support/disk-stores.mjs";
import { KEY, KINDS, LIBRARY, SOURCE, approvedStudio, draftDirectory, manifestOf, newKey, stateOf } from "./support/drafts.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";
import { measure } from "./support/search-candidates.mjs";

const DATABASE = ".studio/db/registry-index.sqlite";

/** A Studio with SOURCE approved, and what a test does with it. */
async function setting(t) {
  withoutFlushes(t);
  const studioRoot = await approvedStudio(t);
  const store = openDiskStore(studioRoot);
  /** Publishes a version; anything else is part of its manifest's metadata. */
  const add = ({ key = KEY, version = "1.0.0", slug = "sample", kind = "skill", files, sourceId = SOURCE.sourceId, ...metadata }) => publishDraft({
    studioRoot, store, sourceId, draft: draftDirectory(t, { kind, files, manifest: { identity: { ...key, slug }, version, metadata: { ...manifestOf().metadata, ...metadata } } }),
  });
  return {
    studioRoot, store, add,
    set: (version, state, key = KEY) => changeLifecycle({ studioRoot, sourceId: SOURCE.sourceId, release: { ...key, version }, state }),
    search: (text, options) => searchRegistry({ studioRoot, store, libraries: [LIBRARY], text, ...options }),
    rebuild: (options) => rebuildRegistryIndex({ studioRoot, store, ...options }),
    database: join(studioRoot, DATABASE),
  };
}

const shown = ({ resources }) => resources.map(({ slug, version, lifecycle, otherVersions }) => `${slug}@${version} ${lifecycle} +${otherVersions}`);
const codes = ({ problems }) => problems.map(({ error }) => error.code);

/** Everything in an index, after SQLite has checked it. */
function rowsOf(path) {
  const db = new DatabaseSync(path);
  try {
    assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map((row) => ({ ...row })), [{ integrity_check: "ok" }]);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    db.exec("INSERT INTO release_text(release_text) VALUES ('integrity-check')");
    return Object.fromEntries(["catalog", "releases", "release_text", "problems"].map((table) => [table, db.prepare(`SELECT rowid AS id, * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }))]));
  } finally {
    db.close();
  }
}

test("ST-104: one entry per resource, with its newest version by node-semver among the states asked for", async (t) => {
  const { studioRoot, store, add, set, search } = await setting(t);
  const [other, last] = [newKey(), newKey()];
  for (const version of ["1.10.0", "1.9.0", "2.0.0-beta.1", "2.0.0"]) await add({ version, name: `v${version}` });
  // The same name for two resources is allowed (C-22).
  await add({ key: other, kind: "asset", name: "Other" });
  await add({ key: last, slug: "zebra" });
  await set("1.0.0", "archived", last);
  assert.deepEqual(shown(await search()).sort(), ["sample@1.0.0 published +0", "sample@2.0.0 published +3"]);
  const [found] = (await search("v2")).resources;
  assert.deepEqual(found, { ...KEY, version: "2.0.0", lifecycle: "published", kind: "skill", slug: "sample", name: "v2.0.0", description: "", otherVersions: 3 }, "and no score");

  await set("2.0.0", "yanked");
  await set("2.0.0-beta.1", "revoked");
  await set("1.10.0", "deprecated");
  assert.deepEqual(shown(await search(undefined, { kind: "skill" })), ["sample@1.10.0 deprecated +1"]);
  assert.deepEqual(shown(await search(undefined, { all: true, kind: "skill" })), ["sample@2.0.0 yanked +3", "zebra@1.0.0 archived +0"], "without a text by slug");
  assert.deepEqual([shown(await search("v2")), shown(await search("v2", { all: true }))], [[], ["sample@2.0.0 yanked +3"]], "a text is searched in the version that is shown");
  assert.deepEqual(shown(await search(undefined, { kind: "asset" })), ["sample@1.0.0 published +0"]);

  // Only what the caller names, and nothing says that there is more.
  for (const libraries of [[], [createId("library")], ["%"]]) assert.deepEqual(await search(undefined, { libraries, all: true }), { resources: [], problems: [] });
  await assertCodeAsync(searchRegistry({ studioRoot, store }), "INVALID_SCHEMA");
});

test("ST-104: Chinese and names with symbols are found in name, slug, tags and description", async (t) => {
  const { add, search } = await setting(t);
  const { documents, queries } = fixtureJson("sqlite/search-symbols.json");
  for (const { docId, title, body } of documents) await add({ key: newKey(), slug: docId, name: title, description: body });
  const answers = new Map();
  for (const { query } of queries) answers.set(query, (await search(query)).resources.map(({ slug }) => slug));
  const { groups, wrong } = measure((query) => answers.get(query), queries);
  assert.deepEqual([wrong, groups.symbolNames, groups.plainWords], [[], { expected: 7, found: 7, falseHits: 0 }, { expected: 8, found: 8, falseHits: 0 }], "M0-ADR-0012 found 8 false ones");

  // SQLite would cut the text at a NUL.
  await add({ slug: "state-machine", name: "战斗系统\u0000二", description: "敌人 状态机", tags: ["有限 状态", "C++20"] });
  for (const text of ["战斗", "二", "状态机", "有限", "c++20", "Ｃ++20", "state-machine", "machine 敌", "state-machine C++"]) assert.deepEqual(shown(await search(text)), ["state-machine@1.0.0 published +0"], text);
  assert.equal((await search("二")).resources[0].name, "战斗系统\u0000二");
  for (const text of ["机器", "state_machine", "限状", "machine C#", "", "++", '"', "release_text", "NOT x"]) assert.deepEqual(shown(await search(text)), [], text);
  assert.deepEqual((await search("模板")).resources.map(({ slug }) => slug), ["s02"]);
  await add({ key: newKey(), slug: "about", name: "别的", description: "模板 ".repeat(3) });
  assert.deepEqual((await search("模板")).resources.map(({ slug }) => slug), ["s02", "about"], "a name counts more than a description");

  // By their beginning, too: of ten common words tried on real Skills, whole words alone missed something for four.
  await add({ key: newKey(), slug: "tiles", name: "2D Essentials", description: "TileMaps, signals and NavigationSplitView; Übergänge, UInt, node_modules" });
  for (const text of ["tilemap", "Signal", "navigation", "übergän", "tilemap signal", "2d ess", "node_mod"]) assert.deepEqual(shown(await search(text)), ["tiles@1.0.0 published +0"], text);
  for (const text of ["maps", "ui", "si", "essentials2", "node-mod", "2D-Ess"]) assert.deepEqual(shown(await search(text)), [], text);
  await assertCodeAsync(search("长".repeat(513)), "INVALID_SCHEMA", "search.queryTooLong");
});

test("ST-104: a search sees every change at once, and an index that is current is left alone", async (t) => {
  const { studioRoot, add, set, search, database } = await setting(t);
  const files = () => stateOf(join(studioRoot, ".studio/db"));
  await add({ version: "1.0.0" });
  await add({ version: "1.1.0" });
  assert.deepEqual(shown(await search()), ["sample@1.1.0 published +1"]);
  const other = createId("source");
  const change = async (name, work, expected, all = expected) => {
    const before = files();
    await work();
    assert.deepEqual(files(), before, `${name}: the catalog does not know the index`);
    assert.deepEqual(shown(await search()), expected, name);
    const made = files();
    assert.notDeepEqual(made, before, name);
    assert.deepEqual(shown(await search(undefined, { all: true })), all, name);
    assert.deepEqual(files(), made, `${name}: nothing to do the second time`);
  };
  await change("publish", () => add({ version: "1.2.0" }), ["sample@1.2.0 published +2"]);
  await change("deprecate", () => set("1.2.0", "deprecated"), ["sample@1.2.0 deprecated +2"]);
  await change("yank", () => set("1.2.0", "yanked"), ["sample@1.1.0 published +1"], ["sample@1.2.0 yanked +2"]);
  await change("publish again", () => set("1.2.0", "published"), ["sample@1.2.0 published +2"]);
  await change("archive", () => set("1.2.0", "archived"), ["sample@1.1.0 published +1"], ["sample@1.2.0 archived +2"]);
  await change("revoke", () => set("1.2.0", "revoked"), ["sample@1.1.0 published +1"], ["sample@1.2.0 revoked +2"]);
  await change("withdraw", () => withdrawSource({ studioRoot, sourceId: SOURCE.sourceId }), [], ["sample@1.2.0 revoked +2"]);
  await change("approve", () => approveSource({ studioRoot, ...SOURCE, allow: ["publish", "lifecycle"] }), ["sample@1.1.0 published +1"], ["sample@1.2.0 revoked +2"]);
  // Changes that no result shows, and the mark of a revocation alone.
  await change("another source", () => approveSource({ studioRoot, sourceId: other, libraryId: LIBRARY, allow: ["publish"] }), ["sample@1.1.0 published +1"], ["sample@1.2.0 revoked +2"]);
  const mark = join(studioRoot, ".studio/catalog/releases", KEY.libraryId, KEY.resourceId, "00000003.revoked.json");
  await change("no mark", () => rmSync(mark), ["sample@1.1.0 published +1"], ["sample@1.2.0 revoked +2"]);

  // The authority does not wait for the index, even when there can be none.
  rmSync(join(database, ".."), { recursive: true });
  writeFileSync(join(database, ".."), "x");
  await add({ version: "1.3.0" });
  await assertCodeAsync(search(), "INVALID_SCHEMA");
});

test("ST-104: a catalog that was exchanged for another one of the same length is noticed", async (t) => {
  const { studioRoot, add, set, search } = await setting(t);
  const logs = [".studio/catalog", ".studio/local"].map((path) => join(studioRoot, path));
  const kept = temporaryDirectory(t);
  const copy = (name) => logs.forEach((path, index) => cpSync(path, join(kept, name, String(index)), { recursive: true }));
  const restore = (name) => logs.forEach((path, index) => { rmSync(path, { recursive: true }); cpSync(join(kept, name, String(index)), path, { recursive: true }); });
  await add({ version: "1.0.0" });
  copy("base");
  // As two branches of one Git repository would hold them.
  const histories = {
    release: [() => add({ version: "1.1.0" }), ["sample@1.1.0 published +1"]], "other release": [() => add({ version: "1.2.0" }), ["sample@1.2.0 published +1"]],
    event: [() => set("1.0.0", "deprecated"), ["sample@1.0.0 deprecated +0"]], "other event": [() => set("1.0.0", "yanked"), []],
    withdrawal: [() => withdrawSource({ studioRoot, sourceId: SOURCE.sourceId }), []], approval: [() => approveSource({ studioRoot, sourceId: createId("source"), libraryId: LIBRARY, allow: ["publish"] }), ["sample@1.0.0 published +0"]],
  };
  for (const [name, [work]] of Object.entries(histories)) {
    restore("base");
    await work();
    copy(name);
  }
  for (const [name, [, expected]] of Object.entries(histories)) {
    restore(name);
    assert.deepEqual(shown(await search()), expected, name);
  }
});

test("R02: an index that is missing, damaged or of another kind comes back with the same rows", async (t) => {
  const { studioRoot, add, set, search, rebuild, database } = await setting(t);
  await add({ version: "1.0.0", description: "一二三" });
  await add({ version: "1.1.0" });
  await set("1.1.0", "revoked");
  for (let index = 0; index < 3; index += 1) await add({ key: newKey(), slug: `r${index}`, description: "说明".repeat(1500) });
  assert.deepEqual(await rebuild(), { resources: 4, releases: 5, problems: [], quarantined: null });
  const rows = rowsOf(database);
  assert.deepEqual(rows.releases.filter(({ resource_id: id }) => id === KEY.resourceId).map(({ version, lifecycle }) => [version, lifecycle]), [["1.0.0", "published"], ["1.1.0", "revoked"]]);
  const expected = await search("一二");
  assert.deepEqual(shown(expected), ["sample@1.0.0 published +0"]);
  assert.equal(rows.releases.length, (await readCatalogSnapshot({ studioRoot, store: openDiskStore(studioRoot), policy: {}, projectId: null })).snapshot.releases.length);

  const edit = (sql) => () => { const db = new DatabaseSync(database); db.exec(sql); db.close(); };
  const damages = {
    deleted: [() => rmSync(database), false], "deleted with its directory": [() => rmSync(join(database, ".."), { recursive: true }), false],
    "no database": [() => writeFileSync(database, "garbage ".repeat(2000)), true], "cut short": [() => writeFileSync(database, readFileSync(database).subarray(0, 9000)), true],
    "every page but the first": [() => writeFileSync(database, readFileSync(database).fill(0x7e, 4096)), true], empty: [() => writeFileSync(database, ""), false], "only a journal": [() => { renameSync(database, `${database}-wal`); }, true],
    "another version": [edit("PRAGMA user_version = 9; INSERT INTO studio_migrations VALUES (9, 'x', 'x', 'x')"), false], "another history": [edit("UPDATE studio_migrations SET checksum = 'x'"), false],
    "a table gone": [edit("DROP TABLE releases"), false], "never finished": [edit("DELETE FROM catalog"), false],
  };
  const evidence = () => (existsSync(join(database, "..")) ? readdirSync(join(database, "..")).filter((file) => file.includes("damaged")).length : 0);
  // Every other one is found by a search, the rest by a rebuild that was asked for.
  for (const [index, [name, [damage, isKept]]] of Object.entries(damages).entries()) {
    damage();
    const before = evidence();
    if (index % 2 === 0) assert.deepEqual(await search("一二"), expected, name);
    else assert.equal((await rebuild()).quarantined !== null, isKept, name);
    assert.deepEqual(rowsOf(database), rows, name);
    assert.equal(evidence() > before, isKept, `${name}: what was damaged is kept`);
  }

  // Somebody else's database is neither read nor replaced.
  rmSync(join(database, ".."), { recursive: true });
  await search();
  edit("PRAGMA application_id = 7")();
  const before = readFileSync(database);
  for (const attempt of [search, rebuild]) await assertCodeAsync(attempt(), "INVALID_SCHEMA", "database.wrongApplication");
  assert.deepEqual(readFileSync(database), before);
});

test("R02: a rebuild that is killed leaves the old index, or none, and the next one gives the same rows", async (t) => {
  const { studioRoot, add, set, search, rebuild, database } = await setting(t);
  await add({ version: "1.0.0" });
  await add({ version: "1.1.0" });
  await rebuild();
  const old = rowsOf(database);
  await set("1.1.0", "revoked");
  const kill = async (job) => {
    const worker = startWorker(t, "run", { studioRoot, stopAtCommit: true, work: [job] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.deepEqual(await worker.next(), { step: "commit" });
    assert.equal((await worker.kill()).signal, "SIGKILL");
  };
  await kill(["search", { libraries: [LIBRARY] }]);
  assert.deepEqual(rowsOf(database), old);
  assert.deepEqual(shown(await search()), ["sample@1.0.0 published +0"], "and nobody takes it for the new one");
  const rows = rowsOf(database);
  rmSync(database);
  await kill(["rebuild", {}]);
  assert.deepEqual([shown(await search()), rowsOf(database)], [["sample@1.0.0 published +0"], rows]);
});

test("R02: --verify names every release whose content is missing or damaged; the index itself needs only manifests", async (t) => {
  const { studioRoot, store, add, search, rebuild } = await setting(t);
  const other = newKey();
  const files = { "SKILL.md": "# shared\n", "same.md": "# shared\n", "scripts/run.sh": "echo\n" };
  const { draft } = await add({ version: "1.0.0", files });
  await add({ version: "1.1.0", files: { ...files, "more.md": "more" } });
  await add({ key: other, slug: "other", files: KINDS.skill.files });
  const reads = [];
  const counted = { ...store, read: (ref) => { reads.push(ref); return store.read(ref); } };
  assert.deepEqual((await rebuildRegistryIndex({ studioRoot, store: counted, verify: true })).problems, []);
  // Three manifests, three trees, and each blob once however many releases have it.
  assert.deepEqual(Object.entries(Object.groupBy(reads, ({ kind }) => kind)).map(([kind, refs]) => [kind, refs.length]).sort(), [["blob", 4], ["manifest", 3], ["tree", 3]]);

  const blob = { kind: "blob", digest: draft.tree.entries.find(({ path }) => path === "SKILL.md").blobDigest };
  const tree = { kind: "tree", digest: draft.manifest.treeDigest };
  const outside = temporaryDirectory(t);
  for (const [damage, code] of [["wrong bytes", "INTEGRITY_FAILED"], ["gone", "SOURCE_UNAVAILABLE"]]) {
    for (const [object, versions] of [[blob, ["1.0.0", "1.1.0"]], [tree, ["1.0.0"]]]) {
      const path = objectPath(studioRoot, object);
      cpSync(path, join(outside, "kept"));
      DAMAGES[damage].damage(path, outside);
      assert.deepEqual((await rebuild({ verify: true })).problems.map(({ error, ...rest }) => [rest, error.code]), versions.map((version) => [{ ...KEY, version, object }, code]), `${damage} ${object.kind}`);
      assert.deepEqual([(await rebuild()).problems, codes(await search())], [[], []]);
      rmSync(path, { force: true });
      cpSync(join(outside, "kept"), path);
    }
  }
  assert.deepEqual((await rebuild({ verify: true })).problems, []);
});

test("R02: a search says that a library is incomplete, to whoever may see it, and until it is repaired", async (t) => {
  const { studioRoot, add, search, rebuild } = await setting(t);
  const { draft } = await add({ version: "1.0.0" });
  const second = await add({ version: "1.1.0" });
  const foreign = { libraryId: createId("library"), resourceId: KEY.resourceId };
  const theirs = createId("source");
  await approveSource({ studioRoot, sourceId: theirs, libraryId: foreign.libraryId, allow: ["publish"] });
  await add({ key: foreign, slug: "theirs", sourceId: theirs });
  const both = [LIBRARY, foreign.libraryId].sort();
  assert.deepEqual([await catalogLibraries(studioRoot), shown(await search(undefined, { libraries: both })).length], [both, 2]);

  const manifest = objectPath(studioRoot, { kind: "manifest", digest: second.draft.revisionDigest });
  rmSync(manifest);
  // The index was made when the manifest was there, and what it says is still true.
  assert.deepEqual(await search().then((found) => [shown(found), codes(found)]), [["sample@1.1.0 published +1"], []]);
  const { problems, releases } = await rebuild();
  assert.deepEqual([releases, problems.map(({ error, ...place }) => [place, error.code])], [2, [[{ ...KEY, version: "1.1.0" }, "SOURCE_UNAVAILABLE"]]]);
  for (const text of [undefined, "sample", "nothing"]) assert.deepEqual((await search(text)).problems, problems, "whatever was found");
  assert.deepEqual(shown(await search()), ["sample@1.0.0 published +0"]);
  assert.deepEqual(codes(await search(undefined, { libraries: [foreign.libraryId] })), [], "another library's damage is not told");
  // Publishing the same again puts the manifest back and writes no record, so the logs do not show it.
  await publishDraft({ studioRoot, sourceId: SOURCE.sourceId, store: openDiskStore(studioRoot), draft: draftDirectory(t, { manifest: { version: "1.1.0" } }) });
  assert.ok(existsSync(manifest) && draft);
  assert.deepEqual(await search().then((found) => [shown(found), codes(found)]), [["sample@1.1.0 published +1"], []]);

  // What a source has written that was never approved here is not shown, and not passed over.
  rmSync(join(studioRoot, ".studio/local"), { recursive: true });
  await approveSource({ studioRoot, sourceId: theirs, libraryId: foreign.libraryId, isShared: true, allow: ["publish"] });
  assert.deepEqual([await catalogLibraries(studioRoot), await search().then((found) => [shown(found), codes(found)])], [both, [[], ["PERMISSION_DENIED", "PERMISSION_DENIED"]]]);
  // Nobody can say whose this was.
  const release = join(studioRoot, ".studio/catalog/releases");
  renameSync(join(release, LIBRARY), join(release, `${LIBRARY} 2`));
  for (const libraries of [[foreign.libraryId], []]) assert.deepEqual(codes(await search(undefined, { libraries })), ["INTEGRITY_FAILED"]);
});

test("ST-104: two processes that change the catalog and search it at once each see their own last change", async (t) => {
  const { studioRoot, add, search } = await setting(t);
  const keys = [newKey(), newKey()];
  for (const [index, key] of keys.entries()) for (const version of ["1.0.0", "1.1.0"]) await add({ key, slug: `r${index}`, version });
  const states = Array.from({ length: 8 }, (_, index) => ["yanked", "deprecated", "archived", "published"][index % 4]);
  const outcomes = await race(t, 2, "run", (index) => ({
    studioRoot, work: states.flatMap((state) => [["lifecycle", { sourceId: SOURCE.sourceId, release: { ...keys[index], version: "1.1.0" }, state }], ["search", { libraries: [LIBRARY], all: true }]]),
  }), REGISTRY_WORKER);
  for (const [index, results] of outcomes.entries()) {
    const found = results.filter(({ resources }) => resources);
    assert.equal(found.length, states.length, JSON.stringify(results));
    assert.deepEqual(found.map(({ resources }) => resources.find(({ slug }) => slug === `r${index}`).lifecycle), states, `process ${index}`);
    assert.ok(found.every(({ resources, problems }) => resources.length === 2 && problems.length === 0));
  }
  assert.deepEqual(shown(await search()), ["r0@1.1.0 published +1", "r1@1.1.0 published +1"]);
  assert.deepEqual(readdirSync(join(studioRoot, ".studio/db")), ["registry-index.sqlite"]);
});

test("ST-104: an older index that another process writes during a search does not change the answer", async (t) => {
  const { add, search, database } = await setting(t);
  await add({ version: "1.0.0" });
  const { exec, prepare } = DatabaseSync.prototype;
  const restore = () => Object.assign(DatabaseSync.prototype, { exec, prepare });
  t.after(restore);
  const overtake = () => {
    restore();
    const other = new DatabaseSync(database);
    other.exec("UPDATE catalog SET state = 'older'; DELETE FROM releases; DELETE FROM release_text");
    other.close();
  };
  const moments = {
    "after it has made the index": () => { DatabaseSync.prototype.exec = function (sql) { exec.call(this, sql); if (sql === "COMMIT") overtake(); }; },
    "after it has found the index current": () => {
      DatabaseSync.prototype.prepare = function (sql) {
        const statement = prepare.call(this, sql);
        return sql.startsWith("SELECT 1 FROM catalog") ? { get: (...params) => { const row = statement.get(...params); overtake(); return row; } } : statement;
      };
    },
  };
  for (const [name, arrange] of Object.entries(moments)) {
    arrange();
    assert.deepEqual(shown(await search()), ["sample@1.0.0 published +0"], name);
    assert.deepEqual(rowsOf(database).releases, [], `${name}, it was overtaken`);
    assert.deepEqual(shown(await search()), ["sample@1.0.0 published +0"], `${name}, once more`);
  }
});
