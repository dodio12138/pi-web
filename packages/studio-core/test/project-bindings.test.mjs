// ST-202: which resources a project wants, `studio project bind` and `unbind` (M2-ADR-0029). What happens to the text of project.yaml is in project-manifest-edit.test.mjs.
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId, parseYamlDocument } from "../src/index.ts";
import { bindResource, unbindResource, withProjectLock } from "../src/project/index.ts";
import { grantRead, readReleaseLog, revokeGrant } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { objectPath } from "./support/disk-stores.mjs";
import { KINDS, stateOf } from "./support/drafts.mjs";
import { projectSetting } from "./support/projects.mjs";

/** The projects of projectSetting(), with what `a` binds. */
async function setting(t, names = ["a"]) {
  const made = await projectSetting(t, names);
  const { place, studioRoot, store, projects } = made;
  const file = join(place, "a/project.yaml");
  // Makes the project's .studio/ (ST-203), so that nothing below has to look past it.
  await withProjectLock(join(place, "a"), async () => {});
  const options = ({ libraryId, resourceId }, more) => ({ studioRoot, store, projectId: projects.a, target: { libraryId, resourceId }, apply: true, ...more });
  return {
    ...made, file,
    bind: (release, more) => bindResource(options(release, more)),
    unbind: (release, more) => unbindResource(options(release, more)),
    bindings: () => parseYamlDocument("ProjectManifest", readFileSync(file)).bindings,
    edit: (change) => writeFileSync(file, change(readFileSync(file, "utf8"))),
    cli: (command, { libraryId, resourceId }, args = [], code = 0) => studio(["project", command, projects.a, `${libraryId}/${resourceId}`, "--studio", studioRoot, ...args], code),
  };
}
const ofKind = (kind) => ({ kind, files: KINDS[kind].files, entrypoints: KINDS[kind].entrypoints, slug: kind });

test("ST-202: a new binding gets its mount from the kind, and says no more than it was told", async (t) => {
  const { add, bind, bindings, file, studioRoot, place } = await setting(t);
  const outside = () => Object.entries(stateOf(place)).filter(([name]) => !["a", "a/project.yaml"].includes(name));
  const mounts = { skill: { mode: "agent-only" }, knowledge: { mode: "agent-only" }, bundle: { mode: "agent-only" }, workflow: { mode: "agent-only" }, template: { mode: "seed" } };
  const expected = [];
  for (const kind of Object.keys(KINDS)) {
    const release = await add("shared", ofKind(kind));
    const { libraryId, resourceId } = release;
    const before = stateOf(place);
    if (kind === "asset") await assertCodeAsync(bind(release), "PLAN_INVALID", "mount.pathRequired");
    else if (kind !== "template") await assertCodeAsync(bind(release, { mountPath: "x" }), "PLAN_INVALID", "mount.notAllowed");
    for (const mountPath of ["../x", "/x", "a//b"]) await assertCodeAsync(bind(release, { mountPath }), "INVALID_SCHEMA");
    const preview = await bind(release, { apply: false, ...(kind === "asset" ? { mountPath: "assets/骨" } : {}) });
    assert.deepEqual([preview.status, preview.isWritten, preview.previous, stateOf(place)], ["changed", false, null, before]);

    const others = outside();
    const { binding, slug, kind: found, isWritten } = await bind(release, kind === "asset" ? { mountPath: "assets/骨" } : {});
    assert.deepEqual([slug, found, isWritten, outside()], [kind, kind, true, others]);
    assert.match(binding.bindingId, /^bind_/);
    const mount = mounts[kind] ?? { mode: "managed-asset", path: "assets/骨" };
    expected.push({ bindingId: binding.bindingId, target: { libraryId, resourceId }, range: "^1.0.0", features: [], updateMode: "manual", mount });
    assert.deepEqual([binding, bindings()], [expected.at(-1), expected]);
  }
  const more = await bind(await add("shared", ofKind("template")), { mountPath: "start", range: "1.x", isPinned: true, features: ["b", "a"] });
  assert.deepEqual([more.binding.mount, more.binding.range, more.binding.updateMode, more.binding.features], [{ mode: "seed", path: "start" }, "1.x", "pinned", ["b", "a"]]);
  assert.ok(!readFileSync(file, "utf8").includes(studioRoot));
});

