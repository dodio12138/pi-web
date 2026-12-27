// ST-503: several resources at once, tried without a trace and added together or not at all (M5-ADR-0073). What the best solution is, is proved in resolver.test.mjs.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createId, parseYamlDocument } from "../src/index.ts";
import { addSelection, applyPlan, bindResource, previewApply, trySelection } from "../src/project/index.ts";
import { grantRead, readReleaseLog, revokeGrant } from "../src/registry/index.ts";
import { processSolver } from "../src/resolver/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { objectPath } from "./support/disk-stores.mjs";
import { KINDS, stateOf } from "./support/drafts.mjs";
import { projectSetting } from "./support/projects.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { solver, solverTest } from "./support/solver.mjs";

const keyOf = ({ libraryId, resourceId }) => ({ libraryId, resourceId });
const nameOf = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;
const needs = (release, range = "^1.0.0", more = {}) => ({ target: keyOf(release), range, type: "required", ...more });

/** projectSetting() with a project `a`. No trial may change a file, whatever it says. */
async function setting(t, names = ["a"]) {
  const made = await projectSetting(t, names);
  const { place, studioRoot, store, projects } = made;
  const file = join(place, "a/project.yaml");
  const at = { studioRoot, store, projectId: projects.a, solver };
  const selected = (releases) => releases.map((one) => (one.target ? one : { target: keyOf(one) }));
  return {
    ...made, file, at,
    async attempt(releases, more) {
      const before = stateOf(place);
      const trial = await trySelection({ ...at, selected: selected(releases), ...more });
      assert.deepEqual(stateOf(place), before, "a trial leaves no trace");
      return trial;
    },
    put: (releases, digest, more) => addSelection({ ...at, selected: selected(releases), digest, ...more }),
    bind: (release, more) => bindResource({ ...at, target: keyOf(release), apply: true, ...more }),
    async applyAll() {
      const options = { ...at, mode: { type: "install" } };
      const { plan } = await previewApply(options);
      await applyPlan({ ...options, planDigest: plan.digest });
    },
    bindings: () => parseYamlDocument("ProjectManifest", readFileSync(file)).bindings,
  };
}
/** What came along, by slugs: version, the one before it, and who needs it. */
const alongIn = ({ along, slugs }) => Object.fromEntries(along.map(({ resource, version, from, by }) => [slugs[nameOf(resource)], [version, from, by.map((one) => slugs[nameOf(one.resource)] + (one.feature ? `#${one.feature}` : "")).sort()]]));
const versionsIn = ({ chosen, slugs }) => Object.fromEntries(chosen.map(({ resource, version }) => [slugs[nameOf(resource)], version]));

solverTest("U02: what comes along is named with all that need it, and stays for as long as one of them does", async (t) => {
  const { add, attempt, bind, applyAll } = await setting(t);
  const paper = await add("shared", { slug: "paper", license: { status: "unknown" }, permissionsRequested: ["project.read"], metadata: { name: "Paper 纸", description: "", tags: [] } });
  const palette = await add("shared", { slug: "palette", dependencies: [needs(paper)] });
  const [painter, tiler] = [await add("shared", { slug: "painter", dependencies: [needs(palette)] }), await add("shared", { slug: "tiler", dependencies: [needs(palette)] })];
  const alone = await add("shared", { slug: "alone" });

  const all = await attempt([painter, tiler, alone]);
  assert.deepEqual(versionsIn(all), { painter: "1.0.0", tiler: "1.0.0", alone: "1.0.0" });
  assert.deepEqual(alongIn(all), { palette: ["1.0.0", null, ["painter", "tiler"]], paper: ["1.0.0", null, ["palette"]] });
  assert.equal(all.names[nameOf(paper)], "Paper 纸");
  const { manifest: { license, permissionsRequested } } = all.releases.find(({ manifest }) => manifest.identity.slug === "paper");
  assert.deepEqual([license.status, permissionsRequested], ["unknown", ["project.read"]], "what nobody chose is there to be seen");
  assert.deepEqual(alongIn(await attempt([tiler, alone])), { palette: ["1.0.0", null, ["tiler"]], paper: ["1.0.0", null, ["palette"]] });
  assert.deepEqual(alongIn(await attempt([alone])), {});
  assert.deepEqual(alongIn(await attempt([painter, palette])), { paper: ["1.0.0", null, ["palette"]] }, "what is chosen does not come along");

  // What the project has does not come along, whether it was applied or is only bound.
  await bind(tiler);
  assert.deepEqual(alongIn(await attempt([alone])), {}, "not because of this choice");
  assert.deepEqual(alongIn(await attempt([painter])), { palette: ["1.0.0", null, ["painter", "tiler"]], paper: ["1.0.0", null, ["palette"]] });
  await applyAll();
  assert.deepEqual(alongIn(await attempt([painter])), {});
});

