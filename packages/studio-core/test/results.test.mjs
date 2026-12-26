// ST-405, T04: the result of an attempt is exactly what stands in its work tree, says what it does not have, and is made without any program, setting or index of the agent.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { claimTask } from "../src/execution/index.ts";
import { registerProject } from "../src/registry/index.ts";
import { digestsOf, readContent } from "../src/execution/content.ts";
import { treeEnvironment } from "../src/execution/git.ts";
import { attemptSetting, attemptWorker, bytesOf, isOfAttempts, put } from "./support/attempts.mjs";
import { treeOf } from "./support/work-trees.mjs";

const BIG = { attempts: 90, minutes: 9000, tokens: 9_000_000 };
/** All of the person's repository, but for new objects and what Studio keeps there about attempts. */
const own = (root) => bytesOf(root, (name) => isOfAttempts(name) || /^\.git\/(objects|refs\/studio)($|\/)/.test(name));
const KEY = ["-----BEGIN PRIV", "ATE KEY-----\n"].join("");

test("ST-405, T04: whatever an agent does with its files, its index and the repository, the result is what stands there, twice the same, and nothing of it is run or lost", { timeout: 120_000 }, async (t) => {
  const setting = await attemptSetting(t, ["a"], { files: {
    "src/a.txt": "one\n", "src/b.txt": "two\n", "src/hidden.txt": "h\n", "src/also.txt": "h\n", "tool.sh": "x\n", "gone.txt": "x\n", "folder/in.txt": "x\n", "file": "x\n", "win.crlf": "a\nb\n", ".gitattributes": "*.crlf text eol=crlf\n", ".gitignore": "build/\n",
  } });
  const { place, root, git, ready, worked, collect, changes, review, removeTree, sql, in: gitAt } = setting;
  const evil = join(place, "evil");
  writeFileSync(evil, `#!/bin/sh\necho ran >> '${join(place, "ran")}'\ncat\n`);
  chmodSync(evil, 0o755);
  mkdirSync(join(place, "hooks"));
  for (const hook of ["pre-commit", "commit-msg", "post-commit", "reference-transaction", "post-index-change"]) { writeFileSync(join(place, "hooks", hook), readFileSync(evil)); chmodSync(join(place, "hooks", hook), 0o755); }
  let commits;
  const id = await ready({ limits: BIG });
  const attempt = await worked(id, (path) => {
    const inside = gitAt(path);
    // Two commits of its own, one of them with what is in no file any more, on no branch.
    inside("checkout", "--quiet", "--detach");
    put(path, { "src/secret.txt": "was here\n" });
    inside("add", ".");
    inside("commit", "--quiet", "-m", "own");
    rmSync(join(path, "src/secret.txt"));
    inside("commit", "--quiet", "--all", "-m", "own 2");
    commits = inside("rev-list", "main..HEAD").trim().split("\n");
    // Every kind of change.
    put(path, { "src/a.txt": "changed\n", "src/新 file.txt": "new\n", "src/line\nbreak \"q\"\t.txt": "new\n", "build/out": "x", "win.crlf": "a\r\nb\r\nc\r\n" });
    chmodSync(join(path, "tool.sh"), 0o755);
    rmSync(join(path, "gone.txt"));
    rmSync(join(path, "folder"), { recursive: true });
    writeFileSync(join(path, "folder"), "now a file\n");
    rmSync(join(path, "file"));
    put(path, { "file/in.txt": "now a folder\n", ".DS_Store": "x" });
    symlinkSync("../src/a.txt", join(path, "file/link"));
    // Hidden from Git in every way that its index has, and staged as something else.
    inside("update-index", "--skip-worktree", "src/hidden.txt");
    inside("update-index", "--assume-unchanged", "src/also.txt");
    put(path, { "src/hidden.txt": "changed\n", "src/also.txt": "changed\n", "src/b.txt": "staged\n" });
    inside("add", "src/b.txt");
    put(path, { "src/b.txt": "two\n" });
    // Programs, a key, and other names for what was there before.
    put(path, { ".gitattributes": "*.crlf text eol=crlf\n*.txt filter=x diff=x\n" });
    for (const name of ["filter.x.clean", "filter.x.smudge", "filter.x.process", "core.fsmonitor", "diff.x.textconv", "diff.external", "gpg.program"]) git("config", name, evil);
    for (const [name, value] of Object.entries({ "filter.x.required": "true", "core.hooksPath": join(place, "hooks"), "commit.gpgSign": "true", "core.fileMode": "false", "core.symlinks": "false", "core.safecrlf": "true", "user.name": "agent", "i18n.commitEncoding": "latin1" })) git("config", name, value);
    mkdirSync(join(root, ".git/info"), { recursive: true });
    writeFileSync(join(root, ".git/info/attributes"), "* -diff\n");
    git("-c", "core.hooksPath=/dev/null", "replace", "main^{commit}", git("commit-tree", `${commits[0]}^{tree}`, "-m", "planted").trim());
    // The very name by which Studio is going to keep the commit, as another word for the person's branch.
    git("symbolic-ref", `refs/studio/${basename(path)}/${commits[0]}`, "refs/heads/main");
    rmSync(join(path, ".git"));
    writeFileSync(join(path, ".git"), "gitdir: /nowhere\n");
    rmSync(join(place, "ran"), { force: true });
  });
  const before = own(root);
  const { status, isWritten, result: none } = await collect(attempt.attemptId, { apply: false });
  assert.deepEqual([status, isWritten, none, git("for-each-ref", "refs/studio").trim().split("\n").length], ["changed", false, null, 1]);
  const { result } = await collect(attempt.attemptId);
  assert.equal(result.tree, treeOf(attempt.path, place, [".DS_Store"]));
  const main = git("rev-parse", "main").trim();
  assert.deepEqual([result.base, git("--no-replace-objects", "log", "-1", "--format=%P %an %cn %G?", result.commit).trim()], [main, `${main} Studio Studio N`]);
  assert.deepEqual([result.leftOut.ignored, result.leftOut.system, result.ownCommits], [["build/"], [".DS_Store"], 2]);
  assert.deepEqual(result.changes.map(({ path, kind }) => `${kind} ${path}`).sort(), [
    "added file/in.txt", "added file/link", "added folder", "added src/line\nbreak \"q\"\t.txt", "added src/新 file.txt", "changed .gitattributes", "changed src/a.txt", "changed src/also.txt", "changed src/hidden.txt", "changed tool.sh", "changed win.crlf", "deleted file", "deleted folder/in.txt", "deleted gone.txt",
  ]);
  assert.equal(git("cat-file", "blob", `${result.commit}:win.crlf`), "a\nb\nc\n");
  assert.ok(!git("--no-replace-objects", "log", "-1", "--format=%B", result.commit).includes("MARKED"), "no word of the task");
  // Every byte of every text, whatever the attributes say.
  const { changes: shown } = await changes(attempt.attemptId);
  assert.deepEqual(shown.filter(({ patch }) => patch === null), []);
  assert.equal(shown.find(({ path }) => path === "src/a.txt").patch, "@@ -1 +1 @@\n-one\n+changed\n");
  assert.equal(shown.find(({ path }) => path === "tool.sh").patch, "old mode 100644\nnew mode 100755\n");
  assert.deepEqual([own(root), existsSync(join(place, "ran"))], [before, false], "nothing of the person's has changed, and nothing was run");

  // The same files are the same result, also when the database has forgotten it.
  assert.deepEqual(await collect(attempt.attemptId).then((again) => [again.status, again.result.resultId]), ["unchanged", result.resultId]);
  sql("DELETE FROM results");
  assert.deepEqual(await collect(attempt.attemptId).then((again) => [again.status, again.result.commit, again.result.digest]), ["changed", result.commit, result.digest]);
  assert.throws(() => sql("UPDATE results SET content = '{}'"), /never changes/);
  // Others are another one, and what was there first can come back.
  put(attempt.path, { "src/a.txt": "by a person\n" });
  const other = (await collect(attempt.attemptId)).result;
  assert.notEqual(other.commit, result.commit);
  put(attempt.path, { "src/a.txt": "changed\n" });
  assert.equal((await collect(attempt.attemptId)).result.digest, result.digest);
  assert.equal((await review(attempt.attemptId)).result.digest, result.digest);

  // Now the work tree can go: only what is in no result is still work.
  const refused = await removeTree(attempt.attemptId);
  assert.deepEqual([refused.status, refused.work.changed, refused.work.untracked, refused.work.commits, refused.work.ignored], ["refused", [], [], 0, ["build/out"]]);
  put(attempt.path, { "src/later.txt": "x" });
  assert.ok((await removeTree(attempt.attemptId)).work.untracked.includes("src/later.txt"), "one more file, and it is not the result any more");
  rmSync(join(attempt.path, "src/later.txt"));
  rmSync(join(attempt.path, "build"), { recursive: true });
  assert.equal((await removeTree(attempt.attemptId)).status, "changed");
  git("-c", "core.fsmonitor=false", "reflog", "expire", "--expire=now", "--all");
  git("-c", "core.fsmonitor=false", "gc", "--quiet", "--prune=now");
  for (const commit of [result.commit, other.commit, ...commits]) assert.equal(git("--no-replace-objects", "cat-file", "-t", commit).trim(), "commit");
  assert.equal(git("cat-file", "blob", `${commits[1]}:src/secret.txt`), "was here\n");
  assert.equal((await collect(attempt.attemptId)).why, "noTree");
  assert.equal((await changes(attempt.attemptId, "src/a.txt")).changes[0].patch, "@@ -1 +1 @@\n-one\n+changed\n", "and it can still be looked at");
});

