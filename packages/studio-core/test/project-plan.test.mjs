// ST-203, M01, M02: which files a project needs for a lock, and what happens to those that are there (M2-ADR-0031). A pure function, so nothing here touches a disk.
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalize, lockDigest, parseYamlDocument } from "../src/index.ts";
import { lockYaml } from "../src/project/files.ts";
import { directoriesAbove, projectionOf, wantedOf } from "../src/project/plan.ts";
import { assertCode, reverseKeys } from "./helpers.mjs";
import { bindingId, reorder } from "./support/catalogs.mjs";
import { modelOf } from "./support/plan-model.mjs";
import { byChoice, randomChoices } from "./support/random-choices.mjs";
import { digest, lockOf, outcomes, planFor, planInput, stateOf } from "./support/plans.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

const asset = (files, more = {}) => ({ kind: "asset", at: "art", files, ...more });
const template = (files, more = {}) => ({ kind: "template", files: { "template.yaml": "x", ...Object.fromEntries(Object.entries(files).map(([path, content]) => [`files/${path}`, content])) }, ...more });
const pathsIn = (input) => projectionOf(input, wantedOf(input)).receipts.map(({ path, ownership }) => `${ownership} ${path}`);

test("M01, M02: every row of the comparison, for a file's bytes and for whether it is executable", () => {
  const [OLD, NEW, THEIRS] = ["old", "new", "theirs"];
  const link = { rule: "file.notOrdinary" };
  // What Studio put there, what is there, what is wanted, and what happens.
  const rows = [
    [null, null, NEW, "create"], [null, NEW, NEW, "takeOver"], [null, THEIRS, NEW, "file.exists"], [null, [NEW, true], NEW, "file.exists"], [null, link, NEW, link.rule],
    [OLD, OLD, NEW, "replace"], [OLD, NEW, NEW, undefined], [OLD, OLD, OLD, undefined], [OLD, null, NEW, "create"], [OLD, null, OLD, "create"], [OLD, THEIRS, NEW, "file.changed"], [OLD, THEIRS, OLD, "file.changed"], [OLD, link, NEW, link.rule],
    [OLD, OLD, null, "remove"], [OLD, null, null, undefined], [OLD, THEIRS, null, "file.changed"], [OLD, { rule: "file.directory" }, null, "file.directory"],
    // The bytes alone are not the file.
    [OLD, OLD, [OLD, true], "replace"], [OLD, [OLD, true], NEW, "file.changed"], [OLD, [OLD, true], [OLD, true], undefined], [OLD, [NEW, true], NEW, "file.changed"], [[OLD, true], OLD, null, "file.changed"], [[OLD, true], [OLD, true], null, "remove"],
  ];
  for (const [base, current, wanted, expected] of rows) {
    const input = planInput({ resources: { hero: asset({ other: "x", ...(wanted === null ? {} : { file: wanted }) }) }, receipts: base === null ? {} : { "art/file": [base, "hero"] } });
    const plan = planFor(input, { "art/file": current, "art/other": "x" });
    const message = JSON.stringify([base, current, wanted]);
    assert.equal(outcomes(plan)["art/file"], expected, message);
    const [operation] = plan.operations;
    if (operation) assert.deepEqual([operation.old, operation.next], [current === null ? null : stateOf(current), wanted === null ? null : stateOf(wanted)], message);
    // Whatever happened, afterwards there is a receipt for exactly what is wanted.
    assert.deepEqual(projectionOf(input, wantedOf(input)).receipts.map(({ path, digest: put, executable }) => [path, put, executable]), [...(wanted === null ? [] : [["art/file", ...Object.values(stateOf(wanted))]]), ["art/other", digest("x"), false]], message);
  }
  // Whose binding it was does not matter: an asset that is bound again goes on where the old one was.
  assert.deepEqual(outcomes(planFor(planInput({ resources: { hero: asset({ file: "new" }) }, receipts: { "art/file": ["old", "gone"] } }), { "art/file": "old" })), { "art/file": "replace" });
});

