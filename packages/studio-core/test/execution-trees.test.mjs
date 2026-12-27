// ST-402, W02, M04: the work tree of an attempt in every kind of repository, what it does not have, and that nothing of the person's changes.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId, lockDigest, parseYamlDocument } from "../src/index.ts";
import * as execution from "../src/execution/index.ts";
import { gitThatWrites } from "../src/execution/git.ts";
import { projectionFile } from "../src/project/records.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { gitIn } from "./support/applied-projects.mjs";
import { attemptSetting, bytesOf, isOfAttempts, put } from "./support/attempts.mjs";
import { exportSetting } from "./support/exports.mjs";
import { task } from "./support/tasks.mjs";

/** All of the project's folder but what Git keeps about the attempts. */
const own = (root) => bytesOf(root, isOfAttempts);
/** All work trees of a repository share its objects, so a commit in one of them is there, too. */
const withoutObjects = (root) => bytesOf(root, (name) => isOfAttempts(name) || name.startsWith(".git/objects/"));

test("ST-402, W02: an attempt starts from the commit, and what of the person's folder it does not have is named and not touched", async (t) => {
  const { root, git, trees, ready, claim, attempt: read, sql, in: gitAt, removeTree, giveUp } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "src/名 字.txt": "x\n", "gone.txt": "x\n", ".gitignore": "*.log\nbuild/\n" } });
  put(root, { "src/a.txt": "stashed\n" });
  git("stash", "--quiet");
  put(root, { "src/a.txt": "changed\n", "staged.txt": "staged\n", "new 文件.txt": "new\n", "deep/new.txt": "new\n", "a.log": "log\n", "build/out": "x\n" });
  git("add", "staged.txt");
  rmSync(join(root, "gone.txt"));
  // Git would note in its index that this one was looked at and is the same.
  utimesSync(join(root, ".gitignore"), 1, 1);
  const id = await ready();
  const before = own(root);
  const preview = await claim(id, { apply: false });
  assert.deepEqual(own(root), before, "looking changes not even the index");
  assert.deepEqual([existsSync(trees), git("branch", "--list", "studio/*")], [false, ""]);
  const missing = { changed: ["gone.txt", "src/a.txt", "staged.txt"], untracked: ["deep/new.txt", "new 文件.txt"], ignored: ["a.log", "build/"] };
  const listOf = ({ changed, untracked, ignored }) => Object.fromEntries(Object.entries({ changed, untracked, ignored }).map(([name, paths]) => [name, [...paths].sort()]));
  assert.deepEqual(listOf(preview.basis), missing);

  const { attempt } = await claim(id);
  assert.deepEqual(own(root), before, "and neither does making it");
  assert.equal(attempt.path, join(trees, attempt.attemptId));
  assert.deepEqual(Object.keys(bytesOf(attempt.path)).filter((name) => name !== ".git").sort(), [".gitignore", "gone.txt", "project.yaml", "src", "src/a.txt", "src/名 字.txt"]);
  assert.equal(readFileSync(join(attempt.path, "src/a.txt"), "utf8"), "one\n");
  const inside = gitAt(attempt.path);
  assert.deepEqual([inside("rev-parse", "--abbrev-ref", "HEAD").trim(), inside("status", "--porcelain")], [`studio/${attempt.attemptId}`, ""]);
  const { snapshot } = await read(attempt.attemptId);
  assert.deepEqual([snapshot.commit, snapshot.tree, listOf(snapshot.notRecorded), snapshot.beyondCommit, snapshot.lockDigest], [git("rev-parse", "HEAD").trim(), git("rev-parse", "HEAD^{tree}").trim(), missing, [], null]);
  assert.deepEqual([snapshot.taskRevision, snapshot.limits, snapshot.rules.attempt], [1, { attempts: 1, minutes: 15, tokens: 50_000 }, 1]);
  assert.throws(() => sql("UPDATE snapshots SET content = '{}'"), /never changes/);

  // What the attempt does stays there, and the other way round.
  put(root, { "later.txt": "x\n" });
  const afterwards = withoutObjects(root);
  put(attempt.path, { "src/a.txt": "attempt\n" });
  inside("commit", "--quiet", "--all", "-m", "work");
  assert.deepEqual(withoutObjects(root), afterwards);
  assert.equal(existsSync(join(attempt.path, "later.txt")), false);
  // A commit of its own keeps its branch when the work tree goes.
  await giveUp(attempt.attemptId);
  assert.equal((await removeTree(attempt.attemptId)).status, "changed");
  assert.deepEqual([existsSync(attempt.path), git("branch", "--list", "studio/*").trim(), git("stash", "list") !== ""], [false, attempt.branch, true]);
});

