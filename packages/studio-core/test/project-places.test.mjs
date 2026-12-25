// ST-205: one project in several directories, as with Git worktrees, each made what the lock of its own branch says (M2-ADR-0034).
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../src/index.ts";
import { applyPlan, bindResource, previewApply, readProjectFiles } from "../src/project/index.ts";
import { grantRead, revokeGrant } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { appliedSetting, contentOf, generationOf, gitIn, keyOf, receiptsOf } from "./support/applied-projects.mjs";
import { startWorker } from "./support/databases.mjs";
import { stateOf, writeFiles } from "./support/drafts.mjs";
import { exportSetting } from "./support/exports.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";
import { stepsOf } from "./support/project-changes.mjs";
import { solverTest } from "./support/solver.mjs";

const textOf = (root, path) => readFileSync(join(root, path), "utf8");
const resourcesIn = (root) => generationOf(root).resources.map(({ directory }) => directory.replace(/^.*\/|-[0-9a-f]{12}$/g, "")).sort();
/** The project's own files. */
const projectOf = (root) => Object.fromEntries(Object.entries(contentOf(root)).filter(([name]) => !/^\.studio($|\/)/.test(name)));
const FROZEN = ["--mode", "frozen"];
const UPDATE = ["--mode", "update-all"];

/** Project `a` applied and committed on `main`, and a worktree of it on the branch `next`, where only what Git holds is. */
async function branches(t, names = ["a"]) {
  const setting = await appliedSetting(t, names);
  const { place, studioRoot, rootOf, projects, skill, asset, setBindings, install } = setting;
  const guide = await skill("guide", { "moves.md": "# 1" });
  const pack = await asset("sprites", { "a.png": "a1", "same.png": "same", "old.png": "o1" });
  const [main, next] = [rootOf("a"), join(place, "next")];
  mkdirSync(join(place, "home"));
  const git = gitIn(main, join(place, "home"));
  const commitIn = (directory) => { const there = gitIn(directory, join(place, "home")); there("add", "."); there("commit", "--quiet", "-m", "synthetic"); };
  writeFiles(main, { "project.godot": "main" });
  setBindings("a", [[guide], [pack, { mode: "managed-asset", path: "assets" }]]);
  await install("a");
  git("init", "--quiet", "--initial-branch", "main");
  commitIn(main);
  git("worktree", "add", "--quiet", "-b", "next", next);
  return {
    ...setting, guide, main, next, git, commitIn,
    async publishNext() {
      await skill("guide", { "moves.md": "# 2" }, { resourceId: guide.resourceId, version: "1.1.0" });
      await asset("sprites", { "a.png": "a2", "same.png": "same", "new.png": "n2" }, { resourceId: pack.resourceId, version: "1.1.0" });
    },
    /** A process of its own that runs one command on project `a`. `stopAt` counts the steps below `root`. */
    command: (root, args, stopAt) => startWorker(t, "run", { studioRoot: root, stopAt, work: [["command", { args: [args[0], projects.a, ...args.slice(1), "--studio", studioRoot] }]] }, REGISTRY_WORKER),
  };
}