test("ST-202: the range starts at the release that would be chosen now: published, then stable, then the highest", async (t) => {
  const { add, set, bind } = await setting(t);
  const first = await add("shared", { version: "1.0.0" });
  const { resourceId } = first;
  const at = {};
  for (const version of ["1.1.0", "1.2.0", "2.0.0", "3.0.0-rc.1"]) at[version] = await add("shared", { resourceId, version });
  // Neither would be chosen here: the project has no godot, and nobody knows such a permission.
  await add("shared", { resourceId, version: "4.0.0", environment: { godot: "^4.0.0" } });
  await add("shared", { resourceId, version: "5.0.0", permissionsRequested: ["mind.read"] });
  const range = async () => (await bind(first, { apply: false })).binding.range;
  assert.equal(await range(), "^2.0.0");
  await set("shared", at["2.0.0"], "yanked");
  await set("shared", at["1.2.0"], "deprecated");
  assert.equal(await range(), "^1.1.0");
  await set("shared", at["1.1.0"], "archived");
  await set("shared", first, "revoked");
  assert.equal(await range(), "^3.0.0-rc.1");
  // A given range counts by the same releases.
  for (const wanted of ["^1.0.0", "1.2.0"]) assert.equal((await bind(first, { apply: false, range: wanted })).binding.range, wanted);
  for (const wanted of ["^2.0.0", "1.1.0", "^3.0.0", "^4.0.0", ">=9.0.0"]) assert.equal((await assertCodeAsync(bind(first, { range: wanted }), "UNSATISFIABLE")).details.reason, "version", wanted);
  for (const wanted of ["latest", " ^1.0.0", ""]) await assertCodeAsync(bind(first, { range: wanted }), "INVALID_SCHEMA");

  for (const version of ["3.0.0-rc.1", "1.2.0"]) await set("shared", at[version], "yanked");
  const { message } = await assertCodeAsync(bind(first), "UNSATISFIABLE");
  assert.equal(message, "No release can be newly chosen. There are: 5.0.0 (permission:mind.read), 4.0.0 (environment:godot), 2.0.0 (yanked), 1.2.0 (yanked), 1.1.0 (archived), 3.0.0-rc.1 (yanked), 1.0.0 (revoked)");
});

test("ST-202: a binding that is there keeps its ID and all that is not named, and two for one resource are for a person", async (t) => {
  const { add, bind, unbind, bindings, edit, file, place } = await setting(t);
  const [one, asset] = [await add("shared", { slug: "one" }), await add("shared", ofKind("asset"))];
  await add("shared", { resourceId: one.resourceId, version: "2.0.0" });
  await bind(one, { range: "^1.0.0", features: ["x"], isPinned: true });
  await bind(asset, { mountPath: "art" });
  const [first, second] = bindings();
  for (const [release, options, change] of [
    [one, { range: ">=2.0.0" }, { range: ">=2.0.0" }], [one, { isPinned: false }, { updateMode: "manual" }], [one, { features: ["y", "z"] }, { features: ["y", "z"] }], [asset, { mountPath: "art/2" }, { mount: { mode: "managed-asset", path: "art/2" } }],
    [asset, { isPinned: true }, { updateMode: "pinned" }],
  ]) {
    const [before, index] = [bindings(), release === one ? 0 : 1];
    const { status, previous, binding } = await bind(release, options);
    const expected = { ...before[index], ...change };
    assert.deepEqual([status, previous, binding, bindings()], ["changed", before[index], expected, before.with(index, expected)]);
    const written = stateOf(place);
    for (const again of [options, {}]) assert.deepEqual([(await bind(release, again)).status, stateOf(place)], ["unchanged", written]);
  }
  assert.deepEqual(bindings().map(({ bindingId }) => bindingId), [first.bindingId, second.bindingId]);
  await assertCodeAsync(bind(one, { mountPath: "x" }), "PLAN_INVALID", "mount.notAllowed");

  const other = createId("binding");
  edit((text) => text.replace(/\n {2}- bindingId[^]*?(?=\n {2}- )/, (item) => item.replace(first.bindingId, other) + item));
  const before = readFileSync(file, "utf8");
  for (const attempt of [() => bind(one), () => bind(one, { range: "^1.0.0" }), () => unbind(one)]) {
    const { message, details } = await assertCodeAsync(attempt(), "PLAN_INVALID", "binding.duplicateTarget");
    assert.ok(message.includes(first.bindingId) && message.includes(other));
    assert.deepEqual(details.issues.map(({ pointer }) => pointer), ["/bindings/0", "/bindings/1"]);
  }
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal((await unbind(asset)).status, "changed");
  assert.deepEqual(bindings().map(({ bindingId }) => bindingId), [other, first.bindingId]);
});

