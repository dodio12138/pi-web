// ST-005: the verifier on its own, with locks built by hand and mistakes
// planted one at a time. Needs no solver.
import assert from "node:assert/strict";
import test from "node:test";
import { lockDigestInput, lockInstanceId } from "../src/index.ts";
import { verificationError, verifyLock } from "../src/resolver/index.ts";
import { assertCode } from "./helpers.mjs";
import { key, lockOf, project, release, snapshot, sourceId } from "./support/catalogs.mjs";

const RELEASES = {
  "a@1.0.0": { requires: { b: "^1.0.0" }, optional: { c: "* #extra", d: "* #other", e: "*" }, conflicts: { d: "<2.0.0" }, environment: { platform: ["linux", "macos"], godot: "^4.0.0" }, permissions: ["project.read"], critical: ["org.example.known"] },
  "a@1.1.0": {}, "b@1.0.0": {}, "b@1.1.0": {}, "b@2.0.0": {}, "c@1.0.0": { requires: { b: "*" } }, "d@1.0.0": {}, "d@2.0.0": {}, "e@1.0.0": {},
};
const ENVIRONMENT = { platform: "linux", godot: "4.4.1" };
const BINDINGS = { a: { range: "^1.0.0", features: ["extra"] }, d: "*" };
const CHOSEN = { a: "1.0.0", b: "1.0.0", c: "1.0.0", d: "2.0.0" };

function sound() {
  const catalog = snapshot(RELEASES);
  const manifest = project(BINDINGS, ENVIRONMENT);
  return { snapshot: catalog, manifest, lock: structuredClone(lockOf(catalog, manifest, CHOSEN)), previousLock: null };
}
const instance = (lock, name) => lock.instances.find(({ resourceId }) => resourceId === key(name).resourceId);
const replaceRelease = (input, name, spec) => {
  const next = release(name, spec);
  const index = input.snapshot.releases.findIndex(({ manifest }) => manifest.identity.resourceId === next.manifest.identity.resourceId && manifest.version === next.manifest.version);
  input.snapshot.releases[index] = next;
  // The lock follows the content, so that only the planted rule is broken.
  const locked = instance(input.lock, name.split("@")[0]);
  const old = locked.instanceId;
  locked.revisionDigest = next.revisionDigest;
  rename(input.lock, locked, old);
};
function rename(lock, locked, old) {
  locked.instanceId = lockInstanceId(locked, lock.projectId);
  for (const edge of lock.instances.flatMap(({ dependencies }) => dependencies)) if (edge.targetInstanceId === old) edge.targetInstanceId = locked.instanceId;
  for (const root of lock.roots) if (root.instanceId === old) root.instanceId = locked.instanceId;
}
const setVersion = (input, name, version) => {
  const locked = instance(input.lock, name);
  const old = locked.instanceId;
  locked.version = version;
  locked.revisionDigest = release(`${name}@${version}`, RELEASES[`${name}@${version}`]).revisionDigest;
  rename(input.lock, locked, old);
};

test("a sound lock has no issues, with and without a previous one", () => {
  const input = sound();
  assert.deepEqual(verifyLock(input), []);
  assert.deepEqual(verifyLock({ ...input, previousLock: input.lock }), []);
  assert.equal(verificationError([]), null);
});