solverTest("M04: two worktrees with different locks, neither of which changes a byte of the other, and an update that Git merges", async (t) => {
  const { studioRoot, projects, main, next, git, commitIn, guide, skill, run, preview, apply, install, publishNext } = await branches(t);
  const at = ["--at", next];
  assert.equal(existsSync(join(next, ".studio")), false);
  let before = stateOf(main);
  assert.deepEqual((await install("a", ...FROZEN, ...at)).plan.operations, [], "Git brought the files; only what .studio/ holds is made");
  assert.deepEqual([stateOf(main), projectOf(next), generationOf(next).resources, receiptsOf(next)], [before, projectOf(main), generationOf(main).resources, receiptsOf(main)]);

  // The command that is printed names the option, and no path of this machine.
  await publishNext();
  const extra = await skill("extra");
  const registrations = stateOf(join(studioRoot, ".studio/local"));
  await run(["project", "bind", projects.a, keyOf(extra), "--apply", ...at]);
  const shown = await run(["resolve", projects.a, "--preview", ...UPDATE, ...at]);
  const [, command] = /^To do exactly this:\n {2}studio (.*)$/m.exec(shown);
  assert.match(command, /^apply prj_\S+ --digest sha256:\w+ --mode update-all --at <dir> --studio <root>$/);
  assert.match(await run(command.replace("<dir>", next).replace(" --studio <root>", "").split(" ")), /\nApplied\.\n$/);
  assert.deepEqual([stateOf(main), stateOf(join(studioRoot, ".studio/local"))], [before, registrations], "the other place, its .studio/ included, is the same, and nothing is remembered");
  assert.deepEqual([resourcesIn(main), textOf(main, "assets/a.png")], [["guide-1.0.0"], "a1"]);
  assert.deepEqual([resourcesIn(next), textOf(next, "assets/a.png"), existsSync(join(next, "assets/old.png"))], [["extra-1.0.0", "guide-1.1.0"], "a2", false]);
  assert.doesNotMatch(await run(["resolve", projects.a, "--preview", ...FROZEN]), /--at/);

  // The other way round.
  before = stateOf(next);
  await run(["project", "unbind", projects.a, keyOf(guide), "--apply"]);
  await install("a");
  assert.deepEqual([resourcesIn(main), stateOf(next)], [[], before]);
  git("checkout", "--quiet", "--", ".");
  await install("a", ...FROZEN);
  await run(["project", "unbind", projects.a, keyOf(extra), ...at]);
  assert.deepEqual(stateOf(next), before, "without --apply it is a preview there, too");

  // An asset that was kept is kept in its own place only.
  writeFileSync(join(main, "assets/same.png"), "mine");
  await install("a", ...FROZEN, "--keep", "assets/same.png");
  assert.deepEqual([(await preview("a", [...FROZEN, ...at])).plan.isCurrent, stateOf(next)], [true, before]);
  assert.deepEqual([main, next].map((root) => receiptsOf(root).find(({ path }) => path === "assets/same.png").ownership), ["owned", "managed"]);
  git("checkout", "--quiet", "--", ".");
  await install("a", ...FROZEN, "--replace", "assets/same.png");

  // Both branches move on, and main takes in the update with the other's lock.
  commitIn(next);
  writeFileSync(join(main, "project.godot"), "main 2");
  commitIn(main);
  git("merge", "--quiet", "--no-edit", "next");
  before = stateOf(next);
  const { plan } = await preview("a", FROZEN);
  assert.deepEqual([plan.operations, plan.conflicts], [[], []]);
  await apply("a", plan.digest, FROZEN);
  assert.deepEqual([projectOf(main), generationOf(main).resources, receiptsOf(main)], [{ ...projectOf(next), "project.godot": "644 main 2" }, generationOf(next).resources, receiptsOf(next)]);
  assert.deepEqual([textOf(main, "project.godot"), git("status", "--porcelain"), stateOf(next)], ["main 2", "", before]);

  // Git removes the worktree with all that Studio had there; the project stays as it is.
  before = contentOf(main);
  git("worktree", "remove", next);
  assert.deepEqual([existsSync(next), contentOf(main), (await preview("a", FROZEN)).plan.isCurrent], [false, before, true]);
  assert.equal((await preview("a", [...FROZEN, ...at], 3)).error.code, "NOT_FOUND_OR_DENIED");
});

