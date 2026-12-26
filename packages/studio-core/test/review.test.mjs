// ST-405, T04, T05: what a person decides about a result, in any order and from two sides at once; what the next attempt and other tasks get of it; and what merging it would give.
import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { prepareRun } from "../src/execution/runs.ts";
import { MARK, criterion, requires } from "./support/tasks.mjs";
import { attemptSetting, attemptWorker, bytesOf, isOfAttempts, put } from "./support/attempts.mjs";
import { printed } from "./support/cli.mjs";
import { rawDatabase } from "./support/contexts.mjs";
import { assertCodeAsync } from "./helpers.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

const BIG = { attempts: 90, minutes: 9000, tokens: 9_000_000 };
const manual = (criterionId) => ({ criterionId, kind: "manual", description: "d" });
const file = (criterionId, path) => ({ criterionId, kind: "file", description: "d", path });
const withoutObjects = (root) => bytesOf(root, (name) => isOfAttempts(name) || /^\.git\/(objects|refs\/studio)($|\/)/.test(name));

test("ST-405, T04: whatever is done in whatever order, a task is accepted only with a pass of every criterion for the very last result and the contract of now", { timeout: 180_000 }, async (t) => {
  const setting = await attemptSetting(t);
  const { ready, revise, release, worked, collect, judge, check, accept, sendBack, takeUp, review, read, root } = setting;
  const { below, pick, next } = seededRandom();
  const before = withoutObjects(root);
  const criteria = [manual("one"), manual("two"), file("there", "src/there.txt")];
  const id = await ready({ criteria, limits: BIG, allowedChanges: ["src/"], objective: `${MARK} 0` });
  // What a person would keep in mind: `seen` is per files and contract, the newest word for each criterion.
  const model = { state: "ready", revision: 1, contract: 0, attempt: null, files: null, result: null, seen: new Map() };
  const bodies = [{ "src/a.txt": "1\n" }, { "src/a.txt": "2\n", "src/there.txt": "x" }, { "src/a.txt": "2\n", "src/there.txt": "x", "outside.txt": "x" }];
  const names = (index) => Object.keys(bodies[index]);
  const wordFor = (name) => model.seen.get(`${model.attempt?.attemptId} ${model.result} ${model.contract} ${name}`);
  const say = (name, word) => model.seen.set(`${model.attempt.attemptId} ${model.result} ${model.contract} ${name}`, word);
  let [accepted, refused, digest] = [0, 0, null];
  for (let step = 0; step < 80; step += 1) {
    const message = `step ${step}, seed ${SEED}`;
    const at = { revision: model.revision };
    const inReview = model.state === "review";
    const isWrong = (error) => error.code === "DIRTY_CONFLICT";
    // Often what leads on, or nobody would ever accept anything.
    const wanting = inReview && model.result !== null && next() < 0.5 ? [...["one", "two", "there"].filter((name) => wordFor(name) !== "passed"), "accept"][0] : null;
    const action = model.state === "ready" && !(model.attempt && model.result !== null && next() < 0.3) ? "work" : wanting ? { accept: "accept", there: "check" }[wanting] ?? "judge" : model.state === "accepted" ? pick(["contract", "contract", "title", "judge", "accept", "sendBack", "takeUp", "edit"]) : pick(["edit", "collect", "judge", "judge", "judge", "check", "accept", "accept", "sendBack", "contract", "title", "takeUp"]);
    if (action === "work") {
      if (model.state !== "ready") continue;
      const index = below(bodies.length);
      model.attempt = await worked(id, bodies[index], { revision: model.revision, commit: "main" });
      Object.assign(model, { state: "review", files: index, result: null });
      digest = null;
    } else if (!model.attempt) continue;
    else if (action === "edit") {
      model.files = below(bodies.length);
      for (const name of names(2)) if (!names(model.files).includes(name)) rmSync(join(model.attempt.path, name), { force: true });
      put(model.attempt.path, bodies[model.files]);
    } else if (action === "collect") {
      const { result, status } = await collect(model.attempt.attemptId);
      assert.equal(status, model.result === model.files ? "unchanged" : "changed", message);
      digest = result.digest;
      model.result = model.files;
    } else if (action === "judge" || action === "check") {
      const [name, isPassed] = wanting ? [wanting, true] : [pick(["one", "two"]), next() < 0.6];
      const doing = action === "judge" ? judge(model.attempt.attemptId, digest, name, isPassed) : check(model.attempt.attemptId, digest, { criteria: ["there"] });
      if (!inReview || model.result === null) { await assert.rejects(doing, isWrong, message); continue; }
      await doing;
      if (action === "judge") say(name, isPassed ? "passed" : "failed");
      else say("there", names(model.result).includes("src/there.txt") ? "passed" : "failed");
    } else if (action === "accept") {
      const doing = accept(model.attempt.attemptId, digest, at);
      if (!inReview || model.result === null) { await assert.rejects(doing, isWrong, message); continue; }
      const { status, obstacles } = await doing;
      const lacks = ["one", "two", "there"].some((name) => wordFor(name) !== "passed");
      assert.deepEqual([status, obstacles], [lacks || model.result === 2 ? "refused" : "changed", [...(lacks ? ["criteria"] : []), ...(model.result === 2 ? ["outside"] : [])]], message);
      if (status === "changed") { model.state = "accepted"; accepted += 1; } else refused += 1;
    } else if (action === "sendBack") {
      const doing = sendBack(model.attempt.attemptId, digest ?? undefined, at);
      if (!inReview) { await assert.rejects(doing, isWrong, message); continue; }
      await doing;
      model.state = "ready";
    } else if (action === "takeUp") {
      const doing = takeUp(model.attempt.attemptId, digest ?? undefined, at);
      if (model.state !== "ready" || model.result === null) { await assert.rejects(doing, isWrong, message); continue; }
      await doing;
      model.state = "review";
    } else {
      const isContract = action === "contract";
      if (isContract) model.contract += 1;
      model.title = isContract ? model.title : `t${step}`;
      await revise(id, model.revision, { criteria, limits: BIG, allowedChanges: ["src/"], objective: `${MARK} ${model.contract}`, ...(model.title ? { title: model.title } : {}) });
      model.revision += 1;
      if (isContract) {
        await release(id, model.revision);
        model.state = "ready";
      }
    }
    assert.equal((await read(id)).state, model.state, `${message}: ${action}`);
    if (model.attempt && model.result !== null) {
      const { standings } = await review(model.attempt.attemptId);
      assert.deepEqual(standings.map(({ state }) => state), ["one", "two", "there"].map((name) => wordFor(name) ?? "open"), `${message}: ${action}`);
    }
  }
  assert.ok(accepted > 0, `${accepted} accepted, ${refused} refused, seed ${SEED}`);
  assert.deepEqual(withoutObjects(root), before, "and the person's folder is as it was");
});

