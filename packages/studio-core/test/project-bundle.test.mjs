// ST-606, S05, U02: several resources kept as one, what a project gets with it, and what a new project gets from a template (M6-ADR-0078).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId, formatResourceKey } from "../src/index.ts";
import { addSelection, applyPlan, bindResource, createProjectFrom, listTemplates, previewApply, publishBundle, readNeeds, readProjectOverview, tryBundle, trySelection, unbindResource } from "../src/project/index.ts";
import { grantRead, readReleaseLog, readSources, withdrawSource } from "../src/registry/index.ts";
import { processSolver } from "../src/resolver/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { printed, studio } from "./support/cli.mjs";
import { KINDS, stateOf } from "./support/drafts.mjs";
import { projectSetting, textOf } from "./support/projects.mjs";
import { solver, solverTest } from "./support/solver.mjs";

const keyOf = ({ libraryId, resourceId }) => ({ libraryId, resourceId });
const needs = (release, range = "^1.0.0", more = {}) => ({ target: keyOf(release), range, type: "required", ...more });
const WORDS = { name: "Pixel kit", description: "All for pixels.", version: "1.0.0" };
const called = (name) => ({ slug: name.toLowerCase(), metadata: { name, description: "", tags: [] } });

async function setting(t) {
  const made = await projectSetting(t, ["a", "b"]);
  const { place, studioRoot, store, projects } = made;
  const at = (project) => ({ studioRoot, store, projectId: projects[project], solver });
  const look = async (selected, { project = "a", bundle = null, ...more } = {}) => {
    const before = stateOf(place);
    const trial = await tryBundle({ ...at(project), bundle, selected: selected.map((one) => (one.target ? one : { target: keyOf(one) })), ...more });
    assert.deepEqual(stateOf(place), before, "a trial leaves no trace");
    return trial;
  };
  const requestOf = (selected, trial, { project = "a", bundle = null, words, resourceId = bundle?.resourceId ?? createId("resource") } = {}) => ({
    ...at(project), bundle, resourceId, selected: selected.map((one) => (one.target ? one : { target: keyOf(one) })), parts: trial.parts, words: { ...WORDS, ...words },
  });
  return {
    ...made, at, look, requestOf,
    async keep(selected, options = {}) {
      const { record: { libraryId, resourceId, version } } = await publishBundle(requestOf(selected, await look(selected, options), options));
      return { libraryId, resourceId, version };
    },
    async applyAll(project, more) {
      const options = { ...at(project), mode: { type: "install" }, ...more };
      const { plan } = await previewApply(options);
      await applyPlan({ ...options, planDigest: plan.digest });
      return plan;
    },
    bind: (project, release, more) => bindResource({ ...at(project), target: keyOf(release), apply: true, ...more }),
    unbind: (project, release) => unbindResource({ ...at(project), target: keyOf(release), apply: true }),
    overview: async (project) => (await readProjectOverview({ ...at(project), directory: join(place, project) })).bindings,
    file: (project, path) => readFileSync(join(place, project, path), "utf8"),
  };
}
const partNames = ({ parts, names }) => Object.fromEntries(parts.map(({ resource, range }) => [names[formatResourceKey(resource)], range]));
const rules = ({ refused, names }) => refused.map(({ resource, error }) => [names[formatResourceKey(resource)], error.details.issues?.[0].rule ?? error.code]);

