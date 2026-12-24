// M0-DB02 and C-05: Chinese search, scopes, deletion and dependency keys.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createId, formatResourceKey, parseDocument } from "../src/index.ts";
import { indexText, matchQuery, migrateDatabase, openDatabase, rebuildDatabase } from "../src/storage/index.ts";
import { indexDocument, indexRevision, registryProof, removeDocument, searchDocuments } from "../src/storage/proof/registry.ts";
import { assertCode, fixtureJson, fixtureYaml } from "./helpers.mjs";
import { one, temporaryDirectory } from "./support/databases.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { CANDIDATES, measure } from "./support/search-candidates.mjs";

const corpus = fixtureJson("sqlite/search-corpus.json");

async function registry(t) {
  const path = join(temporaryDirectory(t), "registry.sqlite");
  await migrateDatabase({ path, definition: registryProof, create: true });
  const db = openDatabase({ path, definition: registryProof });
  t.after(() => db.close());
  const scopeId = createId("scope");
  return { path, db, scopeId, search: (query, scopes = [scopeId], limit) => db.read((handle) => searchDocuments(handle, query, scopes, limit)) };
}

test("M0-DB02: the four ways to search Chinese give the figures recorded in M0-ADR-0012", () => {
  // found/expected+false hits
  const recorded = {
    unicode61: { oneChar: "3/9+0", twoChars: "1/14+0", longer: "2/6+0", mixed: "2/7+0", latinAndCode: "14/16+0", syntax: "1/8+0" },
    trigram: { oneChar: "0/9+0", twoChars: "0/14+0", longer: "6/6+0", mixed: "1/7+0", latinAndCode: "16/16+0", syntax: "1/8+1" },
    trigramWithScan: { oneChar: "9/9+0", twoChars: "14/14+0", longer: "6/6+0", mixed: "6/7+0", latinAndCode: "16/16+0", syntax: "1/8+1" },
    charactersAndPairs: { oneChar: "9/9+0", twoChars: "14/14+0", longer: "6/6+0", mixed: "7/7+0", latinAndCode: "14/16+0", syntax: "8/8+0" },
  };
  const measured = Object.fromEntries(Object.entries(CANDIDATES).map(([name, build]) => {
    const { groups } = measure(build(corpus.documents), corpus.queries);
    return [name, Object.fromEntries(Object.entries(groups).map(([group, { expected, found, falseHits }]) => [group, `${found}/${expected}+${falseHits}`]))];
  }));
  assert.deepEqual(measured, recorded);
});

test("M0-DB02: names with symbols are found, with the false hits M0-ADR-0012 records", async (t) => {
  const { documents, queries } = fixtureJson("sqlite/search-symbols.json");
  const figures = Object.fromEntries(Object.entries(CANDIDATES).map(([name, build]) => {
    const { symbolNames, plainWords } = measure(build(documents), queries).groups;
    return [name, [symbolNames, plainWords].map(({ expected, found, falseHits }) => `${found}/${expected}+${falseHits}`)];
  }));
  assert.deepEqual(figures, { unicode61: ["7/7+8", "7/8+0"], trigram: ["4/7+0", "6/8+0"], trigramWithScan: ["7/7+0", "8/8+0"], charactersAndPairs: ["7/7+8", "8/8+0"] });
  const { db, scopeId, search } = await registry(t);
  db.transaction((handle) => documents.forEach((document) => indexDocument(handle, { ...document, scopeId })));
  assert.deepEqual(search("C++").sort(), ["s01", "s02", "s03"], "known: symbols do not count");
});

test("M0-DB02: the proof index finds what the recommended way finds", async (t) => {
  const { db, scopeId, search } = await registry(t);
  db.transaction((handle) => corpus.documents.forEach((document) => indexDocument(handle, { ...document, scopeId })));
  const { wrong } = measure(search, corpus.queries);
  // Known gap: a word inside a camelCase identifier is not a word of its own.
  assert.deepEqual(wrong, [{ query: "user", missed: ["d15"], falseHits: [] }, { query: "game", missed: ["d05"], falseHits: [] }]);
  assert.equal(search("战斗")[0], "d18", "a title counts more than a body");
});