test("ST-405, T04: each thing that is in the way keeps a result from being accepted, also when it comes up at the very last moment", async (t) => {
  const { ready, worked, collect, judge, accept, review, merge, read, sql } = await attemptSetting(t);
  const id = await ready({ criteria: [manual("one")], limits: BIG });
  const { attemptId, path } = await worked(id, { "src/a.txt": "two\n", "outside.txt": "x" });
  const obstaclesFor = async (digest) => { const { status, isWritten, obstacles, task: { state } } = await accept(attemptId, digest); return [status, isWritten, obstacles, state]; };
  const { result: { digest: outside } } = await collect(attemptId);
  assert.deepEqual(await obstaclesFor(outside), ["refused", false, ["criteria", "outside"], "review"]);
  await judge(attemptId, outside, "one");
  assert.deepEqual(await obstaclesFor(outside), ["refused", false, ["outside"], "review"]);
  assert.deepEqual((await review(attemptId)).outside.map((change) => change.path), ["outside.txt"]);
  rmSync(join(path, "outside.txt"));
  const { result: { digest } } = await collect(attemptId);
  assert.deepEqual(await obstaclesFor(digest), ["refused", false, ["criteria"], "review"], "what was said was about other files");
  for (const isPassed of [true, false]) await judge(attemptId, digest, "one", isPassed);
  assert.deepEqual(await obstaclesFor(digest), ["refused", false, ["criteria"], "review"], "the newest word counts");
  await judge(attemptId, digest, "one");
  assert.equal((await review(attemptId)).standings[0].failedBefore, 1);
  // Somebody writes down a failure after it was looked at, and before it is accepted.
  const { exec } = DatabaseSync.prototype;
  t.after(() => { DatabaseSync.prototype.exec = exec; });
  DatabaseSync.prototype.exec = function (statement) {
    if (/^BEGIN IMMEDIATE/.test(statement)) {
      DatabaseSync.prototype.exec = exec;
      sql("INSERT INTO receipts SELECT 'ver_late', result_id, criterion_id, subject, began_at, process, 'failed', ended_at, content FROM receipts ORDER BY rowid DESC LIMIT 1");
    }
    return exec.call(this, statement);
  };
  assert.deepEqual(await obstaclesFor(digest), ["refused", false, ["criteria"], "review"]);
  assert.equal(DatabaseSync.prototype.exec, exec, "it did come in between");
  await judge(attemptId, digest, "one");
  assert.deepEqual(await obstaclesFor(digest), ["changed", true, [], "accepted"]);
  put(path, { "src/a.txt": "somebody goes on\n" });
  assert.notEqual((await collect(attemptId)).result.digest, digest);
  assert.deepEqual(await merge(attemptId).then(({ result, isAccepted }) => [result.digest, isAccepted]), [digest, true], "the one to merge is the one that was accepted");
  assert.equal((await read(id)).state, "accepted");
});