solverTest("ST-606: a bundle names what was chosen, in the versions that go together, and not what comes along by itself", async (t) => {
  const { add, look, keep, open, bind } = await setting(t);
  const paper = await add("shared", called("Paper"));
  const lamps = await add("shared", called("Lamps"));
  const painter = await add("shared", { ...called("Painter"), dependencies: [needs(paper)] });
  const waves = await add("shared", { ...called("Waves"), dependencies: [needs(lamps, "^1.0.0", { type: "optional", feature: "light" })] });
  const old = await add("shared", called("Frames"));
  await add("shared", { ...called("Frames"), resourceId: old.resourceId, version: "2.0.0" });
  const folder = await add("shared", { ...called("Folder"), dependencies: [needs(old, "^1.0.0")] });
  // The project's own old lock and bindings are not the bundle's.
  await bind("a", old, { range: "^2.0.0" });

  const trial = await look([painter, waves, folder, old]);
  assert.deepEqual(partNames(trial), { Painter: "^1.0.0", Waves: "^1.0.0", Folder: "^1.0.0", Frames: "^1.0.0" });
  assert.deepEqual([trial.along.map(({ resource }) => trial.names[formatResourceKey(resource)]), trial.present, trial.last, trial.next], [["Paper"], [], null, null]);
  // A feature is switched on by a project alone, so what it brings has to be named.
  const lit = [{ target: keyOf(waves), features: ["light"] }, painter];
  assert.deepEqual(partNames(await look(lit)), { Waves: "^1.0.0", Lamps: "^1.0.0", Painter: "^1.0.0" });

  const record = await keep(lit);
  const { manifest, tree } = await open("b", record);
  assert.deepEqual([manifest.kind, manifest.identity.slug, manifest.version, manifest.metadata, manifest.entrypoints], ["bundle", "pixel-kit", "1.0.0", { name: "Pixel kit", description: "All for pixels.", tags: [] }, { bundle: "bundle.yaml" }]);
  assert.deepEqual([manifest.dependencies.map(({ type }) => type), manifest.license, manifest.permissionsRequested, manifest.provenance], [["required", "required", "required"], { status: "declared", redistribution: "allowed" }, [], undefined], "nothing of the project it was made in");
  assert.deepEqual([tree.entries.map(({ path }) => path), await textOf(await open("b", record), "bundle.yaml")], [["bundle.yaml"], "schemaVersion: 1\n"]);
  assert.equal((await open(null, record)).record.libraryId, painter.libraryId, "the person's own library");
});

solverTest("ST-606: what cannot be is not kept, and neither is what others could not read", async (t) => {
  const { add, look, requestOf, keep, studioRoot, projects, libraries, at } = await setting(t);
  const [one, two] = [await add("shared", called("One")), await add("shared", called("Two"))];
  await add("shared", { ...called("One"), resourceId: one.resourceId, version: "2.0.0" });
  const [low, high] = [await add("shared", { ...called("Low"), dependencies: [needs(one)] }), await add("shared", { ...called("High"), dependencies: [needs(one, "^2.0.0")] })];
  const clash = await look([low, high]);
  assert.deepEqual([clash.result.status, clash.digest, clash.parts], ["failed", null, []]);
  await assertCodeAsync(publishBundle({ ...requestOf([low, high], clash), parts: [{ resource: keyOf(low), range: "^1.0.0" }, { resource: keyOf(high), range: "^1.0.0" }] }), "PLAN_STALE");

  const mine = await add("a", called("Mine"));
  const carrier = await add("shared", { ...called("Carrier"), dependencies: [needs(mine)] });
  const hidden = await look([two, mine]);
  assert.deepEqual([rules(hidden), hidden.digest, hidden.parts], [[["Mine", "bundle.private"]], null, []]);
  assert.deepEqual(rules(await look([carrier])), [["Mine", "bundle.private"]], "nor what comes along");
  await grantRead({ studioRoot, readerId: projects.b, ownerId: projects.a });
  assert.deepEqual(rules(await look([mine], { project: "b" })), [["Mine", "bundle.private"]], "a grant opens it for one project, and not for all");
  // In the project's own library everybody who reads the bundle reads the part.
  const own = await add("a", { ...called("Own"), kind: "bundle", ...KINDS.bundle, dependencies: [needs(mine)] });
  const next = await look([mine, two], { bundle: keyOf(own) });
  assert.deepEqual([next.refused, partNames(next)], [[], { Mine: "^1.0.0", Two: "^1.0.0" }]);
  assert.equal((await keep([mine, two], { bundle: keyOf(own), words: { version: "1.1.0" } })).libraryId, libraries.a);
  await assertCodeAsync(look([two], { project: "b", bundle: keyOf(own) }), "PERMISSION_DENIED");
  await assertCodeAsync(look([two], { bundle: keyOf(two) }), "NOT_FOUND_OR_DENIED", undefined, "a Skill does not become one");

  // Two packs that would come to lie in one folder.
  const packs = [await add("shared", { slug: "pack", kind: "asset", ...KINDS.asset }), await add("shared", { slug: "pack", kind: "asset", ...KINDS.asset })];
  assert.equal(rules(await look(packs))[0][1], "mount.collision");
  // Without a solver nobody knows, and that is no proof.
  await assertCodeAsync(publishBundle({ ...requestOf([two], await look([two])), ...at("a"), solver: processSolver({ command: "/none" }) }), "UNSUPPORTED_CAPABILITY");
});