solverTest("U02: a version is the newest that goes with all the rest, and what the project uses stays or is said to change", async (t) => {
  const { add, attempt, put, bind, applyAll, bindings, at } = await setting(t);
  const engine = await add("shared", { slug: "engine", version: "1.0.0" });
  const later = (version, more) => add("shared", { slug: "engine", resourceId: engine.resourceId, version, ...more });
  await later("1.4.0");
  await later("2.0.0");
  const old = await add("shared", { slug: "old", dependencies: [needs(engine)] });
  const rc = await add("shared", { slug: "rc", version: "1.0.0-rc.1" });

  const free = await attempt([engine, rc]);
  assert.deepEqual(versionsIn(free), { engine: "2.0.0", rc: "1.0.0-rc.1" });
  // The best one alone does not go with the other. Together there is one that does.
  const both = await attempt([engine, old, rc]);
  assert.deepEqual(both.chosen.map(({ version, newest }) => [version, newest]), [["1.4.0", "2.0.0"], ["1.0.0", "1.0.0"], ["1.0.0-rc.1", "1.0.0-rc.1"]]);
  assert.equal((await put([engine, old, rc], both.digest)).status, "changed");
  assert.deepEqual(bindings().map(({ range, updateMode, mount, features }) => [range, updateMode, mount.mode, features]), [["^1.4.0", "manual", "agent-only", []], ["^1.0.0", "manual", "agent-only", []], ["^1.0.0-rc.1", "manual", "agent-only", []]]);
  // What is written comes to exactly what was tried.
  const { result } = await previewApply({ ...at, mode: { type: "install" } });
  assert.deepEqual(result.lock.instances.map(({ revisionDigest }) => revisionDigest), both.result.lock.instances.map(({ revisionDigest }) => revisionDigest));
  await applyAll();

  await later("1.5.0");
  const strict = await add("shared", { slug: "strict", dependencies: [needs(engine, ">=1.5.0")] });
  const moved = await attempt([strict]);
  assert.deepEqual(alongIn(moved), { engine: ["1.5.0", "1.4.0", ["old", "strict"]] }, "one that is bound changes, too");
  const mild = await add("shared", { slug: "mild", dependencies: [needs(engine, "*")] });
  assert.deepEqual(alongIn(await attempt([mild])), {}, "what is locked stays");
  await bind(engine, { range: "1.4.0" });
  const { result: { status, explanation }, digest, along, chosen } = await attempt([strict]);
  assert.deepEqual([status, digest, along, chosen.map(({ version }) => version)], ["failed", null, [], [null]]);
  assert.deepEqual(explanation.roots.map(({ target }) => nameOf(target)).sort(), [engine, strict].map(nameOf).sort(), "with what the project has already");
});

solverTest("S05: what is optional is offered, and comes along once its feature is switched on", async (t) => {
  const { add, attempt, put, bindings } = await setting(t, ["a", "b"]);
  const [night, rain, hidden] = [await add("shared", { slug: "night" }), await add("shared", { slug: "rain" }), await add("b", { slug: "hidden" })];
  const optional = (release, feature) => needs(release, "^1.0.0", { type: "optional", ...(feature ? { feature } : {}) });
  const sky = await add("shared", { slug: "sky", dependencies: [optional(night, "dark"), optional(rain, "wet"), optional(hidden, "secret"), optional(rain)] });
  const world = await add("shared", { slug: "world", dependencies: [needs(sky)] });

  const offeredIn = ({ offered, slugs }) => offered.map(({ by, feature, resources }) => [slugs[nameOf(by)], feature, resources.map((one) => slugs[nameOf(one)])]);
  assert.deepEqual(offeredIn(await attempt([sky])), [["sky", "dark", ["night"]], ["sky", "wet", ["rain"]]], "nothing of what the project cannot read, or nobody can switch on");
  assert.deepEqual(offeredIn(await attempt([world])), [], "only a binding switches something on");
  const taken = [{ target: keyOf(sky), features: ["dark"] }];
  const trial = await attempt(taken);
  assert.deepEqual([offeredIn(trial), alongIn(trial)], [[["sky", "wet", ["rain"]]], { night: ["1.0.0", null, ["sky#dark"]] }]);
  await put(taken, trial.digest);
  assert.deepEqual(bindings()[0].features, ["dark"]);
});

