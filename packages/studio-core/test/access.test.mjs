import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_FEATURE_FLAGS, FEATURE_FLAGS, PERMISSIONS, createId, effectiveFeatures, evaluateGrants, parseDocument, resolveFeatureFlags } from "../src/index.ts";
import { assertCode, fixtureJson } from "./helpers.mjs";

const { Grant: grant, Scope: scope } = fixtureJson("valid/records.json");
const request = { subjectId: grant.subjectId, scopeId: grant.scopeId, permission: "project.read" };
const context = { grants: [grant], policyDigest: grant.sourcePolicyDigest, revokedGrantIds: new Set(), now: "2026-12-23T00:00:00Z" };
const decide = (requestChange = {}, contextChange = {}) => evaluateGrants({ ...request, ...requestChange }, { ...context, ...contextChange });
const withGrant = (change) => ({ grants: [{ ...grant, ...change }] });

test("only an exact, current grant allows", () => {
  assert.deepEqual(decide(), { allowed: true, grantId: grant.grantId });
});

test("the default is deny", () => {
  assert.equal(decide({}, { grants: [] }).allowed, false);
  for (const permission of PERMISSIONS.filter((name) => name !== "project.read")) assert.equal(decide({ permission }).allowed, false, permission);
  assert.equal(decide({ subjectId: createId("actor") }).allowed, false);
  assert.equal(decide({ scopeId: createId("scope") }).allowed, false, "a parent or sibling scope is another scope");
  assert.equal(decide({}, { policyDigest: `sha256:${"0".repeat(64)}` }).allowed, false, "issued under another policy");
  assert.equal(decide({}, { revokedGrantIds: new Set([grant.grantId]) }).allowed, false);
  assert.equal(decide({}, { now: grant.expiresAt }).allowed, false, "expired at that instant");
  assert.equal(decide({}, { now: "2027-06-01T00:00:00Z" }).allowed, false);
  for (const now of ["", "yesterday", undefined]) assert.equal(decide({}, { now }).reason, "invalidContext");
});

test("an unknown permission is kept but grants nothing", () => {
  assert.ok(parseDocument("Grant", grant).permissions.includes("future.capability"));
  assert.deepEqual(decide({ permission: "future.capability" }), { allowed: false, reason: "unknownPermission" });
  for (const permission of ["project", "project.*", "*", "", "PROJECT.READ", "project.read ", "constructor", undefined, null]) {
    assert.equal(decide({ permission }, withGrant({ permissions: [permission] })).allowed, false, String(permission));
  }
  assert.equal(decide({ permission: "project.write" }, withGrant({ permissions: ["project"] })).allowed, false);
});

test("a malformed grant grants nothing", () => {
  for (const change of [{ grantId: "grant_1" }, { expiresAt: "never" }, { expiresAt: null }, { extra: true }, { permissions: "project.read" }]) {
    assert.equal(decide({}, withGrant(change)).allowed, false, JSON.stringify(change));
  }
  assert.equal(evaluateGrants(request, { ...context, grants: [null, grant] }).allowed, true, "and does not disturb the others");
});

test("each scope kind names the owners it needs", () => {
  const { projectId, studioId, ...bare } = scope;
  const parse = (value) => () => parseDocument("Scope", value);
  const parentScopeId = createId("scope");
  parse({ ...bare, kind: "personal" })();
  parse({ ...bare, kind: "session" })();
  parse({ ...bare, kind: "studio", studioId })();
  parse({ ...scope, kind: "task", parentScopeId })();
  for (const bad of [
    { ...bare, kind: "project" }, { ...bare, kind: "task", projectId }, { ...bare, kind: "studio" }, { ...scope, kind: "personal" }, { ...bare, kind: "agentProfile", parentScopeId },
  ]) assertCode(parse(bad), "INVALID_SCHEMA", "scope.ownersDoNotFitKind");
  assertCode(parse({ ...scope, parentScopeId: scope.scopeId }), "INVALID_SCHEMA", "scope.ownParent");
  assertCode(parse({ ...scope, kind: "galaxy" }), "INVALID_SCHEMA");
});

test("feature flags: all off by default", () => {
  assert.equal(FEATURE_FLAGS.length, 7);
  assert.ok(Object.values(DEFAULT_FEATURE_FLAGS).every((value) => value === false));
  assert.deepEqual(resolveFeatureFlags(), DEFAULT_FEATURE_FLAGS);
  assert.deepEqual(resolveFeatureFlags({ contextApply: false }), DEFAULT_FEATURE_FLAGS);
  assert.ok(Object.isFrozen(DEFAULT_FEATURE_FLAGS) && Object.isFrozen(resolveFeatureFlags({ studioCore: true })));
});

test("feature flags: unknown names, wrong types and missing dependencies are errors", () => {
  for (const name of ["studiocore", "constructor", "toString", ""]) assertCode(() => resolveFeatureFlags({ [name]: false }), "INVALID_SCHEMA", "flag.unknown");
  assertCode(() => resolveFeatureFlags(JSON.parse('{"__proto__":true}')), "INVALID_SCHEMA", "flag.unknown");
  for (const value of ["true", 1, null, undefined]) assertCode(() => resolveFeatureFlags({ studioCore: value }), "INVALID_SCHEMA", "flag.notBoolean");
  for (const value of [null, [], "studioCore"]) assertCode(() => resolveFeatureFlags(value), "INVALID_SCHEMA", "flag.notObject");
  for (const flags of [{ taskRunner: true }, { studioCore: true, contextShadow: true }, { contextObserve: true, contextShadow: true }]) {
    assertCode(() => resolveFeatureFlags(flags), "INVALID_SCHEMA", "flag.missingDependency");
  }
  assert.equal(resolveFeatureFlags({ studioCore: true, contextObserve: true }).contextObserve, true);
});

test("feature flags: the two locked flags cannot be turned on by any combination", () => {
  const all = Object.fromEntries(FEATURE_FLAGS.map((flag) => [flag, true]));
  for (const flag of ["contextApply", "strictExecution"]) {
    const others = { ...all, contextApply: false, strictExecution: false, [flag]: true };
    for (const request of [others, { [flag]: true }]) {
      assert.equal(assertCode(() => resolveFeatureFlags(request), "UNSUPPORTED_CAPABILITY").details.capability, `flag.${flag}`);
    }
    assert.equal(effectiveFeatures(all, new Set(FEATURE_FLAGS))[flag], false, "not even past the check");
  }
});

test("feature flags: a feature runs only when it and all it needs are on and probed", () => {
  const flags = resolveFeatureFlags({ studioCore: true, contextObserve: true, contextShadow: true });
  assert.deepEqual(effectiveFeatures(flags, new Set()), DEFAULT_FEATURE_FLAGS);
  assert.equal(effectiveFeatures(flags, new Set(["studioCore", "contextShadow"])).contextShadow, false);
  const effective = effectiveFeatures(flags, new Set(FEATURE_FLAGS));
  assert.deepEqual(FEATURE_FLAGS.filter((flag) => effective[flag]), ["studioCore", "contextObserve", "contextShadow"]);
});