test("ST-203: a template's files are made once, and are the project's from then on", () => {
  const files = { "a.gd": "a", "b.gd": "b", "c.gd": "c", "sub/d.gd": "d" };
  const there = { "a.gd": "a", "b.gd": "changed" };
  const resources = { base: template(files) };
  assert.deepEqual(outcomes(planFor(planInput({ resources }), there)), { "a.gd": "takeOver", "b.gd": "file.exists", "c.gd": "create", "sub/d.gd": "create" });
  // What another binding left there is not the template's to replace.
  assert.deepEqual(outcomes(planFor(planInput({ resources: { base: template({ x: "new" }, { at: "art" }) }, receipts: { "art/x": ["old", "gone"], "art/y": ["old", "gone"] } }), { "art/x": "old", "art/y": "old" })), { "art/x": "file.exists", "art/y": "remove" });

  // Applied: edited, deleted and replaced by a link, a newer release, another mount. Only the receipts stay, as they were.
  const receipts = Object.fromEntries(Object.entries(files).map(([path, text]) => [path, [text, "base", "owned", null]]));
  const later = { "a.gd": "changed", "sub/d.gd": { rule: "file.notOrdinary" } };
  for (const change of [{}, { version: "2.0.0", files: { "files/a.gd": "2", "files/new.gd": "2" } }, { at: "elsewhere" }]) {
    const input = planInput({ resources: { base: template(files, change) }, receipts });
    const plan = planFor(input, later);
    assert.deepEqual([outcomes(plan), plan.notes.map(({ code }) => code)], [{}, ["templateNotReapplied"]], "the receipts name another instance");
    assert.deepEqual(projectionOf(input, wantedOf(input)).receipts, input.projection.receipts.toSorted((a, b) => (a.path < b.path ? -1 : 1)));
  }
  const unbound = planInput({ resources: {}, receipts });
  assert.deepEqual([outcomes(planFor(unbound, { ...files, ...later })), pathsIn(unbound)], [{}, []], "forgotten, and left where they are");

  // A clone has the lock but no receipts, and so has a branch that was away: applied all the same.
  for (const known of [null, {}]) {
    const input = planInput({ resources, before: resources, receipts: known });
    const plan = planFor(input, there);
    assert.deepEqual([outcomes(plan), plan.notes], [{}, ["c.gd", "sub/d.gd"].map((path) => ({ code: "templateFileMissing", path }))]);
    assert.deepEqual(pathsIn(input), Object.keys(files).map((path) => `owned ${path}`), "as in the first copy");
  }
  const updated = planFor(planInput({ resources: { base: template(files, { version: "2.0.0" }) }, before: resources }), files);
  assert.deepEqual(updated.notes.map(({ code, version }) => [code, version]), [["templateNotReapplied", "2.0.0"], ["noRecords", undefined]]);
  // Another binding of the same template is another first time.
  assert.deepEqual(outcomes(planFor(planInput({ resources: { base: template({ x: "1" }, { bindings: ["new"] }) }, before: { base: template({ x: "1" }) } }), {})), { x: "create" });
});

test("ST-203: a mounted resource goes into the project, and every other one whole into a directory of its own", () => {
  const input = planInput({
    resources: {
      guide: { files: { "SKILL.md": "x" } }, notes: { isDependency: true, slug: "boss-notes", version: "1.2.3-beta.1" }, hero: asset({ "a.png": "x", empty: null }), sound: { kind: "asset", isDependency: true },
      base: template({ "a.gd": "x", empty: null }, { at: "src/game" }), both: asset({ b: "x" }, { bindings: ["here", "there", "read"], mounts: [{ at: "here" }, { at: "there" }, { mode: "agent-only", at: undefined }] }),
    },
  });
  const plan = planFor(input);
  assert.deepEqual(outcomes(plan), Object.fromEntries(["art/a.png", "here/b", "src/game/a.gd", "there/b"].map((path) => [path, "create"])), "not template.yaml");
  assert.deepEqual(plan.notes.map(({ code, path }) => [code, path]).sort(), [["emptyDirectoryLeftOut", "art/empty"], ["emptyDirectoryLeftOut", "src/game/empty"]]);
  const short = ({ instanceId, directory }) => {
    const { version, revisionDigest } = input.lock.instances.find((instance) => instance.instanceId === instanceId);
    assert.ok(directory.endsWith(`-${version}-${revisionDigest.slice(7, 19)}`), directory);
    return directory.slice(".studio/resources/".length, -13);
  };
  assert.deepEqual(plan.directories.map(short), ["boss-notes-1.2.3-beta.1", "both-1.0.0", "guide-1.0.0", "sound-1.0.0"]);
  // A name has room for 255 bytes, a version for 256.
  const [{ directory }] = planFor(planInput({ resources: { guide: { version: `1.0.0-${"a".repeat(250)}` } } })).directories;
  assert.match(directory, /^\.studio\/resources\/guide-1\.0\.0-a{188}-[0-9a-f]{12}$/);
});