solverTest("S04: no solution, not all read, stopped and no solver are four things, and none of them can be added", async (t) => {
  const { place, studioRoot, add, set, attempt, put, file } = await setting(t);
  const base = await add("shared", { slug: "base" });
  await add("shared", { slug: "base", resourceId: base.resourceId, version: "2.0.0" });
  const [one, two] = [await add("shared", { slug: "one", dependencies: [needs(base, "^1.0.0")] }), await add("shared", { slug: "two", dependencies: [needs(base, "^2.0.0")] })];
  const [good, gone, nowhere] = [await add("shared", { slug: "good" }), await add("shared", { slug: "gone" }), { ...keyOf(base), resourceId: createId("resource") }];
  await set("shared", gone, "yanked");
  const before = readFileSync(file, "utf8");
  const digest = `sha256:${"0".repeat(64)}`;

  const unsolvable = await attempt([one, two, good]);
  assert.deepEqual([unsolvable.result.error.code, unsolvable.digest, unsolvable.result.explanation.roots.map(({ target }) => nameOf(target)).sort()], ["UNSATISFIABLE", null, [one, two].map(nameOf).sort()], "and not the third");
  assert.ok((await attempt([two, good])).digest, "without one of them it works");
  await assertCodeAsync(put([one, two], digest), "PLAN_STALE");

  // One that cannot be had at all is said for itself, and what the others come to all the same.
  const some = await attempt([good, gone, nowhere]);
  assert.deepEqual([some.refused.map(({ resource, error }) => [nameOf(resource), error.code]), some.result.status, some.digest], [[[nameOf(gone), "UNSATISFIABLE"], [nameOf(nowhere), "NOT_FOUND_OR_DENIED"]], "resolved", null]);
  const asset = await add("shared", { slug: "tree", kind: "asset", ...KINDS.asset });
  const refusals = [[{ target: keyOf(asset) }, "PLAN_INVALID"], [{ target: keyOf(asset), mountPath: "../x" }, "INVALID_SCHEMA"]];
  for (const [given, code] of refusals) assert.deepEqual((await attempt([given])).refused.map(({ error }) => error.code), [code]);

  const fake = join(place, "../fake-solver.cjs");
  t.after(() => rmSync(fake, { force: true }));
  writeFileSync(fake, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ protocol: 1, solver: 'fake', steps: 1, solves: 1, status: 'stopped' }))\n`);
  chmodSync(fake, 0o755);
  const others = [["CANCELLED", undefined, processSolver({ command: fake })], ["UNSUPPORTED_CAPABILITY", "missing", processSolver({ command: join(place, "none") })]];
  for (const [code, failure, broken] of others) {
    const { result, digest: none } = await attempt([good], { solver: broken });
    assert.deepEqual([result.error.code, result.solverFailure, none], [code, failure, null]);
    await assertCodeAsync(put([good], digest, { solver: broken }), code);
  }
  const { entries: [{ record }] } = await readReleaseLog(studioRoot, good);
  rmSync(objectPath(studioRoot, { kind: "manifest", digest: record.revisionDigest }));
  const own = await add("a", { slug: "own", dependencies: [needs(base)] });
  const unread = await attempt([own, one]);
  assert.deepEqual([unread.refused.map(({ error }) => error.code), unread.result.error.code, unread.digest], [["SOURCE_INCOMPLETE"], "SOURCE_INCOMPLETE", null]);
  assert.equal(readFileSync(file, "utf8"), before);
});

solverTest("S06: all are bound in one change or none, only as they were shown, and the same request once more changes nothing", async (t) => {
  const { studioRoot, projects, add, set, attempt, put, bind, bindings, file, place } = await setting(t, ["a", "b"]);
  const [one, two, tree, theirs] = [await add("shared", { slug: "one" }), await add("shared", { slug: "two" }), await add("shared", { slug: "tree", kind: "asset", ...KINDS.asset }), await add("b", { slug: "theirs" })];
  const { grant } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  const given = [one, two, theirs, { target: keyOf(tree), mountPath: "art/tree" }];
  const { digest } = await attempt(given);
  assert.equal((await attempt(given)).digest, digest, "the same again, though a new binding gets a new ID each time");
  assert.notEqual((await attempt([one, two, theirs, { target: keyOf(tree), mountPath: "art/trees" }])).digest, digest, "the place is part of what was shown");

  const changes = {
    "the file": () => writeFileSync(file, `${readFileSync(file, "utf8")}# mine\n`),
    "a release": () => add("shared", { slug: "two", resourceId: two.resourceId, version: "1.1.0" }),
    "a permission": () => revokeGrant({ studioRoot, grantId: grant.grantId }),
  };
  for (const [what, change] of Object.entries(changes)) {
    const known = (await attempt(given)).digest;
    await change();
    const before = stateOf(join(place, "a"));
    await assertCodeAsync(put(given, known), "PLAN_STALE");
    assert.deepEqual(stateOf(join(place, "a")), before, what);
  }
  const left = [one, two, { target: keyOf(tree), mountPath: "art/tree" }];
  const { digest: now } = await attempt(left);
  assert.equal((await put([...left, left[0]], now)).status, "changed", "one that is named twice is one");
  assert.deepEqual(bindings().map(({ target, range, mount }) => [nameOf(target), range, mount.path]), [[nameOf(one), "^1.0.0", undefined], [nameOf(two), "^1.1.0", undefined], [nameOf(tree), "^1.0.0", "art/tree"]]);
  assert.match(readFileSync(file, "utf8"), /# mine\n$/);
  const written = readFileSync(file, "utf8");
  await set("shared", one, "deprecated");
  assert.equal((await put(left, now)).status, "unchanged", "for whoever missed the answer");
  assert.equal(readFileSync(file, "utf8"), written);
  assert.deepEqual((await attempt([one])).present.map(nameOf), [nameOf(one)]);

  // Written by hand, so that a program could lose something: nothing is written, and all of it is there to be put in.
  await bind(two, { range: "^1.0.0" });
  writeFileSync(file, readFileSync(file, "utf8").replace("features: []", "features: [] # none"));
  const extra = await add("shared", { slug: "extra" });
  const { digest: last } = await attempt([extra]);
  const byHand = readFileSync(file, "utf8");
  const refused = await put([extra], last);
  assert.deepEqual([refused.status, refused.error.details.issues[0].rule, readFileSync(file, "utf8")], ["refused", "bindings.handWritten", byHand]);
  assert.ok(refused.yaml.includes(extra.resourceId) && refused.yaml.includes(one.resourceId));
});