solverTest("ST-606, A01: a bundle is published once, and only as it was shown", async (t) => {
  const { add, look, requestOf, studioRoot, at } = await setting(t);
  const [one, two] = [await add("shared", called("One")), await add("shared", called("Two"))];
  const request = requestOf([one, two], await look([one, two]));
  const log = async (record) => (await readReleaseLog(studioRoot, keyOf(record))).entries.map(({ record: { version } }) => version);
  await assertCodeAsync(publishBundle({ ...request, words: { ...WORDS, description: " " } }), "INVALID_SCHEMA", "text.blank");
  await assertCodeAsync(publishBundle({ ...request, parts: request.parts.slice(1) }), "PLAN_STALE");
  const { status, record } = await publishBundle(request);
  assert.equal(status, "published");
  assert.deepEqual(await publishBundle(request), { status: "unchanged", record }, "whoever missed the answer asks again");
  await assertCodeAsync(publishBundle({ ...request, words: { ...WORDS, name: "Other" } }), "IDENTITY_CONFLICT");
  await assertCodeAsync(publishBundle({ ...request, words: { ...WORDS, version: "1.1.0" } }), "IDENTITY_CONFLICT", undefined, "a new one with the ID of another");

  // A new version: which number is offered, that the same is not published, and that it does not contain itself.
  const bundle = keyOf(record);
  const same = await look([one, two], { bundle });
  assert.deepEqual([same.last.words, same.next, same.last.parts.length], [WORDS, { minor: "1.1.0", patch: "1.0.1" }, 2]);
  assert.deepEqual(await publishBundle(requestOf([one, two], same, { bundle, words: { version: "1.0.1" } })), { status: "unchanged", record });
  await add("shared", { ...called("One"), resourceId: one.resourceId, version: "1.4.0" });
  assert.equal(partNames(await look([one, two], { bundle })).One, "^1.0.0", "what lets the new one in already says no more than it did");
  await add("shared", { ...called("One"), resourceId: one.resourceId, version: "2.0.0" });
  assert.equal(partNames(await look([one, two], { bundle })).One, "^2.0.0");
  const less = await look([two], { bundle });
  assert.equal(less.names[formatResourceKey(one)], "One", "what was taken out still has its name");
  await assertCodeAsync(publishBundle(requestOf([two], less, { bundle, words: { version: "0.9.0" } })), "INVALID_SCHEMA", "version.notHigher");
  const { record: second } = await publishBundle(requestOf([two], less, { bundle, words: { version: "1.1.0" } }));
  assert.deepEqual(await log(second), ["1.0.0", "1.1.0"]);
  const outer = await add("shared", { ...called("Outer"), kind: "bundle", ...KINDS.bundle, dependencies: [needs(second)] });
  assert.deepEqual(rules(await look([two, outer], { bundle })), [["Pixel kit", "bundle.inItself"]]);
  assert.deepEqual(rules(await look([second], { bundle })), [["Pixel kit", "bundle.inItself"]]);
  assert.equal(partNames(await look([outer]))["Outer"], "^1.0.0", "one bundle in another is fine");

  // A run may not, and neither may anybody once the approval was taken back.
  process.env.STUDIO_ATTEMPT = "attempt";
  try { await assertCodeAsync(publishBundle(request), "PERMISSION_DENIED"); } finally { delete process.env.STUDIO_ATTEMPT; }
  for (const { sourceId } of await readSources(studioRoot)) await withdrawSource({ studioRoot, sourceId });
  await assertCodeAsync(tryBundle({ ...at("a"), bundle, selected: [{ target: keyOf(two) }] }), "PERMISSION_DENIED");
});