/** Title → [the rule that must be reported, the public code, what to break]. */
const PLANTED = {
  "a version outside the root's range": ["lock.versionOutsideRange", "PLAN_INVALID", (input) => { input.manifest.bindings[1].range = "^1.0.0"; }],
  "a version outside a dependency's range": ["lock.dependencyOutsideRange", "PLAN_INVALID", (input) => setVersion(input, "b", "2.0.0")],
  "a missing dependency": ["lock.missingDependency", "PLAN_INVALID", ({ lock }) => {
    instance(lock, "a").dependencies = instance(lock, "a").dependencies.filter(({ feature }) => feature !== "extra");
    lock.instances = lock.instances.filter((entry) => entry !== instance(lock, "c"));
  }],
  "a missing edge to a resource that is there": ["lock.missingEdge", "PLAN_INVALID", ({ lock }) => { instance(lock, "c").dependencies = []; }],
  "an edge the release does not have": ["lock.unexpectedEdge", "PLAN_INVALID", ({ lock }) => { instance(lock, "c").dependencies.push({ targetInstanceId: instance(lock, "d").instanceId, range: "*", type: "required" }); }],
  "an edge with another range": ["lock.unexpectedEdge", "PLAN_INVALID", ({ lock }) => { instance(lock, "c").dependencies[0].range = "^1.0.0"; }],
  "an edge of the wrong type": ["lock.unexpectedEdge", "PLAN_INVALID", ({ lock }) => { instance(lock, "c").dependencies[0].type = "optional"; }],
  "an optional edge whose feature is off": ["lock.unexpectedEdge", "PLAN_INVALID", ({ manifest }) => { manifest.bindings[0].features = []; }],
  "an optional edge that is on and left out": ["lock.missingEdge", "PLAN_INVALID", ({ manifest }) => { manifest.bindings[0].features = ["extra", "other"]; }],
  "a resource nobody needs": ["lock.unreachableInstance", "PLAN_INVALID", ({ snapshot: catalog, lock }) => { lock.instances.push(lockOf(catalog, project({ e: "*" }), { e: "1.0.0" }).instances[0]); }],
  "two versions of one resource": ["lock.duplicateResource", "PLAN_INVALID", (input) => {
    const extra = { ...structuredClone(instance(input.lock, "d")), version: "1.0.0", revisionDigest: release("d@1.0.0").revisionDigest };
    input.lock.instances.push({ ...extra, instanceId: lockInstanceId(extra, input.lock.projectId) });
  }],
  "a broken conflict": ["lock.conflictBroken", "PLAN_INVALID", (input) => setVersion(input, "d", "1.0.0")],
  "a missing root": ["lock.bindingWithoutRoot", "PLAN_INVALID", ({ lock }) => { lock.roots.pop(); }],
  "a changed manifest": ["lock.manifestChanged", "PLAN_STALE", ({ manifest }) => { manifest.bindings[1].range = ">=2.0.0"; }],
  "another environment recorded": ["lock.otherEnvironment", "PLAN_INVALID", ({ lock }) => { lock.resolutionEnvironment.godot = "4.5.0"; }],
  "another digest than the catalog's": ["lock.otherRevision", "IDENTITY_CONFLICT", ({ lock }) => {
    const locked = instance(lock, "b");
    const old = locked.instanceId;
    locked.revisionDigest = `sha256:${"1".repeat(64)}`;
    rename(lock, locked, old);
  }],
  "catalog content that is not what its digest says": ["snapshot.digestMismatch", "INTEGRITY_FAILED", ({ snapshot: catalog }) => { catalog.releases[2].manifest.metadata.name = "changed"; }],
  "a release the catalog does not have": ["lock.releaseNotInCatalog", "SOURCE_UNAVAILABLE", ({ snapshot: catalog }) => { catalog.releases.splice(2, 1); }],
  "a release that was not read": ["lock.releaseNotRead", "SOURCE_INCOMPLETE", ({ snapshot: catalog }) => { catalog.releases.splice(2, 1); catalog.sources[0].complete = false; }],
  "a revoked release": ["release.revoked", "PERMISSION_DENIED", ({ snapshot: catalog }) => { catalog.releases[2].lifecycle = "revoked"; }],
  "a release revoked by one of two sources": ["release.revoked", "PERMISSION_DENIED", ({ snapshot: catalog }) => {
    catalog.sources.push({ ...catalog.sources[0], sourceId: sourceId("mirror") });
    catalog.releases.push({ ...catalog.releases[2], sourceId: sourceId("mirror"), lifecycle: "revoked" });
  }],
  "a yanked release that was not locked": ["release.withdrawn", "PERMISSION_DENIED", ({ snapshot: catalog }) => { catalog.releases[2].lifecycle = "yanked"; }],
  "an archived release that was not locked": ["release.withdrawn", "PERMISSION_DENIED", ({ snapshot: catalog }) => { catalog.releases[2].lifecycle = "archived"; }],
  "a permission the policy does not allow": ["release.permissionNotAllowed", "PERMISSION_DENIED", ({ snapshot: catalog }) => { catalog.policy.allowedPermissions = []; }],
  "a permission nobody knows, though the policy lists it": ["release.permissionNotAllowed", "PERMISSION_DENIED", (input) => { input.snapshot.policy.allowedPermissions.push("future.power"); replaceRelease(input, "b@1.0.0", { permissions: ["future.power"] }); }],
  "an unknown licence": ["release.unknownLicense", "PERMISSION_DENIED", (input) => { input.snapshot.policy.unknownLicense = "deny"; replaceRelease(input, "b@1.0.0", { license: "unknown" }); }],
  "a critical extension without support": ["release.unsupportedExtension", "UNSUPPORTED_CAPABILITY", ({ snapshot: catalog }) => { catalog.policy.supportedExtensions = []; }],
  "an environment value that does not fit": ["release.environment", "UNSATISFIABLE", (input) => replaceRelease(input, "b@1.0.0", { environment: { platform: "windows" } })],
  "an environment range that does not fit": ["release.environment", "UNSATISFIABLE", (input) => replaceRelease(input, "b@1.0.0", { environment: { godot: ">=5.0.0" } })],
  "an environment variable the project does not have": ["release.environment", "UNSATISFIABLE", (input) => replaceRelease(input, "b@1.0.0", { environment: { missing: "x" } })],
  "a moved pin": ["lock.pinnedReleaseChanged", "PLAN_INVALID", (input) => {
    input.manifest.bindings[1] = { ...input.manifest.bindings[1], updateMode: "pinned" };
    const bindings = { d: { range: "*", updateMode: "pinned" } };
    input.previousLock = lockOf(input.snapshot, project(bindings, ENVIRONMENT), { d: "1.0.0" });
  }],
};

