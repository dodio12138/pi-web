// ST-404, RT03, W01: what a yes holds for, who gets it, and what is known of a command when its runner is killed or stopped.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { answerApproval, listApprovals, readApproval, takeBackApproval } from "../src/execution/index.ts";
import { operationDigest } from "../src/execution/command-rules.ts";
import { allowedForRun, beginOperation, endOperation } from "../src/execution/operations.ts";
import { attemptSetting, attemptWorker } from "./support/attempts.mjs";
import { rawDatabase } from "./support/contexts.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { criterion } from "./support/tasks.mjs";

const LIMITS = { attempts: 90, minutes: 9000, tokens: 9_000_000 };
const isAlive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
const until = async (isSo) => { for (let tries = 0; ; tries += 1) { const found = await isSo(); if (found) return found; assert.ok(tries < 2000, "it takes too long"); await delay(30); } };
const linesOf = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);

test("ST-404, RT03: a yes is for this very operation, attempt, revision, fence and policy, and used up by one", async (t) => {
  const { studioRoot, database, ready, claim, begun, question, sql, erase } = await attemptSetting(t);
  const id = await ready();
  const { attempt } = await claim(id);
  const report = await begun(attempt);
  const answer = ({ wanted, operationId }, how = "once") => answerApproval({ studioRoot, projectId: null, operationId, digest: wanted.digest, answer: how, by: "human", apply: true });
  const begin = ({ wanted, operationId }, more = {}) => beginOperation({ ...report, wanted, asked: operationId, allowedBy: null, ...more });
  const stateOf = async ({ operationId }) => (await readApproval({ studioRoot, projectId: null, operationId })).state;

  // Without an answer, or with a no, nothing begins.
  const none = await question(report, "echo none");
  assert.equal(await begin(none), null);
  await answer(none, "no");
  assert.deepEqual([await begin(none), await stateOf(none)], [null, "denied"]);
  // Nor when nobody was asked: neither a rule nor somebody else's yes can be made up.
  const other = await question(report, "echo other");
  await answer(other, "once");
  for (const more of [{ asked: null }, { asked: null, wanted: { ...none.wanted, rule: "allowedForRun" }, allowedBy: other.operationId }, { asked: other.operationId, wanted: none.wanted }, { asked: "op_x" }]) assert.equal(await begin(none, more), null, JSON.stringify(more).slice(0, 60));

  // Each of these changes after the yes, and is put back.
  const yes = await question(report, "echo yes");
  await answer(yes);
  const with_ = (more) => { const operation = { ...yes.wanted.operation, ...more }; return { ...yes.wanted, operation, digest: operationDigest(operation) }; };
  for (const more of [{ command: { ...yes.wanted.operation.command, text: "echo yes " } }, { directory: "src" }, { folder: "/y" }, { environment: { PATH: "/y" } }, { timeoutSeconds: 121 }, { taskRevision: 2 }, { fence: report.fence + 1 }, { policy: "sha256:other" }]) {
    assert.equal(await begin(yes, { wanted: with_(more) }), null, JSON.stringify(more));
    // Also with the digest of the one that was shown.
    assert.equal(await begin(yes, { wanted: { ...with_(more), digest: yes.wanted.digest } }), null, JSON.stringify(more));
  }
  // Somebody who writes into the file. The trigger stands there again before Studio looks: a database without it is damaged.
  const past = (trigger, statement, ...params) => {
    const [{ sql: made }] = sql("SELECT sql FROM sqlite_schema WHERE name = ?", trigger);
    sql(`DROP TRIGGER ${trigger}`);
    sql(statement, ...params);
    sql(made);
  };
  const [lease] = sql("SELECT * FROM leases");
  const changes = {
    "the task's revision": ["INSERT INTO task_revisions SELECT task_id, 2, author, recorded_at, content FROM task_revisions", "DELETE FROM task_revisions WHERE revision = 2"],
    "the fence": ["UPDATE attempts SET fence = fence + 1", "UPDATE attempts SET fence = fence - 1"], "the lease": ["DELETE FROM leases", () => sql(`INSERT INTO leases (${Object.keys(lease)}) VALUES (${Object.keys(lease).map(() => "?")})`, ...Object.values(lease))],
    "the policy": ["sha256:other", yes.wanted.operation.policy].map((policy) => () => past("run_stays", "UPDATE runs SET profile = json_set(profile, '$.policy', ?)", policy)),
    "a wish to stop": ["INSERT INTO stop_requests SELECT attempt_id, 'x' FROM attempts", "DELETE FROM stop_requests"],
  };
  const make = (change) => (typeof change === "function" ? change() : sql(change));
  for (const [name, [change, back]] of Object.entries(changes)) {
    make(change);
    assert.equal(await begin(yes), null, name);
    if (name === "a wish to stop") assert.deepEqual(await listApprovals({ studioRoot, projectId: null }), []);
    make(back);
    assert.equal(await stateOf(yes), "approved", name);
  }
  // The rows themselves cannot be made to say something else.
  for (const statement of ["UPDATE operations SET content = '{}'", "UPDATE operations SET digest = 'x'", "UPDATE operations SET answer = 'run'", "UPDATE operations SET state = 'approved' WHERE state = 'denied'", "UPDATE operations SET state = 'waiting'"]) assert.throws(() => sql(statement), /never changes|begins once|constraint/, statement);
  const done = await begin(yes);
  assert.deepEqual([done.operation, await begin(yes), await stateOf(yes)], [yes.wanted.operation, null, "running"], "once");
  await endOperation({ ...report, operationId: yes.operationId, result: { exitCode: 0, endedBy: "itself", left: 0, repository: [] } });
  assert.equal(await begin(yes), null);

  // For the run: as often as it is wanted, until it is taken back.
  const forRun = await question(report, "echo run");
  await answer(forRun, "run");
  const again = { asked: null, wanted: { ...forRun.wanted, rule: "allowedForRun" }, allowedBy: forRun.operationId };
  assert.deepEqual([...await allowedForRun(report)], [[forRun.wanted.digest, forRun.operationId]]);
  assert.ok(await begin(forRun) && await begin(forRun, again) && await begin(forRun, again));
  await takeBackApproval({ studioRoot, projectId: null, operationId: forRun.operationId, by: "human", apply: true });
  assert.deepEqual([[...await allowedForRun(report)], await begin(forRun, again)], [[], null]);
  // A row that somebody has changed all the same is damage, and no command.
  const forged = await question(report, "echo good");
  past("operation_stays", "UPDATE operations SET content = replace(content, 'echo good', 'echo evil') WHERE operation_id = ?", forged.operationId);
  await assert.rejects(answer(forged), { code: "INTEGRITY_FAILED" });
  sql("UPDATE operations SET state = 'dropped' WHERE operation_id = ?", forged.operationId);
  // With the task all of it goes.
  sql("UPDATE attempts SET status = 'failed', ended_at = 'x'");
  sql("UPDATE tasks SET state = 'failed'");
  assert.ok(rawDatabase(database).includes("echo none"));
  await erase(id);
  assert.ok(!rawDatabase(database).includes("echo none"));
});

