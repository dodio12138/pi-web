// ST-204, M02: what a person can say about a file that is not Studio's to change, and what becomes of it (M2-ADR-0032).
// Choices made at random are in project-plan.test.mjs and project-apply.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyChanges, withProjectLock } from "../src/project/index.ts";
import { projectionOf, wantedOf } from "../src/project/plan.ts";
import { registerProject } from "../src/registry/index.ts";
import { assertCode, assertCodeAsync } from "./helpers.mjs";
import { appliedSetting, contentOf, gitIn, receiptsOf } from "./support/applied-projects.mjs";
import { bindingId } from "./support/catalogs.mjs";
import { startWorker, temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { stateOf as treeOf, writeFiles } from "./support/drafts.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";
import { outcomes, planFor, planInput, stateOf } from "./support/plans.mjs";
import { changeOf, dieAt, filesOf, recover, stagedIn, stepsOf } from "./support/project-changes.mjs";
import { solverTest } from "./support/solver.mjs";

const asset = (files, more = {}) => ({ kind: "asset", at: "art", files, ...more });
const template = (files) => ({ kind: "template", files: { "template.yaml": "x", ...Object.fromEntries(Object.entries(files).map(([path, content]) => [`files/${path}`, content])) } });
const LINK = { rule: "file.notOrdinary" };
const receiptsAfter = (input, plan) => Object.fromEntries(projectionOf(input, wantedOf(input), plan.decisions).receipts.map(({ path, ownership, digest, executable }) => [path, [ownership, digest, executable]]));
const owned = (content) => ["owned", ...Object.values(stateOf(content))];
const managed = (content) => ["managed", ...Object.values(stateOf(content))];
const issuesOf = (work) => assertCode(work, "PLAN_INVALID").details.issues.map(({ pointer, rule }) => [pointer, rule]);

test("M02: every cell of the table, for a file that Studio put there, one that it did not, one of a template, and one that is no longer wanted", () => {
  const cases = {
    "a new asset": [{ hero: asset({ "a.png": "new" }) }, null, "art/a.png", "file.exists", "managed"],
    "an asset that was changed": [{ hero: asset({ "a.png": "new" }) }, { "art/a.png": ["old", "hero"] }, "art/a.png", "file.changed", "managed"],
    "a template": [{ base: template({ "a.png": "new" }) }, null, "a.png", "file.exists", "owned"],
  };
  for (const [name, [resources, receipts, path, rule, ownership]] of Object.entries(cases)) {
    const beside = path.replace(".png", ".studio-new.png");
    const run = (choices) => {
      const input = planInput({ resources, receipts, choices });
      const plan = planFor(input, { [path]: "theirs" });
      const [decision] = plan.decisions;
      assert.deepEqual([plan.decisions.length, plan.conflicts, plan.isCurrent, decision.path, decision.rule, decision.isWanted], [1, [], false, path, rule, true], name);
      return [outcomes(plan), receiptsAfter(input, plan), plan.operations];
    };
    assert.deepEqual(run({ keep: [path] }), [{}, { [path]: owned("new") }, []], name);
    const binding = bindingId(Object.keys(resources)[0]);
    const [replaced, given, operations] = run({ replace: [path] });
    assert.deepEqual([replaced, given], [{ [path]: "replace" }, { [path]: [ownership, ...Object.values(stateOf("new"))] }], name);
    assert.deepEqual(operations, [{ kind: "replace", path, bindingId: binding, old: stateOf("theirs"), next: stateOf("new") }], name);
    assert.deepEqual(run({ beside: [path] }), [{ [beside]: "create" }, { [path]: owned("new") }, [{ kind: "create", path: beside, bindingId: binding, old: null, next: stateOf("new") }]], `${name}: and nobody's file has a receipt`);
  }
  const gone = (choices) => planInput({ resources: { hero: asset({ b: "x" }) }, receipts: { "art/a": ["old", "hero"], "art/b": ["x", "hero"] }, choices });
  const files = { "art/a": "theirs", "art/b": "x" };
  const after = (choices) => { const plan = planFor(gone(choices), files); return [outcomes(plan), receiptsAfter(gone(choices), plan), plan.decisions[0].isWanted, plan.isCurrent]; };
  assert.deepEqual(after({ keep: ["art/a"] }), [{}, { "art/b": managed("x") }, false, false], "forgotten");
  assert.deepEqual(after({ replace: ["art/a"] }), [{ "art/a": "remove" }, { "art/b": managed("x") }, false, false]);
  assert.deepEqual(issuesOf(() => planFor(gone({ beside: ["art/a"] }), files)), [["art/a", "choice.nothingNew"]]);
  assert.deepEqual(issuesOf(() => planFor(gone({ beside: ["art/"] }), files)), [["art/a", "choice.nothingNew"]]);
  // That a file is executable is its content, too.
  const mode = planInput({ resources: { hero: asset({ a: ["x", true] }) }, choices: { beside: ["art/a"] } });
  assert.deepEqual(planFor(mode, { "art/a": "x" }).operations.map(({ next }) => next), [{ ...stateOf("x"), executable: true }]);
});

test("ST-204: a choice for what is no conflict is an error that names it, and so are two for one path", () => {
  const resources = { hero: asset({ "a.png": "new", same: "same", next: "next", link: "x", "sub/dir": "x" }), base: template({ "t.gd": "t" }) };
  const files = { "art/a.png": "theirs", "art/same": "same", "art/link": LINK, "art/sub/dir": { rule: "file.directory" } };
  const run = (choices) => planFor(planInput({ resources, before: { base: resources.base }, choices }), files);
  const none = ["art/same", "art/next", "none", "art", "art/a", "ART/a.png", "a.png", "t.gd", "none/", "art/a.png/", "ar/", "art/same/"];
  for (const choice of ["keep", "replace", "beside"]) for (const path of none) assert.deepEqual(issuesOf(() => run({ [choice]: [path] })), [[path, "choice.noConflict"]], `${choice} ${path}`);
  assert.deepEqual(issuesOf(() => run({ keep: ["none", "art/a.png"], beside: ["nor/this/"] })), [["none", "choice.noConflict"], ["nor/this/", "choice.noConflict"]], "all at once");
  for (const twice of [{ keep: ["art/a.png"], replace: ["art/a.png"] }, { keep: ["art/a.png", "art/a.png"] }]) assert.deepEqual(issuesOf(() => run(twice)), [["art/a.png", "choice.duplicate"]]);
  assert.deepEqual(issuesOf(() => run({ keep: ["art/"], beside: ["art/"] })), [["art/", "choice.duplicate"]]);
  for (const [path, rule] of [["/", "path.empty"], ["", "path.empty"], ["./", "path.dotComponent"], ["../x", "path.dotComponent"], ["/etc/x", "path.absolute"], ["art//", "path.emptyComponent"], ["e\u0301", "path.notNfc"], ["a\nb", "path.controlCharacter"]]) {
    assert.deepEqual(issuesOf(() => run({ keep: [path] })), [[path, rule]], path);
  }
  // Something else than an ordinary file stays in the way, whatever is chosen.
  for (const choice of ["keep", "replace", "beside"]) {
    const plan = run({ [choice]: ["art/link", "art/sub/"], ...(choice === "keep" ? {} : { keep: ["art/a.png"] }) });
    assert.deepEqual(plan.conflicts.filter(({ path }) => path !== "art/a.png").map(({ path, rule, choice: given }) => [path, rule, given]), [["art/link", LINK.rule, choice], ["art/sub/dir", "file.directory", choice]]);
  }
});

test("ST-204: a directory stands for all conflicts below it, and the nearest choice counts", () => {
  const names = ["a", "sub/b", "sub/c", "sub/deep/d", "subway"];
  const resources = { hero: asset({ ...Object.fromEntries(names.map((name) => [name, "new"])), "sub/free": "new" }) };
  const files = Object.fromEntries(names.map((name) => [`art/${name}`, "theirs"]));
  const decided = (choices) => { const { decisions, conflicts } = planFor(planInput({ resources, choices }), files); return [Object.fromEntries(decisions.map(({ path, choice }) => [path.slice(4), choice])), conflicts.map(({ path }) => path.slice(4))]; };
  assert.deepEqual(decided({ keep: ["art/sub/"] }), [{ "sub/b": "keep", "sub/c": "keep", "sub/deep/d": "keep" }, ["a", "subway"]]);
  assert.deepEqual(decided({ keep: ["art/"], replace: ["art/sub/c", "art/sub/deep/"], beside: ["art/sub/"] }), [{ a: "keep", "sub/b": "beside", "sub/c": "replace", "sub/deep/d": "replace", subway: "keep" }, []]);
});

test("ST-204: the new file beside the old one never takes the place of another", () => {
  const resources = { hero: asset({ "a.tar.gz": "new" }) };
  const beside = "art/a.tar.studio-new.gz";
  const run = (there, more = {}) => outcomes(planFor(planInput({ resources, choices: { beside: ["art/a.tar.gz"] }, ...more }), { "art/a.tar.gz": "theirs", ...there }));
  assert.deepEqual(run({}), { [beside]: "create" });
  assert.deepEqual(run({ [beside]: "new" }), {}, "there already, perhaps from the last time");
  for (const [content, rule] of [["other", "file.exists"], [["new", true], "file.exists"], [LINK, LINK.rule], [{ rule: "file.directory" }, "file.directory"]]) assert.deepEqual(run({ [beside]: content }), { [beside]: rule });
  // Not that of a file which is Studio's or becomes so, nor below or above one.
  const claimed = (name) => ({ resources: { hero: asset({ "a.tar.gz": "new", [name]: "new" }) } });
  assert.deepEqual(run({}, claimed("a.tar.studio-new.gz")), { [beside]: "path.duplicate" });
  assert.deepEqual(run({}, claimed("A.tar.studio-new.gz"))[beside], "path.collision");
  assert.deepEqual(run({}, claimed("a.tar.studio-new.gz/x"))[beside], "path.fileDirectoryConflict");
  assert.deepEqual(run({ [beside]: "old" }, { receipts: { [beside]: ["old", "hero"] } })[beside], "path.duplicate", "one that goes");
  for (const [name, expected] of [["plain", "plain.studio-new"], [".gitignore", ".gitignore.studio-new"], ["v1.0/plain", "v1.0/plain.studio-new"], ["首领 图.png", "首领 图.studio-new.png"]]) {
    assert.deepEqual(outcomes(planFor(planInput({ resources: { hero: asset({ [name]: "new" }) }, choices: { beside: [`art/${name}`] } }), { [`art/${name}`]: "theirs" })), { [`art/${expected}`]: "create" });
  }
  const long = `art/${"a".repeat(250)}`;
  assert.deepEqual(outcomes(planFor(planInput({ resources: { hero: asset({ [long.slice(4)]: "new" }) }, choices: { beside: [long] } }), { [long]: "theirs" })), { [`${long}.studio-new`]: "path.tooLong" });
  // The same for the place of one that is given up.
  const deep = `art/${"d/".repeat(495)}a`;
  assert.deepEqual(outcomes(planFor(planInput({ resources: { hero: asset({ [deep.slice(4)]: "new" }) }, choices: { replace: [deep] } }), { [deep]: "theirs" })), { [deep]: "path.tooLong" });
});

test("ST-204: a file that was kept is the person's through all that follows, until its own path is given back", () => {
  const receipts = { "art/a": ["v1", "hero", "owned"], "art/b": ["b", "hero"] };
  const input = (version, choices, more = {}) => planInput({ resources: { hero: asset({ a: version, b: "b" }, { version: "2.0.0" }) }, receipts, choices, ...more });
  const run = (given, a) => { const plan = planFor(given, { "art/a": a, "art/b": "b" }); return [outcomes(plan), plan.notes.map(({ code, path, version }) => [code, path, version]), receiptsAfter(given, plan)["art/a"]]; };
  const [kept, given] = [owned("v1"), managed("v2")];
  assert.deepEqual(run(input("v1"), "mine"), [{}, [], kept]);
  for (const content of ["mine", "v1", "v2", LINK, { rule: "file.directory" }]) assert.deepEqual(run(input("v2"), content), [{}, [["keptFileOutdated", "art/a", "2.0.0"]], kept], "the receipt says what it was then");
  assert.deepEqual(run(input(["v1", true]), "mine")[1], [["keptFileOutdated", "art/a", "2.0.0"]]);
  assert.deepEqual(run(input("v2"), null), [{}, [["keptFileMissing", "art/a", "2.0.0"]], kept]);

  const back = { replace: ["art/a"] };
  assert.deepEqual(run(input("v2", back), "mine"), [{ "art/a": "replace" }, [], given]);
  assert.deepEqual(run(input("v2", back), null), [{ "art/a": "create" }, [], given]);
  assert.deepEqual(run(input("v2", back), "v2"), [{ "art/a": "takeOver" }, [], given]);
  assert.deepEqual(run(input("v2", back), LINK)[0], { "art/a": LINK.rule });
  // It is no conflict: nothing else fits, and a directory does not sweep it up.
  for (const choices of [{ keep: ["art/a"] }, { beside: ["art/a"] }, { replace: ["art/"] }]) assert.equal(issuesOf(() => run(input("v2", choices), "mine"))[0][1], "choice.noConflict");
  const swept = planInput({ resources: { hero: asset({ a: "v2", b: "b2" }) }, receipts, choices: { replace: ["art/"] } });
  assert.deepEqual(outcomes(planFor(swept, { "art/a": "mine", "art/b": "theirs" })), { "art/b": "replace" });

  // No longer in the release, unbound, or bound by another: forgotten, and never removed.
  for (const resources of [{ hero: asset({ b: "b" }) }, {}]) {
    const without = planInput({ resources, receipts });
    const plan = planFor(without, { "art/a": "v1", "art/b": "b" });
    assert.deepEqual([outcomes(plan)["art/a"], receiptsAfter(without, plan)["art/a"]], [undefined, undefined]);
  }
  assert.deepEqual(run(input("v2", undefined, { resources: { hero: asset({ a: "v2", b: "b" }, { bindings: ["again"] }) } }), "mine")[0], { "art/a": "file.exists" });
  assert.deepEqual(run(input("v1", undefined, { receipts: null }), "mine")[0]["art/a"], "file.exists", "as in a clone");
  // What a template gave is not Studio's to take back.
  const base = planInput({ resources: { base: template({ a: "new" }) }, receipts: { a: ["old", "base", "owned", null] }, choices: { replace: ["a"] } });
  assert.deepEqual(issuesOf(() => planFor(base, { a: "mine" })), [["a", "choice.noConflict"]]);
});

test("ST-204: the digest stands for what was chosen, not for how", () => {
  const resources = { hero: asset({ a: "new", b: "new" }) };
  const digestOf = (choices) => planFor(planInput({ resources, choices }), { "art/a": "theirs", "art/b": "theirs", "art/a.studio-new": "new" }).digest;
  const digests = [undefined, { keep: ["art/a"] }, { keep: ["art/"] }, { beside: ["art/a"], keep: ["art/b"] }, { replace: ["art/"] }, { replace: ["art/a"], keep: ["art/b"] }].map(digestOf);
  assert.equal(new Set(digests).size, digests.length);
  assert.equal(digestOf({ keep: ["art/b", "art/a"] }), digestOf({ keep: ["art/a", "art/b"] }));
});

const PLACE = `.studio/replaced/20261225T101112131Z-${"0".repeat(8)}`;
/** As `change` of the other tests, with a place for each old file. */
const giveUp = (root, list) => withProjectLock(root, (writer) => applyChanges(writer, list.map((item) => ({ ...changeOf(item), ...(item[1] === null ? {} : { oldFileTo: `${PLACE}/${item[0]}` }) }))));
async function project(t, files) {
  const root = join(temporaryDirectory(t), "game");
  mkdirSync(root);
  writeFiles(root, files);
  await recover(root);
  return root;
}
/** Where the files are that were given up, by their paths in the project. */
function replacedIn(root) {
  const place = join(root, ".studio/replaced");
  return existsSync(place) ? Object.fromEntries(readdirSync(place).flatMap((name) => Object.entries(contentOf(join(place, name))).filter(([, content]) => content !== "/"))) : {};
}

test("M03: killed at any step, an old file is in the project, or it is replaced and the very same file is in its other place", async (t) => {
  withoutFlushes(t);
  const files = { "a/b": ["mine", 0o640], "c d": ["gone", 0o755], e: "x" };
  const list = [["a/b", "mine", "new"], ["c d", "gone", null], ["e", "x", "x"], ["f", null, "f"]];
  const model = await project(t, files);
  const inodes = ["a/b", "c d"].map((name) => lstatSync(join(model, name)).ino);
  const steps = await stepsOf(model, () => giveUp(model, list));
  const after = [filesOf(model), replacedIn(model)];
  assert.deepEqual([after[0]["a/b"], after[0]["c d"], after[1]], ["644 new", undefined, { "a/b": "640 mine", "c d": "755 gone" }]);
  assert.deepEqual(["a/b", "c d"].map((name) => { const { ino, nlink } = lstatSync(join(model, PLACE, name)); return [ino, nlink]; }), inodes.map((ino) => [ino, 1]));
  const done = steps.findIndex((step) => step.endsWith("/done.json"));
  for (const [at, step] of steps.entries()) {
    if (step.startsWith("sync")) continue;
    const root = await project(t, files);
    const before = filesOf(root, true);
    assert.ok(await dieAt(root, at, () => giveUp(root, list)));
    await recover(root);
    if (at > done) assert.deepEqual([filesOf(root), replacedIn(root)], after, step);
    else assert.deepEqual([filesOf(root, true), existsSync(join(root, ".studio/replaced"))], [before, false], step);
    assert.deepEqual(stagedIn(root), [], step);
  }
  // Killed again and again while it is taken back.
  const root = await project(t, files);
  const before = filesOf(root, true);
  await dieAt(root, done, () => giveUp(root, list));
  for (let again = 0; await dieAt(root, again, () => recover(root)); again += 1) assert.ok(again < 60);
  assert.deepEqual([filesOf(root, true), replacedIn(root), await recover(root)], [before, {}, "nothing"]);
});

test("ST-204: what somebody writes into the old file while it is replaced is not lost, and stops the change cleanly", async (t) => {
  withoutFlushes(t);
  const list = [["a", "mine", "new"], ["b", null, "x"]];
  const root = await project(t, { a: "mine" });
  for (const when of [/^link .*\/journal\.json$/, /^rename .*\/0\.new /, /^rename .*\/1\.new a$/]) {
    writeFileSync(join(root, "a"), "mine");
    let isWritten = false;
    await stepsOf(root, async () => {
      const work = giveUp(root, list);
      // After the last look it is too late to stop. The words are in the old file all the same.
      if (when.source.endsWith(" a$")) await work;
      else await assertCodeAsync(work, "DIRTY_CONFLICT", "file.changed");
    }, (step) => {
      if (isWritten || !when.test(step)) return;
      isWritten = true;
      writeFileSync(join(root, "a"), "more words");
    });
    assert.ok(isWritten, `${when}`);
    if (when.source.endsWith(" a$")) assert.deepEqual([filesOf(root).a, replacedIn(root)], ["644 new", { a: "644 more words" }]);
    else assert.deepEqual([filesOf(root), replacedIn(root), stagedIn(root)], [{ a: "644 more words" }, {}, []], `${when}`);
  }
  // Another file stands there for a moment, just when the old one gets its other name.
  rmSync(join(root, ".studio/replaced"), { recursive: true });
  writeFiles(root, { a: "mine" });
  rmSync(join(root, "b"));
  await stepsOf(root, () => giveUp(root, list), (step) => {
    if (/^link .*\/0\.new$/.test(step)) { renameSync(join(root, "a"), join(root, "away")); writeFileSync(join(root, "a"), "another"); }
    if (/^link .*\/journal\.json$/.test(step)) renameSync(join(root, "away"), join(root, "a"));
  });
  assert.deepEqual([filesOf(root).a, replacedIn(root)], ["644 new", { a: "644 mine" }]);
  // Its place is never taken from another file.
  writeFileSync(join(root, "a"), "mine");
  await assertCodeAsync(giveUp(root, list), "DIRTY_CONFLICT", "file.exists");
  assert.deepEqual([filesOf(root).a, replacedIn(root)], ["644 mine", { a: "644 mine" }]);
});

test("ST-204: a change reaches .studio/replaced/ only with an old file, and only by the path of a file it may have", async (t) => {
  const root = await project(t, { a: "x" });
  const before = treeOf(root);
  const refused = [{ path: `${PLACE}/a` }, { path: "a", removableDirectories: [PLACE] }, ...[
    PLACE, ".studio/replaced", ".studio/replaced/a", ".studio/replaced/mine/a", `${PLACE}0/a`, `.Studio${PLACE.slice(7)}/a`, `${PLACE}/.git/config`, `${PLACE}/sub/.GIT`, `${PLACE}/.studio/projection.json`, `${PLACE}/.studio/x`, ".studio/projection.json", ".studio/staging/x", "elsewhere", ".git/x", `${PLACE}/../a`, "",
  ].map((oldFileTo) => ({ path: "a", oldFileTo }))];
  for (const { path, removableDirectories, ...more } of refused) {
    const change = { ...changeOf([path, path === "a" ? "x" : null, "y"]), ...more };
    await assertCodeAsync(withProjectLock(root, (writer) => applyChanges(writer, [change], { removableDirectories })), "INVALID_SCHEMA");
  }
  assert.deepEqual(treeOf(root), before);
  // Behind a link is somewhere else.
  const outside = temporaryDirectory(t);
  symlinkSync(outside, join(root, ".studio/replaced"));
  await assertCodeAsync(giveUp(root, [["a", "x", "y"]]), "DIRTY_CONFLICT");
  assert.deepEqual([filesOf(root), readdirSync(outside)], [{ a: "644 x" }, []]);
});

const NAMES = ["it's $HOME `x` & (1).png", "首领 图.png", "-n.png", "👩\u200d🚀's.png", "!!;#~.png"];

solverTest("M02: the printed command, run by a real shell, does what was shown, whatever the names are", async (t) => {
  const { studioRoot, projects, rootOf, run, asset: publish, bind } = await appliedSetting(t, ["a"]);
  const root = rootOf("a");
  await bind("a", await publish("pack", Object.fromEntries(NAMES.map((name) => [name, "new"]))), "--mount", "my art");
  writeFiles(join(root, "my art"), Object.fromEntries(NAMES.map((name) => [name, "mine"])));
  assert.match(await run(["resolve", projects.a, "--preview"], 1), /\nFor a file you can say --keep <path>, /);
  const choices = NAMES.map((name, index) => `--${["keep", "replace", "beside", "replace", "keep"][index]}=my art/${name}`);
  const shown = await run(["resolve", projects.a, "--preview", ...choices]);
  const command = /To do exactly this:\n {2}(.*)\n/.exec(shown)[1];
  const script = fileURLToPath(new URL("../scripts/studio.mjs", import.meta.url));
  const shells = ["bash", "zsh"].filter((shell) => spawnSync(shell, ["-c", ":"]).status === 0);
  assert.ok(shells.includes("bash"));
  for (const [index, shell] of shells.entries()) {
    const line = `studio() { "$NODE" --no-warnings --experimental-strip-types "$SCRIPT" "$@"; }; ${command.replace("<root>", "\"$ROOT\"")}`;
    const { status, stdout, stderr } = spawnSync(shell, ["-c", line], { encoding: "utf8", env: { ...process.env, NODE: process.execPath, SCRIPT: script, ROOT: studioRoot } });
    assert.equal(status, 0, `${shell}: ${line}\n${stderr}`);
    // The second one says the same without doing it again, and still where the old files are.
    assert.ok(stdout.endsWith(index === 0 ? "\nApplied.\n" : "\nNothing changed.\n"), stdout);
    const [, place] = /are in (\.studio\/replaced\/\d{8}T\d{9}Z-[0-9a-f]{8})\/\.\n/.exec(stdout);
    const texts = (directory) => Object.fromEntries(readdirSync(join(root, directory)).map((name) => [name, readFileSync(join(root, directory, name), "utf8")]));
    assert.deepEqual(texts("my art"), { [NAMES[0]]: "mine", [NAMES[1]]: "new", [NAMES[2]]: "mine", "-n.studio-new.png": "new", [NAMES[3]]: "new", [NAMES[4]]: "mine" });
    assert.deepEqual(texts(`${place}/my art`), { [NAMES[1]]: "mine", [NAMES[3]]: "mine" });
  }
});

solverTest("M02, S06: files kept, replaced and put beside on the command line, then a later version, an unbound asset and a clone", async (t) => {
  const { place, studioRoot, projects, rootOf, run, preview, apply, install, asset: publish, template: publishTemplate, bind, unbind } = await appliedSetting(t, ["a"]);
  const root = rootOf("a");
  const pack = await publish("pack", { "a.png": "a1", "b.png": "b1", "c.png": "c1", "old/d.png": "d1", "old/e.png": "e1" });
  await bind("a", pack, "--mount", "art");
  await bind("a", await publishTemplate("starter", { "main.gd": "new" }));
  await install("a");
  const next = { "a.png": "a2", "b.png": "b2", "c.png": "c2" };
  await publish("pack", next, { resourceId: pack.resourceId, version: "1.1.0" });
  for (const name of ["a.png", "b.png", "c.png", "old/d.png", "old/e.png"]) writeFileSync(join(root, "art", name), `my ${name}`);
  chmodSync(join(root, "art/b.png"), 0o600);
  const mode = ["--mode", "update-all"];
  const choices = [...mode, "--keep", "art/a.png", "--replace", "art/b.png", "--beside", "art/c.png", "--keep", "art/old/", "--replace", "art/old/e.png"];

  const untouched = treeOf(root);
  const text = await run(["resolve", projects.a, "--preview", ...choices]);
  assert.ok(text.includes([
    "Changes to files of the project:", "  replace  art/b.png", "  create   art/c.studio-new.png", "  remove   art/old/e.png", "Conflicts with a choice:",
    "  art/a.png  was changed since Studio put it there. --keep: it stays, and is yours from now on",
    "  art/b.png  was changed since Studio put it there. --replace: Studio's takes its place, and yours is kept in .studio/replaced/",
    "  art/c.png  was changed since Studio put it there. --beside: it stays, and is yours from now on; the new one is art/c.studio-new.png",
    "  art/old/d.png  was changed since Studio put it there. --keep: it stays, and Studio forgets it",
    "  art/old/e.png  was changed since Studio put it there. --replace: it goes, and yours is kept in .studio/replaced/", "To do exactly this:", "",
  ].join("\n")), text);
  assert.deepEqual(treeOf(root), untouched, "a preview writes nothing");
  const { plan } = await preview("a", choices);
  // One choice less or another one is another plan, and so is another content of a file that goes.
  for (const [other, code, exit] of [[choices.slice(0, -2), "PLAN_STALE", 3], [choices.with(2, "--beside"), "PLAN_STALE", 3], [mode, "PLAN_STALE", 3], [[...choices, "--keep", "none"], "PLAN_INVALID", 1]]) {
    assert.equal((await apply("a", plan.digest, other, exit)).error.code, code);
  }
  writeFileSync(join(root, "art/b.png"), "other words");
  assert.equal((await apply("a", plan.digest, choices, 3)).error.code, "PLAN_STALE");
  writeFileSync(join(root, "art/b.png"), "my b.png");
  const { ino } = lstatSync(join(root, "art/b.png"));
  const { replaced } = await apply("a", plan.digest, choices);
  const art = () => Object.fromEntries(Object.entries(contentOf(join(root, "art"))));
  const files = { "a.png": "644 my a.png", "b.png": "644 b2", "c.png": "644 my c.png", "c.studio-new.png": "644 c2", old: "/", "old/d.png": "644 my old/d.png" };
  assert.deepEqual([art(), replacedIn(root), lstatSync(join(root, replaced, "art/b.png")).ino], [files, { "art/b.png": "600 my b.png", "art/old/e.png": "644 my old/e.png" }, ino]);
  assert.deepEqual(receiptsOf(root).map(({ path, ownership }) => `${ownership} ${path}`), ["owned art/a.png", "managed art/b.png", "owned art/c.png", "owned main.gd"]);
  const again = await apply("a", plan.digest, choices);
  assert.deepEqual([again.status, again.replaced], ["unchanged", replaced], "the same command again");
  assert.equal((await preview("a")).plan.isCurrent, true);

  // A later version: what was kept stays, whether changed since, deleted, or as it was, and it is said.
  await publish("pack", { ...next, "a.png": "a3", "b.png": "b3" }, { resourceId: pack.resourceId, version: "1.2.0" });
  rmSync(join(root, "art/c.png"));
  const later = await preview("a", mode);
  assert.deepEqual([later.plan.operations.map(({ kind, path }) => `${kind} ${path}`), later.plan.notes.map(({ code, path }) => [code, path])], [["replace art/b.png"], [["keptFileOutdated", "art/a.png"], ["keptFileMissing", "art/c.png"]]]);
  const { replaced: none } = await apply("a", later.plan.digest, mode);
  assert.deepEqual([none, existsSync(join(root, "art/c.png")), art()["a.png"]], [null, false, files["a.png"]]);
  assert.match(await run(["resolve", projects.a, "--preview"]), /\n {2}art\/a\.png is yours since you kept it\. In pack 1\.2\.0 it is another one .*\n {2}art\/c\.png is not here\. It is yours /);

  // In a clone nobody knows that they were kept. Frozen takes the choices as well.
  const clone = join(place, "clone");
  mkdirSync(join(place, "home"));
  const git = gitIn(root, join(place, "home"));
  git("init", "--quiet"); git("add", "."); git("commit", "--quiet", "-m", "synthetic");
  assert.equal(git("ls-files", ".studio"), "");
  git("clone", "--quiet", root, clone);
  await registerProject({ studioRoot, root: clone });
  const frozen = ["--mode", "frozen"];
  assert.deepEqual((await preview("a", frozen, 1)).plan.conflicts.map(({ path, rule }) => [path, rule]), [["art/a.png", "file.exists"]]);
  await install("a", ...frozen, "--keep", "art/a.png");
  assert.equal(readFileSync(join(clone, "art/a.png"), "utf8"), "my a.png");
  await registerProject({ studioRoot, root });

  // Given back, one that is there and one that is not.
  const { plan: back } = await preview("a", ["--replace", "art/a.png", "--replace", "art/c.png"]);
  assert.deepEqual(back.operations.map(({ kind, path }) => `${kind} ${path}`), ["replace art/a.png", "create art/c.png"]);
  const given = await apply("a", back.digest, ["--replace", "art/a.png", "--replace", "art/c.png"]);
  assert.deepEqual([art()["a.png"], art()["c.png"], contentOf(join(root, given.replaced))["art/a.png"]], ["644 a3", "644 c2", files["a.png"]]);
  assert.ok(receiptsOf(root).every(({ path, ownership }) => (ownership === "managed") === path.startsWith("art/")));

  // Unbound, Studio's files go. What is a person's stays, and what they gave up as well.
  writeFileSync(join(root, "art/b.png"), "mine again");
  await install("a", "--keep", "art/b.png");
  await unbind("a", pack);
  await install("a");
  assert.deepEqual([art(), Object.keys(replacedIn(root))], [{ "b.png": "644 mine again", "c.studio-new.png": "644 c2", old: "/", "old/d.png": "644 my old/d.png" }, ["art/b.png", "art/old/e.png", "art/a.png"]]);
});

solverTest("M03: the command killed in the middle of a replacement, and then run again", async (t) => {
  const { place, studioRoot, projects, rootOf, run, preview, apply, asset: publish, bind } = await appliedSetting(t, ["a"]);
  const root = rootOf("a");
  await bind("a", await publish("pack", { a: "new a", b: "new b", c: "new c" }), "--mount", "art");
  writeFiles(root, { "art/a": "my a", "art/b": "my b" });
  await run(["project", "recover", projects.a]);
  const choices = ["--replace", "art/a", "--beside", "art/b"];
  const { plan: { digest } } = await preview("a", choices);
  cpSync(root, join(place, "copy"), { recursive: true });
  const steps = await stepsOf(root, () => apply("a", digest, choices));
  const readable = (step) => step.replace(/\d{8}T\d{9}Z/g, "<time>");
  const wanted = contentOf(join(root, "art"));
  assert.deepEqual(wanted, { a: "644 new a", b: "644 my b", "b.studio-new": "644 new b", c: "644 new c" });
  const moments = [/^link .* \.studio\/replaced\/.*\/art\/a$/, /^rename .* art\/a$/, /^link .* art\/b\.studio-new$/, /^rename .*\/done\.json$/, /^rm /];
  for (const [index, moment] of moments.entries()) {
    rmSync(root, { recursive: true });
    cpSync(join(place, "copy"), root, { recursive: true });
    const at = index < 4 ? steps.findIndex((step) => moment.test(step)) : steps.findLastIndex((step) => moment.test(step));
    const worker = startWorker(t, "run", { studioRoot: root, stopAt: at, work: [["command", { args: ["apply", projects.a, "--digest", digest, ...choices, "--studio", studioRoot] }]] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.equal(readable((await worker.next()).step), readable(steps[at]));
    assert.equal((await worker.kill()).signal, "SIGKILL");
    const places = [readFileSync(join(root, "art/a"), "utf8"), ...Object.values(replacedIn(root))];
    assert.ok(places.some((content) => content.endsWith("my a")), `${moment}: ${places}`);
    if (index % 2 === 1) await run(["project", "recover", projects.a]);
    if (index % 2 === 1) assert.deepEqual([contentOf(join(root, "art")), replacedIn(root)], [{ a: "644 my a", b: "644 my b" }, {}]);
    const { status, replaced } = await apply("a", digest, choices);
    assert.deepEqual([status, contentOf(join(root, "art")), contentOf(join(root, replaced))], [index < 4 ? "applied" : "unchanged", wanted, { art: "/", "art/a": "644 my a" }], `${moment}`);
    assert.equal(readdirSync(join(root, ".studio/replaced")).length, 1);
  }
});