solverTest("M03: an apply in one worktree neither waits for one in another nor is concerned when that is interrupted", async (t) => {
  const { place, projects, main, next, run, preview, apply, install, publishNext, command } = await branches(t);
  const at = { [main]: [], [next]: ["--at", next] };
  await install("a", ...FROZEN, ...at[next]);
  await publishNext();
  const { plan: { digest } } = await preview("a", UPDATE);
  assert.equal((await preview("a", [...UPDATE, ...at[next]])).plan.digest, digest, "the same work in the same state");
  const copies = [main, next].map((root, index) => { cpSync(join(root, ".studio"), join(place, `copy${index}`), { recursive: true }); return contentOf(root); });
  const args = (root) => ["apply", "--digest", digest, ...UPDATE, ...at[root]];

  // Both at the same time.
  const workers = [main, next].map((root) => command(root, args(root)));
  for (const worker of workers) assert.equal(await worker.next(), "ready");
  for (const worker of workers) worker.go();
  for (const worker of workers) {
    const [{ code, text }] = await worker.next();
    assert.equal(code, 0, text);
    assert.match(text, /\nApplied\.\n$/);
  }
  const wanted = contentOf(main);
  assert.deepEqual([contentOf(next), textOf(main, "assets/a.png"), resourcesIn(main)], [wanted, "a2", ["guide-1.1.0"]]);

  // Back to before, one stands still in the middle of its files, holding its lock, and is killed there.
  const back = (root, index) => {
    for (const name of [".studio", "assets"]) rmSync(join(root, name), { recursive: true });
    cpSync(join(place, `copy${index}`), join(root, ".studio"), { recursive: true });
    writeFiles(root, { "assets/a.png": "a1", "assets/same.png": "same", "assets/old.png": "o1" });
    gitIn(root, join(place, "home"))("checkout", "--quiet", "--", ".");
    assert.deepEqual(contentOf(root), copies[index]);
  };
  for (const [stopped, other] of [[main, next], [next, main]]) {
    [main, next].forEach(back);
    const steps = await stepsOf(stopped, () => apply("a", digest, [...UPDATE, ...at[stopped]]));
    back(stopped, [main, next].indexOf(stopped));
    const stopAt = steps.findIndex((step) => /^rename .* assets\/a\.png$/.test(step)) + 1;
    assert.ok(stopAt > 0, steps.join("\n"));
    const worker = command(stopped, args(stopped), stopAt);
    await worker.next();
    worker.go();
    assert.deepEqual(await worker.next(), { step: steps[stopAt] });
    assert.equal(textOf(stopped, "assets/a.png"), "a2");
    assert.equal((await apply("a", digest, [...UPDATE, ...at[other]])).status, "applied", "while the first still holds its lock");
    assert.equal((await worker.kill()).signal, "SIGKILL");

    const { error } = await preview("a", [...UPDATE, ...at[stopped]], 3);
    assert.deepEqual([error.code, error.message.includes(`\`studio project recover ${projects.a}${stopped === next ? " --at <dir>" : ""}\``)], ["RECOVERY_REQUIRED", true]);
    const broken = stateOf(stopped);
    assert.equal((await preview("a", [...UPDATE, ...at[other]])).plan.isCurrent, true);
    assert.equal((await run(["project", "recover", projects.a, ...at[other], "--json"])).status, "nothing");
    assert.deepEqual([contentOf(other), stateOf(stopped)], [wanted, broken]);
    assert.equal((await run(["project", "recover", projects.a, ...at[stopped], "--json"])).status, "undone");
    assert.equal(textOf(stopped, "assets/a.png"), "a1");
    assert.equal((await apply("a", digest, [...UPDATE, ...at[stopped]])).status, "applied");
    assert.deepEqual([contentOf(stopped), contentOf(other)], [wanted, wanted]);
  }
});

test("R04: what a project may read is the same in all its places, and so is what may be exported", async (t) => {
  const { place, studioRoot, projects, rootOf, add, lock, run, export: exportTo } = await exportSetting(t);
  const secret = await add("b", { slug: "secret", license: { status: "declared", expression: "MIT", redistribution: "allowed" } });
  const { grant } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  await lock("a", [[secret]]);
  const clone = join(place, "clone");
  cpSync(rootOf("a"), clone, { recursive: true });
  // Only the clone has a lock now, so nothing can come from the registered place.
  unlinkSync(join(rootOf("a"), "project.lock.yaml"));
  const at = ["--at", clone];
  const frozen = (more, code) => run(["resolve", projects.a, "--preview", ...FROZEN, ...more, "--json"], code);
  const { plan } = await frozen(at);
  await run(["apply", projects.a, "--digest", plan.digest, ...FROZEN, ...at]);
  assert.deepEqual([resourcesIn(clone), existsSync(join(rootOf("a"), ".studio"))], [["secret-1.0.0"], false]);
  assert.equal((await exportTo("a", join(place, "out"), at)).content.releases.length, 1);
  await exportTo("a", join(place, "none"), [], 1);

  await revokeGrant({ studioRoot, grantId: grant.grantId });
  const before = stateOf(clone);
  assert.equal((await frozen(at, 3)).result.error.code, "SOURCE_INCOMPLETE");
  assert.equal((await run(["apply", projects.a, "--digest", plan.digest, ...FROZEN, ...at, "--json"], 3)).error.code, "PLAN_STALE");
  await exportTo("a", join(place, "late"), at, 3);
  assert.equal((await run(["project", "bind", projects.a, keyOf(secret), ...at, "--json"], 3)).error.code, "NOT_FOUND_OR_DENIED");
  assert.deepEqual([stateOf(clone), readdirSync(place).filter((name) => ["none", "late"].includes(name))], [before, []]);
});

