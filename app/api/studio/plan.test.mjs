// Studio's routes from an empty folder to applied resources (UI-ADR-0035).
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { applyPlan } from "../../../packages/studio-core/src/project/index.ts";
import { dieAt, stagedIn, stepsOf } from "../../../packages/studio-core/test/support/project-changes.mjs";
import { projectSetting } from "../../../packages/studio-core/test/support/projects.mjs";
import { SOLVER_PATH, solver, solverTest } from "../../../packages/studio-core/test/support/solver.mjs";
import { allowFolders, base, get, post, put } from "./__fixtures__/studio-routes.mjs";

const keyOf = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;
const codeOf = ({ error }) => error.code;

/** A Studio with a Skill, an asset and what the Skill needs, and an empty folder that is open in Pi Web. */
async function emptyFolder(t) {
  const setting = await projectSetting(t, []);
  const cwd = join(setting.place, "game");
  mkdirSync(cwd);
  allowFolders(cwd);
  await put({ studioRoot: setting.studioRoot, enabled: true, solverPath: SOLVER_PATH });
  const helper = await setting.add("shared", { slug: "helper", license: { status: "unknown" }, permissionsRequested: ["project.read"] });
  const target = { libraryId: helper.libraryId, resourceId: helper.resourceId };
  const skill = await setting.add("shared", { slug: "painter", files: { "SKILL.md": "# Painter\n" }, dependencies: [{ target, range: "^1.0.0", type: "required" }] });
  const asset = (version, files) => setting.add("shared", { slug: "tree", kind: "asset", resourceId: "res_4324472b-939e-4e7f-8170-ed97509bd1a1", version, files, entrypoints: { main: Object.keys(files)[0] } });
  return { ...setting, cwd, skill, tree: await asset("1.0.0", { "tree.png": "one", "leaf.png": "leaf" }), asset };
}

