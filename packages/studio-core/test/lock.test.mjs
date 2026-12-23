import assert from "node:assert/strict";
import test from "node:test";
import { assertLockClosure, formatResourceKey, lockDigest, lockInstanceId, lockIssues, parseYamlDocument, revisionDigest, treeDigest } from "../src/index.ts";
import { assertCode, fixtureJson, fixtureText } from "./helpers.mjs";

const load = (type, name) => parseYamlDocument(type, fixtureText(`valid/${name}.yaml`));
const project = { a: load("ProjectManifest", "project-a"), b: load("ProjectManifest", "project-b") };
const lock = { a: load("ProjectLock", "project-a.lock"), b: load("ProjectLock", "project-b.lock") };
const manifests = Object.fromEntries(["standards", "skill-v1", "skill-v2", "skill-other-library"].map((name) => [name, load("ResourceManifest", name)]));
const releases = fixtureJson("valid/releases.json");
const rootInstance = (which, index = 0) => {
  const { bindingId } = project[which].bindings[index];
  const { instanceId } = lock[which].roots.find((root) => root.bindingId === bindingId);
  return lock[which].instances.find((instance) => instance.instanceId === instanceId);
};
const rules = (value, manifest) => lockIssues(value, manifest).map((issue) => issue.rule);

test("M0-P06: two projects lock different versions of one resource, independently", () => {
  assertLockClosure(lock.a, project.a);
  assertLockClosure(lock.b, project.b);
  const [one, two] = [rootInstance("a"), rootInstance("b")];
  assert.equal(formatResourceKey(one), formatResourceKey(two), "one resource");
  assert.deepEqual([one.version, two.version], ["1.4.0", "2.0.0"]);
  assert.equal(one.revisionDigest, revisionDigest(manifests["skill-v1"]), "locked to the exact content");
  assert.equal(two.revisionDigest, revisionDigest(manifests["skill-v2"]));
  assert.notEqual(one.revisionDigest, two.revisionDigest);

  const standards = (which) => lock[which].instances.find((instance) => instance.resourceId === manifests.standards.identity.resourceId);
  assert.equal(standards("a").revisionDigest, standards("b").revisionDigest, "a shared release");
  assert.notEqual(standards("a").instanceId, standards("b").instanceId, "but two instances");

  const before = lockDigest(lock.b);
  const upgraded = structuredClone(lock.a);
  upgraded.instances = upgraded.instances.filter((instance) => instance.instanceId !== one.instanceId);
  assert.notEqual(lockDigest(upgraded), lockDigest(lock.a));
  assert.equal(lockDigest(lock.b), before);
});

test("M0-P06: libraries sharing a slug do not mix IDs", () => {
  const [mine, other] = [manifests["skill-v1"], manifests["skill-other-library"]];
  assert.equal(mine.identity.slug, other.identity.slug);
  assert.equal(mine.version, other.version);
  assert.notEqual(formatResourceKey(mine.identity), formatResourceKey(other.identity));
  assert.notEqual(revisionDigest(mine), revisionDigest(other));
  assert.notEqual(rootInstance("a", 0).instanceId, rootInstance("a", 1).instanceId);

  const swapped = structuredClone(lock.a);
  [swapped.roots[0].instanceId, swapped.roots[1].instanceId] = [swapped.roots[1].instanceId, swapped.roots[0].instanceId];
  assert.deepEqual(rules(swapped, project.a), ["lock.rootOfOtherResource", "lock.rootOfOtherResource"]);
});

test("M0-P06: identity, release, content and instance agree across the fixtures", () => {
  const trees = fixtureJson("valid/trees.json");
  for (const [name, manifest] of Object.entries(manifests)) {
    assert.equal(manifest.treeDigest, treeDigest(trees[name]), name);
    assert.equal(releases[name].revisionDigest, revisionDigest(manifest), name);
    assert.equal(releases[name].version, manifest.version, name);
  }
});

const edited = (edit, base = lock.a) => {
  const copy = structuredClone(base);
  edit(copy, copy.instances.findIndex((instance) => instance.dependencies.length > 0));
  return copy;
};
const ZERO = `sha256:${"0".repeat(64)}`;

test("a broken closure is refused: dangling edges, missing roots, duplicates, orphans", () => {
  const cases = [
    [edited((copy, index) => { copy.instances[index].dependencies[0].targetInstanceId = ZERO; }), "lock.danglingEdge"],
    [edited((copy) => { copy.roots[0].instanceId = ZERO; }), "lock.missingRoot"],
    [edited((copy) => { copy.roots.pop(); }), "lock.unreachableInstance"],
    [edited((copy) => { copy.roots = []; }), "lock.unreachableInstance"],
    [edited((copy) => { copy.roots.push(copy.roots[0]); }), "lock.duplicateRoot"],
    [edited((copy) => { copy.instances.push(copy.instances[0]); }), "lock.duplicateInstance"],
    [edited((copy, index) => { copy.instances[index].dependencies.push({ ...copy.instances[index].dependencies[0] }); }), "lock.duplicateEdge"],
    [edited((copy, index) => { copy.instances[index].dependencies = []; }), "lock.unreachableInstance"],
    [edited((copy, index) => { copy.instances[index].dependencies[0].range = "^3.0.0"; }), "lock.versionOutsideRange"],
    [edited((copy) => { copy.instances[0].instanceId = ZERO; }), "lock.instanceIdMismatch"],
    [edited((copy) => { copy.instances[0].revisionDigest = ZERO; }), "lock.instanceIdMismatch"],
    [edited((copy) => { copy.projectId = project.b.projectId; }), "lock.instanceIdMismatch"],
  ];
  for (const [value, rule] of cases) assertCode(() => assertLockClosure(value), "PLAN_INVALID", rule);
  assertLockClosure({ ...lock.a, instances: [], roots: [] });
});

test("one project holds one version of a resource", () => {
  const both = edited((copy) => {
    const extra = { ...rootInstance("b"), dependencies: [] };
    extra.instanceId = lockInstanceId(extra, copy.projectId);
    copy.instances.push(extra);
  });
  assert.ok(rules(both).includes("lock.duplicateResource"));
});

test("a lock must answer exactly the project's bindings", () => {
  assert.ok(rules(lock.b, project.a).includes("lock.otherProject"));
  assert.ok(rules({ ...lock.a, instances: [], roots: [] }, project.a).includes("lock.bindingWithoutRoot"));
  assert.ok(rules(lock.a, { ...project.a, bindings: project.a.bindings.slice(1) }).includes("lock.unknownBinding"));
  const bindings = [{ ...project.a.bindings[0], range: "^2.0.0" }, project.a.bindings[1]];
  assert.deepEqual(rules(lock.a, { ...project.a, bindings }), ["lock.versionOutsideRange"]);
});

test("a sound but cyclic closure is unsupported, not invalid or unsatisfiable", () => {
  const skill = rootInstance("a");
  const cyclic = edited((copy) => {
    const standards = copy.instances.find((instance) => instance.resourceId === manifests.standards.identity.resourceId);
    standards.dependencies.push({ targetInstanceId: skill.instanceId, range: "^1.0.0", type: "required" });
  });
  assert.deepEqual(rules(cyclic), []);
  assert.equal(assertCode(() => assertLockClosure(cyclic), "UNSUPPORTED_CAPABILITY").details.capability, "dependency.cycle");
});