solverTest("ST-606, M01, S05: a bundle brings its assets and templates to where they are of use, and takes along what is its own when it goes", async (t) => {
  const { add, keep, bind, unbind, applyAll, overview, file, place, at } = await setting(t);
  const guide = await add("shared", called("Guide"));
  const tree = await add("shared", { ...called("Tree"), kind: "asset", files: { "tree.png": "tree" }, entrypoints: { main: "tree.png" } });
  const rock = await add("shared", { ...called("Rock"), kind: "asset", files: { "rock.png": "rock" }, entrypoints: { main: "rock.png" } });
  const start = await add("shared", { ...called("Start"), kind: "template", files: { "template.yaml": "x", "files/main.gd": "main" }, entrypoints: { template: "template.yaml" } });
  const inner = await keep([tree, start], { words: { name: "Inner" } });
  const outer = await keep([inner, guide, rock], { words: { name: "Outer" } });

  // The project has the rock by itself, and somewhere else.
  await bind("a", rock, { mountPath: "art/rock" });
  const trial = await trySelection({ ...at("a"), selected: [{ target: keyOf(outer) }] });
  await addSelection({ ...at("a"), selected: [{ target: keyOf(outer) }], digest: trial.digest });
  const plan = await applyAll("a");
  assert.deepEqual(plan.operations.map(({ kind, path }) => [kind, path]), [["create", "art/rock/rock.png"], ["create", "assets/tree/tree.png"], ["create", "main.gd"]]);
  const shown = (await overview("a")).find(({ kind }) => kind === "bundle");
  assert.deepEqual(shown.parts.map(({ name, kind, version }) => [name, kind, version]).sort(), [["Guide", "skill", "1.0.0"], ["Inner", "bundle", "1.0.0"], ["Rock", "asset", "1.0.0"]]);
  assert.equal((await overview("a")).find(({ kind }) => kind === "asset").parts, undefined);

  // A new version of a part comes with an update, and the template's file is the person's.
  writeFileSync(join(place, "a/main.gd"), "mine");
  await add("shared", { ...called("Tree"), kind: "asset", resourceId: tree.resourceId, version: "1.1.0", files: { "tree.png": "tree 2" }, entrypoints: { main: "tree.png" } });
  await add("shared", { ...called("Start"), kind: "template", resourceId: start.resourceId, version: "1.1.0", files: { "template.yaml": "x", "files/main.gd": "main 2", "files/new.gd": "new" }, entrypoints: { template: "template.yaml" } });
  assert.deepEqual((await overview("a")).find(({ kind }) => kind === "bundle").parts.map(({ version }) => version), ["1.0.0", "1.0.0", "1.0.0"]);
  await add("shared", { ...called("Guide"), resourceId: guide.resourceId, version: "1.1.0" });
  assert.equal((await overview("a")).find(({ kind }) => kind === "bundle").parts.find(({ name }) => name === "Guide").version, "1.0.0", "the one that it has, not the newest");
  const update = await applyAll("a", { mode: { type: "updateAll" } });
  assert.deepEqual([update.operations.map(({ kind, path }) => [kind, path]), update.notes.map(({ code }) => code)], [[["replace", "assets/tree/tree.png"]], ["templateNotReapplied"]]);
  assert.equal(file("a", "main.gd"), "mine");
  assert.equal((await applyAll("a")).isCurrent, true, "and then there is nothing left to do");
  // In a clone nobody makes the person's file again.
  rmSync(join(place, "a/.studio"), { recursive: true });
  rmSync(join(place, "a/main.gd"));
  const clone = await applyAll("a", { mode: { type: "frozen" } });
  assert.deepEqual([clone.operations, clone.takenOver, clone.notes.map(({ code, path }) => [code, path])], [[], ["art/rock/rock.png", "assets/tree/tree.png"], [["templateFileMissing", "main.gd"], ["templateFileMissing", "new.gd"]]]);
  writeFileSync(join(place, "a/main.gd"), "mine");

  await unbind("a", outer);
  assert.deepEqual((await applyAll("a")).operations.map(({ kind, path }) => [kind, path]), [["remove", "assets/tree/tree.png"]]);
  assert.deepEqual([file("a", "art/rock/rock.png"), file("a", "main.gd")], ["rock", "mine"], "what the project has by itself stays, and so does what is the person's");
});

solverTest("ST-606: a folder in the way of a bundle is said before it is added, whichever came first", async (t) => {
  const { add, keep, bind, at } = await setting(t);
  const pack = (text) => add("shared", { ...called("Pack"), kind: "asset", files: { "x.png": text }, entrypoints: { main: "x.png" } });
  const [one, two] = [await pack("1"), await pack("2")];
  const kit = await keep([one]);
  const attempt = (selected) => trySelection({ ...at("a"), selected });
  await bind("a", two, { mountPath: "assets/pack" });
  assert.deepEqual(rules(await attempt([{ target: keyOf(kit) }])), [["Pixel kit", "mount.collision"]]);
  assert.deepEqual(rules(await attempt([{ target: keyOf(kit) }, { target: keyOf(one), mountPath: "art/pack" }])), [], "the part that is bound by itself goes where that says");
  await bind("b", kit);
  const late = await trySelection({ ...at("b"), selected: [{ target: keyOf(two), mountPath: "assets/pack" }] });
  assert.deepEqual(rules(late), [["Pack", "mount.collision"]]);
});