solverTest("a catalog that is kept is read anew after every change, and a trial that nobody wants any more ends", async (t) => {
  const { add, set, attempt, at } = await setting(t);
  const one = await add("shared", { slug: "one" });
  const memory = {};
  const version = async () => (await attempt([one], { memory })).chosen[0]?.version;
  assert.equal(await version(), "1.0.0");
  const { catalog } = memory;
  assert.equal(await version(), "1.0.0");
  assert.equal(memory.catalog, catalog, "nothing was read again");
  const next = await add("shared", { slug: "one", resourceId: one.resourceId, version: "1.1.0" });
  assert.equal(await version(), "1.1.0");
  await set("shared", next, "yanked");
  assert.equal(await version(), "1.0.0");
  // Another Studio is another catalog.
  const other = await projectSetting(t, ["a"]);
  assert.deepEqual((await trySelection({ ...at, studioRoot: other.studioRoot, store: other.store, projectId: other.projects.a, selected: [{ target: keyOf(one) }], memory })).refused.length, 1);

  const never = { solve: () => assert.fail("nobody waits for it") };
  await assertCodeAsync(attempt([one], { signal: AbortSignal.abort(), solver: never }), "CANCELLED");
  const own = new AbortController();
  const stopping = attempt([one], { signal: own.signal, solver: never });
  setImmediate(() => own.abort());
  await assertCodeAsync(stopping, "CANCELLED");
});

solverTest("whatever is chosen, what is added comes to what was tried", async (t) => {
  const { add, attempt, put, at, file } = await setting(t);
  const random = seededRandom(SEED);
  const made = [];
  for (let index = 0; index < 7; index += 1) {
    const first = { slug: `r${index}`, dependencies: [] };
    let resourceId;
    for (const version of ["1.0.0", "1.1.0", "2.0.0"]) {
      const dependencies = made.filter(() => random.below(100) < 30).map((release) => needs(release, random.pick(["*", "^1.0.0", "^2.0.0", "<1.1.0"])));
      const release = await add("shared", { ...first, version, dependencies, ...(resourceId ? { resourceId } : {}) });
      resourceId = release.resourceId;
      if (version === "2.0.0") made.push(release);
    }
  }
  const empty = readFileSync(file);
  let count = 0;
  for (let round = 0; round < 25; round += 1) {
    const some = made.filter(() => random.below(100) < 45);
    if (some.length === 0) continue;
    const { digest, result } = await attempt(some);
    if (!digest) continue;
    count += 1;
    assert.equal((await put(some, digest)).status, "changed");
    const after = await previewApply({ ...at, mode: { type: "install" } });
    assert.deepEqual(after.result.lock.instances.map(({ revisionDigest }) => revisionDigest), result.lock.instances.map(({ revisionDigest }) => revisionDigest), `round ${round}, seed ${SEED}`);
    writeFileSync(file, empty);
  }
  assert.ok(count > 5);
});