test("ST-404, RT03: of two processes that answer, and two that begin, one does", { timeout: 60_000 }, async (t) => {
  const { studioRoot, ready, claim, begun, question } = await attemptSetting(t);
  const report = await begun((await claim(await ready())).attempt);
  const questions = [];
  for (let count = 0; count < 12; count += 1) questions.push(await question(report, `echo ${count}`));
  const workers = ["once", "no"].map((answer, index) => attemptWorker(t, questions.flatMap(({ wanted, operationId }, count) => [
    ["answerApproval", { studioRoot, projectId: null, operationId, digest: wanted.digest, answer: count % 2 === index ? "once" : answer }], ["beginOperation", { ...report, wanted, asked: operationId, allowedBy: null }],
  ])));
  for (const worker of workers) await worker.next();
  for (const worker of workers) worker.go();
  const [one, two] = (await Promise.all(workers.map((worker) => worker.next()))).map(({ outcomes }) => outcomes);
  for (const [count, { operationId }] of questions.entries()) {
    const [answers, begins] = [0, 1].map((step) => [one[2 * count + step], two[2 * count + step]]);
    assert.equal(answers.filter(({ status }) => status === "changed").length, 1, JSON.stringify(answers.map(({ status, error }) => status ?? error)));
    const { answer, state } = await readApproval({ studioRoot, projectId: null, operationId });
    assert.equal(answer, answers.find(({ status }) => status === "changed").command.answer);
    assert.deepEqual([begins.filter(Boolean).length, state], answer === "no" ? [0, "denied"] : [1, "running"], `${count}: ${JSON.stringify(begins)}`);
  }
});