test("ST-606: the assets and templates of a bundle go into the project, once, and by the rules of any other", () => {
  const kit = { kind: "bundle", mode: "agent-only", files: { "bundle.yaml": "x" } };
  const part = (spec) => ({ ...spec, isDependency: true });
  const of = (resources, more) => planInput({ resources: { kit, ...resources }, ...more });
  const hero = part(asset({ a: "new", b: "new" }));
  const input = of({ hero, base: part(template({ "m.gd": "m" })), guide: part({ files: { "SKILL.md": "x" } }) });
  const plan = planFor(input);
  assert.deepEqual(outcomes(plan), { "assets/hero/a": "create", "assets/hero/b": "create", "m.gd": "create" });
  assert.deepEqual(plan.directories.map(({ directory }) => directory.split("/")[2].split("-")[0]), ["guide", "kit"], "and not a second time where only agents look");
  assert.deepEqual(projectionOf(input, wantedOf(input)).receipts.map(({ path, bindingId: by, ownership, mountPath }) => [path, by === bindingId("kit"), ownership, mountPath]), [["assets/hero/a", true, "managed", "assets/hero"], ["assets/hero/b", true, "managed", "assets/hero"], ["m.gd", true, "owned", null]]);

  // What a person kept of an asset is no template's file, and the other way round.
  const receipts = { "assets/hero/a": ["old", "kit", "owned", "assets/hero"], "assets/hero/b": ["old", "kit", "managed", "assets/hero"], "m.gd": ["m", "kit", "owned", null] };
  const base = { base: part(template({ "m.gd": "m2", "n.gd": "n" }, { version: "2.0.0" })) };
  const later = planFor(of({ hero, ...base }, { before: { kit, hero, base: part(template({ "m.gd": "m" })) }, receipts }), { "assets/hero/a": "mine", "assets/hero/b": "old", "m.gd": "mine" });
  assert.deepEqual([outcomes(later), later.notes.map(({ code }) => code).sort()], [{ "assets/hero/b": "replace" }, ["keptFileOutdated", "templateNotReapplied"]]);
  // The asset has left the bundle: what was kept of it is forgotten, and not taken for a template's.
  assert.deepEqual(pathsIn(of(base, { before: { kit, hero, ...base }, receipts })), ["owned m.gd"]);
  // Another template that comes with a new version of the bundle has its first time then. A file of long ago is only in its way.
  const more = of({ ...base, second: part(template({ "m.gd": "s", "s.gd": "s" })) }, { before: { kit, ...base }, receipts: { "m.gd": ["m", "kit", "owned", null] } });
  assert.deepEqual(outcomes(planFor(more, { "m.gd": "mine" })), { "m.gd": "file.exists", "s.gd": "create" });
  // Without the lock the receipts still say that it was applied.
  assert.deepEqual(outcomes(planFor((() => { const one = of({ base: part(template({ "m.gd": "m" })) }, { receipts: {} }); one.projection.receipts = projectionOf(one, wantedOf(one)).receipts; return one; })(), {})), {});

  // What the project binds itself goes where that says, also when that is nowhere among its files.
  const own = planInput({ resources: { kit, hero: asset({ a: "new" }, { at: "art" }) } });
  const heroId = own.lock.instances.find(({ instanceId }) => own.releases.get(instanceId).manifest.kind === "asset").instanceId;
  own.lock.instances.find(({ instanceId }) => instanceId !== heroId).dependencies = [{ targetInstanceId: heroId, range: "*", type: "required" }];
  assert.deepEqual(outcomes(planFor(own)), { "art/a": "create" });
  own.manifest.bindings.find(({ bindingId: id }) => id === bindingId("hero")).mount = { mode: "agent-only" };
  assert.deepEqual(outcomes(planFor(own)), {});
});