test("ST-405, T04: a file that Git would leave out, or change for good, is no silent gap: there is no result until it is gone", { timeout: 120_000 }, async (t) => {
  const { place, root, git, ready, worked, collect, in: gitAt } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "src/mixed.txt": "x\n", ".gitattributes": "*.txt text\n", ".gitignore": "ignored/\n" } });
  // What was there before is the person's own affair, also a link that leads out, and a key.
  put(place, { "elsewhere/hosts": "x" });
  symlinkSync(join(place, "elsewhere"), join(root, "system"));
  put(root, { "old-key.txt": KEY });
  git("add", ".");
  git("commit", "--quiet", "-m", "before");
  const { attemptId, path } = await worked(await ready({ limits: BIG }));
  const inner = (folder) => { mkdirSync(join(path, folder), { recursive: true }); gitAt(join(path, folder))("init", "--quiet"); };
  symlinkSync(".", join(path, "round"));
  const cases = {
    "a repository without a commit": [() => inner("inner"), "inner/", "repository"],
    "one with a commit": [() => { inner("inner"); put(path, { "inner/x": "x" }); gitAt(join(path, "inner"))("add", "."); gitAt(join(path, "inner"))("commit", "--quiet", "-m", "x"); }, "inner/", "repository"],
    "one over files that Git knows": [() => inner("src"), "src/", "repository", () => rmSync(join(path, "src/.git"), { recursive: true })],
    "a private key": [() => put(path, { "notes.txt": `x\n${KEY}` }), "notes.txt", "privateKey"],
    "a key in a file that was there": [() => put(path, { "src/a.txt": KEY }), "src/a.txt", "privateKey", () => put(path, { "src/a.txt": "one\n" })],
    "a file that is too large": [() => { writeFileSync(join(path, "big"), ""); truncateSync(join(path, "big"), 100 * 1024 * 1024 + 1); }, "big", "tooLarge"],
    "a link to somewhere": [() => symlinkSync("/etc/hosts", join(path, "out")), "out", "linkOutside"],
    "a link out of the tree": [() => symlinkSync("../../a", join(path, "out")), "out", "linkOutside"],
    "a link by way of another one": [() => symlinkSync("round/../x", join(path, "out")), "out", "linkOutside"],
    "a link by way of one that was there": [() => symlinkSync("system/hosts", join(path, "out")), "out", "linkOutside"],
    "a file that nobody may read": [() => { put(path, { "shut.txt": "x" }); chmodSync(join(path, "shut.txt"), 0); }, "shut.txt", "unreadable"],
    "a folder that nobody may read": [() => { put(path, { "shut/x.txt": "x" }); chmodSync(join(path, "shut"), 0); }, "shut/", "unreadable", () => { chmodSync(join(path, "shut"), 0o755); rmSync(join(path, "shut"), { recursive: true }); }],
    "line ends of two kinds": [() => put(path, { "src/mixed.txt": "a\r\nb\n" }), "src/mixed.txt", "notReversible", () => put(path, { "src/mixed.txt": "x\n" })],
  };
  const before = own(root);
  for (const [name, [make, at, rule, undo]] of Object.entries(cases)) {
    make();
    // A preview says the same, but for what only Git's own conversion shows.
    for (const apply of rule === "privateKey" ? [false, true] : [true]) {
      const { status, why, content, result } = await collect(attemptId, { apply });
      assert.deepEqual([status, why, content?.problems, result], ["refused", "problems", [{ path: at, rule }], null], name);
    }
    if (undo) undo();
    else rmSync(join(path, at), { recursive: true });
  }
  // Ignored, it is said and nothing more. A link inside is a link, and one to itself has no end.
  inner("ignored/inner");
  symlinkSync("src/a.txt", join(path, "in"));
  const { result } = await collect(attemptId);
  assert.deepEqual([result.leftOut.ignored, result.changes.map((change) => change.path)], [["ignored/"], ["in", "round"]]);
  assert.deepEqual([own(root), git("for-each-ref", "--format=%(refname)", "refs/studio").trim()], [before, `refs/studio/${attemptId}/${result.commit}`]);
  assert.ok(!existsSync(join(place, "ran")));
});

