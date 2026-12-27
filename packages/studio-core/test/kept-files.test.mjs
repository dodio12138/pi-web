// ST-505, T05: the files of a result that was accepted, whatever the folder holds by now, and what Git knows of those in the folder. Neither the repository nor the folder changes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createId } from "../src/index.ts";
import { listProjectFolder, listResultFolder, patchBetween, projectPlace, withResultFiles } from "../src/execution/index.ts";
import { ORIGIN, lookAtFiles, openRelease, publishFiles } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { attemptSetting, bytesOf, put } from "./support/attempts.mjs";
import { studio } from "./support/cli.mjs";
import { textOf } from "./support/projects.mjs";

const manual = { criterionId: "nice", kind: "manual", description: "d" };
const SKILL = "---\nname: painter\ndescription: Paints.\n---\n";
const names = (entries) => entries.map(({ name, kind, isChanged, isIgnored }) => `${name}${kind === "folder" ? "/" : ""}${isChanged ? " changed" : ""}${isIgnored ? " ignored" : ""}`);

async function accepted(t) {
  const setting = await attemptSetting(t, ["a", "b"], { files: { "src/a.txt": "one\n", "skills/p/SKILL.md": SKILL, "skills/p/old.md": "old\n" } });
  const id = await setting.ready({ criteria: [manual], allowedChanges: ["./"], title: "Paint" });
  const { attemptId } = await setting.worked(id, async (path) => {
    put(path, { "skills/p/run.sh": "echo done\n", "src/a.txt": "two\n", "src/zwei ä.txt": "neu\n" });
    symlinkSync("run.sh", join(path, "skills/p/link"));
  });
  const { result } = await setting.collect(attemptId);
  return { ...setting, id, attemptId, result, of: { studioRoot: setting.studioRoot, projectId: setting.projects.a, attemptId } };
}

test("ST-505, T05: something is kept of an accepted result as it was accepted, and says which one it was", async (t) => {
  const { studioRoot, store, root, projects, id, attemptId, result, of, judge, accept } = await accepted(t);
  await assertCodeAsync(listResultFolder(of, ""), "DIRTY_CONFLICT", "result.notAccepted");
  await assertCodeAsync(withResultFiles({ ...of, folder: "a", paths: ["src"] }, () => assert.fail("given")), "DIRTY_CONFLICT", "result.notAccepted");
  await judge(attemptId, result.digest, "nice");
  await accept(attemptId, result.digest);
  // The person goes on, and has not merged it.
  put(root, { "src/a.txt": "three\n", "skills/p/SKILL.md": "mine\n" });
  const before = bytesOf(root);

  const top = await listResultFolder(of, "");
  assert.deepEqual([names(top.entries), top.changed, top.title], [["skills/ changed", "src/ changed", "project.yaml"], ["skills/p/link", "skills/p/run.sh", "src/a.txt", "src/zwei ä.txt"], "Paint"]);
  assert.deepEqual(names((await listResultFolder(of, "skills/p")).entries), ["link changed", "old.md", "run.sh changed", "SKILL.md"]);
  await assertCodeAsync(listResultFolder(of, "none"), "NOT_FOUND_OR_DENIED");

  let place;
  const paths = ["skills/p"];
  const record = await withResultFiles({ ...of, folder: "a", paths }, async (given) => {
    place = given;
    assert.deepEqual([readFileSync(join(given.root, "skills/p/SKILL.md"), "utf8"), existsSync(join(given.root, "src"))], [SKILL, false], "only what was picked");
    const from = { ...given, projectId: projects.a, paths };
    const look = await lookAtFiles({ studioRoot, store, from });
    assert.deepEqual([look.commit, look.uncommitted, look.problems], [result.commit, [], [{ path: "link", rule: "file.symlink" }]]);
    return (await publishFiles({ studioRoot, store, from, target: { ...look.target, resourceId: createId("resource") }, isNew: true, words: look.words, entries: look.entries, basis: look.basis })).record;
  });
  assert.ok(!existsSync(dirname(place.root)), "and nothing of it is left");
  const release = await openRelease({ studioRoot, store, projectId: projects.b, release: { libraryId: record.libraryId, resourceId: record.resourceId, version: record.version } });
  assert.equal(await textOf(release, "run.sh"), "echo done\n");
  assert.deepEqual([release.manifest.provenance.sourceCommit, release.manifest.extensions[ORIGIN]], [result.commit, { taskId: id, attemptId, digest: result.digest }]);
  assert.deepEqual(bytesOf(root), before, "neither the folder nor the repository has changed");
});

test("ST-505: also when the work goes wrong, nothing of a result stays behind", async (t) => {
  const { attemptId, result, of, judge, accept } = await accepted(t);
  await judge(attemptId, result.digest, "nice");
  await accept(attemptId, result.digest);
  let folder;
  await assert.rejects(withResultFiles({ ...of, folder: "a", paths: ["src"] }, async ({ root }) => { folder = root; throw new Error("planted"); }), /planted/);
  assert.ok(folder && !existsSync(folder));
});