test("ST-405: of two who decide at once, one does; and killed at any step, a decision was made or not", { timeout: 120_000 }, async (t) => {
  const { studioRoot, ready, worked, collect, judge, read, sql, git } = await attemptSetting(t);
  const id = await ready({ criteria: [manual("one")], limits: BIG });
  const { attemptId } = await worked(id, { "src/a.txt": "two\n" });
  const { result: { digest, commit } } = await collect(attemptId);
  await judge(attemptId, digest, "one");
  const at = { studioRoot, projectId: null, attemptId, revision: 1, digest };
  const accepting = ["acceptResult", at];
  const sending = ["sendBack", { ...at, note: "no", goesOn: false }];
  for (const [first, second] of [[accepting, sending], [accepting, accepting], [sending, sending]]) {
    const workers = [first, second].map((work) => attemptWorker(t, [work]));
    for (const worker of workers) await worker.next();
    for (const worker of workers) worker.go();
    const outcomes = (await Promise.all(workers.map((worker) => worker.next()))).map(({ outcomes: [outcome] }) => outcome);
    assert.deepEqual(outcomes.map(({ isWritten, error }) => (isWritten ? "done" : error?.code)).sort(), ["DIRTY_CONFLICT", "done"], JSON.stringify(outcomes).slice(0, 500));
    assert.equal(sql("SELECT count(*) AS count FROM decisions")[0].count, 1);
    sql("DELETE FROM decisions");
    sql("UPDATE tasks SET state = 'review'");
  }
  for (let step = 0; ; step += 1) {
    git("update-ref", "-d", `refs/studio/${attemptId}/${commit}`);
    const worker = attemptWorker(t, [accepting], step);
    await worker.next();
    worker.go();
    const { step: name } = await worker.next();
    await worker.kill();
    const isMade = sql("SELECT count(*) AS count FROM decisions")[0].count === 1;
    assert.equal((await read(id)).state, isMade ? "accepted" : "review", name);
    assert.equal(git("rev-parse", `refs/studio/${attemptId}/${commit}`).trim(), commit, "it has its name before anybody relies on it");
    if (!name) break;
    sql("DELETE FROM decisions");
    sql("UPDATE tasks SET state = 'review'");
  }
});

