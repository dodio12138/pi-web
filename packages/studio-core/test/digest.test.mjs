import assert from "node:assert/strict";
import test from "node:test";
import {
  LOCK_DIGEST_FIELDS, MAX_JSON_DEPTH, blobDigest, canonicalBytes, canonicalize, createTreeManifest, lockDigest, lockInstanceId, revisionDigest, treeDigest,
} from "../src/index.ts";
import { LockRootSchema, LockedDependencySchema, LockedInstanceSchema, ProjectLockSchema } from "../src/protocol/project.ts";
import { assertCode, fixtureJson, fixtureYaml, reverseKeys } from "./helpers.mjs";

const rfc = fixtureJson("canonical/rfc8785.json");
const golden = fixtureJson("canonical/digests.json");
const trees = fixtureJson("valid/trees.json");
const lockA = fixtureYaml("valid/project-a.lock.yaml");
const manifestV1 = fixtureYaml("valid/skill-v1.yaml");

const double = (hex) => Buffer.from(hex, "hex").readDoubleBE();

test("M0-P02: RFC 8785 appendix B numbers", () => {
  for (const [hex, expected] of rfc.numbers) assert.equal(canonicalize(double(hex)), expected, hex);
  for (const hex of rfc.notNumbers) assertCode(() => canonicalize(double(hex)), "INVALID_SCHEMA", "json.nonFiniteNumber");
});

test("M0-P02: RFC 8785 sample object, byte for byte", () => {
  assert.equal(Buffer.from(canonicalBytes(JSON.parse(rfc.sampleInput))).toString("hex"), rfc.sampleBytes);
});

test("M0-P02: RFC 8785 key order is by UTF-16 code unit, not by code point", () => {
  const sorted = Object.values(JSON.parse(canonicalize(JSON.parse(rfc.sortingInput))));
  // JSON.parse moves the integer-like key "1" first, so compare positions in the text itself.
  const text = canonicalize(JSON.parse(rfc.sortingInput));
  const positions = rfc.sortedValues.map((value) => text.indexOf(JSON.stringify(value)));
  assert.equal(sorted.length, 7);
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  assert.ok(positions.every((position) => position > 0));
});

test("M0-P02: canonical text ignores key order and keeps Unicode as written", () => {
  const value = { 中文: "👋🏽", é: "e\u0301", empty: "", nil: null, list: [], map: {}, 10: 1, 9: 2, max: Number.MAX_SAFE_INTEGER };
  assert.equal(canonicalize(value), canonicalize(reverseKeys(value)));
  assert.notEqual(canonicalize("é"), canonicalize("e\u0301"), "no normalisation");
  assert.equal(canonicalize({ 10: 1, 9: 2 }), '{"10":1,"9":2}');
  assert.equal(canonicalize("\u2028\u007f</\b\t"), '"\u2028\u007f</\\b\\t"');
  assert.equal(canonicalize(-0), "0");
  assert.equal(canonicalize(JSON.parse('{"__proto__":1}')), '{"__proto__":1}');
  assert.equal(canonicalize(Object.assign(Object.create(null), { a: 1 })), '{"a":1}');
});

test("M0-P02: everything that is not JSON is refused with a rule", () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const cases = [
    [NaN, "json.nonFiniteNumber"], [{ a: [Infinity] }, "json.nonFiniteNumber"], [-Infinity, "json.nonFiniteNumber"],
    [undefined, "json.unsupportedType"], [{ a: undefined }, "json.unsupportedType"], [[undefined], "json.unsupportedType"],
    [() => 1, "json.unsupportedType"], [Symbol("x"), "json.unsupportedType"], [1n, "json.unsupportedType"],
    ["\ud800", "json.loneSurrogate"], ["a\udc00b", "json.loneSurrogate"], ["\udc00\ud800", "json.loneSurrogate"], [{ "\ud83d": 1 }, "json.loneSurrogate"],
    [new Date(0), "json.notPlainObject"], [new Map(), "json.notPlainObject"], [new (class A {})(), "json.notPlainObject"],
    [Object.create({ inherited: 1 }), "json.notPlainObject"], [new String("x"), "json.notPlainObject"], [new Uint8Array(2), "json.notPlainObject"],
    [[1, , 2], "json.irregularArray"], [Object.assign([1], { extra: 1 }), "json.irregularArray"],
    [{ [Symbol("x")]: 1 }, "json.symbolKey"], [{ get a() { return 1; } }, "json.notDataProperty"],
    [Object.defineProperty({}, "hidden", { value: 1 }), "json.notDataProperty"], [cyclic, "json.tooDeep"],
  ];
  for (const [value, rule] of cases) assertCode(() => canonicalize(value), "INVALID_SCHEMA", rule);
});