test("ST-203: files that cannot all be there are refused, whatever is there now", () => {
  const two = (first, second) => ({ one: asset(first, { at: "x" }), two: asset(second, { at: "x" }) });
  const cases = {
    "one path for two": [two({ a: "1" }, { a: "1" }), "mount.collision", "x/a"],
    "one path for two, on some disks": [two({ "straße/a": "1" }, { "STRASSE/b": "1" }), "mount.collision", "x/STRASSE/b", "x/straße/a"],
    "a file and a directory": [two({ a: "1" }, { "a/b": "1" }), "mount.collision", "x/a/b", "x/a"],
    "a mount inside a file": [{ one: asset({ a: "1" }, { at: "x" }), two: asset({ b: "1" }, { at: "x/a" }) }, "mount.collision", "x/a/b", "x/a"],
    "into Git": [{ one: asset({ config: "1" }, { at: ".git" }) }, "path.versionControl", ".git/config"],
    "into a Git further down": [{ one: asset({ "hooks/pre-commit": "1" }, { at: "sub/.GIT" }) }, "path.versionControl", "sub/.GIT/hooks/pre-commit"],
    "into .studio": [{ one: asset({ "projection.json": "1" }, { at: ".studio" }) }, "path.studioState", ".studio/projection.json"],
    "into .studio by another name": [{ one: template({ ".Studio/x": "1" }) }, "path.studioState", ".Studio/x"],
    "project.yaml": [{ one: template({ "Project.yaml": "1" }) }, "path.projectFile", "Project.yaml"],
    "below the lock": [{ one: asset({ a: "1" }, { at: "project.lock.yaml" }) }, "path.projectFile", "project.lock.yaml/a"],
    "too long a path": [{ one: asset({ [`${"d/".repeat(400)}a`]: "1" }, { at: "x/".repeat(200).slice(0, -1) }) }, "path.tooLong", `${"x/".repeat(200)}${"d/".repeat(400)}a`.slice(0, 512)],
  };
  // Of two that collide the later one is named, by the order of the lock.
  for (const [name, [resources, rule, ...paths]] of Object.entries(cases)) {
    const { details, message } = assertCode(() => planFor(planInput({ resources })), "PLAN_INVALID", rule);
    assert.deepEqual([details.issues.length, details.issues[0].rule, paths.includes(details.issues[0].pointer)], [1, rule, true], `${name}: ${details.issues[0].pointer}`);
    assert.match(message, /Change the mount of bind_/, name);
  }
  // Also with what a template gave the project long ago. A binding that is gone claims nothing.
  const receipts = { "art/a": ["old", "base", "owned", null] };
  const hero = asset({ a: "new" });
  assertCode(() => planFor(planInput({ resources: { hero, base: template({}) }, receipts })), "PLAN_INVALID", "mount.collision");
  assert.deepEqual(outcomes(planFor(planInput({ resources: { hero }, receipts }), { "art/a": "old" })), { "art/a": "file.exists" });
  // All of them at once.
  const { details } = assertCode(() => planFor(planInput({ resources: two({ a: "1", b: "1", c: "1", x: "1" }, { a: "1", b: "1", x: "1", y: "1" }) })), "PLAN_INVALID");
  assert.deepEqual(details.issues.map(({ pointer }) => pointer), ["x/a", "x/b", "x/x"]);
  assertCode(() => planFor(planInput({ resources: { one: { kind: "skill", mode: "seed" } } })), "PLAN_INVALID", "mount.notTemplate");

  // The same name, version and beginning of the digest: one of them would stand for the other.
  const input = planInput({ resources: { one: { slug: "same" }, two: { slug: "same" } } });
  for (const instance of input.lock.instances) instance.revisionDigest = `sha256:${"0".repeat(12)}${instance.revisionDigest.slice(19)}`;
  assertCode(() => planFor(input), "PLAN_INVALID", "resource.sameDirectory");
});