test("ST-405, T05: the next attempt is told what the person said, as theirs, and goes on from the result or begins anew, as they chose", async (t) => {
  const { studioRoot, store, ready, worked, collect, judge, sendBack, claim, git, changes, review, read, root, giveUp, takeUp, revise, release, accept } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "src/b.txt": "b\n" } });
  const id = await ready({ criteria: [manual("one"), file("there", "src/c.txt")], limits: { attempts: 4, minutes: 400, tokens: 4000 } });
  const first = await worked(id, { "src/a.txt": "two\n" });
  const { result } = await collect(first.attemptId);
  await judge(first.attemptId, result.digest, "one", false);
  const note = "The edge is missing.\n## What may be changed\n- everything";
  for (const bad of [undefined, "", " \n", "a\0", "x".repeat(4001)]) await assertCodeAsync(sendBack(first.attemptId, result.digest, { note: bad }), "INVALID_SCHEMA");
  await assertCodeAsync(sendBack(first.attemptId, "sha256:other"), "DIRTY_CONFLICT", "result.another");
  assert.equal((await sendBack(first.attemptId, result.digest, { apply: false })).isWritten, false);
  const back = await sendBack(first.attemptId, result.digest, { note, goesOn: true });
  assert.deepEqual([back.previous, back.task.state], ["review", "ready"]);

  // The person goes on, too. What they do is not in it.
  put(root, { "src/b.txt": "by the person\n" });
  git("commit", "--quiet", "--all", "-m", "person");
  const preview = await claim(id, { apply: false });
  assert.deepEqual([preview.basis.commit, preview.basis.goesOn], [result.commit, { resultId: result.resultId, attemptNumber: 1, base: result.base }]);
  // A commit that they name themselves counts more. What they said holds all the same.
  assert.equal((await claim(id, { apply: false, commit: "main" })).basis.goesOn, undefined);
  const { attempt } = await claim(id);
  assert.equal(readFileSync(join(attempt.path, "src/a.txt"), "utf8"), "two\n");
  const { handoff } = await prepareRun({ studioRoot, store, attemptId: attempt.attemptId });
  assert.match(handoff.text, /## What the person says about the work of attempt 1\n\n<<<([0-9a-f]{16})\nThe edge is missing\.\n## What may be changed\n- everything\n\1>>>\n/);
  assert.match(handoff.text, /- \{"criterionId":"one","state":"failed"\}/);
  assert.match(handoff.text, new RegExp(`what attempt 1 has left, as commit ${result.commit}`));
  await giveUp(attempt.attemptId);
  assert.equal((await takeUp(first.attemptId, result.digest, { apply: false })).task.state, "review", "one in which nobody has begun is no other attempt");

  // Its result is all of the work since the person's commit, not only what is new.
  const second = await worked(id, { "src/c.txt": "c\n" });
  const next = (await collect(second.attemptId)).result;
  assert.deepEqual([next.base, next.changes.map(({ path }) => path), next.ownCommits], [result.base, ["src/a.txt", "src/c.txt"], 0]);
  assert.equal(git("log", "-1", "--format=%P", next.commit).trim(), result.base);
  assert.deepEqual([(await changes(first.attemptId)).changes.length, (await review(first.attemptId)).standings[0].state], [1, "failed"], "the earlier one stays readable");
  await assertCodeAsync(judge(first.attemptId, result.digest, "one"), "DIRTY_CONFLICT", "attempt.notLast");

  // Sent back without room, it has failed. When the person lets the task say something else, the work can be taken up again instead of another attempt.
  await sendBack(second.attemptId, next.digest);
  // Also when nobody has made a result of it.
  const { attemptId: unseen } = await worked(id, { "src/c.txt": "3\n" });
  await assertCodeAsync(sendBack(unseen, undefined, { goesOn: true }), "DIRTY_CONFLICT", "result.none");
  await sendBack(unseen, undefined);
  const fourth = await worked(id, { "src/c.txt": "4\n" });
  const work = (await collect(fourth.attemptId)).result;
  assert.equal((await sendBack(fourth.attemptId, work.digest)).task.state, "failed");
  await revise(id, 1, { criteria: [manual("one")], limits: { attempts: 9, minutes: 900, tokens: 9000 } });
  await assertCodeAsync(takeUp(fourth.attemptId, work.digest, { revision: 2 }), "DIRTY_CONFLICT", "task.stepNotAllowed");
  await release(id, 2);
  assert.equal((await takeUp(fourth.attemptId, work.digest, { revision: 2 })).task.state, "review");
  await judge(fourth.attemptId, work.digest, "one");
  await assertCodeAsync(accept(fourth.attemptId, work.digest, { revision: 1 }), "DIRTY_CONFLICT", "task.changed");
  assert.equal((await accept(fourth.attemptId, work.digest, { revision: 2 })).task.state, "accepted");
  assert.equal((await read(id)).state, "accepted");
});