test("every kind of planted mistake is found, and has the right error", () => {
  for (const [title, [rule, code, plant]] of Object.entries(PLANTED)) {
    const input = sound();
    plant(input);
    input.lock = lockDigestInput(input.lock);
    const issues = verifyLock(input);
    assert.ok(issues.some((issue) => issue.rule === rule), `${title}: ${JSON.stringify(issues)}`);
    // Alone, or with what follows from it, the mistake decides the code.
    const own = issues.filter((issue) => issue.rule === rule);
    assert.equal(verificationError(own).code, code, title);
    assert.notEqual(verificationError(issues), null);
  }
});

test("a release that is withdrawn may stay only as exactly what was locked", () => {
  const input = sound();
  input.snapshot.releases[2].lifecycle = "yanked"; // b@1.0.0
  assert.deepEqual(verifyLock({ ...input, previousLock: input.lock }), []);
  const other = lockOf(input.snapshot, input.manifest, { ...CHOSEN, b: "1.1.0" });
  assert.deepEqual(verifyLock({ ...input, previousLock: other }).map(({ rule }) => rule), ["release.withdrawn"]);
  // The same version with other content is not what was locked.
  const forged = structuredClone(input.lock);
  const locked = instance(forged, "b");
  const old = locked.instanceId;
  locked.revisionDigest = `sha256:${"1".repeat(64)}`;
  rename(forged, locked, old);
  assert.deepEqual(verifyLock({ ...input, previousLock: forged }).map(({ rule }) => rule), ["release.withdrawn"]);
});

test("a cycle is reported with its path, and other mistakes come first", () => {
  const releases = { "a@1.0.0": { requires: { b: "*" } }, "b@1.0.0": { requires: { c: "*" } }, "c@1.0.0": { requires: { b: "*" } } };
  const [catalog, manifest] = [snapshot(releases), project({ a: "*" })];
  const lock = lockOf(catalog, manifest, { a: "1.0.0", b: "1.0.0", c: "1.0.0" });
  const issues = verifyLock({ snapshot: catalog, manifest, lock });
  assert.deepEqual(issues.map(({ kind }) => kind), ["cycle"]);
  assert.equal(new Set(issues[0].detail.split(" → ")).size, 2, "only what lies on the cycle");
  assert.deepEqual(verificationError(issues).details, { capability: "dependency.cycle" });
  catalog.releases[1].lifecycle = "revoked";
  assert.equal(verificationError(verifyLock({ snapshot: catalog, manifest, lock })).code, "PERMISSION_DENIED");
});

test("something that is no lock, manifest or snapshot is an error, not an issue", () => {
  const input = sound();
  assertCode(() => verifyLock({ ...input, lock: { ...input.lock, extra: 1 } }), "INVALID_SCHEMA");
  assertCode(() => verifyLock({ ...input, manifest: {} }), "INVALID_SCHEMA");
  assertCode(() => verifyLock({ ...input, snapshot: { ...input.snapshot, policy: undefined } }), "INVALID_SCHEMA");
});
