// UI-1: what a program can show of a project without resolving it (UI-ADR-0035).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { locateProject, readProjectOverview } from "../src/project/index.ts";
import { grantRead, revokeGrant } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { appliedSetting } from "./support/applied-projects.mjs";
import { solverTest } from "./support/solver.mjs";

solverTest("UI-1: each binding with what is locked, what is best, and nothing of what the project may no longer read", async (t) => {
  const setting = await appliedSetting(t, ["a", "b"]);
  const { studioRoot, store, projects, rootOf, add } = setting;
  const directory = rootOf("a");
  const overview = async () => (await readProjectOverview({ studioRoot, store, projectId: projects.a, directory })).bindings.map(({ slug, kind, lockedVersion, bestVersion, isLicenseUnknown }) => [slug, kind, lockedVersion, bestVersion, isLicenseUnknown]);
  const open = await setting.skill("open", {}, { license: { status: "unknown" } });
  const lent = await add("b", { slug: "lent" });
  const { grant } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  setting.setBindings("a", [[open], [lent]]);
  assert.deepEqual(await overview(), [["open", "skill", null, "1.0.0", true], ["lent", "skill", null, "1.0.0", false]]);
  await setting.install("a");
  // The license is that of the release in use, not of the one that could be.
  await setting.skill("renamed", {}, { resourceId: open.resourceId, version: "2.0.0" });
  assert.deepEqual((await overview())[0], ["open", "skill", "1.0.0", "2.0.0", true]);
  await setting.set("shared", { ...open, version: "2.0.0" }, "yanked");
  assert.deepEqual((await overview())[0], ["open", "skill", "1.0.0", "1.0.0", true]);

  await revokeGrant({ studioRoot, grantId: grant.grantId });
  assert.deepEqual((await overview())[1], [null, null, "1.0.0", null, null]);

  // Another resource written into the same binding by hand: the lock is about the one before.
  const file = join(directory, "project.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace(lent.libraryId, open.libraryId).replace(lent.resourceId, (await setting.skill("other")).resourceId));
  assert.deepEqual((await overview())[1], ["other", "skill", null, "1.0.0", false]);
  writeFileSync(join(directory, "project.lock.yaml"), "<<<<<<< ours\n");
  await assert.rejects(overview(), /^StudioError: project\.lock\.yaml: /);
});

solverTest("UI-2: what is newer than the locked release, whether its range admits it, and the name for people", async (t) => {
  const setting = await appliedSetting(t, ["a"]);
  const { studioRoot, store, projects, rootOf } = setting;
  const overview = async () => (await readProjectOverview({ studioRoot, store, projectId: projects.a, directory: rootOf("a") })).bindings.map(({ name, newer }) => [name, newer]);
  const first = await setting.skill("one", {}, { metadata: { name: "第一个", description: "", tags: [] } });
  const next = (version) => setting.skill("one", {}, { resourceId: first.resourceId, version, metadata: { name: `One ${version}`, description: "", tags: [] } });
  setting.setBindings("a", [[first]]);
  assert.deepEqual(await overview(), [["第一个", null]], "nothing is newer than nothing");
  await setting.install("a");
  assert.deepEqual(await overview(), [["第一个", null]]);
  await next("0.9.0");
  assert.deepEqual(await overview(), [["第一个", null]], "an older one is not newer");
  await next("1.1.0");
  assert.deepEqual(await overview(), [["第一个", { version: "1.1.0", isInRange: true }]], "the name is that of the release in use");
  await next("2.0.0");
  assert.deepEqual(await overview(), [["第一个", { version: "2.0.0", isInRange: false }]]);
  for (const version of ["1.1.0", "2.0.0"]) await setting.set("shared", { ...first, version }, "yanked");
  assert.deepEqual(await overview(), [["第一个", null]]);
  await setting.set("shared", first, "yanked");
  assert.deepEqual(await overview(), [["第一个", null]], "the best one left is older than the one in use");
});

test("UI-1: a directory is told apart by its project.yaml, and a link is not followed", async (t) => {
  const { studioRoot, rootOf, place, projects } = await appliedSetting(t, ["a"]);
  const locate = (directory) => locateProject({ studioRoot, directory });
  assert.deepEqual(await locate(rootOf("a")), { state: "ready", projectId: projects.a, name: "a" });
  const alias = join(place, "alias");
  symlinkSync(rootOf("a"), alias);
  assert.equal((await locate(alias)).state, "ready", "a link in the way to it is the caller's");
  const other = join(place, "other");
  mkdirSync(other);
  assert.deepEqual(await locate(other), { state: "none" });
  symlinkSync(join(rootOf("a"), "project.yaml"), join(other, "project.yaml"));
  await assertCodeAsync(locate(other), "PERMISSION_DENIED");
  await assertCodeAsync(locate(join(place, "missing")), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(readdirSync(rootOf("a")), ["project.yaml"], "it only looks");
});