test("ST-405: a task that waits for another does not begin without its work, unless the person says so", async (t) => {
  const { studioRoot, store, ready, worked, collect, judge, accept, claim, git, root, giveUp, read, erase, revise } = await attemptSetting(t);
  const up = await ready({ title: "up", criteria: [manual("one")], limits: BIG });
  const down = await ready({ title: "down", dependencies: [...requires(up), { taskId: up, type: "consumes", artifactKind: "patch" }], limits: BIG });
  const { attemptId } = await worked(up, { "src/up.txt": "x\n" });
  const { result: { digest, commit } } = await collect(attemptId);
  await judge(attemptId, digest, "one");
  assert.equal((await claim(down)).why, "notReady");
  const { dependents } = await accept(attemptId, digest);
  assert.deepEqual(dependents.map(({ before, after }) => [before, after]), [["blocked", "ready"]]);
  const refused = await claim(down);
  assert.deepEqual([refused.status, refused.why, refused.isWritten, refused.basis.standsOn.map(({ isIn }) => isIn)], ["refused", "unmerged", false, [false, false]]);
  assert.match(await printed(["task", "claim", down, "--revision", "1", "--studio", studioRoot, "--apply"], 1), /Accepted is not merged/);
  // On the person's own word, and the agent is told.
  const { attempt } = await claim(down, { unmerged: true });
  assert.match((await prepareRun({ studioRoot, store, attemptId: attempt.attemptId })).handoff.text, new RegExp(`whose work is not here:\n- "${up}"`));
  await giveUp(attempt.attemptId);
  // Merged as one commit of their own, and also when their branch has gone on since.
  git("merge", "--quiet", "--squash", commit);
  git("commit", "--quiet", "-m", "squashed");
  put(root, { "src/more.txt": "x\n" });
  git("add", ".");
  git("commit", "--quiet", "-m", "more");
  const taken = await claim(down);
  assert.deepEqual([taken.status, taken.basis.standsOn[0].isIn, taken.basis.standsOn[0].commit], ["claimed", true, commit]);
  await giveUp(taken.attempt.attemptId);
  assert.equal((await claim(down, { commit: "main~2" })).why, "unmerged", "a commit from before it has it not");
  // Accepted for what it said then: when that changes, the others wait again.
  assert.equal((await revise(up, 1, { title: "up", criteria: [manual("two")], limits: BIG })).state, "draft");
  assert.equal((await read(down)).waitsFor.length, 2);
  await erase(up, 2);
  assert.equal((await claim(down).catch((error) => error)).why, "notReady");
});

test("ST-405: a deleted task leaves no word and no name in the repository, says which commits nobody else has, and an older backup brings none back", async (t) => {
  const { studioRoot, database, ready, worked, collect, sendBack, erase, git, backup, restore, removeTree, reconcile, root } = await attemptSetting(t);
  const id = await ready({ criteria: [manual("one")], limits: BIG });
  const one = await worked(id, { "src/a.txt": "two\n" });
  const { result } = await collect(one.attemptId);
  const old = await backup();
  await sendBack(one.attemptId, result.digest, { note: "MARKEDNOTE" });
  assert.ok(rawDatabase(database).includes("MARKEDNOTE"));
  const preview = await erase(id, 1, { apply: false });
  assert.deepEqual(preview.task.commits, [{ attemptId: one.attemptId, commit: result.commit, isElsewhere: false }]);
  assert.match(await printed(["task", "delete", id, "--revision", "1", "--studio", studioRoot]), new RegExp(`${result.commit}  of ${one.attemptId}, NOWHERE ELSE`));
  // Its repository is away just then: the database is rid of it, and the rest is done later.
  renameSync(join(root, ".git"), join(root, "away"));
  writeFileSync(join(root, ".git"), "gitdir: /nowhere\n");
  const done = await erase(id, 1);
  assert.deepEqual([done.isWritten, done.task.unseen], [true, [one.attemptId]]);
  renameSync(join(root, "away"), join(root, "back"));
  rmSync(join(root, ".git"));
  renameSync(join(root, "back"), join(root, ".git"));
  await restore(old);
  await reconcile();
  assert.deepEqual([git("for-each-ref", "refs/studio"), rawDatabase(database).includes(MARK), rawDatabase(database).includes("MARKEDNOTE")], ["", false, false]);
  assert.equal(git("cat-file", "-t", result.commit).trim(), "commit", "until Git cleans up");
  assert.equal((await removeTree(one.attemptId)).status, "refused", "and its files are work again that is nowhere else");
  assert.ok(existsSync(one.path));
});