test("M02: all conflicts are named together, and so is a new name that an old file's still stands in the way of", () => {
  const input = planInput({ resources: { hero: asset({ a: "new", b: "new", c: "new", d: "new" }), base: template({ e: "x" }) }, receipts: { "art/a": ["old", "hero"], "art/b": ["old", "hero"], "art/gone": ["old", "hero"] } });
  const plan = planFor(input, { "art/a": "theirs", "art/b": "old", "art/c": "theirs", "art/gone": "theirs", e: { rule: "file.directory" } });
  assert.deepEqual(plan.conflicts, [["art/a", "hero", "file.changed"], ["art/c", "hero", "file.exists"], ["art/gone", "hero", "file.changed", { isWanted: false }], ["e", "base", "file.directory"]].map(([path, name, rule, more]) => ({ path, bindingId: bindingId(name), rule, ...more })), "and which of them has no new file to put beside it");
  assert.deepEqual([outcomes(plan)["art/b"], plan.isCurrent], ["replace", false], "what would be done otherwise is still said");
  // On a disk that tells the two apart, both would be steps of one change, and that is refused.
  const renamed = planInput({ resources: { hero: asset({ "hero.png": "x" }) }, receipts: { "art/Hero.png": ["x", "hero"] } });
  assert.deepEqual(planFor(renamed, { "art/Hero.png": "x" }).conflicts.map(({ path, rule }) => [path, rule]), [["art/hero.png", "path.collision"]]);
  assert.deepEqual(outcomes(planFor(renamed, {})), { "art/hero.png": "create" });
});

test("ST-203: the same input gives the same digest, and each input that counts another", () => {
  const resources = { hero: asset({ a: "new", b: "new", c: "same" }), guide: { files: { "SKILL.md": "x" } } };
  const base = { resources, before: resources, receipts: { "art/a": ["old", "hero"], "art/gone": ["old", "hero"] } };
  const files = { "art/a": "old", "art/gone": "old", "art/c": "same" };
  const { digest: same } = planFor(planInput(base), files);
  assert.match(same, /^sha256:[0-9a-f]{64}$/);
  // What is new each time, what is only a note, and what an interrupted apply has got ready.
  const generation = { generationId: "gen_1", planDigest: digest("x"), lockDigest: digest("x"), resources: [] };
  for (const state of ["missing", "sound", "damaged"]) assert.equal(planFor(planInput({ ...base, generation }), files, state).digest, same, state);
  const random = seededRandom();
  for (let round = 0; round < 5; round += 1) {
    const input = planInput(base);
    for (const name of ["lock", "before", "projection"]) input[name] = reorder(random, input[name]);
    assert.equal(planFor(input, files).digest, same, "no order counts");
  }

  const others = {
    "project.yaml": [{ ...base, yaml: "project.yaml # a comment" }], "the lock before": [{ ...base, before: { guide: resources.guide } }], "no lock before": [{ ...base, before: null }],
    "the lock": [{ ...base, resources: { ...resources, guide: { ...resources.guide, version: "1.0.1" } } }], "a new content": [{ ...base, resources: { ...resources, hero: asset({ a: "newer", b: "new", c: "same" }) } }],
    "an old content": [{ ...base, receipts: { ...base.receipts, "art/gone": ["older", "hero"] } }, { ...files, "art/gone": "older" }], "an executable": [{ ...base, resources: { ...resources, hero: asset({ a: "new", b: ["new", true], c: "same" }) } }],
    "a file that is there now": [base, { ...files, "art/b": "new" }], "a file that is gone now": [base, { ...files, "art/c": null }], "a conflict": [base, { ...files, "art/b": "theirs" }], "another conflict": [base, { ...files, "art/b": { rule: "file.directory" } }],
    "where a resource goes": [{ ...base, resources: { ...resources, guide: { ...resources.guide, slug: "other" } } }],
  };
  const digests = Object.values(others).map(([input, now = files]) => planFor(planInput(input), now).digest);
  const input = planInput(base);
  input.policy = { ...input.policy, unknownLicense: "deny" };
  digests.push(planFor(input, files).digest);
  assert.equal(new Set([same, ...digests]).size, digests.length + 1);
});