const SCRIPT = (file) => `#!/bin/sh\necho ran >> '${file}'\n`;
/** What no path inside of a project may be, and an accent of its own, which Git writes otherwise. */
const UNUSUAL = "re\u0301po 'q\" \\ $x";
/** Each makes a kind of repository out of the setting's; `also` looks at the work tree. */
const REPOSITORIES = {
  "on no branch": { prepare: ({ git }) => git("checkout", "--quiet", "--detach"), also: ({ basis }) => assert.equal(basis.branch, null) },
  "with hooks and a file monitor, none of which runs": {
    prepare({ root, place, git }) {
      for (const hook of ["post-checkout", "reference-transaction", "post-index-change"]) { writeFileSync(join(root, ".git/hooks", hook), SCRIPT(join(place, "ran"))); chmodSync(join(root, ".git/hooks", hook), 0o755); }
      writeFileSync(join(place, "monitor"), SCRIPT(join(place, "ran")));
      chmodSync(join(place, "monitor"), 0o755);
      git("config", "core.fsmonitor", join(place, "monitor"));
      // A Git that knows these runs them whatever its folder of hooks is; an older one takes no notice.
      git("config", "hook.own.command", join(place, "monitor"));
      for (const event of ["post-checkout", "reference-transaction", "post-index-change"]) git("config", "--add", "hook.own.event", event);
      rmSync(join(place, "ran"), { force: true });
    },
    also({ basis, place }) {
      assert.deepEqual(basis.hooks, ["post-checkout", "reference-transaction", "post-index-change"]);
      assert.equal(existsSync(join(place, "ran")), false);
    },
  },
  "with a submodule": {
    prepare({ root, place, git, in: gitAt }) {
      mkdirSync(join(place, "library"));
      const library = gitAt(join(place, "library"));
      put(join(place, "library"), { "lib.txt": "x" });
      for (const args of [["init", "--quiet"], ["add", "."], ["commit", "--quiet", "-m", "x"]]) library(...args);
      git("-c", "protocol.file.allow=always", "submodule", "--quiet", "add", join(place, "library"), "vendor/lib");
      git("commit", "--quiet", "-m", "submodule");
      assert.ok(existsSync(join(root, "vendor/lib/lib.txt")));
    },
    also({ basis, path }) {
      assert.deepEqual(basis.submodules, ["vendor/lib"]);
      assert.deepEqual(Object.keys(bytesOf(join(path, "vendor/lib"))), []);
    },
  },
  "with files in LFS": {
    prepare({ place, root, git }) {
      put(root, { ".gitattributes": "*.png filter=lfs\n*.x filter=nobody\n", "a.x": "x", "a.png": "version https://git-lfs.github.com/spec/v1\n" });
      git("add", ".");
      git("commit", "--quiet", "-m", "lfs");
      git("config", "filter.lfs.smudge", `sh -c "echo ran >> '${join(place, "ran")}'"`);
      git("config", "filter.lfs.required", "true");
    },
    also({ basis, path, place }) {
      assert.deepEqual(basis.lfsPointers, ["a.png"]);
      assert.match(readFileSync(join(path, "a.png"), "utf8"), /^version https/);
      assert.equal(existsSync(join(place, "ran")), false);
    },
  },
  "with filters that only clean, for a file that the person has changed": {
    prepare({ place, root, git }) {
      put(root, { ".gitattributes": "*.txt filter=tidy\n" });
      git("add", ".");
      git("commit", "--quiet", "-m", "tidy");
      put(root, { "src/a.txt": "two\n" });
      git("config", "filter.tidy.clean", `sh -c "echo ran >> '${join(place, "ran")}'; cat"`);
    },
    also({ basis, place }) {
      assert.deepEqual(basis.changed, ["src/a.txt"]);
      assert.equal(existsSync(join(place, "ran")), false);
    },
  },
  "with a sparse checkout": {
    prepare({ root, git }) {
      put(root, { "big/b.txt": "x\n" });
      git("add", ".");
      git("commit", "--quiet", "-m", "big");
      git("sparse-checkout", "set", "--no-cone", "/project.yaml", "/src/");
    },
    also({ basis, path }) {
      assert.equal(basis.isSparse, true);
      assert.deepEqual([existsSync(join(path, "src/a.txt")), existsSync(join(path, "big"))], [true, false]);
    },
  },
  "with other branches below another name, and tags": { prepare: ({ git }) => { git("branch", "studio-notes"); git("tag", "studio"); } },
  "in another work tree of the person's, beside a main one with an unusual name": {
    prepare({ root, place, git }) {
      const main = join(place, UNUSUAL);
      renameSync(root, main);
      mkdirSync(root);
      rmSync(root, { recursive: true });
      git.at(main)("checkout", "--quiet", "--detach");
      git.at(main)("worktree", "add", "--quiet", root, "main");
    },
    also: ({ path, place }) => assert.ok(path.normalize().startsWith(join(place, `${UNUSUAL}-worktrees`).normalize())),
  },
};
const REFUSED = {
  "repository.none": ({ root }) => rmSync(join(root, ".git"), { recursive: true }),
  "repository.unreadable": ({ root }) => { rmSync(join(root, ".git"), { recursive: true }); writeFileSync(join(root, ".git"), "gitdir: /nowhere\n"); },
  "repository.noCommit": ({ root, git }) => { rmSync(join(root, ".git"), { recursive: true }); git("init", "--quiet"); },
  "repository.projectNotCommitted": ({ git }) => { git("rm", "--quiet", "--cached", "project.yaml"); git("commit", "--quiet", "-m", "x"); },
  "repository.notLocked": ({ root, git }) => {
    const text = readFileSync(join(root, "project.yaml"), "utf8");
    const binding = { bindingId: createId("binding"), target: { libraryId: createId("library"), resourceId: createId("resource") }, range: "^1.0.0", features: [], updateMode: "manual", mount: { mode: "agent-only" } };
    writeFileSync(join(root, "project.yaml"), text.replace("bindings: []", `bindings: [${JSON.stringify(binding)}]`));
    git("commit", "--quiet", "--all", "-m", "x");
  },
  "repository.filter": ({ root, git }) => { put(root, { ".gitattributes": "*.secret filter=crypt\n", "a.secret": "x" }); git("add", "."); git("commit", "--quiet", "-m", "x"); git("config", "filter.crypt.smudge", "cat"); },
  "branch.nameTaken": ({ git }) => git("branch", "Studio"),
  "place.notFree": ({ trees }) => symlinkSync("/nowhere", trees),
};