test("R04: what a project may not read cannot be bound, in the same words as what is not there; unbinding it works", async (t) => {
  const { studioRoot, projects, libraries, add, bind, unbind, bindings, cli } = await setting(t, ["a", "b"]);
  const hidden = await add("b", { slug: "secret" });
  const [here, nowhere] = [{ libraryId: libraries.shared, resourceId: createId("resource") }, { libraryId: createId("library"), resourceId: createId("resource") }];
  const answers = [];
  for (const release of [hidden, here, nowhere]) for (const args of [[], ["--range", "^1.0.0"], ["--mount", "x"], ["--apply"]]) answers.push(await cli("bind", release, args, 3));
  assert.deepEqual([...new Set(answers)], ["NOT_FOUND_OR_DENIED: Not found, or access is not allowed.\n"]);

  const { grant } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  assert.equal((await bind(hidden)).slug, "secret");
  await revokeGrant({ studioRoot, grantId: grant.grantId });
  assert.equal(await cli("bind", hidden, ["--pin"], 3), answers[0]);
  const { bindingId } = bindings()[0];
  const name = `${hidden.libraryId}/${hidden.resourceId}`;
  assert.equal(await cli("unbind", hidden), `${name}\nTakes out ${bindingId}, ^1.0.0.\nPreview only: nothing was written. Add --apply to write project.yaml.\n`);
  assert.equal(bindings().length, 1);
  assert.equal(await cli("unbind", hidden, ["--apply"]), `${name}\nTakes out ${bindingId}, ^1.0.0.\nproject.yaml is written.\n`);
  assert.deepEqual(bindings(), []);
  assert.equal(await cli("unbind", hidden, ["--apply"]), `${name}\nThe project has no binding for this resource.\nNothing changed.\n`);
  assert.equal((await unbind(nowhere)).status, "unchanged");
});

test("ST-202: a library with something unreadable, or a policy nobody knows, stops bind but not unbind", async (t) => {
  const { studioRoot, store, add, bind, unbind, edit, bindings } = await setting(t);
  const [good, damaged] = [await add("shared"), await add("shared")];
  const own = await add("a");
  await bind(good);
  const { entries: [{ record }] } = await readReleaseLog(studioRoot, damaged);
  rmSync(objectPath(studioRoot, { kind: "manifest", digest: record.revisionDigest }));
  for (const release of [good, damaged]) await assertCodeAsync(bind(release, { isPinned: true }), "SOURCE_INCOMPLETE");
  assert.equal((await bind(own)).status, "changed", "another library does not matter");
  assert.equal((await unbind(good)).status, "changed");

  edit((text) => text.replace("policyRef: default-project", "policyRef: strict"));
  assert.deepEqual((await assertCodeAsync(bind(own, { isPinned: true }), "UNSUPPORTED_CAPABILITY")).details, { capability: "policy:strict" });
  await unbind(own);
  assert.deepEqual(bindings(), []);
  await assertCodeAsync(bindResource({ studioRoot, store, projectId: createId("project"), target: own }), "NOT_FOUND_OR_DENIED");
});

