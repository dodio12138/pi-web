// ST-005: what the resolver decides, on small catalogs written out by hand.
// Titles carry the IDs of the development plan (M0-S01 to S03) and of the
// specification, section 29 (S01 to S06).
import assert from "node:assert/strict";
import test from "node:test";
import semver from "semver";
import { canonicalize, lockDigest, parseDocument } from "../src/index.ts";
import { describeExplanation, manifestInputDigest, prepare, resolveProject, snapshotDigest, verifyLock, withoutBindings } from "../src/resolver/index.ts";
import { fixtureJson } from "./helpers.mjs";
import { bindingId, keyText, key, lockOf, project, release, request, reorder, snapshot, sourceId, versions } from "./support/catalogs.mjs";
import { seededRandom, SEED } from "./support/random.mjs";
import { checkScenario, newTally } from "./support/resolver-check.mjs";
import { inParallel, solver, solverTest } from "./support/solver.mjs";

const resolve = (value, options) => resolveProject(value, { solver, ...options });

/** Resolves and checks the result against a lock built by hand from the expected versions. */
async function expectLock(value, expected, names = Object.keys(expected)) {
  const result = await resolve(value);
  assert.equal(result.status, "resolved", JSON.stringify(result));
  assert.deepEqual(versions(result.lock, names), expected);
  const manifest = value.mode.type === "remove" ? withoutBindings(value.manifest, value.mode.bindings) : value.manifest;
  assert.equal(canonicalize(result.lock), canonicalize(lockOf(value.snapshot, manifest, expected)));
  parseDocument("ProjectLock", result.lock);
  assert.equal(result.lockDigest, lockDigest(result.lock));
  return result;
}

async function expectFailure(value, code, details, options) {
  const result = await resolve(value, options);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.error.code, code, JSON.stringify(result.error));
  if (details) assert.deepEqual(result.error.details, details);
  return result;
}
const codes = (result) => result.diagnostics.map(({ code, detail }) => (detail === undefined ? code : `${code}:${detail}`));

test("M0-S02: ranges mean what node-semver's documentation says, and only this side reads them", () => {
  const { versions: all, ranges } = fixtureJson("ranges.json");
  const catalog = snapshot(Object.fromEntries(all.map((version) => [`a@${version}`, {}])));
  for (const { range, matches } of ranges) {
    assert.deepEqual(all.filter((version) => semver.satisfies(version, range)), matches, range);
    const { solverRequest } = prepare(request(catalog, project({ a: range })));
    // Exactly the matching releases are candidates, and all of them are allowed.
    assert.deepEqual(solverRequest.packages, [matches.length], range);
    assert.deepEqual(solverRequest.roots, [{ target: 0, allowed: matches.map((_, position) => position) }]);
    for (const version of all) {
      const lock = lockOf(catalog, project({ a: range }), { a: version });
      assert.equal(verifyLock({ snapshot: catalog, manifest: project({ a: range }), lock }).length === 0, matches.includes(version), `${range} ${version}`);
    }
  }
  // Nothing on the wire could be read as a version or a range.
  const { solverRequest } = prepare(request(snapshot({ "a@1.0.0": { requires: { b: "^1.0.0" } }, "b@1.0.0": { permissions: ["git.push"] } }), project({ a: "^1.0.0" })));
  const texts = [];
  JSON.stringify(solverRequest, (_, value) => { if (typeof value === "string") texts.push(value); return value; });
  assert.deepEqual(texts, ["policy"]);
});

const MANY = {
  "app@1.0.0": { requires: { lib: "^1.0.0", util: "*" } },
  "app@1.1.0": { requires: { lib: "^2.0.0", util: "*" } },
  "lib@1.0.0": {}, "lib@1.5.0": {}, "lib@2.0.0": { requires: { util: "<2.0.0" } }, "lib@2.1.0-beta.1": {},
  "util@1.0.0": {}, "util@1.9.0": {}, "util@2.0.0": {},
};

solverTest("S01: several levels, a prerelease passed over, the highest versions that go together", async () => {
  await expectLock(request(snapshot(MANY), project({ app: "*" })), { app: "1.1.0", lib: "2.0.0", util: "1.9.0" });
  await expectLock(request(snapshot(MANY), project({ app: "*", lib: "^1.0.0" })), { app: "1.0.0", lib: "1.5.0", util: "2.0.0" });
});

solverTest("M0-S02: a prerelease is chosen only where a range names it, and only when nothing stable will do", async () => {
  const catalog = snapshot({ "a@1.0.0": {}, "a@1.1.0-rc.1": {}, "a@1.1.0-rc.2": {}, "b@2.0.0-rc.1": {}, "b@2.0.0-rc.2": {} });
  await expectLock(request(catalog, project({ a: ">=1.0.0-0 <2.0.0" })), { a: "1.0.0" });
  await expectLock(request(catalog, project({ a: "^1.1.0-rc.1" })), { a: "1.1.0-rc.2" });
  await expectLock(request(catalog, project({ a: ">=1.0.0 || 1.1.0-rc.1" })), { a: "1.0.0" });
  await expectFailure(request(catalog, project({ b: "*" })), "UNSATISFIABLE", { reason: "version" });
});