test("ST-605, P03: a filter is refused whatever its name is, also one that Git writes as if there were none, and files are written through none", { timeout: 60_000 }, async (t) => {
  for (const name of ["crypt", "set", "unset", "unspecified", "é", "名 x.y", "a+b"]) {
    const setting = await attemptSetting(t);
    const { root, place, git, ready, claim } = setting;
    const [ran, program] = [join(place, "ran"), join(place, "program")];
    writeFileSync(program, `${SCRIPT(ran)}cat\n`);
    chmodSync(program, 0o755);
    // An attribute has no spaces, so that one is only in the settings, and stands in nobody's way.
    const isNamed = !name.includes(" ");
    put(root, { ".gitattributes": isNamed ? `src/a.txt filter=${name}\n` : "" });
    git("add", ".");
    git("commit", "--quiet", "-m", "x");
    git("config", `filter.${name}.smudge`, `'${program}'`);
    const { details, status } = await claim(await ready()).catch((error) => error);
    assert.deepEqual([status ?? details.issues[0].rule, existsSync(ran)], [isNamed ? "repository.filter" : "claimed", false], name);
    rmSync(join(root, "src/a.txt"));
    await gitThatWrites(root, ["reset", "--quiet", "--hard"]);
    assert.deepEqual([readFileSync(join(root, "src/a.txt"), "utf8"), existsSync(ran)], ["one\n", false], name);
  }
});

test("ST-402, M04: every kind of repository gets a work tree or a refusal in words, and stays byte for byte the same", { timeout: 120_000 }, async (t) => {
  for (const [name, { prepare, also = () => {} }] of Object.entries(REPOSITORIES)) {
    const setting = await attemptSetting(t);
    const { root, place, ready, claim, giveUp, removeTree } = setting;
    await prepare({ ...setting, git: Object.assign((...args) => setting.git(...args), { at: setting.in }) });
    const id = await ready();
    const before = own(root);
    const { status, basis, attempt, error } = await claim(id);
    assert.equal(status, "claimed", `${name}: ${error?.stack} ${error?.cause?.stack}`);
    also({ basis, place, path: attempt.path });
    assert.deepEqual(own(root), before, name);
    await giveUp(attempt.attemptId);
    assert.equal((await removeTree(attempt.attemptId)).status, "changed", name);
    assert.deepEqual([own(root), setting.git("branch", "--list", "studio/*")], [before, ""], name);
  }
  for (const [rule, prepare] of Object.entries(REFUSED)) {
    const setting = await attemptSetting(t);
    prepare(setting);
    const id = await setting.ready();
    const before = bytesOf(setting.root);
    for (const apply of [false, true]) {
      const { message } = await assertCodeAsync(setting.claim(id, { apply }), "DIRTY_CONFLICT", rule);
      assert.ok(message.length > 40 && !message.includes(setting.place), message);
    }
    assert.deepEqual([bytesOf(setting.root), (await setting.read(id)).state, setting.ledger().attempts], [before, "ready", []], rule);
  }
});