solverTest("from an empty folder to an applied Skill and asset, over the routes alone", async (t) => {
  const { cwd, asset } = await emptyFolder(t);
  assert.deepEqual(await get("project", { cwd }), { state: "none" });
  await post("project", { cwd, action: "create", name: "Game" });
  const { resources } = await get("resources", { cwd, q: "painter" });
  const { resources: [tree] } = await get("resources", { cwd, kind: "asset" });
  await post("bind", { cwd, resource: keyOf(resources[0]), apply: true });
  await post("bind", { cwd, resource: keyOf(tree), mountPath: "art/tree", apply: true });

  const files = () => readdirSync(cwd, { recursive: true }).sort();
  const before = files();
  const shown = await post("preview", { cwd });
  assert.deepEqual(files(), before, "a preview writes nothing");
  assert.deepEqual(shown.plan.operations.map(({ kind, path }) => [kind, path]), [["create", "art/tree/leaf.png"], ["create", "art/tree/tree.png"]]);
  assert.deepEqual(shown.result.changes.map(({ resource, change, direct }) => [shown.slugs[keyOf(resource)], change, direct]).sort(), [["helper", "added", false], ["painter", "added", true], ["tree", "added", true]]);
  const helper = shown.releases.find((release) => shown.slugs[keyOf(release)] === "helper");
  assert.deepEqual([helper.name, helper.license.status, helper.permissionsRequested], ["Sample", "unknown", ["project.read"]], "also what comes along unasked is there to be seen");

  assert.equal(codeOf(await post("apply", { cwd, digest: `sha256:${"0".repeat(64)}` }, 409)), "PLAN_STALE");
  assert.ok(!existsSync(join(cwd, "art")));
  const applied = await post("apply", { cwd, digest: shown.plan.digest });
  assert.deepEqual([applied.status, applied.recovery, applied.replaced], ["applied", "nothing", null]);
  assert.equal(readFileSync(join(cwd, "art/tree/tree.png"), "utf8"), "one");
  const painter = readdirSync(join(cwd, ".studio/resources")).find((name) => name.startsWith("painter-1.0.0-"));
  assert.equal(readFileSync(join(cwd, ".studio/resources", painter, "SKILL.md"), "utf8"), "# Painter\n");
  const again = await post("apply", { cwd, digest: shown.plan.digest });
  assert.deepEqual([again.status, again.generationId], ["unchanged", applied.generationId], "whoever missed the answer asks again");
  const { bindings } = await get("project", { cwd });
  assert.deepEqual(bindings.map(({ slug, lockedVersion, bestVersion }) => [slug, lockedVersion, bestVersion]), [["painter", "1.0.0", "1.0.0"], ["tree", "1.0.0", "1.0.0"]]);

  // An update meets a file that a person changed.
  await asset("1.1.0", { "tree.png": "two" });
  assert.equal((await get("project", { cwd })).bindings[1].bestVersion, "1.1.0");
  assert.deepEqual((await post("preview", { cwd })).plan.operations, [], "what is locked stays");
  writeFileSync(join(cwd, "art/tree/tree.png"), "mine");
  const update = { cwd, mode: "update", targets: [keyOf(tree)] };
  const conflict = await post("preview", update);
  assert.deepEqual(conflict.plan.conflicts.map(({ path, rule }) => [path, rule]), [["art/tree/tree.png", "file.changed"]]);
  assert.equal(codeOf(await post("apply", { ...update, digest: conflict.plan.digest }, 409)), "DIRTY_CONFLICT");
  assert.equal(codeOf(await post("preview", { ...update, choices: { keep: ["art/none"] } }, 422)), "PLAN_INVALID");
  const choice = { ...update, choices: { replace: ["art/tree/tree.png"] } };
  const { plan } = await post("preview", choice);
  const replaced = await post("apply", { ...choice, digest: plan.digest });
  assert.match(replaced.replaced, /^\.studio\/replaced\//);
  assert.deepEqual([readFileSync(join(cwd, "art/tree/tree.png"), "utf8"), readFileSync(join(cwd, replaced.replaced, "art/tree/tree.png"), "utf8")], ["two", "mine"]);
  assert.ok(!existsSync(join(cwd, "art/tree/leaf.png")));
  for (const [mode, targets] of [["update"], ["install", [keyOf(tree)]], ["updateAll"], ["remove"]]) await post("preview", { cwd, mode, ...(targets ? { targets } : {}) }, 400);

  // A copy without .studio/, as Git gives it, at a place that is not registered; and no solver at all.
  const clone = join(cwd, "../clone");
  cpSync(cwd, clone, { recursive: true, filter: (path) => !/\/(\.studio|art)$/.test(path) });
  allowFolders(cwd, clone);
  await put({ solverPath: join(base, "no-solver") });
  const missing = await post("preview", { cwd: clone, mode: "update-all" }, 422);
  assert.deepEqual([missing.result.solverFailure, missing.plan, codeOf(missing)], ["missing", null, missing.result.error.code]);
  const frozen = await post("preview", { cwd: clone, mode: "frozen" });
  assert.equal((await post("apply", { cwd: clone, mode: "frozen", digest: frozen.plan.digest })).status, "applied");
  assert.equal(readFileSync(join(clone, "art/tree/tree.png"), "utf8"), "two");
  assert.equal((await get("project", { cwd: clone })).state, "elsewhere");
});

solverTest("two applies at once are one, and an apply that died is shown, taken back, and done again", async (t) => {
  const { cwd, tree, asset, set, studioRoot, store } = await emptyFolder(t);
  const { projectId } = await post("project", { cwd, action: "create", name: "Game" });
  await post("bind", { cwd, resource: keyOf(tree), mountPath: "art", apply: true });
  const first = await post("preview", { cwd });
  const answers = await Promise.all([1, 2, 3].map(() => post("apply", { cwd, digest: first.plan.digest })));
  assert.deepEqual(answers.map(({ status }) => status).sort(), ["applied", "unchanged", "unchanged"]);
  assert.equal(new Set(answers.map(({ generationId }) => generationId)).size, 1);

  await asset("1.1.0", { "tree.png": "two", "new.png": "new" });
  const update = { cwd, mode: "update-all" };
  const { plan } = await post("preview", update);
  // Another process does it, and dies when all the files have changed and the lock has not.
  const copy = join(cwd, "../copy");
  cpSync(cwd, copy, { recursive: true });
  const apply = (at) => () => applyPlan({ studioRoot, store, projectId, at, mode: { type: "updateAll" }, solver, planDigest: plan.digest });
  const lockChanges = (await stepsOf(copy, apply(copy))).findIndex((name) => name.startsWith("rename") && name.endsWith(" project.lock.yaml"));
  assert.ok(lockChanges > 0);
  assert.equal(await dieAt(cwd, lockChanges, apply(cwd)), true);
  assert.equal(readFileSync(join(cwd, "art/tree.png"), "utf8"), "two");
  assert.equal((await get("project", { cwd })).isInterrupted, true);
  assert.equal(codeOf(await post("preview", update, 409)), "RECOVERY_REQUIRED");
  assert.deepEqual(await post("project", { cwd, action: "recover" }), { status: "undone" });
  assert.deepEqual([readFileSync(join(cwd, "art/tree.png"), "utf8"), existsSync(join(cwd, "art/new.png")), stagedIn(cwd)], ["one", false, []]);
  assert.equal((await get("project", { cwd })).isInterrupted, false);
  assert.equal((await post("apply", { ...update, digest: plan.digest })).status, "applied");

  // Of what does not resolve, the answer says why.
  await set("shared", { ...tree, version: "1.1.0" }, "revoked");
  await set("shared", tree, "revoked");
  const none = await post("preview", update, 422);
  assert.deepEqual([codeOf(none), none.plan, none.result.explanation.blockedBy], ["PERMISSION_DENIED", null, ["policy"]]);
  const frozen = await post("preview", { cwd, mode: "frozen" }, 422);
  assert.deepEqual(frozen.result.lockProblems.map(({ rule }) => rule), ["release.revoked"]);
});

test("without any solver a project with no resources can still be shown", async (t) => {
  const { cwd } = await emptyFolder(t);
  await put({ solverPath: join(base, "no-solver") });
  await post("project", { cwd, action: "create", name: "Game" });
  assert.equal((await get("project", { cwd })).state, "ready");
  assert.equal(codeOf(await post("preview", { cwd, mode: "frozen" }, 422)), "PLAN_INVALID", "there is no lock yet");
});