solverTest("ST-606: a folder becomes a project together with its template, and whatever was there is not touched unseen", async (t) => {
  const { add, place, studioRoot, store, at } = await setting(t);
  const more = { kind: "template", files: { "template.yaml": "x", "files/README.md": "read me", "files/src/main.gd": "main" }, entrypoints: { template: "template.yaml" } };
  const start = await add("shared", { ...called("Start"), ...more });
  const theirs = await add("a", { ...called("Theirs"), ...more });
  const guide = await add("shared", called("Guide"));
  assert.deepEqual((await listTemplates({ studioRoot, store })).map(({ name }) => name), ["Start"], "what is private to a project is no new one's");
  const root = join(place, "fresh");
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, "README.md"), "mine");
  for (const wrong of [theirs, guide]) await assertCodeAsync(createProjectFrom({ studioRoot, store, root, name: "Fresh", template: keyOf(wrong) }), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(Object.keys(stateOf(root)).sort(), [".git", "README.md"], "and nothing is made for a template that is none");

  const { project: { projectId } } = await createProjectFrom({ studioRoot, store, root, name: "Fresh", template: keyOf(start) });
  const options = { ...at("a"), projectId, mode: { type: "install" } };
  const { plan } = await previewApply(options);
  assert.deepEqual([plan.operations.map(({ path }) => path), plan.conflicts.map(({ path, rule }) => [path, rule])], [["src/main.gd"], [["README.md", "file.exists"]]]);
  await assertCodeAsync(applyPlan({ ...options, planDigest: plan.digest }), "DIRTY_CONFLICT");
  assert.equal(readFileSync(join(root, "README.md"), "utf8"), "mine");
  assert.equal((await bindResource({ ...options, target: keyOf(guide), apply: true })).status, "changed", "its project.yaml can be changed by a program");
  await assertCodeAsync(createProjectFrom({ studioRoot, store, root, name: "Fresh", template: keyOf(start) }), "DIRTY_CONFLICT");
});

test("ST-606: what a release needs is told with the version that the project would get", async (t) => {
  const { add, open, at, place } = await setting(t);
  const one = await add("shared", called("One"));
  await add("shared", { ...called("One"), resourceId: one.resourceId, version: "1.3.0" });
  await add("shared", { ...called("One"), resourceId: one.resourceId, version: "2.0.0" });
  const secret = await add("b", called("Secret"));
  const kit = await add("shared", { ...called("Kit"), kind: "bundle", ...KINDS.bundle, dependencies: [needs(one), needs(secret), needs(one, ">=9.0.0", { type: "conflict" })] });
  const found = await readNeeds({ ...at("a"), directory: join(place, "a") }, (await open("a", kit)).manifest);
  assert.deepEqual(found.map(({ name, kind, version }) => [name, kind, version]).sort(([a], [b]) => (a ?? "").localeCompare(b ?? "")), [[null, null, null], ["One", "skill", "1.3.0"]]);
});

solverTest("ST-606: the command line shows a bundle first, publishes only what it has shown, and begins a project with a template", async (t) => {
  const { add, place, studioRoot, projects } = await setting(t);
  const [one, two, start] = [await add("shared", called("One")), await add("shared", called("Two")), await add("shared", { ...called("Start"), kind: "template", files: { "template.yaml": "x", "files/a.gd": "a" }, entrypoints: { template: "template.yaml" } })];
  const [first, second] = [one, two].map(formatResourceKey);
  const command = (resources, ...more) => ["resource", "bundle", ...resources, "--project", projects.a, "--studio", studioRoot, ...more];
  assert.match(await studio(command([first, second]), 1), /Parts:\n  One  \^1\.0\.0, now 1\.0\.0[^]*--name <text>\n  --description <text>/);
  const words = ["--name", "Kit", "--description", "Both."];
  const { digest } = await studio(command([first, second], ...words, "--json"));
  for (const wrong of [["--apply"], ["--digest", digest], ["--feature", "x=y"]]) assert.match(await studio(command([first, second], ...words, ...wrong), 2), /^Usage/);
  assert.match(await studio(command([first], ...words, "--digest", digest, "--apply"), 3), /PLAN_STALE/);
  const { record } = await studio(command([first, second], ...words, "--digest", digest, "--apply", "--json"));
  const target = ["--target", formatResourceKey(record)];
  assert.equal((await studio(command([first], ...target, "--json"))).words.version, "1.1.0");
  assert.equal((await studio(command([first, second], ...target, "--description", "Two.", "--json"))).words.version, "1.0.1");
  assert.match(await studio(command([target[1], first], ...target), 1), /bundle\.inItself/);
  const root = join(place, "fresh");
  mkdirSync(root);
  const { manifest } = JSON.parse(await printed(["project", "create", "--root", root, "--name", "Fresh", "--studio", studioRoot, "--template", formatResourceKey(start), "--json"]));
  assert.deepEqual(manifest.bindings.map(({ target: { resourceId }, mount }) => [resourceId, mount]), [[start.resourceId, { mode: "seed" }]]);
});
