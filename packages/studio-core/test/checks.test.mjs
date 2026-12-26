// ST-405, T04: only a check that Studio itself ran, on exactly this result, and that ended with 0, is a pass; and it counts for nothing else.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import * as execution from "../src/execution/index.ts";
import { gitIn } from "./support/applied-projects.mjs";
import { attemptSetting, attemptWorker, put } from "./support/attempts.mjs";
import { printed } from "./support/cli.mjs";
import { exportSetting } from "./support/exports.mjs";
import { criterion, task } from "./support/tasks.mjs";

const BIG = { attempts: 90, minutes: 9000, tokens: 9_000_000 };
const SECRET = "SECRETBYTES";
const sh = (criterionId, text, more = {}) => criterion({ criterionId, run: ["sh", "-c", text], ...more });
const file = (criterionId, path) => ({ criterionId, kind: "file", description: "d", path });
const looks = { criterionId: "looks", kind: "manual", description: "d" };
const isAlive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
const statesOf = (standings) => Object.fromEntries(standings.map(({ criterion: { criterionId }, state }) => [criterionId, state]));

test("ST-405, T04: a check passes only with 0, by itself and in time; whatever else happens is written down as it was", { timeout: 120_000 }, async (t) => {
  const { studioRoot, place, sql, ready, worked, collect, check, review, git } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", ".gitignore": "cache/\n", "folder/x.txt": "x\n" } });
  mkdirSync(join(place, "outside"));
  process.env.ANY_KEY = SECRET;
  t.after(() => { delete process.env.ANY_KEY; });
  const criteria = [
    sh("fine", "cat src/a.txt; env; pwd"), sh("three", "echo no >&2; exit 3"), sh("killed", "kill -9 $$"), sh("late", "trap 'exit 0' TERM; sleep 60 & wait", { timeoutSeconds: 1 }), criterion({ criterionId: "nothing", run: ["no-such-program"] }),
    sh("nowhere", "exit 0", { directory: "none" }), sh("outside", "exit 0", { directory: "src/link" }), sh("leaves", "sleep 1000 & echo $!; exit 0"), sh("place", "test -f x.txt", { directory: "folder" }),
    file("there", "src/a.txt"), file("gone", "folder/none.txt"), file("a-link", "src/link"), file("a-folder", "src"), file("ignored", "cache/x"), looks,
  ];
  const id = await ready({ allowedChanges: ["./"], criteria, limits: BIG });
  const { attemptId, path } = await worked(id, (at) => { put(at, { "src/a.txt": "two\n", "cache/x": "1" }); symlinkSync("../folder", join(at, "src/link")); });
  // Its link leads out only after the result was made, so the result does not have that.
  const { result: { digest } } = await collect(attemptId);
  const planned = await check(attemptId, digest, { apply: false });
  assert.deepEqual([planned.status, planned.chosen.length, planned.beside.ignored.names], ["planned", criteria.length - 1, ["cache/"]]);
  assert.deepEqual([sql("SELECT count(*) AS count FROM receipts")[0].count, git("for-each-ref", "refs/heads/studio").includes(attemptId)], [0, true]);

  const { status, standings } = await check(attemptId, digest);
  assert.equal(status, "done");
  assert.deepEqual(statesOf(standings), {
    fine: "passed", three: "failed", killed: "couldNotRun", late: "couldNotRun", nothing: "couldNotRun", nowhere: "couldNotRun", outside: "passed", leaves: "passed", place: "passed",
    there: "passed", gone: "failed", "a-link": "failed", "a-folder": "failed", ignored: "failed", looks: "open",
  });
  const outcomeOf = (name) => standings.find(({ criterion: { criterionId } }) => criterionId === name).receipt.outcome;
  assert.deepEqual(["fine", "three", "killed", "late", "nothing", "nowhere"].map((name) => { const { endedBy, exitCode, signal } = outcomeOf(name); return [endedBy, exitCode, signal]; }), [["itself", 0, null], ["itself", 3, null], ["itself", null, "SIGKILL"], ["time", 0, null], ["notStarted", null, null], ["noFolder", null, null]]);
  assert.match(outcomeOf("fine").output, new RegExp(`^two\\n[\\s\\S]*STUDIO_ATTEMPT=${attemptId}[\\s\\S]*${path.slice(-20)}\\n$`));
  assert.ok(!JSON.stringify(standings).includes(SECRET));
  assert.deepEqual([outcomeOf("leaves").left, isAlive(Number(outcomeOf("leaves").output))], [1, false]);
  const { subject } = standings[0].receipt;
  assert.match(subject.command.program.path, /\/(ba|da|z)?sh$/);
  assert.deepEqual([subject.taskRevision, subject.command.beside.ignored, subject.lockDigest], [1, { count: 1, names: ["cache/"] }, null]);

  // Written once, and never again. A check that is run again adds one, and the newest counts, with a word about the others.
  for (const statement of ["UPDATE receipts SET state = 'passed'", "UPDATE receipts SET content = '{}'", "UPDATE receipts SET subject = '{}'"]) assert.throws(() => sql(statement), /never changes/);
  put(path, { "cache/flag": "1" });
  const again = await check(attemptId, digest, { criteria: ["three"] });
  assert.deepEqual([again.chosen, again.standings[1].failedBefore, statesOf(again.standings).three], [["three"], 1, "failed"]);
  assert.match(await printed(["task", "review", attemptId, "--criterion", "three", "--studio", studioRoot]), /it FAILED once before[^]*\| no\n/);
  assert.equal((await review(attemptId)).obstacles[0], "criteria");
  assert.ok(existsSync(path));
});