solverTest("M0-S01: roots that contradict each other are named with their ranges, and only they", async () => {
  const catalog = snapshot({
    "a@1.0.0": { requires: { shared: "^1.0.0" } }, "b@1.0.0": { requires: { shared: "^2.0.0" } }, "b@1.1.0": { requires: { shared: "^2.1.0" } },
    "c@1.0.0": { requires: { d: "*" } }, "d@1.0.0": {}, "shared@1.0.0": {}, "shared@2.0.0": {}, "shared@2.1.0": {},
  });
  const { explanation } = await expectFailure(request(catalog, project({ a: "*", b: "^1.0.0", c: "*" })), "UNSATISFIABLE", { reason: "version" });
  const roots = [["a", "*", ["1.0.0"]], ["b", "^1.0.0", ["1.1.0", "1.0.0"]]].map(([name, range, matching]) => ({ bindingId: bindingId(name), target: key(name), range, matching }));
  const byTarget = (a, b) => (a.bindingId < b.bindingId ? -1 : 1);
  assert.deepEqual(explanation.roots, roots.sort(byTarget));
  assert.deepEqual(explanation.blockedBy, []);
  assert.equal(explanation.minimal, true);
  const facts = explanation.facts.map(({ owner, versions: of, target, range, matching }) => [owner, of, target, range, matching]);
  assert.equal(facts.length, 3);
  for (const fact of [
    [key("a"), ["1.0.0"], key("shared"), "^1.0.0", ["1.0.0"]],
    [key("b"), ["1.0.0"], key("shared"), "^2.0.0", ["2.1.0", "2.0.0"]],
    [key("b"), ["1.1.0"], key("shared"), "^2.1.0", ["2.1.0"]],
  ]) assert.ok(facts.some((found) => canonicalize(found) === canonicalize(fact)), JSON.stringify(fact));
  const text = describeExplanation(explanation).join("\n");
  assert.ok(text.includes(`${keyText("b")} 1.1.0 needs ${keyText("shared")} ^2.1.0, which matches 2.1.0.`), text);
  assert.ok(!text.includes(keyText("c")));
  // Naming a root means something: without either of them there is a solution.
  await expectLock(request(catalog, project({ b: "^1.0.0", c: "*" })), { b: "1.1.0", c: "1.0.0", d: "1.0.0", shared: "2.1.0" });
  await expectLock(request(catalog, project({ a: "*", c: "*" })), { a: "1.0.0", c: "1.0.0", d: "1.0.0", shared: "1.0.0" });
});

solverTest("S01: a dependency that no release satisfies is the explanation", async () => {
  const { explanation } = await expectFailure(request(snapshot({ "a@1.0.0": { requires: { gone: "^3.0.0" } }, "gone@1.0.0": {} }), project({ a: "*" })), "UNSATISFIABLE", { reason: "version" });
  assert.deepEqual(explanation.facts.map(({ range, matching }) => [range, matching]), [["^3.0.0", []]]);
  await expectFailure(request(snapshot({}), project({ a: "*" })), "UNSATISFIABLE", { reason: "version" });
});

const OLD = { "a@1.0.0": { requires: { b: "^1.0.0" } }, "b@1.0.0": {}, "c@1.0.0": { requires: { b: "*" } } };
const NEW = { ...OLD, "a@1.1.0": { requires: { b: "^1.0.0" } }, "a@2.0.0": { requires: { b: "^2.0.0" } }, "b@1.1.0": {}, "b@2.0.0": {}, "c@1.1.0": { requires: { b: "*" } } };