test("ST-405: files that Studio had put there are not the agent's work until somebody changes them, and a sparse checkout is no deletion", async (t) => {
  const { root, git, ready, worked, collect, sql } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "big/b.txt": "x\n", "odd.txt": "a\r\nb\n" } });
  // Too large for a new one, but it was there.
  writeFileSync(join(root, "old-big"), "");
  truncateSync(join(root, "old-big"), 100 * 1024 * 1024 + 1);
  git("add", "old-big");
  git("commit", "--quiet", "-m", "big");
  git("sparse-checkout", "set", "--no-cone", "/project.yaml", "/src/", "/odd.txt", "/old-big");
  const { attemptId, path } = await worked(await ready());
  put(path, { "assets/kept.png": "1", "assets/changed.png": "1", "assets/gone.png": "1", "odd.txt": "a\nb\n" });
  const known = await digestsOf(path, ["assets/kept.png", "assets/changed.png", "assets/gone.png", "odd.txt"]);
  const options = { path, env: treeEnvironment({ path, own: join(root, ".git/worktrees", attemptId), common: join(root, ".git") }), prefix: "", commit: git("rev-parse", "HEAD").trim(), isSparse: true, known };
  const start = await readContent(options);
  assert.deepEqual([start.different, start.tree, start.studio, start.notHere], [[], git("rev-parse", "HEAD^{tree}").trim(), ["assets/changed.png", "assets/gone.png", "assets/kept.png"], ["big/b.txt"]]);
  put(path, { "assets/changed.png": "2", ".studio/anything.json": "{}" });
  rmSync(join(path, "assets/gone.png"));
  const later = await readContent(options);
  assert.deepEqual([later.different, later.studio, later.studioGone], [["assets/changed.png"], ["assets/kept.png"], ["assets/gone.png"]]);
  // Without a word of Studio's all of it would be the agent's.
  assert.deepEqual((await readContent({ ...options, known: {} })).different, ["assets/changed.png", "assets/kept.png", "odd.txt"]);
  // What an attempt began with stands in its snapshot.
  assert.deepEqual(JSON.parse(sql("SELECT content FROM snapshots")[0].content).beyondDigests, {});
  const { result } = await collect(attemptId);
  assert.deepEqual([result.leftOut.notHere, result.changes.some(({ kind }) => kind === "deleted")], [["big/b.txt"], false]);
});