test("ST-405, T04: what is not the result any more is not checked, and a check that changes the files says so and is the last one", { timeout: 120_000 }, async (t) => {
  const { place, ready, worked, collect, check, judge } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", ".gitignore": "cache/\n" } });
  const count = join(place, "count");
  const id = await ready({ limits: BIG, criteria: [sh("first", `echo 1 >> '${count}'; grep -q two src/a.txt`), sh("writes", `echo 2 >> '${count}'; echo x > cache/y; echo more >> src/a.txt; chmod +x src/b.sh; echo n > src/new.txt`), sh("last", `echo 3 >> '${count}'`), looks] });
  const { attemptId, path } = await worked(id, { "src/a.txt": "two\n", "src/b.sh": "x\n", "cache/x": "x" });
  await assert.rejects(check(attemptId, "x"), (error) => error.details.issues[0].rule === "result.none");
  const { result: { digest } } = await collect(attemptId);
  // Not only what Git's index would see: also a mode, and a file more.
  const changes = [[() => put(path, { "src/a.txt": "two!\n" }), "src/a.txt", () => put(path, { "src/a.txt": "two\n" })], [() => chmodSync(join(path, "src/b.sh"), 0o755), "src/b.sh", () => chmodSync(join(path, "src/b.sh"), 0o644)], [() => put(path, { "src/more.txt": "" }), "src/more.txt", () => rmSync(join(path, "src/more.txt"))]];
  for (const [change, name, undo] of changes) {
    change();
    for (const apply of [false, true]) assert.deepEqual(await check(attemptId, digest, { apply }).then(({ status, why, different }) => [status, why, different.names]), ["refused", "otherTree", [name]]);
    undo();
  }
  assert.equal(existsSync(count), false, "nothing was run");
  await assert.rejects(check(attemptId, "sha256:other"), { code: "DIRTY_CONFLICT" });
  for (const criteria of [["none"], ["looks"]]) await assert.rejects(check(attemptId, digest, { criteria }), { code: "INVALID_SCHEMA" });
  await assert.rejects(judge(attemptId, digest, "first"), { code: "INVALID_SCHEMA" });

  const { status, standings, different } = await check(attemptId, digest);
  assert.deepEqual([status, statesOf(standings), different.names], ["stopped", { first: "passed", writes: "couldNotRun", last: "open", looks: "open" }, ["src/a.txt", "src/b.sh", "src/new.txt"]]);
  assert.deepEqual(standings[1].receipt.outcome.changed.names, ["src/a.txt", "src/b.sh", "src/new.txt"]);
  assert.equal(readFileSync(count, "utf8"), "1\n2\n");
  // A new result of what is there now has none of these receipts.
  const next = (await collect(attemptId)).result;
  assert.deepEqual(statesOf((await check(attemptId, next.digest, { apply: false })).standings), { first: "open", writes: "open", last: "open", looks: "open" });
  await assert.rejects(judge(attemptId, digest, "looks"), { code: "DIRTY_CONFLICT" }, "nor can one that was replaced be judged");
});