test("M04: a directory that is not this project is refused by every command, before anything is made there", async (t) => {
  const { place, studioRoot, store, projects, rootOf, other, add, lock, run, there } = await exportSetting(t);
  const release = await add("shared", { slug: "guide" });
  await lock("a", [[release]]);
  const yaml = textOf(rootOf("a"), "project.yaml");
  const digest = `sha256:${"0".repeat(64)}`;
  const commands = (id = projects.a) => [
    ["project", "bind", id, keyOf(release), "--range", "1.x", "--apply"], ["project", "unbind", id, keyOf(release), "--apply"], ["project", "recover", id], ["project", "export", id, "--to", join(place, "out")],
    ["resolve", id, "--preview", ...FROZEN], ["apply", id, "--digest", digest, ...FROZEN],
  ];
  const cases = {
    empty: [{}, "NOT_FOUND_OR_DENIED"], damaged: [{ "project.yaml": `<<<<<<< ours\n${yaml}` }, "INVALID_SCHEMA"],
    "of-another-project": [{ "project.yaml": textOf(rootOf("b"), "project.yaml") }, "NOT_FOUND_OR_DENIED"], "of-another-studio": [{ "project.yaml": yaml.replace(/studio_\S+/, createId("studio")) }, "PERMISSION_DENIED"],
  };
  for (const [name, [files]] of Object.entries(cases)) { mkdirSync(join(place, name)); writeFiles(join(place, name), files); }
  mkdirSync(join(place, "linked-file"));
  symlinkSync(join(rootOf("a"), "project.yaml"), join(place, "linked-file/project.yaml"));
  writeFileSync(join(place, "a-file"), "");
  const all = { ...Object.fromEntries(Object.entries(cases).map(([name, [, code]]) => [name, code])), "linked-file": "PERMISSION_DENIED", "a-file": "NOT_FOUND_OR_DENIED", nowhere: "NOT_FOUND_OR_DENIED" };
  assert.notEqual(textOf(join(place, "of-another-studio"), "project.yaml"), yaml);
  const before = stateOf(place);
  for (const [name, code] of Object.entries(all)) {
    for (const args of commands()) {
      const { error } = await run([...args, "--at", join(place, name), "--json"], 3);
      assert.deepEqual([error.code, error.message.startsWith("project.yaml: "), error.message.includes("register it there")], [code, true, false], `${name}: ${args.slice(0, 2).join(" ")}`);
      assert.ok(!JSON.stringify(error).includes(name), "no path");
    }
  }
  // It has to be registered, and the right directory does not make up for that.
  for (const args of commands()) assert.equal((await there([...args, "--at", rootOf("a"), "--json"], 3)).error.code, "NOT_FOUND_OR_DENIED");
  for (const args of commands(projects.b)) assert.equal((await run([...args, "--at", rootOf("a"), "--json"], 3)).error.code, "NOT_FOUND_OR_DENIED");
  assert.deepEqual(stateOf(place), before);
  assert.equal(existsSync(join(other, ".studio/local/projects")), false);

  // Where the project is registered nothing need be left, and a link to a directory stands for it.
  const [moved, link] = [join(place, "moved"), join(place, "link")];
  renameSync(rootOf("a"), moved);
  cpSync(moved, join(place, "second"), { recursive: true });
  symlinkSync(moved, link);
  assert.equal((await readProjectFiles(studioRoot, projects.a, link)).project.root, moved);
  await assertCodeAsync(readProjectFiles(studioRoot, projects.a), "NOT_FOUND_OR_DENIED");

  // The link leads elsewhere as soon as the lock is asked for: that is not the place whose lock it is.
  const options = { studioRoot, store, projectId: projects.a, at: link, mode: { type: "frozen" }, solver: { solve: () => assert.fail("frozen needs none") } };
  const { plan } = await previewApply(options);
  let isMoved = false;
  await stepsOf(moved, () => assertCodeAsync(applyPlan({ ...options, planDigest: plan.digest }), "PLAN_STALE"), () => {
    if (isMoved) return;
    isMoved = true;
    rmSync(link);
    symlinkSync(join(place, "second"), link);
  });
  assert.deepEqual([isMoved, existsSync(join(moved, ".studio/resources")), existsSync(join(place, "second/.studio"))], [true, false, false]);
  assert.equal((await applyPlan({ ...options, planDigest: plan.digest })).status, "applied");
  assert.deepEqual([resourcesIn(join(place, "second")), existsSync(join(moved, ".studio/resources"))], [["guide-1.0.0"], false]);
  assert.equal((await bindResource({ ...options, target: release, range: "1.x", apply: true })).isWritten, true);
  assert.deepEqual([textOf(moved, "project.yaml"), textOf(join(place, "second"), "project.yaml") === yaml], [yaml, false]);
});