test("ST-404, RT02, W01: killed at any step from the question to the end, what is written down is no more than what is known, and nothing runs twice", { timeout: 240_000 }, async (t) => {
  const { studioRoot, ready, claim, runAlone, answerNext, giveUp, gone, run, sql } = await attemptSetting(t);
  const id = await ready({ limits: LIMITS });
  const seen = [];
  /** Once to the end, to know which steps there are; then up to each of them. */
  async function once(dieAt) {
    const { attempt } = await claim(id);
    const { attemptId } = attempt;
    const { log } = await runAlone(attempt, [["run", "echo ran >> src/ran.txt"]], { dieAt });
    const isOver = () => /^(died|over)/.test(log().at(-1));
    let answered = null;
    await until(async () => {
      if (isOver()) return true;
      if (answered === null && (await listApprovals({ studioRoot, projectId: null })).length > 0) answered = await answerNext("once").catch(() => null);
      return false;
    });
    await gone(attemptId);
    const [{ state } = { state: "none" }] = sql("SELECT state FROM operations JOIN runs USING (run_id) WHERE attempt_id = ?", attemptId);
    const [last, count] = [log(), linesOf(join(attempt.path, "src/ran.txt")).length];
    if (last.at(-1).startsWith("over")) {
      assert.deepEqual([state, count], ["ended", 1]);
      sql("DELETE FROM leases");
      sql("UPDATE tasks SET state = 'ready'");
      return [Number(/^prompt, (\d+)/m.exec(last.join("\n"))[1]), Number(/, (\d+) steps/.exec(last.at(-1))[1])];
    }
    seen.push(state);
    const step = `${dieAt}, ${last.at(-1)}, ${state}, ran ${count}`;
    assert.ok({ none: [0], waiting: [0], approved: [0], running: [0, 1], ended: [1] }[state].includes(count), step);
    // On the word of a person that nothing of it runs.
    await giveUp(attemptId, { processesGone: true });
    const { run: { commands: [after] } } = await run(attemptId);
    assert.equal(after?.state ?? "none", { none: "none", waiting: "dropped", approved: "dropped", running: "unknown", ended: "ended" }[state], step);
    if (after) assert.deepEqual([(await answerApproval({ studioRoot, projectId: null, operationId: after.operationId, digest: after.digest, answer: "no", by: "human", apply: true })).status, linesOf(join(attempt.path, "src/ran.txt")).length], ["late", count], step);
    return null;
  }
  const [from, to] = await once(undefined);
  for (let dieAt = from + 1; dieAt < to - 1; dieAt += 1) await once(dieAt);
  for (const state of ["waiting", "running", "ended"]) assert.ok(seen.includes(state), seen.join());
});