test("ST-405, T04: a check that puts the files right first is no pass for the result, and one that only adds files is", async (t) => {
  const { ready, worked, collect, check } = await attemptSetting(t);
  const id = await ready({ limits: BIG, criteria: [sh("fixes", "echo right > src/a.txt; grep -q right src/a.txt"), sh("removes", "rm src/a.txt"), sh("fails", "echo x > src/a.txt; exit 1"), sh("adds", "echo shot > src/new.txt")] });
  const { attemptId, path } = await worked(id, { "src/a.txt": "wrong\n" });
  const { result: { digest } } = await collect(attemptId);
  for (const [name, state, isAltered] of [["fixes", "couldNotRun", true], ["removes", "couldNotRun", true], ["fails", "failed", true], ["adds", "passed", false]]) {
    const { standings } = await check(attemptId, digest, { criteria: [name] });
    assert.deepEqual([statesOf(standings)[name], standings.find(({ criterion: { criterionId } }) => criterionId === name).receipt.outcome.isAltered], [state, isAltered], name);
    put(path, { "src/a.txt": "wrong\n" });
  }
});

test("ST-405, T04, W01: a check that nobody saw end could not be run; what it left running keeps the place, and two at once are one", { timeout: 120_000 }, async (t) => {
  const { studioRoot, place, ready, worked, claim, collect, check, review, stop, giveUp, removeTree, attempt: read, sql } = await attemptSetting(t);
  const pid = join(place, "pid");
  const go = join(place, "go");
  const id = await ready({ limits: BIG, criteria: [criterion({ criterionId: "slow", run: [process.execPath, "-e", `const fs = require("node:fs"); if (!fs.existsSync(${JSON.stringify(go)})) { fs.appendFileSync(${JSON.stringify(pid)}, process.pid + "\\n"); setInterval(() => {}, 1000); }`] })] });
  const { attemptId } = await worked(id, { "src/a.txt": "two\n" });
  const { result: { digest } } = await collect(attemptId);
  // Kept here: when the test is over the file is gone first.
  let known = [];
  const pids = () => (known = existsSync(pid) ? readFileSync(pid, "utf8").trim().split("\n").map(Number) : known);
  t.after(() => { for (const one of known) if (isAlive(one)) process.kill(one, "SIGKILL"); });
  const until = async (isSo) => { for (let tries = 0; !await isSo(); tries += 1) { assert.ok(tries < 2000, "it takes too long"); await delay(30); } };
  const worker = attemptWorker(t, [["checkResult", { studioRoot, projectId: null, attemptId, digest }]]);
  await worker.next();
  worker.go();
  await until(() => pids().length === 1);
  assert.deepEqual(await read(attemptId).then(({ standing, isChecking }) => [standing, isChecking]), ["running", true]);
  assert.equal((await review(attemptId)).standings[0].state, "running");
  assert.equal((await check(attemptId, digest)).why, "notOver");
  assert.equal((await collect(attemptId)).why, "notOver");
  assert.equal((await removeTree(attemptId, { discard: true })).status, "refused");
  // Another task goes on meanwhile.
  const { status: claimed, attempt: other } = await claim(await ready({ title: "other" }));
  assert.equal(claimed, "claimed");
  await giveUp(other.attemptId);
  // The command alone goes on.
  await until(() => sql("SELECT 1 FROM receipts WHERE process IS NOT NULL").length > 0);
  await worker.kill();
  assert.deepEqual([(await read(attemptId)).standing, isAlive(pids()[0])], ["running", true], "it is known by its own number");
  const { status } = await stop(attemptId, { waitMs: 100, graceMs: 2000 });
  assert.equal(isAlive(pids()[0]), false);
  assert.equal(status, "unconfirmed", "whoever ran it had no last word");
  assert.equal((await read(attemptId)).standing, "quarantined");
  const [{ state }] = (await review(attemptId)).standings;
  assert.equal(state, "running", "as far as was written down");
  const givenUp = await giveUp(attemptId, { processesGone: true });
  assert.deepEqual([givenUp.status, givenUp.taskState], ["changed", null]);
  assert.deepEqual(await review(attemptId).then(({ standings: [one] }) => [one.state, one.receipt.outcome]), ["couldNotRun", { endedBy: "crash" }]);
  // Stopped in an orderly way, it ends at once.
  const ending = new AbortController();
  const running = check(attemptId, digest, { signal: ending.signal });
  await until(() => pids().length === 2);
  const second = await check(attemptId, digest);
  ending.abort();
  assert.deepEqual([second.why, (await running).status], ["notOver", "done"]);
  assert.deepEqual(await review(attemptId).then(({ standings: [one] }) => [one.state, one.receipt.outcome.endedBy, one.failedBefore]), ["couldNotRun", "stopped", 0]);
  assert.deepEqual([isAlive(pids()[1]), (await read(attemptId)).standing], [false, "closed"]);
  put(place, { go: "" });
  assert.equal((await check(attemptId, digest)).standings[0].state, "passed");
  assert.equal((await check(attemptId, digest)).status, "nothing", "what has passed is not run again unless it is named");
});