test("ST-505: what Git knows of a project's files, also of one below its repository, and nothing where there is none", async (t) => {
  const { root, git, place } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", ".gitignore": "build/\n*.log\n", "game/x/in.md": "in\n", "game/x/changed.md": "1\n" } });
  put(root, { "game/x/changed.md": "2\n", "game/x/new.md": "n\n", "game/x/build/o.bin": "o", "game/x/a.log": "l", "src/other.txt": "x" });
  const commit = git("rev-parse", "HEAD").trim();
  const before = bytesOf(root);
  const below = await projectPlace(join(root, "game"), "x");
  assert.deepEqual([below.commit, below.folder, below.uncommitted.sort(), below.ignored.sort()], [commit, "game", ["x/a.log", "x/build", "x/changed.md", "x/new.md"], ["x/a.log", "x/build"]]);
  assert.deepEqual((await projectPlace(root, "src")).uncommitted, ["src/other.txt"], "nothing is said of what was not asked for");
  assert.deepEqual(names(await listProjectFolder(root, "game/x")), ["build/ ignored", "a.log ignored", "changed.md", "in.md", "new.md"]);
  assert.ok(!names(await listProjectFolder(root, "")).some((name) => name.startsWith(".git/")));
  await assertCodeAsync(listProjectFolder(root, "src/a.txt"), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(listProjectFolder(root, "../"), "INVALID_SCHEMA");
  await assertCodeAsync(listProjectFolder(root, ".git/refs"), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(bytesOf(root), before);
  // A folder that Git ignores as a whole.
  put(root, { "build/deep/a.md": "a" });
  assert.deepEqual((await projectPlace(root, "build/deep")).uncommitted, ["build"]);

  const bare = join(place, "bare");
  mkdirSync(bare);
  writeFileSync(join(bare, "a.md"), "a");
  assert.deepEqual(await projectPlace(bare, ""), { root: bare, folder: "bare", commit: null, uncommitted: [], ignored: [] });
  assert.deepEqual(names(await listProjectFolder(bare, "")), ["a.md"]);
  assert.match(await patchBetween(Buffer.from("a\nb\n"), Buffer.from("a\nc\n")), /^@@ -1,2 \+1,2 @@\n a\n-b\n\+c\n$/);
  assert.equal(await patchBetween(Buffer.from("a"), Buffer.from("a")), "");
});

test("ST-505: the command line shows it first, and publishes only what it has shown", async (t) => {
  const { studioRoot, root, projects } = await attemptSetting(t, ["a"], { files: { "skills/p/SKILL.md": SKILL, "skills/p/extra.md": "x\n" } });
  const args = ["resource", "keep", "skills/p", "--project", projects.a, "--studio", studioRoot];
  const before = [bytesOf(root), readdirSync(join(studioRoot, ".studio")).sort()];
  const shown = await studio([...args, "--json"]);
  assert.deepEqual([shown.words.name, shown.entries.map(({ path }) => path), shown.uncommitted, shown.last], ["painter", ["SKILL.md", "extra.md"], [], null]);
  assert.deepEqual([bytesOf(root), readdirSync(join(studioRoot, ".studio")).sort()], before);
  assert.match(await studio(args), /Preview only: nothing was written\. A version that is published stays/);
  for (const wrong of [["--apply"], ["--digest", shown.digest], ["--new", "--target", "lib_x/res_x"], ["--kind", "bundle"], ["--keep-folder", "--drop-folder"]]) assert.match(await studio([...args, ...wrong], 2), /^Usage/);
  await studio([...args, "--digest", `sha256:${"0".repeat(64)}`, "--apply"], 3);
  assert.match(await studio([...args, "--digest", shown.digest, "--apply", "--name", "Other"], 3), /PLAN_STALE/, "another word is something else");
  assert.match(await studio([...args, "--digest", shown.digest, "--apply"]), /Published as lib_/);
  const next = await studio([...args, "--leave-out", "extra.md", "--json"]);
  assert.deepEqual([next.last.words.version, next.entries.map(({ path }) => path)], ["1.0.0", ["SKILL.md"]]);
  const same = await studio([...args, "--json"]);
  assert.match(await studio([...args, "--digest", same.digest, "--apply"]), /Nothing is new since lib_/);
  put(root, { "docs/one.md": "1\n", "docs/two.md": "2\n" });
  assert.match(await studio(["resource", "keep", "docs", "--project", projects.a, "--studio", studioRoot], 1), /--kind <kind>[^]*--entry[^]*--description/);
  // A template: where its files will be is part of what was shown.
  const template = ["resource", "keep", "docs/one.md", "docs/two.md", "--project", projects.a, "--studio", studioRoot, "--kind", "template", "--description", "d"];
  const [kept, dropped] = [await studio([...template, "--json"]), await studio([...template, "--drop-folder", "--json"])];
  assert.deepEqual([kept.within, dropped.within, kept.digest === dropped.digest], ["docs", "", false]);
  assert.match(await studio(template), /Files, in a project in docs:/);
  assert.match(await studio([...template, "--digest", kept.digest, "--apply"]), /Published as lib_/);
  assert.match(await studio(["resource", "keep", "docs", "project.yaml", "--project", projects.a, "--studio", studioRoot, "--kind", "template", "--description", "d"], 1), /--leave-out project\.yaml/);
});