solverTest("M0-S02: install keeps the lock where it can, update moves what is asked, updateAll moves everything not pinned", async () => {
  const bindings = { a: "*", c: "*" };
  const { lock } = await expectLock(request(snapshot(OLD), project(bindings)), { a: "1.0.0", b: "1.0.0", c: "1.0.0" });
  const now = (mode, more = {}) => request(snapshot(NEW), project({ ...bindings, ...more }), { lock, ...mode });

  const kept = await expectLock(now({ mode: "install" }), { a: "1.0.0", b: "1.0.0", c: "1.0.0" });
  assert.equal(canonicalize(kept.lock), canonicalize(lock));
  assert.deepEqual(kept.changes, []);
  // Something new comes in at its best version and disturbs nothing.
  await expectLock(request(snapshot({ ...NEW, "d@1.0.0": {}, "d@1.2.0": { requires: { b: "*" } } }), project({ ...bindings, d: "*" }), { lock }), { a: "1.0.0", b: "1.0.0", c: "1.0.0", d: "1.2.0" });
  // A hold gives way only to a need.
  await expectLock(now({ mode: "install" }, { b: "^1.1.0" }), { a: "1.0.0", b: "1.1.0", c: "1.0.0" });

  await expectLock(now({ mode: "update", bindings: ["c"] }), { a: "1.0.0", b: "1.0.0", c: "1.1.0" });
  const updated = await expectLock(now({ mode: "update", bindings: ["a"] }), { a: "2.0.0", b: "2.0.0", c: "1.0.0" });
  assert.deepEqual(new Set(updated.changes.map(({ resource, change, from, to, direct }) => canonicalize([resource, change, from, to, direct]))), new Set([
    canonicalize([key("a"), "upgraded", "1.0.0", "2.0.0", true]), canonicalize([key("b"), "upgraded", "1.0.0", "2.0.0", false]),
  ]));

  await expectLock(now({ mode: "updateAll" }), { a: "2.0.0", b: "2.0.0", c: "1.1.0" });
  await expectLock(now({ mode: "updateAll" }, { a: { range: "*", updateMode: "pinned" } }), { a: "1.0.0", b: "1.1.0", c: "1.1.0" });
});

solverTest("M0-S02: of two locked releases that cannot both stay, the one nearer to the roots does", async () => {
  // `inner` comes first by key, so that key order alone would decide the other way.
  const [inner, outer] = ["x", "y"].sort((a, b) => (keyText(a) < keyText(b) ? -1 : 1));
  const before = { [`${outer}@1.0.0`]: { requires: { [inner]: "*" } }, [`${inner}@1.0.0`]: {} };
  const manifest = project({ [outer]: "*" });
  const { lock } = await expectLock(request(snapshot(before), manifest), { [outer]: "1.0.0", [inner]: "1.0.0" });
  const catalog = snapshot({
    ...before, [`${outer}@2.0.0`]: { requires: { [inner]: "*" } }, [`${inner}@2.0.0`]: {},
    "n@1.0.0": { requires: { [outer]: "^1.0.0", [inner]: "^2.0.0" } }, "n@2.0.0": { requires: { [outer]: "^2.0.0", [inner]: "^1.0.0" } },
  });
  await expectLock(request(catalog, project({ [outer]: "*", n: "*" }), { lock }), { [outer]: "1.0.0", [inner]: "2.0.0", n: "1.0.0" });
});

test("S06: the digests of a result's inputs change with everything that can change the result, and with nothing else", () => {
  const manifest = project({ a: { range: "*", features: ["f", "g"] }, b: "*" }, { platform: "linux" });
  const digests = (edit) => {
    const copy = structuredClone(manifest);
    edit(copy);
    return manifestInputDigest(copy) === manifestInputDigest(manifest);
  };
  for (const edit of [
    (copy) => { copy.bindings[0].range = "^1.0.0"; }, (copy) => { copy.bindings[0].features = ["f"]; }, (copy) => { copy.bindings[0].target = key("c"); },
    (copy) => { copy.bindings.pop(); }, (copy) => { copy.environment.platform = "macos"; }, (copy) => { copy.projectId = project({}, {}, "other").projectId; },
  ]) assert.equal(digests(edit), false, edit.toString());
  for (const edit of [
    (copy) => { copy.name = "renamed"; }, (copy) => { copy.bindings.reverse(); }, (copy) => { copy.bindings[0].features.reverse(); },
    (copy) => { copy.bindings[0].updateMode = "pinned"; }, (copy) => { copy.bindings[0].mount = { mode: "seed" }; },
  ]) assert.equal(digests(edit), true, edit.toString());

  const catalog = snapshot(NEW);
  const same = (edit) => {
    const copy = structuredClone(catalog);
    edit(copy);
    return snapshotDigest(copy) === snapshotDigest(catalog);
  };
  for (const edit of [
    (copy) => { copy.releases[0].lifecycle = "revoked"; }, (copy) => { copy.releases.pop(); }, (copy) => { copy.sources[0].generation++; }, (copy) => { copy.sources[0].complete = false; },
    (copy) => { copy.policy.allowedPermissions = []; }, (copy) => { copy.policy.unknownLicense = "deny"; }, (copy) => { copy.policy.supportedExtensions = []; },
  ]) assert.equal(same(edit), false, edit.toString());
  assert.equal(same((copy) => { copy.releases.reverse(); copy.sources.reverse(); }), true);
});