test("ST-405, T04: what Studio put there is said and is not in the result, and another lock than the one whose resources are there cannot be checked", async (t) => {
  const { place, studioRoot, store, projects, add, lock, run, rootOf } = await exportSetting(t, ["a"]);
  const pack = await add("shared", { slug: "pack", kind: "asset", files: { "a.png": "a1", "b.png": "b1" }, entrypoints: { main: "a.png" } });
  const root = rootOf("a");
  await lock("a", [[pack, { mode: "managed-asset", path: "assets" }]]);
  const { plan } = await run(["resolve", projects.a, "--preview", "--mode", "frozen", "--json"]);
  await run(["apply", projects.a, "--digest", plan.digest, "--mode", "frozen", "--json"]);
  mkdirSync(join(place, "home"), { recursive: true });
  const git = gitIn(root, join(place, "home"));
  git("init", "--quiet", "--initial-branch", "main");
  git("add", "project.yaml", "project.lock.yaml");
  git("commit", "--quiet", "-m", "x");
  const at = { studioRoot, store, projectId: projects.a, by: "human", apply: true };
  const { taskId } = await execution.createTask({ ...at, task: task({ allowedChanges: ["./"], criteria: [sh("asset", "test \"$(cat assets/a.png)\" = a1")] }) });
  await execution.releaseTask({ ...at, taskId, revision: 1 });
  const { attempt } = await execution.claimTask({ ...at, taskId, revision: 1 });
  const { attemptId, fence, path } = attempt;
  await execution.startAttempt({ studioRoot, attemptId, fence });
  put(path, { "src/a.txt": "x\n" });
  await execution.endAttempt({ studioRoot, attemptId, fence, outcome: "finished", used: { minutes: 1, tokens: 1 } });
  const db = new DatabaseSync(join(studioRoot, ".studio/db/execution.sqlite"));
  db.exec("DELETE FROM leases");
  db.close();
  const collect = async () => (await execution.collectResult({ ...at, attemptId })).result;
  const first = await collect();
  assert.deepEqual([first.changes.map((change) => change.path), first.leftOut.studio, first.isLockApplied, /^sha256:/.test(first.lockDigest)], [["src/a.txt"], ["assets/a.png", "assets/b.png"], true, true]);
  const { standings: [{ state, receipt }] } = await execution.checkResult({ ...at, attemptId, digest: first.digest });
  assert.deepEqual([state, receipt.subject.lockDigest], ["passed", first.lockDigest]);
  put(path, { "assets/a.png": "mine" });
  assert.deepEqual((await collect()).changes.map((change) => change.path), ["assets/a.png", "src/a.txt"]);
  put(path, { "assets/a.png": "a1", "project.lock.yaml": readFileSync(join(path, "project.lock.yaml"), "utf8").replace(/resolverVersion: .*/, "resolverVersion: other") });
  const other = await collect();
  assert.deepEqual([other.isLockApplied, other.lockDigest === first.lockDigest], [false, false]);
  assert.equal((await execution.checkResult({ ...at, attemptId, digest: other.digest })).why, "lock");
  assert.equal((await execution.readReview({ studioRoot, projectId: null, attemptId })).standings[0].state, "open");
});