test("ST-203: nothing is to be done only when files, records, directories and lock are all as wanted", () => {
  const resources = { hero: asset({ a: "x" }), guide: { files: { "SKILL.md": "x" } } };
  const first = planInput({ resources, before: resources });
  const wanted = wantedOf(first);
  const input = { ...first, projection: projectionOf(first, wanted), generation: { generationId: "gen_1", planDigest: digest("x"), lockDigest: lockDigest(first.lock), resources: wanted.directories } };
  const files = { "art/a": "x" };
  const isCurrent = (change = {}, now = files, state = "sound") => planFor({ ...input, ...change }, now, state).isCurrent;
  assert.equal(isCurrent(), true);
  const { projection, generation } = input;
  const others = [
    [{ before: null }], [{ before: lockOf(input.manifest, { hero: resources.hero }) }], [{ projection: null }], [{ projection: { ...projection, lockDigest: digest("x") } }], [{ projection: { ...projection, receipts: [] } }],
    [{ generation: null }], [{ generation: { ...generation, lockDigest: digest("x") } }], [{ generation: { ...generation, resources: [] } }], [{}, {}], [{}, { "art/a": "theirs" }], [{}, files, "missing"], [{}, files, "damaged"],
  ];
  for (const [index, change] of others.entries()) assert.equal(isCurrent(...change), false, `${index}`);
});

test("ST-203: with a file that goes, emptied directories may go up to the mount, and no other", () => {
  const receipts = { "assets/pack/a/b/file": ["x", "hero", "managed", "assets/pack"], "assets/pack/c/file": ["x", "hero", "managed", "assets/pack"], "assets/pack/kept/file": ["x", "hero", "managed", "assets/pack"], "top/file": ["x", "hero", "managed", "top"] };
  const input = planInput({ resources: { hero: asset({ "kept/file": "y" }, { at: "assets/pack" }) }, receipts });
  const { operations } = planFor(input, Object.fromEntries(Object.keys(receipts).map((path) => [path, "x"])));
  assert.deepEqual(directoriesAbove(operations, input.projection).sort(), ["assets/pack", "assets/pack/a", "assets/pack/a/b", "assets/pack/c", "top"]);
});

test("ST-203: a lock is written as the same bytes for the same lock, and reads back", () => {
  const { lock, manifest } = planInput({ resources: { hero: asset({}), guide: {}, notes: { isDependency: true, version: "1.0.0-1e5" } } });
  const full = { ...lock, projectId: manifest.projectId, resolutionEnvironment: { platform: "linux", godot: "4.10", empty: "null", text: `a: "b" # c\n${"long ".repeat(40)}` } };
  const text = Buffer.from(lockYaml(full)).toString();
  assert.equal(canonicalize(parseYamlDocument("ProjectLock", text)), canonicalize(full));
  assert.match(text, /^schemaVersion: 1\nprojectId: prj_/);
  assert.doesNotMatch(text, /[&*]ref/);
  const random = seededRandom();
  for (const other of [reverseKeys(full), reorder(random, full), reorder(random, full)]) assert.equal(Buffer.from(lockYaml(other)).toString(), text);
});