solverTest("S01: a pinned binding keeps its release until its own request changes", async () => {
  const pinned = (range) => project({ a: { range, updateMode: "pinned" }, c: "*" });
  const first = await expectLock(request(snapshot(OLD), pinned("*")), { a: "1.0.0", b: "1.0.0", c: "1.0.0" });
  const { lock } = first;
  await expectFailure(request(snapshot(NEW), pinned("*"), { lock, mode: "update", bindings: ["a"] }), "PLAN_INVALID", { issues: [{ pointer: "/mode/bindings/0", rule: "update.pinnedBinding" }] });
  // Even where that leaves no solution.
  const { explanation } = await expectFailure(request(snapshot(NEW), project({ a: { range: "*", updateMode: "pinned" }, b: "^2.0.0" }), { lock }), "UNSATISFIABLE", { reason: "version" });
  assert.equal(explanation.roots.find((root) => root.bindingId === bindingId("a")).pinnedTo, "1.0.0");
  const changed = await expectLock(request(snapshot(NEW), pinned("^2.0.0"), { lock }), { a: "2.0.0", b: "2.0.0", c: "1.0.0" });
  assert.deepEqual(codes(changed), ["pinReleased"]);
  // The pinned release is gone from a catalog that was read completely.
  const without = Object.fromEntries(Object.entries(NEW).filter(([name]) => name !== "a@1.0.0"));
  await expectFailure(request(snapshot(without), pinned("*"), { lock }), "SOURCE_UNAVAILABLE", { reason: "missingContent" });
});

solverTest("remove takes a binding out, keeps what is still needed and drops the rest", async () => {
  const { lock } = await expectLock(request(snapshot({ ...OLD, "d@1.0.0": {}, "a@1.0.0": { requires: { b: "^1.0.0", d: "*" } } }), project({ a: "*", c: "*" })), { a: "1.0.0", b: "1.0.0", c: "1.0.0", d: "1.0.0" });
  const catalog = snapshot({ ...NEW, "d@1.0.0": {}, "a@1.0.0": { requires: { b: "^1.0.0", d: "*" } } });
  const result = await expectLock(request(catalog, project({ a: "*", c: "*" }), { lock, mode: "remove", bindings: ["a"] }), { b: "1.0.0", c: "1.0.0" });
  assert.deepEqual(result.changes.map(({ change }) => change), ["removed", "removed"]);
  await expectLock(request(catalog, project({ a: "*" }), { lock: lockOf(catalog, project({ a: "*" }), { a: "1.0.0", b: "1.0.0", d: "1.0.0" }), mode: "remove", bindings: ["a"] }), {});
  await expectFailure(request(catalog, project({ a: "*" }), { lock: null, mode: "remove", bindings: ["z"] }), "PLAN_INVALID", { issues: [{ pointer: "/mode/bindings/0", rule: "remove.unknownBinding" }] });
});

solverTest("M0-S03, S05: an optional dependency counts exactly while a binding switches its feature on", async () => {
  const catalog = snapshot({ "a@1.0.0": { optional: { b: "^1.0.0 #speed", c: "* #extra", d: "*" } }, "b@1.0.0": { requires: { e: "*" } }, "c@1.0.0": {}, "d@1.0.0": {}, "e@1.0.0": {} });
  const withFeatures = (...features) => project({ a: { range: "*", features } });
  assert.deepEqual(codes(await expectLock(request(catalog, withFeatures()), { a: "1.0.0" })), ["optionalWithoutFeature"]);
  await expectLock(request(catalog, withFeatures("speed")), { a: "1.0.0", b: "1.0.0", e: "1.0.0" });
  // The union over all bindings of one resource.
  const both = project({ one: { target: "a", range: "*", features: ["speed"] }, two: { target: "a", range: "^1.0.0", features: ["extra"] } });
  await expectLock(request(catalog, both), { a: "1.0.0", b: "1.0.0", c: "1.0.0", e: "1.0.0" });
  assert.ok(codes(await expectLock(request(catalog, withFeatures("nothing")), { a: "1.0.0" })).includes("featureNotProvided:nothing"));
  // An optional dependency that cannot be met hurts only when it is on, and is then explained.
  const broken = snapshot({ "a@1.0.0": { optional: { gone: "^9.0.0 #speed" } } });
  await expectLock(request(broken, withFeatures()), { a: "1.0.0" });
  const { explanation } = await expectFailure(request(broken, withFeatures("speed")), "UNSATISFIABLE", { reason: "version" });
  assert.deepEqual([explanation.roots[0].features, explanation.facts[0].type, explanation.facts[0].feature], [["speed"], "optional", "speed"]);
});

solverTest("M0-S03, S05: a conflict is kept by another version or by absence, from either side", async () => {
  const catalog = snapshot({ "a@1.0.0": {}, "a@1.1.0": { conflicts: { b: "^2.0.0" } }, "b@1.0.0": {}, "b@2.0.0": {}, "c@1.0.0": { conflicts: { c: ">=2.0.0", never: "*" } } });
  await expectLock(request(catalog, project({ a: "*" })), { a: "1.1.0" });
  await expectLock(request(catalog, project({ a: "*", b: "*" })), { ...(keyText("a") < keyText("b") ? { a: "1.1.0", b: "1.0.0" } : { a: "1.0.0", b: "2.0.0" }) });
  await expectLock(request(catalog, project({ a: "*", b: "^2.0.0" })), { a: "1.0.0", b: "2.0.0" });
  await expectLock(request(catalog, project({ c: "*" })), { c: "1.0.0" });
  const { explanation } = await expectFailure(request(catalog, project({ a: "^1.1.0", b: "^2.0.0" })), "UNSATISFIABLE", { reason: "version" });
  assert.deepEqual(explanation.facts.map(({ type, range }) => [type, range]), [["conflict", "^2.0.0"]]);
  // A release that conflicts with itself can never be chosen.
  await expectFailure(request(snapshot({ "a@1.0.0": { conflicts: { a: "*" } } }), project({ a: "*" })), "UNSATISFIABLE", { reason: "version" });
});