solverTest("U02: the command line shows the same, and adds exactly what it showed", async (t) => {
  const { studioRoot, projects, add, bindings } = await setting(t);
  const palette = await add("shared", { slug: "palette", license: { status: "unknown" } });
  const night = await add("shared", { slug: "night" });
  const painter = await add("shared", { slug: "painter", dependencies: [needs(palette), needs(night, "^1.0.0", { type: "optional", feature: "dark" })] });
  const tree = await add("shared", { slug: "tree", kind: "asset", ...KINDS.asset });
  const select = (args, code) => studio(["project", "select", projects.a, ...args, "--studio", studioRoot], code);
  const given = [nameOf(painter), nameOf(tree), `--into=${nameOf(tree)}=art/tree`];
  const shown = await select(given);
  const [, command] = /To add exactly this:\n {2}studio project select \S+ (.*) --studio <root>\n/.exec(shown);
  assert.equal(shown.slice(0, shown.indexOf("To add")), [
    "Chosen:", "  painter 1.0.0", "  tree 1.0.0", "Comes along:", "  palette 1.0.0  unknown license  for painter", "Could come along:", `  --feature=${nameOf(painter)}=dark  painter with night`, "",
  ].join("\n"));
  assert.deepEqual(bindings(), []);
  for (const wrong of [["--apply"], [`--into=${nameOf(night)}=x`], ["--feature=dark"]]) await select([...given, ...wrong], 2);
  assert.match(await select([nameOf(tree)], 1), /^Cannot be chosen:\n {2}tree {2}PLAN_INVALID: An asset is copied into the project/);
  assert.match(await select(command.split(" ")), /project\.yaml is written\./);
  assert.equal(bindings().length, 2);
  assert.match(await select(given), /^In the project already:\n {2}painter\n {2}tree\nPreview only/);
});

solverTest("a folder whose files cannot be there is refused by the trial, not after project.yaml says it", async (t) => {
  const { add, attempt, put, bind, bindings } = await setting(t);
  const [tree, rock, sky] = [await add("shared", { slug: "tree", kind: "asset", ...KINDS.asset }), await add("shared", { slug: "rock", kind: "asset", ...KINDS.asset }), await add("shared", { slug: "sky", kind: "asset", ...KINDS.asset })];
  const into = (release, mountPath) => ({ target: keyOf(release), mountPath });
  const refusedIn = ({ digest, refused }) => [digest === null, refused.map(({ resource, error }) => [nameOf(resource), error.code, error.details.issues[0].rule])];

  // The later one of two is told; names that some disks take for one are one.
  for (const other of ["art", "ART"]) assert.deepEqual(refusedIn(await attempt([into(tree, "art"), into(rock, other)])), [true, [[nameOf(rock), "PLAN_INVALID", "mount.collision"]]]);
  for (const [path, rule] of [[".git/x", "path.versionControl"], [".studio/x", "path.studioState"], ["project.yaml", "path.projectFile"]]) {
    assert.deepEqual(refusedIn(await attempt([into(tree, path)])), [true, [[nameOf(tree), "PLAN_INVALID", rule]]]);
  }
  // With what the project has it is the new one, in whichever order the lock names them.
  await bind(sky, { mountPath: "sky" });
  for (const release of [tree, rock]) assert.deepEqual(refusedIn(await attempt([into(release, "sky")])), [true, [[nameOf(release), "PLAN_INVALID", "mount.collision"]]]);
  await assertCodeAsync(put([into(tree, "sky")], `sha256:${"0".repeat(64)}`), "PLAN_STALE");
  const good = await attempt([into(tree, "sky/tree"), into(rock, "rock")]);
  assert.deepEqual(good.refused, []);
  assert.equal((await put([into(tree, "sky/tree"), into(rock, "rock")], good.digest)).status, "changed");
  assert.equal(bindings().length, 3);
});