test("M0-P02: depth has a fixed limit", () => {
  const nested = (depth) => JSON.parse("[".repeat(depth) + "]".repeat(depth));
  assert.equal(canonicalize(nested(MAX_JSON_DEPTH)).length, MAX_JSON_DEPTH * 2);
  assertCode(() => canonicalize(nested(MAX_JSON_DEPTH + 1)), "INVALID_SCHEMA", "json.tooDeep");
  assertCode(() => canonicalize(nested(200_000)), "INVALID_SCHEMA", "json.tooDeep");
});

test("M0-P02: digests equal values computed outside this package", () => {
  assert.equal(blobDigest(new Uint8Array()), golden.blob.empty);
  assert.equal(blobDigest(new TextEncoder().encode("中文🎮")), golden.blob["中文🎮"]);
  for (const [name, digest] of Object.entries(golden.tree)) assert.equal(treeDigest(trees[name]), digest, name);
  for (const [name, digest] of Object.entries(golden.revision)) assert.equal(revisionDigest(fixtureYaml(`valid/${name}.yaml`)), digest, name);
  for (const [name, digest] of Object.entries(golden.lock)) assert.equal(lockDigest(fixtureYaml(`valid/project-${name}.lock.yaml`)), digest, name);
});

const file = (path, content = "x", executable = false) => {
  const bytes = new TextEncoder().encode(content);
  return { type: "file", path, blobDigest: blobDigest(bytes), sizeBytes: bytes.length, executable };
};
const directory = (path) => ({ type: "directory", path });
const digestOfTree = (...entries) => treeDigest(createTreeManifest(entries));

test("M0-P03: entry order does not matter; path, bytes and the executable bit do", () => {
  const base = [file("b/z.txt"), file("a.txt"), file("说明/读我.md"), directory("empty")];
  const digest = digestOfTree(...base);
  assert.equal(digestOfTree(...base.toReversed()), digest);
  assert.equal(treeDigest({ schemaVersion: 1, entries: base }), digest, "an unsorted manifest has the same digest");
  assert.deepEqual(createTreeManifest(base).entries.map((entry) => entry.path), ["a.txt", "b/z.txt", "empty", "说明/读我.md"]);
  const changed = [
    [file("b/y.txt"), ...base.slice(1)], [file("b/z.txt", "y"), ...base.slice(1)], [file("b/z.txt", "x", true), ...base.slice(1)],
    base.slice(0, 3), [...base.slice(0, 3), directory("empty2")], [...base.slice(0, 3), file("empty", "")],
  ].map((entries) => digestOfTree(...entries));
  assert.equal(new Set([digest, ...changed]).size, changed.length + 1);
});

test("M0-P03: conflicting tree paths are refused", () => {
  const cases = [
    [[file("a"), file("a")], "path.duplicate"], [[file("a"), file("A")], "path.collision"], [[file("a"), file("a/b")], "path.fileDirectoryConflict"],
    [[file("a/b"), file("a")], "path.fileDirectoryConflict"], [[file("Dir/a"), file("dir/b")], "path.collision"], [[file("a"), directory("a")], "path.fileDirectoryConflict"],
    [[directory("d"), file("d/x")], "path.directoryNotEmpty"], [[file("d/x"), directory("d")], "path.directoryNotEmpty"],
    [[directory("d"), directory("d/e")], "path.directoryNotEmpty"], [[file("../x")], "path.dotComponent"],
  ];
  for (const [entries, rule] of cases) {
    assertCode(() => createTreeManifest(entries), "INVALID_SCHEMA", rule);
    assertCode(() => treeDigest({ schemaVersion: 1, entries }), "INVALID_SCHEMA");
  }
  assertCode(() => createTreeManifest([{ ...file("a"), mode: 0o4755 }]), "INVALID_SCHEMA");
  assertCode(() => createTreeManifest([{ type: "symlink", path: "a", target: "b" }]), "INVALID_SCHEMA");
});