solverTest("M0-S03, S05: a cycle is refused with its path, but another version without one is found", async () => {
  const cyclic = { "a@2.0.0": { requires: { b: "*" } }, "b@1.0.0": { requires: { c: "*" } }, "c@1.0.0": { requires: { a: "*" } } };
  const { explanation } = await expectFailure(request(snapshot(cyclic), project({ a: "*" })), "UNSUPPORTED_CAPABILITY", { capability: "dependency.cycle" });
  assert.deepEqual(explanation.blockedBy, ["cycle"]);
  const path = explanation.cycle.map(({ resource, version }) => `${resource.libraryId}/${resource.resourceId}@${version}`);
  const start = path.indexOf(`${keyText("a")}@2.0.0`);
  assert.deepEqual([...path.slice(start), ...path.slice(0, start)], [`${keyText("a")}@2.0.0`, `${keyText("b")}@1.0.0`, `${keyText("c")}@1.0.0`]);
  await expectLock(request(snapshot({ ...cyclic, "a@1.0.0": {} }), project({ a: "*" })), { a: "1.0.0" });
  await expectLock(request(snapshot({ ...cyclic, "c@0.9.0": {} }), project({ a: "*" })), { a: "2.0.0", b: "1.0.0", c: "0.9.0" });
  await expectFailure(request(snapshot({ "a@1.0.0": { requires: { a: "*" } } }), project({ a: "*" })), "UNSUPPORTED_CAPABILITY", { capability: "dependency.cycle" });
  // A cycle that only a feature closes exists only with it.
  const optional = snapshot({ "a@1.0.0": { optional: { b: "* #loop" } }, "b@1.0.0": { requires: { a: "*" } } });
  await expectLock(request(optional, project({ a: "*" })), { a: "1.0.0" });
  await expectFailure(request(optional, project({ a: { range: "*", features: ["loop"] } })), "UNSUPPORTED_CAPABILITY", { capability: "dependency.cycle" });
});

solverTest("S01: the environment rules releases out, by equality or by range, and never by guessing", async () => {
  const catalog = snapshot({ "a@1.0.0": {}, "a@1.1.0": { environment: { platform: ["linux", "macos"] } }, "a@1.2.0": { environment: { godot: ">=4.3.0 <5.0.0" } } });
  const on = (environment) => request(catalog, project({ a: "*" }, environment));
  await expectLock(on({ godot: "4.4.1", platform: "linux" }), { a: "1.2.0" });
  await expectLock(on({ godot: "5.0.0", platform: "macos" }), { a: "1.1.0" });
  await expectLock(on({ godot: "4.4", platform: "windows" }), { a: "1.0.0" }); // "4.4" is no version, so no range admits it.
  await expectLock(on({}), { a: "1.0.0" });
  const { explanation } = await expectFailure(request(catalog, project({ a: ">=1.1.0" }, { platform: "windows" })), "UNSATISFIABLE", { reason: "environment" });
  assert.deepEqual(explanation.facts.map(({ reason }) => reason).sort(), ["environment:godot", "environment:platform"]);
});

solverTest("policy: permissions, licences, extensions and lifecycle each rule a release out under its own error", async () => {
  const newest = (spec, policy) => request(snapshot({ "a@1.0.0": {}, "a@2.0.0": spec }, { policy }), project({ a: "*" }));
  const only = (spec, policy) => request(snapshot({ "a@2.0.0": spec }, { policy }), project({ a: "*" }));
  for (const [spec, policy, code, reason] of [
    [{ permissions: ["git.push"] }, {}, "PERMISSION_DENIED", "permission:git.push"],
    [{ permissions: ["future.power"] }, { allowedPermissions: ["future.power"] }, "PERMISSION_DENIED", "permission:future.power"],
    [{ license: "unknown" }, { unknownLicense: "deny" }, "PERMISSION_DENIED", "unknownLicense"],
    [{ lifecycle: "yanked" }, {}, "PERMISSION_DENIED", "yanked"],
    [{ lifecycle: "archived" }, {}, "PERMISSION_DENIED", "archived"],
    [{ lifecycle: "revoked" }, {}, "PERMISSION_DENIED", "revoked"],
    [{ critical: ["org.example.unknown"] }, {}, "UNSUPPORTED_CAPABILITY", "extension:org.example.unknown"],
  ]) {
    await expectLock(newest(spec, policy), { a: "1.0.0" });
    const { explanation } = await expectFailure(only(spec, policy), code);
    assert.deepEqual(explanation.facts.map((fact) => fact.reason), [reason]);
  }
  for (const [spec, policy] of [[{ permissions: ["project.read"] }], [{ permissions: ["git.push"] }, { allowedPermissions: ["git.push"] }], [{ license: "unknown" }], [{ critical: ["org.example.known"] }], [{ extensions: { "org.example.unknown": { critical: false } } }]]) {
    await expectLock(newest(spec, policy), { a: "2.0.0" });
  }
  assert.deepEqual(codes(await expectLock(only({ lifecycle: "deprecated" }), { a: "2.0.0" })), ["releaseNotCurrent:deprecated"]);
  await expectLock(newest({ lifecycle: "deprecated" }), { a: "1.0.0" });
});