test("ST-402: a project in a folder of its repository, a commit by its name, and surroundings that mean another repository", async (t) => {
  const { root, place, git, ready, claim, start, giveUp, in: gitAt, restarted } = await attemptSetting(t, ["a"], { isCommitted: false });
  // The repository is the folder above, where the Studio is, too.
  const top = gitAt(place);
  top("init", "--quiet", "--initial-branch", "main");
  put(place, { ".gitignore": "studio/\nhome/\nb/\n" });
  top("add", ".gitignore", "a");
  top("commit", "--quiet", "-m", "first");
  top("tag", "first");
  put(root, { "src/a.txt": "two\n" });
  top("commit", "--quiet", "--all", "-m", "second");
  t.after(() => { rmSync(`${place}-worktrees`, { recursive: true, force: true }); for (const name of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"]) delete process.env[name]; });
  Object.assign(process.env, { GIT_DIR: "/nowhere", GIT_INDEX_FILE: "/nowhere", GIT_WORK_TREE: "/nowhere" });
  const { attempt, basis } = await claim(await ready(), { commit: "first" });
  assert.equal(basis.commit, top("rev-parse", "first").trim());
  const { folder } = await start(attempt);
  assert.equal(folder, join(attempt.path, "a"));
  assert.equal(readFileSync(join(folder, "src/a.txt"), "utf8"), "one\n");
  assert.equal(git("rev-parse", "HEAD").trim(), top("rev-parse", "main").trim());
  restarted(attempt.attemptId, place);
  await giveUp(attempt.attemptId);
  for (const commit of ["none", "--all", "first:a", ""]) await assertCodeAsync(claim(undefined, { commit }), "DIRTY_CONFLICT", "repository.noCommit");
});

test("ST-402, W02, M04: the resources of the lock are in the work tree as in the project, and an attempt that cannot have them does not begin", async (t) => {
  const locked = await exportSetting(t, ["a"]);
  const { place, studioRoot, store, projects, add, lock, run, rootOf, set } = locked;
  const guide = await add("shared", { slug: "guide", files: { "SKILL.md": "# guide" } });
  const pack = await add("shared", { slug: "pack", kind: "asset", files: { "a.png": "a1", "b.png": "b1" }, entrypoints: { main: "a.png" } });
  const root = rootOf("a");
  await lock("a", [[guide], [pack, { mode: "managed-asset", path: "assets" }]]);
  put(root, { "assets/b.png": "mine", ".gitignore": "assets/a.png\n" });
  const FROZEN = ["--mode", "frozen", "--keep", "assets/b.png", "--json"];
  const { plan } = await run(["resolve", projects.a, "--preview", ...FROZEN]);
  await run(["apply", projects.a, "--digest", plan.digest, ...FROZEN]);

  mkdirSync(join(place, "home"), { recursive: true });
  const git = gitIn(root, join(place, "home"));
  git("init", "--quiet", "--initial-branch", "main");
  git("add", ".");
  git("commit", "--quiet", "-m", "x");
  const at = { studioRoot, store, projectId: projects.a, by: "human", apply: true };
  const { taskId } = await execution.createTask({ ...at, task: task() });
  await execution.releaseTask({ ...at, taskId, revision: 1 });
  const before = own(root);
  const { status, attempt, error } = await execution.claimTask({ ...at, taskId, revision: 1 });
  assert.equal(status, "claimed", error?.stack);
  const { snapshot } = await execution.readAttempt({ ...at, attemptId: attempt.attemptId });
  assert.equal(snapshot.lockDigest, lockDigest(parseYamlDocument("ProjectLock", readFileSync(join(root, "project.lock.yaml")))));
  assert.match(snapshot.generationId, /^gen_/);
  assert.deepEqual(["assets/a.png", "assets/b.png"].map((path) => readFileSync(join(attempt.path, path), "utf8")), ["a1", "mine"], "what was kept is kept here, too");
  assert.equal((await projectionFile.read(attempt.path)).content.receipts.find(({ path }) => path === "assets/b.png").ownership, "owned");
  assert.deepEqual(own(root), before);
  // What Studio put there is not work, until somebody changes it.
  await execution.giveUpAttempt({ ...at, attemptId: attempt.attemptId });
  const remove = (options) => execution.removeAttemptTree({ ...at, attemptId: attempt.attemptId, ...options });
  assert.equal((await remove({ apply: false })).status, "changed");
  put(attempt.path, { "assets/a.png": "a2" });
  assert.deepEqual(await remove().then(({ status: kept, work }) => [kept, work.ignored]), ["refused", ["assets/a.png"]]);
  put(attempt.path, { "assets/a.png": "a1" });
  assert.equal((await remove()).status, "changed");

  await set("shared", pack, "revoked");
  const failed = await execution.claimTask({ ...at, taskId, revision: 1 });
  assert.deepEqual([failed.status, failed.attempt.status, failed.attempt.standing, failed.attempt.tree, failed.attempt.limits.map(({ used }) => used)], ["failed", "interrupted", "closed", "removed", [0, 0, 0]]);
  assert.match(failed.error.message, /resources cannot be used as they are locked/);
  assert.deepEqual([(await execution.readTask({ ...at, taskId })).state, existsSync(failed.attempt.path), git("branch", "--list", "studio/*"), own(root)], ["ready", false, "", before]);
});

test("ST-402: a work tree with work that is nowhere else stays, whatever kind of work it is, unless the person gives it up", { timeout: 60_000 }, async (t) => {
  const setting = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", ".gitignore": "*.log\n" } });
  const { root, git, ready, claim, giveUp, removeTree, in: gitAt, reconcile } = setting;
  const id = await ready();
  const works = {
    changed: [({ path }) => put(path, { "src/a.txt": "two\n" }), { changed: ["src/a.txt"] }], untracked: [({ path }) => put(path, { "src/n 新.txt": "x" }), { untracked: ["src/n 新.txt"] }], ignored: [({ path }) => put(path, { "a.log": "x" }), { ignored: ["a.log"] }],
    "commits on no branch": [({ path }) => { const inside = gitAt(path); inside("checkout", "--quiet", "--detach"); inside("commit", "--quiet", "--allow-empty", "-m", "x"); }, { commits: 1 }],
    "commits that only this work tree has a name for": [({ path }) => { const inside = gitAt(path); inside("checkout", "--quiet", "--detach"); inside("commit", "--quiet", "--allow-empty", "-m", "x"); inside("update-ref", "refs/worktree/kept", "HEAD"); inside("checkout", "--quiet", "main~0"); }, { commits: 1 }],
    "changed, and hidden from Git": [({ path }) => { gitAt(path)("update-index", "--assume-unchanged", "src/a.txt"); gitAt(path)("update-index", "--skip-worktree", ".gitignore"); put(path, { "src/a.txt": "two\n", ".gitignore": "" }); }, { changed: ["src/a.txt", ".gitignore"].sort() }],
    "without Git's index": [({ attemptId }) => rmSync(join(root, ".git/worktrees", attemptId, "index")), {}],
  };
  const before = withoutObjects(root);
  for (const [name, [work, expected]] of Object.entries(works)) {
    const { attempt } = await claim(id);
    work(attempt);
    assert.deepEqual([(await removeTree(attempt.attemptId)).status, existsSync(attempt.path)], ["refused", true], "it has not ended");
    await giveUp(attempt.attemptId);
    for (const apply of [false, true]) {
      const refused = await removeTree(attempt.attemptId, { apply });
      assert.equal(refused.status, "refused", name);
      for (const [kind, value] of Object.entries(expected)) assert.deepEqual(refused.work[kind], value, name);
    }
    await reconcile();
    assert.ok(existsSync(attempt.path), name);
    assert.equal((await removeTree(attempt.attemptId, { discard: true })).status, "changed", name);
    assert.equal((await removeTree(attempt.attemptId)).status, "unchanged", name);
    assert.deepEqual([existsSync(attempt.path), git("worktree", "list").split("\n").length, withoutObjects(root)], [false, 2, before], name);
  }
  // Its repository has moved, so Git knows nothing of the folder: nobody can say what is in it.
  const { attempt } = await claim(id);
  await giveUp(attempt.attemptId);
  renameSync(join(root, ".git/worktrees", attempt.attemptId), join(root, ".git/elsewhere"));
  await assertCodeAsync(removeTree(attempt.attemptId), "DIRTY_CONFLICT", "tree.notKnownToGit");
  assert.ok(existsSync(join(attempt.path, "src/a.txt")));
  assert.equal((await removeTree(attempt.attemptId, { discard: true })).status, "changed");
});