test("M0-DB02: a Chinese query finds exactly the texts that contain it", async (t) => {
  t.diagnostic(`seed ${SEED}`);
  const random = seededRandom();
  const { db, scopeId, search } = await registry(t);
  // Few characters, so that pairs repeat; 𠮷 takes two UTF-16 units and 𰻝 is newer than SQLite's tables.
  const alphabet = [..."天地人天大小𠮷𰻝々か한ーㄅ"];
  const text = (length) => Array.from({ length }, () => random.pick(alphabet)).join("");
  const documents = Array.from({ length: 60 }, (_, index) => ({ docId: `t${index}`, title: "", body: `${text(random.below(12))}，${text(random.below(12))}` }));
  db.transaction((handle) => documents.forEach((document) => indexDocument(handle, { ...document, scopeId })));
  for (let round = 0; round < 200; round += 1) {
    const query = text(1 + random.below(4));
    const expected = documents.filter(({ body }) => body.includes(query)).map(({ docId }) => docId).sort();
    assert.deepEqual(search(query, [scopeId], 1000).sort(), expected, `${query}, seed ${SEED}`);
  }
});

test("M0-DB02: nothing a person types is read as FTS5 syntax", async (t) => {
  t.diagnostic(`seed ${SEED}`);
  const random = seededRandom();
  const { db, scopeId, search } = await registry(t);
  db.transaction((handle) => indexDocument(handle, { docId: "a", scopeId, title: "状态", body: "body and near" }));
  const parts = ['"', "'", "*", "^", ":", "-", "+", "(", ")", "{", "}", ",", ";", "\0", "\n", "\ud800", " ", "AND", "OR", "NOT", "NEAR", "title", "状", "a", "1", "%", "_", "\\"];
  for (let round = 0; round < 500; round += 1) {
    const query = Array.from({ length: 1 + random.below(8) }, () => random.pick(parts)).join("");
    assert.ok(Array.isArray(search(query)), `seed ${SEED}`);
  }
  assert.deepEqual([search("AND"), search("NOT"), search("body:状态"), search("title:near")], [["a"], [], [], []]);
  for (const nothing of ["", "  ", "…", "🎮", '""']) assert.equal(matchQuery(nothing), null);
  assertCode(() => search("长".repeat(513)), "INVALID_SCHEMA", "search.queryTooLong");
  assert.equal(indexText("ＰＩ自然法 v1"), "pi 自 自然 然 然法 法 v1");
  assert.equal(matchQuery("自然 Pi自然 自然"), '"自 自然 然" AND "pi 自 自然 然"');
  assert.equal(matchQuery("signal ui 自然法 自然signal C++20 state-machine", { beginnings: true }), '"signal" * AND "ui" AND "自 自然 然 然法 法" AND "自 自然 然 signal" * AND "c 20" AND "state machine" *');
});

test("C08: results come only from the scopes asked for", async (t) => {
  const { db, search } = await registry(t);
  const [mine, theirs] = [createId("scope"), createId("scope")];
  db.transaction((handle) => {
    indexDocument(handle, { docId: "mine", scopeId: mine, title: "状态", body: "" });
    for (let index = 0; index < 30; index += 1) indexDocument(handle, { docId: `theirs-${index}`, scopeId: theirs, title: "状态 状态", body: "状态机" });
  });
  assert.deepEqual(search("状态", [mine], 1), ["mine"], "better matches elsewhere do not use up the limit");
  assert.deepEqual([search("状态机", [mine]), search("状态", []), search("状态", [createId("scope")])], [[], [], []]);
  assert.equal(search("状态", [mine, theirs], 100).length, 31);
  for (const odd of ["%", "*", `${mine}' OR 1=1 --`, mine.toUpperCase()]) assert.deepEqual(search("状态", [odd]), []);
  // Moving a document takes it out of its old scope.
  db.transaction((handle) => indexDocument(handle, { docId: "mine", scopeId: theirs, title: "状态", body: "" }));
  assert.deepEqual(search("状态", [mine]), []);
});