solverTest("a yanked release stays where it is locked; a revoked one goes, or stops a pinned binding", async () => {
  const catalog = (lifecycle) => snapshot({ "a@1.0.0": { lifecycle }, "a@1.1.0": {} });
  const lock = lockOf(catalog("published"), project({ a: "*" }), { a: "1.0.0" });
  for (const lifecycle of ["yanked", "archived"]) {
    assert.deepEqual(codes(await expectLock(request(catalog(lifecycle), project({ a: "*" }), { lock }), { a: "1.0.0" })), [`releaseNotCurrent:${lifecycle}`]);
    await expectLock(request(catalog(lifecycle), project({ a: "*" }), { lock, mode: "updateAll" }), { a: "1.1.0" });
  }
  // Chosen again, a withdrawn release comes after every other, even a lower one; that is then a downgrade.
  const higher = snapshot({ "a@1.0.0": { lifecycle: "yanked" }, "a@0.9.0": {} });
  await expectLock(request(higher, project({ a: "*" }), { lock }), { a: "1.0.0" });
  const { changes } = await expectLock(request(higher, project({ a: "*" }), { lock, mode: "updateAll" }), { a: "0.9.0" });
  assert.deepEqual(changes.map(({ change, from, to }) => [change, from, to]), [["downgraded", "1.0.0", "0.9.0"]]);
  const replaced = await expectLock(request(catalog("revoked"), project({ a: "*" }), { lock }), { a: "1.1.0" });
  assert.deepEqual(codes(replaced), ["lockedReleaseReplaced:revoked"]);
  await expectFailure(request(catalog("revoked"), project({ a: { range: "*", updateMode: "pinned" } }), { lock }), "PERMISSION_DENIED", { reason: "policy" });
  // One mirror that reports the revocation is enough, wherever it stands in the list.
  const mirrored = catalog("published");
  mirrored.sources.push({ ...mirrored.sources[0], sourceId: sourceId("mirror") });
  mirrored.releases.push({ ...release("a@1.0.0", { lifecycle: "revoked" }), sourceId: sourceId("mirror") });
  await expectLock(request(mirrored, project({ a: "*" }), { lock }), { a: "1.1.0" });
});

test("S06: frozen returns the lock or an error, never another version, and needs no solver", async () => {
  const none = { solver: { solve: () => assert.fail("frozen must not solve") } };
  const manifest = project({ a: "*" });
  const catalog = snapshot(NEW);
  const lock = lockOf(catalog, manifest, { a: "1.0.0", b: "1.0.0" });
  const frozen = (over = {}) => resolveProject({ ...request(catalog, manifest, { lock, mode: "frozen" }), ...over }, none);
  const code = async (over) => (await frozen(over)).error?.code;
  const good = await frozen();
  assert.equal(canonicalize(good.lock), canonicalize(lock));
  assert.deepEqual([good.changes, good.diagnostics], [[], []]);

  assert.deepEqual((await frozen({ manifest: project({ a: "^1.0.0" }) })).error.details, { changed: ["manifest"] }, "a stale lock is not repaired");
  assert.equal(await code({ manifest: project({ a: "^1.0.0" }) }), "PLAN_STALE");
  assert.equal(await code({ snapshot: snapshot({ ...NEW, "b@1.0.0": { lifecycle: "revoked" } }) }), "PERMISSION_DENIED");
  assert.equal(await code({ snapshot: snapshot({ ...NEW, "b@1.0.0": { lifecycle: "yanked" } }) }), undefined);
  assert.equal(await code({ snapshot: snapshot(NEW, { policy: { allowedPermissions: [] } }) }), undefined);
  assert.equal(await code({ snapshot: snapshot({ ...NEW, "b@1.0.0": { title: "other content" } }) }), "IDENTITY_CONFLICT");
  assert.equal(await code({ lock: null }), "PLAN_INVALID");
  // Content is what counts: an incomplete source is a warning if everything locked is there, an error if not.
  const partial = await frozen({ snapshot: snapshot(NEW, { incomplete: { main: "timeout" } }) });
  assert.deepEqual([partial.status, codes(partial)], ["resolved", [`sourceIncomplete:${key("a").libraryId}`]]);
  const without = Object.fromEntries(Object.entries(NEW).filter(([name]) => name !== "b@1.0.0"));
  assert.equal(await code({ snapshot: snapshot(without, { incomplete: { main: "timeout" } }) }), "SOURCE_INCOMPLETE");
  assert.equal(await code({ snapshot: snapshot(without) }), "SOURCE_UNAVAILABLE");
  // Every reason is told with the locked release it is about, not only the gravest one.
  const problems = async (over) => (await frozen(over)).lockProblems;
  const [a, b] = ["a", "b"].map((name) => ({ resource: key(name), version: "1.0.0" }));
  assert.deepEqual(await problems({ manifest: project({ a: "^1.0.0" }), snapshot: snapshot({ ...without, "a@1.0.0": { ...NEW["a@1.0.0"], lifecycle: "revoked" } }) }), [
    { rule: "lock.manifestChanged" }, { rule: "lock.releaseNotInCatalog", ...b }, { rule: "release.revoked", ...a },
  ]);
  assert.deepEqual(await problems({ snapshot: snapshot({ ...NEW, "a@1.0.0": { title: "other content" } }) }), [{ rule: "lock.otherRevision", ...a }]);
  assert.deepEqual(await problems({ snapshot: snapshot(without, { incomplete: { main: "timeout" } }) }), [{ rule: "lock.releaseNotRead", ...b }]);
});