test("ST-405: there is a result only of an attempt that is known to be over, and killed at any step of making it, it is there once or not at all", { timeout: 120_000 }, async (t) => {
  const { studioRoot, store, projects, git, ready, claim, start, end, giveUp, collect, close, review, sql, attempt: read, worked, reconcile, restarted, changes, merge, root } = await attemptSetting(t);
  const id = await ready({ limits: BIG });
  const { attempt } = await claim(id);
  assert.equal((await collect(attempt.attemptId)).why, "notOver");
  await start(attempt);
  put(attempt.path, { "src/a.txt": "two\n" });
  assert.equal((await collect(attempt.attemptId)).why, "notOver");
  // Its word alone is not enough: something of it may still write.
  await end(attempt, "finished");
  assert.equal((await collect(attempt.attemptId)).why, "notOver");
  assert.equal(git("for-each-ref", "refs/studio"), "");
  // Once that is known, nobody has to reconcile first.
  restarted(attempt.attemptId);
  assert.equal((await collect(attempt.attemptId, { apply: false })).status, "changed");
  assert.equal((await read(attempt.attemptId)).standing, "over");
  const seen = [];
  const work = [["collectResult", { studioRoot, projectId: null, attemptId: attempt.attemptId }]];
  for (let round = 0; ; round += 1) {
    // The first one also writes down that the attempt is over.
    const worker = attemptWorker(t, work, Math.max(0, round - 1));
    await worker.next();
    worker.go();
    const { step } = await worker.next();
    await worker.kill();
    if (step) seen.push(step);
    // Whatever the database speaks of is kept by the repository.
    for (const { commit_id: commit } of sql("SELECT commit_id FROM results")) assert.equal(git("rev-parse", `refs/studio/${attempt.attemptId}/${commit}`).trim(), commit, step);
    const { status, result } = await collect(attempt.attemptId);
    assert.ok(["changed", "unchanged"].includes(status));
    assert.deepEqual([(await review(attempt.attemptId)).result.commit, git("for-each-ref", "refs/studio").trim().split("\n").length], [result.commit, 1], step);
    if (!step) break;
    sql("DELETE FROM results");
    git("update-ref", "-d", `refs/studio/${attempt.attemptId}/${result.commit}`);
  }
  for (const step of ["before commit", "after git write-tree", "after git commit-tree", "after git update-ref", "after commit"]) assert.ok(seen.includes(step), `${step}: ${seen}`);

  sql("UPDATE tasks SET state = 'ready'");
  const { attempt: unused } = await claimTask({ studioRoot, store, projectId: projects.a, by: "human", apply: true });
  await giveUp(unused.attemptId);
  assert.equal((await collect(unused.attemptId)).why, "neverBegan");
  // Work of a run that did not end well can be looked at, too.
  const failed = await worked(id, { "src/a.txt": "half\n" }, { outcome: "limit" });
  assert.equal((await collect(failed.attemptId)).status, "changed");
  close(failed.attemptId);
  await reconcile();
  renameSync(join(failed.path, "src"), join(failed.path, "moved"));
  assert.deepEqual((await collect(failed.attemptId)).result.changes.map(({ kind, path }) => `${kind} ${path}`), ["added moved/a.txt", "deleted src/a.txt"]);
  // The person moves the repository. As soon as Studio knows where the project is, all of it is found again.
  const elsewhere = `${root}-moved`;
  renameSync(root, elsewhere);
  assert.equal((await collect(failed.attemptId)).why, "noTree");
  await registerProject({ studioRoot, root: elsewhere });
  put(failed.path, { "src/new.txt": "x" });
  assert.equal((await collect(failed.attemptId)).result.changes.length, 3);
  assert.deepEqual([(await changes(failed.attemptId)).changes.length, (await merge(failed.attemptId)).command[2]], [3, elsewhere]);
});