test("a revision digest covers every field, with set-like lists in any order", () => {
  const digest = revisionDigest(manifestV1);
  assert.equal(revisionDigest(reverseKeys(manifestV1)), digest);
  const reordered = structuredClone(manifestV1);
  reordered.metadata.tags.reverse();
  reordered.permissionsRequested.reverse();
  reordered.environment.platform.reverse();
  assert.equal(revisionDigest(reordered), digest);

  const changes = [
    { version: "1.4.1" }, { kind: "bundle" }, { treeDigest: `sha256:${"0".repeat(64)}` }, { dependencies: [] }, { permissionsRequested: [] },
    { extensions: {} }, { environment: { godot: ">=4.3 <5.0" } }, { license: { status: "unknown" } }, { entrypoints: {} },
    { metadata: { ...manifestV1.metadata, authors: ["A", "B"] } }, { metadata: { ...manifestV1.metadata, authors: ["B", "A"] } },
    { identity: { ...manifestV1.identity, slug: "other" } }, { provenance: { sourceCommit: "0".repeat(40) } },
  ].map((change) => revisionDigest({ ...manifestV1, ...change }));
  assert.equal(new Set([digest, ...changes]).size, changes.length + 1);
  assertCode(() => revisionDigest({ ...manifestV1, revisionDigest: digest }), "INVALID_SCHEMA", "schema.unknownField");
});

test("the lock digest ignores order and everything outside its whitelist", () => {
  const digest = lockDigest(lockA);
  const shuffled = reverseKeys(lockA);
  shuffled.instances.reverse();
  shuffled.roots.reverse();
  assert.equal(lockDigest(shuffled), digest);
  const noisy = structuredClone(lockA);
  Object.assign(noisy, { lockDigest: digest, generatedAt: "2026-12-23T00:00:00Z", hostPath: "/somewhere" });
  Object.assign(noisy.instances[0], { localPath: "/cache" });
  assert.equal(lockDigest(noisy), digest);
});

test("the lock digest changes with every whitelisted field", () => {
  const zero = `sha256:${"0".repeat(64)}`;
  const seen = new Set([lockDigest(lockA)]);
  const edits = [
    (lock) => { lock.projectId = fixtureYaml("valid/project-b.yaml").projectId; }, (lock) => { lock.inputDigest = zero; },
    (lock) => { lock.resolverVersion = "0.2.0"; }, (lock) => { lock.resolutionEnvironment.platform = "linux"; }, (lock) => { lock.instances.pop(); },
    (lock) => { lock.instances[0].instanceId = zero; }, (lock) => { lock.instances[0].version = "2.1.4"; }, (lock) => { lock.instances[0].revisionDigest = zero; },
    (lock) => { lock.instances[2].dependencies[0].range = "^2.0.0"; }, (lock) => { lock.instances[2].dependencies[0].type = "optional"; },
    (lock) => { lock.instances[2].dependencies[0].feature = "extra"; }, (lock) => { lock.instances[2].dependencies = []; },
    (lock) => { lock.roots.pop(); }, (lock) => { lock.roots[0].instanceId = zero; },
  ];
  for (const edit of edits) {
    const lock = structuredClone(lockA);
    edit(lock);
    seen.add(lockDigest(lock));
  }
  assert.equal(seen.size, edits.length + 1);
});

test("the lock whitelist names every field of the schema, so a new field needs a decision", () => {
  const fields = (schema) => Object.keys(schema.properties).sort();
  assert.deepEqual([...LOCK_DIGEST_FIELDS.lock].sort(), fields(ProjectLockSchema));
  assert.deepEqual([...LOCK_DIGEST_FIELDS.instance].sort(), fields(LockedInstanceSchema));
  assert.deepEqual([...LOCK_DIGEST_FIELDS.dependency].sort(), fields(LockedDependencySchema));
  assert.deepEqual([...LOCK_DIGEST_FIELDS.root].sort(), fields(LockRootSchema));
});

test("malformed locks fail with a stable code", () => {
  for (const change of [{ instances: null }, { instances: [null] }, { roots: [1] }, { instances: [{ dependencies: [null] }] }, { schemaVersion: 2 }]) {
    assertCode(() => lockDigest({ ...lockA, ...change }), "schemaVersion" in change ? "UNSUPPORTED_VERSION" : "INVALID_SCHEMA");
  }
});

test("an instance ID follows from the release and the project", () => {
  const [instance] = lockA.instances;
  assert.equal(lockInstanceId(instance, lockA.projectId), instance.instanceId);
  assert.notEqual(lockInstanceId(instance, fixtureYaml("valid/project-b.yaml").projectId), instance.instanceId);
});