test("M0-S03, S04: a library that was not read completely is SOURCE_INCOMPLETE before anything is solved", async () => {
  const never = { solver: { solve: () => assert.fail("must not solve") } };
  const releases = { "a@1.0.0": { requires: { "other:x": "^2.0.0" } }, "other:x@1.0.0": {} };
  for (const reason of ["pagination", "timeout"]) {
    const result = await resolveProject(request(snapshot(releases, { incomplete: { other: reason } }), project({ a: "*" })), never);
    assert.deepEqual([result.error.code, result.error.details, result.incompleteLibraries], ["SOURCE_INCOMPLETE", { reason }, [key("other:x").libraryId]]);
  }
  // Nobody listed the library at all, or one of its two sources is unfinished.
  const unlisted = snapshot({ "a@1.0.0": { requires: { "nowhere:x": "*" } } });
  assert.equal((await resolveProject(request(unlisted, project({ a: "*" })), never)).error.code, "SOURCE_INCOMPLETE");
  const second = snapshot({ "a@1.0.0": {} });
  second.sources.push({ ...second.sources[0], sourceId: sourceId("second"), complete: false, incompleteReason: "pagination" });
  assert.equal((await resolveProject(request(second, project({ a: "*" })), never)).error.code, "SOURCE_INCOMPLETE");
  // A library that nothing here can reach does not matter.
  assert.ok("solverRequest" in prepare(request(snapshot({ "a@1.0.0": {}, "other:x@1.0.0": {} }, { incomplete: { other: "timeout" } }), project({ a: "*" }))));
  // One that only an excluded release needs does not matter either.
  assert.ok("solverRequest" in prepare(request(snapshot({ "a@1.0.0": {}, "a@2.0.0": { lifecycle: "revoked", requires: { "other:x": "*" } } }, { incomplete: { other: "timeout" } }), project({ a: "*" }))));
});

solverTest("M0-S03: a failure never claims to know what is in an unread library", async () => {
  const catalog = snapshot({ "a@1.0.0": { permissions: ["git.push"], requires: { "other:x": "*" } } }, { incomplete: { other: "timeout" } });
  const { explanation } = await expectFailure(request(catalog, project({ a: "*" })), "PERMISSION_DENIED", { reason: "policy" });
  assert.deepEqual(explanation.facts.map(({ type }) => type), ["excluded"]);
});

solverTest("M0-S03, S04: any step budget gives the full answer or CANCELLED, never a false 'no solution'", async () => {
  const solvable = request(snapshot(MANY), project({ app: "*", lib: "^1.0.0" }));
  const unsolvable = request(snapshot(MANY), project({ app: "^1.1.0", lib: "^1.0.0" }));
  const [good, bad] = [await resolve(solvable), await resolve(unsolvable)];
  assert.deepEqual([good.status, bad.error.code], ["resolved", "UNSATISFIABLE"]);
  let stopped = 0;
  for (let maxSteps = 1; maxSteps <= good.solver.steps + 1; maxSteps++) {
    for (const [value, full] of [[solvable, good], [unsolvable, bad]]) {
      const result = await resolve({ ...value, maxSteps });
      if (result.status === "failed" && result.error.code === "CANCELLED") {
        assert.deepEqual(result.error.details, { reason: "timeout" });
        stopped++;
      } else assert.equal(canonicalize(result), canonicalize(full));
    }
  }
  assert.ok(stopped > 5);
});