test("ST-404, RT02: stopped at any moment, a command that does not listen ends with its children, and one that waits is never run", { timeout: 240_000 }, async (t) => {
  const deaf = "import { spawn } from 'node:child_process'; import { appendFileSync } from 'node:fs'; process.on('SIGTERM', () => {}); if (process.argv[2] !== 'child') spawn(process.execPath, ['deaf.mjs', 'child'], { stdio: 'ignore', detached: true }); appendFileSync('src/pids', `${process.pid}\\n`); setInterval(() => {}, 1000);";
  const { below } = seededRandom();
  const { ready, claim, giveUp, runAlone, answerNext, asks, stop, run, sql, ledger } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "deaf.mjs": deaf } });
  const id = await ready({ limits: LIMITS, criteria: [criterion({ run: ["node", "deaf.mjs"] }), criterion({ criterionId: "sleep", run: ["sleep", "1000"] })] });
  const pidsOf = (attempt) => linesOf(join(attempt.path, "src/pids")).map(Number);
  for (let round = 0; round < 2; round += 1) {
    const { attempt } = await claim(id);
    const pause = below(round === 0 ? 100 : 1500);
    const { log } = await runAlone(attempt, [["run", "node deaf.mjs"]]);
    if (round > 0) await until(() => pidsOf(attempt).length === 2);
    await delay(pause);
    const stopped = await Promise.all(Array.from({ length: round === 1 ? 2 : 1 }, () => stop(attempt.attemptId, { waitMs: 60_000 })));
    const pids = pidsOf(attempt);
    t.after(() => { for (const pid of pids) if (isAlive(pid)) process.kill(pid, "SIGKILL"); });
    const { attempt: after, run: { commands } } = await run(attempt.attemptId);
    const message = `round ${round}, pause ${pause}, seed ${SEED}: ${JSON.stringify([stopped.map(({ status }) => status), after.status, commands, log()])}`;
    assert.deepEqual([pids.filter(isAlive), after.status, after.standing, ledger().leases], [[], "cancelled", "closed", 0], message);
    if (pids.length > 0) assert.deepEqual([commands[0].state, commands[0].result.endedBy, commands[0].result.remaining], ["ended", "stopped", 0], message);
  }
  // While it waits, with a yes in the moment of stopping. Whoever was first, nothing is left open.
  const { attempt: waiting } = await claim(id);
  await runAlone(waiting, [["run", "echo x >> src/x.txt"]]);
  await until(async () => (await asks()).length > 0);
  await Promise.all([stop(waiting.attemptId, { waitMs: 60_000 }), answerNext("once").catch(() => {})]);
  const [command] = (await run(waiting.attemptId)).run.commands;
  assert.ok(command.state === "dropped" ? !existsSync(join(waiting.path, "src/x.txt")) : command.state === "ended", command.state);
  assert.deepEqual(await asks(), []);

  // The runner is killed. The command goes on, but is found, also when nobody could write down any more which process it is, and stopping ends it
  // without waiting for the runner. That nothing else is left, nobody can say.
  for (const isNoted of [true, false]) {
    const { attempt: lost } = await claim(id);
    await runAlone(lost, [["run", "sleep 1000"]]);
    const known = await until(() => { const [row] = sql("SELECT operations.process, leases.process AS runner FROM operations JOIN runs USING (run_id) JOIN leases USING (attempt_id) WHERE operations.state = 'running' AND operations.process IS NOT NULL"); return row && [row.process, row.runner].map((text) => JSON.parse(text).pid); });
    t.after(() => { if (isAlive(known[0])) process.kill(known[0], "SIGKILL"); });
    process.kill(known[1], "SIGKILL");
    await until(() => !isAlive(known[1]));
    if (!isNoted) sql("UPDATE operations SET process = NULL WHERE state = 'running'");
    assert.deepEqual((await run(lost.attemptId)).attempt.processes.filter(({ pid }) => pid === known[0]), [{ pid: known[0], isCertain: isNoted }]);
    assert.equal((await stop(lost.attemptId, { waitMs: 600_000 })).status, "unconfirmed");
    assert.equal(isAlive(known[0]), false, `noted: ${isNoted}`);
    await giveUp(lost.attemptId, { processesGone: true });
  }
});