test("ST-202: the command line shows a change, writes it with --apply only, and gives the YAML when it must not write", async (t) => {
  const { add, cli, file, bindings, edit, place } = await setting(t);
  const release = await add("shared", { slug: "help" });
  await add("shared", { resourceId: release.resourceId, version: "2.0.0", slug: "godot-help" });
  const name = `${release.libraryId}/${release.resourceId}`;
  const before = stateOf(place);
  const lines = (range, features, update) => `godot-help  skill  ${name}\n  range     ${range}\n  features  ${features}\n  update    ${update}\n  mount     agent-only\n`;
  const last = "Preview only: nothing was written. Add --apply to write project.yaml.\n";
  assert.equal(await cli("bind", release), lines("^2.0.0", "none", "manual") + last);
  assert.equal(await cli("bind", release, ["--range", "^1.0.0", "--pin", "--feature", "a", "--feature", "b"]), lines("^1.0.0", "a, b", "pinned") + last);
  const { ok, isWritten, binding } = await cli("bind", release, ["--json"]);
  assert.deepEqual([ok, isWritten, binding.range, stateOf(place)], [true, false, "^2.0.0", before]);
  assert.equal(await cli("bind", release, ["--pin", "--apply"]), `${lines("^2.0.0", "none", "pinned")}project.yaml is written.\n`);
  assert.equal(await cli("bind", release, ["--range", "^1.0.0", "--no-pin", "--feature", "a", "--apply"]), `${lines("^2.0.0 → ^1.0.0", "none → a", "pinned → manual")}project.yaml is written.\n`);
  assert.equal(await cli("bind", release, ["--apply"]), `${lines("^1.0.0", "a", "manual")}Nothing changed.\n`);
  assert.equal(await cli("bind", release, ["--range", "^3.0.0"], 1), "UNSATISFIABLE: No release that can be newly chosen matches ^3.0.0. There are: 2.0.0, 1.0.0\n");
  assert.match(await cli("bind", release, ["--mount", "x"], 1), /^PLAN_INVALID: Only agents read this resource \(skill\)\./);

  edit((text) => text.replace("range: ^1.0.0", "range: ^1.0.0  # 为什么"));
  const [text, state] = [readFileSync(file, "utf8"), stateOf(place)];
  for (const more of [[], ["--apply"]]) {
    const refused = await cli("bind", release, ["--range", "^2.0.0", ...more], 1);
    const [head, yaml] = refused.split("\n\n");
    assert.match(head, /\n {2}range {5}\^1\.0\.0 → \^2\.0\.0\n[^]*\nDIRTY_CONFLICT: The bindings in project\.yaml are not written as this command writes them.*\n {2}\/bindings bindings\.handWritten\nAll bindings, to be put there by hand:$/);
    assert.equal(yaml, `${/bindings:[^]*?agent-only\n/.exec(text)[0].replace("^1.0.0  # 为什么", "^2.0.0")}`);
    const json = await cli("unbind", release, ["--json", ...more], 1);
    assert.deepEqual([json.ok, json.status, json.isWritten, json.error.code, json.yaml], [false, "refused", false, "DIRTY_CONFLICT", "bindings: []\n"]);
  }
  assert.deepEqual(stateOf(place), state);
  // By hand, then.
  edit(() => text.replace(/bindings:[^]*?agent-only\n/, "bindings: []\n"));
  assert.deepEqual(bindings(), []);
  assert.match(await cli("bind", release, ["--apply"]), /project\.yaml is written\.\n$/);
});