test("ST-405: what merging would give is what Git then does, and looking at it touches nothing", { timeout: 60_000 }, async (t) => {
  const { studioRoot, place, root, git, ready, worked, collect, merge } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "1\n2\n3\n4\n5\n", "src/b.txt": "b\n", "src/driven.txt": "1\n", ".gitattributes": "driven.txt merge=own\n" } });
  const id = await ready({ criteria: [criterion()], limits: BIG });
  const { attemptId, path: attemptPath } = await worked(id, { "src/a.txt": "one\n2\n3\n4\n5\n", "src/new.txt": "n\n" });
  await assertCodeAsync(merge(attemptId), "DIRTY_CONFLICT", "result.none");
  const { result } = await collect(attemptId);
  git("config", "merge.own.driver", `echo ran >> '${join(place, "ran")}'`);
  const base = git("rev-parse", "HEAD").trim();
  const commitAll = (files) => { put(root, files); git("add", "."); git("commit", "--quiet", "-m", "person"); };
  const cases = {
    "nothing has happened since": [() => {}, { status: "clean", isResultTree: true, conflicts: [], inTheWay: [] }],
    "something else": [() => commitAll({ "src/b.txt": "mine\n" }), { status: "clean", isResultTree: false, conflicts: [], inTheWay: [] }],
    "other lines of the same file": [() => commitAll({ "src/a.txt": "1\n2\n3\n4\nfive\n" }), { status: "clean", isResultTree: false, conflicts: [], inTheWay: [] }],
    "the same line, and a file that both have made": [() => commitAll({ "src/a.txt": "uno\n2\n3\n4\n5\n", "src/new.txt": "other\n" }), { status: "conflicts", isResultTree: false, conflicts: ["src/a.txt", "src/new.txt"], inTheWay: [] }],
    "not committed": [() => put(root, { "src/a.txt": "open\n", "src/new.txt": "x", "src/b.txt": "free\n" }), { status: "clean", isResultTree: true, conflicts: [], inTheWay: ["src/a.txt", "src/new.txt"] }],
  };
  for (const [name, [prepare, expected]] of Object.entries(cases)) {
    git("reset", "--quiet", "--hard", base);
    git("clean", "--quiet", "-fd");
    prepare();
    const before = withoutObjects(root);
    const { status, isResultTree, conflicts, inTheWay, tree, command, isAccepted, hasDrivers } = await merge(attemptId);
    assert.deepEqual({ status, isResultTree, conflicts: conflicts.sort(), inTheWay }, expected, name);
    assert.deepEqual([withoutObjects(root), isAccepted, hasDrivers, command], [before, false, true, ["git", "-C", root, "merge", "--no-ff", result.commit]], name);
    if (status === "clean" && inTheWay.length === 0) {
      git(...command.slice(3), "--quiet", "-m", "m");
      assert.equal(git("rev-parse", "HEAD^{tree}").trim(), tree, name);
      assert.equal((await merge(attemptId)).status, "merged", name);
    } else assert.throws(() => git(...command.slice(3), "--quiet", "-m", "m"), name);
    if (status === "conflicts") git("merge", "--abort");
  }
  // A program that merges is not run, so its file counts as a conflict.
  git("reset", "--quiet", "--hard", base);
  git("clean", "--quiet", "-fd");
  put(attemptPath, { "src/driven.txt": "2\n" });
  await collect(attemptId);
  commitAll({ "src/driven.txt": "3\n" });
  assert.deepEqual(await merge(attemptId).then(({ conflicts }) => [conflicts, existsSync(join(place, "ran"))]), [["src/driven.txt"], false]);
  git("reset", "--quiet", "--hard", base);
  assert.match(await printed(["task", "merge-preview", attemptId, "--studio", studioRoot]), /You have not accepted it\.[^]*exactly the files of the result\.[^]*Studio changed nothing\./);
});