test("C08: deleted or replaced text leaves the index and the file", async (t) => {
  const { path, db, scopeId, search } = await registry(t);
  const add = (docId, body) => db.transaction((handle) => indexDocument(handle, { docId, scopeId, title: docId, body }));
  for (let index = 0; index < 20; index += 1) add(`d${index}`, `普通内容 ${index}`);
  const ways = {
    removed: () => db.transaction((handle) => removeDocument(handle, "removed")),
    replaced: () => add("replaced", "新内容"),
    "deleted by SQL": () => db.transaction((handle) => handle.run("DELETE FROM search_documents WHERE doc_id = 'deleted by SQL'")),
    "overwritten by SQL": () => db.transaction((handle) => handle.run("REPLACE INTO search_documents (doc_id, scope_id) VALUES ('overwritten by SQL', ?)", scopeId)),
  };
  for (const [docId, remove] of Object.entries(ways)) {
    add(docId, "机密 zebraquux 计划");
    assert.deepEqual([search("机密"), search("zebraquux")], [[docId], [docId]]);
    remove();
    assert.deepEqual([search("机密"), search("zebraquux")], [[], []], docId);
  }
  db.transaction((handle) => handle.run("INSERT INTO search_fts(search_fts) VALUES ('integrity-check')"));
  assert.equal(one(db, "SELECT count(*) FROM search_fts"), one(db, "SELECT count(*) FROM search_documents") - 1, "only the row overwritten by SQL has no text");
  db.close(); // The last connection empties the WAL.
  assert.equal(readFileSync(path).includes("zebraquux"), false);
});

test("C-05: a dependency's key follows from the revision, so a rebuilt index is the same", async (t) => {
  const { path, db } = await registry(t);
  db.close();
  const base = fixtureYaml("valid/skill-v1.yaml");
  const [dependency] = base.dependencies;
  const target = () => ({ libraryId: createId("library"), resourceId: createId("resource") });
  // Two constraints on one target are legal, so the target cannot be the key.
  const dependencies = [dependency, { ...dependency, range: "<2.5.0" }, { ...dependency, type: "optional", feature: "extra" }, { ...dependency, target: target() }, { ...dependency, target: target() }];
  const manifest = (list) => parseDocument("ResourceManifest", { ...base, dependencies: list }, { knownExtensions: new Set() });
  const rebuilt = async (list) => {
    await rebuildDatabase({ path, definition: registryProof, populate: (handle) => { indexRevision(handle, manifest(list)); indexRevision(handle, manifest(list)); } });
    const index = openDatabase({ path, definition: registryProof });
    const rows = index.read((handle) => handle.all("SELECT * FROM dependencies ORDER BY from_revision, ord")).map((row) => ({ ...row }));
    // The question the reverse index answers: who depends on this?
    const key = formatResourceKey(dependency.target);
    assert.equal(one(index, "SELECT count(*) FROM dependencies WHERE target_resource_key = ?", key), 3);
    index.close();
    const raw = new DatabaseSync(path);
    assert.match(raw.prepare("EXPLAIN QUERY PLAN SELECT * FROM dependencies WHERE target_resource_key = ?").get(key).detail, /dependencies_target/);
    raw.close();
    return rows;
  };
  const rows = await rebuilt(dependencies);
  assert.deepEqual(rows.map(({ ord }) => ord), [0, 1, 2, 3, 4]);
  assert.deepEqual(await rebuilt([...dependencies].reverse()), rows, "the order in the manifest has no meaning");
});