test("ST-203: random projects, one plan after the other, against a model of names and texts", () => {
  const random = seededRandom();
  const chance = (percent) => random.below(100) < percent;
  const content = () => `${random.pick(["", "1", "22"])}${chance(25) ? "+x" : ""}`;
  const written = (text) => (text.endsWith("+x") ? [text.slice(0, -2), true] : text);
  const NAMES = ["a", "b", "a.studio-new", "d/a", "d/b.gd", "d/e/c"];
  const treeOf = () => Object.fromEntries(NAMES.filter(() => chance(65)).map((name) => [name, content()]));
  const kinds = { pack: "asset", sound: "asset", starter: "template", addon: "template" };
  /** The model's bindings as the resources that a plan is made from. A binding is named after its resource and its turn. */
  const resourcesOf = (bindings) => Object.fromEntries(Object.entries(bindings).map(([binding, { tree, mount, version }]) => {
    const name = binding.split("-")[0];
    const make = kinds[name] === "asset" ? asset : template;
    return [name, make(Object.fromEntries(Object.entries(tree).map(([path, text]) => [path, written(text)])), { version, bindings: [binding], at: mount ?? undefined })];
  }));
  const seen = {};
  for (let round = 0; round < 100; round += 1) {
    let state = { files: {}, receipts: {}, locked: new Set(), bindings: {} };
    let before = null;
    for (let step = 0; step < 10; step += 1) {
      const bindings = { ...state.bindings };
      for (const [name, kind] of Object.entries(kinds)) {
        if (!chance(40)) continue;
        const bound = Object.keys(bindings).find((binding) => binding.startsWith(`${name}-`));
        if (bound && chance(35)) delete bindings[bound];
        else bindings[bound ?? `${name}-${step}`] = { isTemplate: kind === "template", mount: bound && chance(60) ? bindings[bound].mount : random.pick(kind === "asset" ? ["x", "x/d", "y", "z/d"] : [null, "x", "z"]), tree: treeOf(), version: `1.${step}.0` };
      }
      const files = Object.fromEntries(Object.entries(state.files).filter(([, text]) => text !== "/"));
      for (const path of ["own", "x/a", ...Object.keys(state.receipts)]) {
        const isFree = !Object.keys(files).some((other) => other !== path && (other.startsWith(`${path}/`) || path.startsWith(`${other}/`)));
        if (chance(12)) delete files[path];
        else if (chance(12) && isFree) files[path] = content();
      }
      const receipts = chance(10) ? {} : state.receipts;
      state = { ...state, bindings, files, receipts };
      const plain = modelOf(state);
      const choices = plain.isInvalid ? {} : randomChoices(random, plain, receipts);
      const model = plain.isInvalid ? plain : modelOf({ ...state, choices });
      const input = planInput({ choices: byChoice(choices), resources: resourcesOf(bindings), before, receipts: Object.fromEntries(Object.entries(receipts).map(([path, { content: text, binding, isOwned, mount }]) => [path, [written(text), binding, isOwned ? "owned" : "managed", mount]])) });
      const message = `seed ${SEED}, round ${round}, step ${step}: ${JSON.stringify({ ...state, choices })}`;
      if (model.isInvalid) {
        assertCode(() => wantedOf(input), "PLAN_INVALID", "mount.collision");
        seen.invalid = (seen.invalid ?? 0) + 1;
        // Whichever was bound last gives way.
        state.bindings = Object.fromEntries(Object.entries(bindings).slice(0, -1));
        continue;
      }
      const at = (path) => {
        if (files[path] !== undefined) return written(files[path]);
        if (path.split("/").slice(0, -1).some((_, index, parts) => files[parts.slice(0, index + 1).join("/")] !== undefined)) return { rule: "path.fileDirectoryConflict" };
        return Object.keys(files).some((other) => other.startsWith(`${path}/`)) ? { rule: "file.directory" } : null;
      };
      const current = Object.fromEntries(wantedOf(input).paths.map((path) => [path, at(path)]));
      if (model.isWrong) {
        assertCode(() => planFor(input, current), "PLAN_INVALID");
        seen.wrong = (seen.wrong ?? 0) + 1;
        continue;
      }
      const plan = planFor(input, current);
      const found = Object.fromEntries(Object.entries(outcomes(plan)).map(([path, outcome]) => [path, ["create", "replace", "remove", "takeOver"].includes(outcome) ? outcome : "conflict"]));
      assert.deepEqual(found, model.outcome, message);
      assert.deepEqual(Object.fromEntries(plan.decisions.map(({ path, choice }) => [path, choice])), model.decided, message);
      for (const choice of Object.values(model.decided)) seen[choice === "replace" ? "givenUp" : choice] = (seen[choice === "replace" ? "givenUp" : choice] ?? 0) + 1;
      for (const outcome of Object.values(found)) seen[outcome] = (seen[outcome] ?? 0) + 1;
      if (plan.conflicts.length > 0) {
        for (const { path } of plan.conflicts) for (const other of Object.keys(files)) if (chance(70) && (other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`))) delete files[other];
        continue;
      }
      assert.deepEqual(projectionOf(input, wantedOf(input), plan.decisions).receipts.map(({ path, ownership, digest: put, executable }) => [path, ownership, put, executable]), Object.entries(model.receipts).sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([path, { isOwned, content: text }]) => [path, isOwned ? "owned" : "managed", ...Object.values(stateOf(written(text)))]), message);
      state = { ...model, bindings };
      before = resourcesOf(bindings);
    }
  }
  assert.ok(["create", "replace", "remove", "takeOver", "conflict", "invalid", "wrong", "keep", "beside", "givenUp"].every((outcome) => seen[outcome] > 20), JSON.stringify(seen));
});