solverTest("M0-S02, S03: two projects lock different versions, and updating one leaves the other alone", async () => {
  const catalog = snapshot(NEW);
  const [first, second] = [project({ a: "^1.0.0" }, {}, "first"), project({ a: "^2.0.0" }, {}, "second")];
  const one = await expectLock(request(catalog, first), { a: "1.1.0", b: "1.1.0" });
  const two = await expectLock(request(catalog, second), { a: "2.0.0", b: "2.0.0" });
  const shared = await expectLock(request(catalog, { ...second, bindings: first.bindings }), { a: "1.1.0", b: "1.1.0" });
  assert.ok(one.lock.instances.every(({ instanceId }) => !shared.lock.instances.some((other) => other.instanceId === instanceId)), "instances belong to one project");
  const before = canonicalize(two.lock);
  const moved = await expectLock(request(catalog, { ...first, bindings: second.bindings }, { lock: one.lock }), { a: "2.0.0", b: "2.0.0" });
  assert.equal(moved.changes.length, 2);
  assert.equal(canonicalize((await resolve(request(catalog, second, { lock: two.lock }))).lock), before);
  assert.equal((await resolve(request(catalog, second, { lock: one.lock }))).error.code, "PLAN_INVALID");
});

test("a request that contradicts itself is refused before solving", () => {
  const catalog = snapshot({ "a@1.0.0": {} });
  const base = request(catalog, project({ a: "*" }));
  const error = (change) => {
    const value = structuredClone(base);
    change(value);
    const { done } = prepare(value);
    assert.equal(done?.status, "failed");
    return done.error;
  };
  const rule = (change) => error(change).details.issues[0].rule;
  assert.equal(error((value) => { value.snapshot.releases[0].manifest.metadata.name = "changed"; }).code, "INTEGRITY_FAILED");
  assert.equal(error((value) => { value.snapshot.releases.push(release("a@1.0.0", { title: "other" })); }).code, "IDENTITY_CONFLICT");
  assert.equal(error((value) => { value.schemaVersion = 2; }).code, "UNSUPPORTED_VERSION");
  assert.equal(error((value) => { value.surprise = 1; }).code, "INVALID_SCHEMA");
  assert.equal(rule((value) => { value.snapshot.releases[0].sourceId = sourceId("nobody"); }), "snapshot.unknownSource");
  assert.equal(rule((value) => { value.snapshot.sources.push(value.snapshot.sources[0]); }), "snapshot.duplicateSource");
  assert.equal(rule((value) => { value.snapshot.sources.push({ ...value.snapshot.sources[0], sourceId: sourceId("other"), libraryId: key("other:x").libraryId }); value.snapshot.releases[0].sourceId = sourceId("other"); }), "snapshot.sourceOfOtherLibrary");
  // A lock whose content differs from the catalog's under the same version.
  const lock = lockOf(snapshot({ "a@1.0.0": { title: "other" } }), base.manifest, { a: "1.0.0" });
  assert.equal(error((value) => { value.lock = lock; }).code, "IDENTITY_CONFLICT");
});

solverTest("S02: the order of any list and of any key changes no byte of the answer", async () => {
  const random = seededRandom();
  const catalog = snapshot({ ...NEW, "a@3.0.0": { requires: { b: ["^2.0.0", ">=1.0.0"] }, optional: { c: "* #f" }, conflicts: { d: "*" }, environment: { platform: ["linux", "macos"] } } });
  const value = request(catalog, project({ a: { range: "*", features: ["f", "g"] }, c: "*" }, { platform: "linux", godot: "4.4.1" }));
  const { lock } = await resolve(value);
  for (const base of [value, { ...value, lock, mode: { type: "updateAll" } }]) {
    const first = await resolve(base);
    const [expected, text] = [canonicalize(first), JSON.stringify(first.lock)];
    await inParallel(Array.from({ length: 12 }), async () => {
      const other = reorder(random, base);
      const result = await resolve(other);
      assert.equal(canonicalize(result), expected);
      // The lock itself is already in one order, without sorting it here.
      assert.equal(JSON.stringify(result.lock), text);
    });
  }
});

solverTest("random catalogs: the answer is the one that trying everything gives, and every explanation is true and minimal", async (t) => {
  const tally = newTally();
  await inParallel(Array.from({ length: 60 }, (_, index) => (SEED + index) >>> 0), async (seed) => {
    await checkScenario(solver, seed, tally).catch((error) => { throw new Error(`seed ${seed}: ${error.message}`, { cause: error }); });
  });
  t.diagnostic(`seeds from ${SEED}: ${JSON.stringify(tally)}`);
  assert.ok(tally.solved > 60 && tally.choices > 20 && tally.ranges > 10);
});