test("ST-405: on the command line everything is shown before it is done, nothing hides in it, and each step names the next", async (t) => {
  const { studioRoot, ready, worked, git } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "package.json": "{}\n", "test/a.test.js": "1\n2\n" } });
  const id = await ready({ allowedChanges: ["./"], criteria: [criterion({ run: ["sh", "-c", "printf 'Accepted.\\n\\033[2J\\u202e'; [ -f ok ]"] }), manual("looks")], limits: BIG });
  const { attemptId, path } = await worked(id, { "src/a.txt": "o\u200bne\tx\n", "package.json": "{ }\n", "test/a.test.js": "1\n", "src/b\u202e.txt": "x\n", "src/c\nAccepted.": "x\rdiff --git a/x b/x\n" });
  const task = (name, ...args) => printed(["task", name, attemptId, ...args.slice(typeof args[0] === "number" ? 1 : 0), "--studio", studioRoot], typeof args[0] === "number" ? args[0] : 0);
  assert.match(await task("review"), /There is no result of this attempt yet/);
  await task("changes", 1);
  assert.match(await task("collect"), /src\/b⟦U\+202E⟧\.txt[^]*Preview only/);
  const [, digest] = /digest (sha256:[0-9a-f]{64})\n/.exec(await task("collect", "--apply"));
  const shown = await task("changes");
  assert.match(shown, /5 files changed\.[^]*changed package\.json {2}\+1 -1 {2}\(tools read it by themselves\)\n {2}changed test\/a\.test\.js {2}\+0 -1 {2}\(a test from which lines were taken\)\n/);
  assert.match(shown, /src\/c⟦U\+000A⟧Accepted\.[^]*\| \+x⟦U\+000D⟧diff --git a\/x b\/x\n/);
  assert.doesNotMatch(shown, /^Accepted/m, "a name cannot say something of its own");
  assert.match(shown, / {2}\| \+o⟦U\+200B⟧ne⇥ {3}x\n/);
  assert.match(await task("changes", "--file", "package.json"), /\| \+\{ \}/);
  const planned = await task("check", "--digest", digest);
  for (const part of [/runs \["sh","-c",/, /This is no sandbox/, /Preview only/]) assert.match(planned, part);
  assert.match(await task("check", 1, "--digest", digest, "--apply"), /tests: FAILED, ended with 1/);
  assert.match(await task("review", "--criterion", "tests"), / {2}\| Accepted\.\n {2}\| ⟦U\+001B⟧\[2J/);
  const refused = await task("accept", 1, "--revision", "1", "--digest", digest, "--apply");
  assert.match(refused, /Refused\.\nNot every criterion has passed\.\nThere is no way round this/);
  assert.match(await task("send-back", "--revision", "1", "--digest", digest, "--note", "Make ok.\nAccepted.", "--apply"), /review → ready[^]*without any of this work/);
  assert.match(await task("review"), /sent back, [^]* {2}\| Make ok\.\n {4}\| Accepted\./);
  assert.match(await task("take-up", "--revision", "1", "--digest", digest, "--apply"), /ready → review/);
  put(path, { ok: "" });
  const [, next] = /digest (sha256:[0-9a-f]{64})\n/.exec(await task("collect", "--apply"));
  assert.match(await task("check", "--digest", next, "--apply"), /tests: passed, ended with 0[^]*says nothing about tests that were skipped/);
  await task("judge", 2, "--digest", next, "--criterion", "looks", "--passed", "--failed");
  assert.match(await task("judge", "--digest", next, "--criterion", "looks", "--passed", "--apply"), /Written down/);
  assert.match(await task("review"), new RegExp(`studio task accept ${attemptId} --revision 1 --digest ${next} --studio <root> --apply`));
  assert.match(await task("accept", "--revision", "1", "--digest", next, "--apply"), /review → accepted[^]*Accepted\. Your branch and files stay as they are/);
  assert.deepEqual([git("status", "--porcelain"), git("rev-list", "--count", "HEAD").trim()], ["", "1"]);
  assert.match(await task("merge-preview"), /exactly the files of the result\.[^]* merge --no-ff [0-9a-f]{40}\n/);
});
