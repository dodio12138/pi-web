// ST-402, T02: one owner for each claim, the limits, and what a report is worth that comes too late.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main } from "../scripts/studio-cli.mjs";
import { createId } from "../src/index.ts";
import { ATTEMPT_VARIABLE, LEASE_SECONDS, claimTask, orderTasks } from "../src/execution/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { attemptSetting, attemptWorker, put } from "./support/attempts.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { criterion, requires } from "./support/tasks.mjs";

test("ST-402, T02: of many processes that claim at once, one gets the task, and nothing is set aside twice", { timeout: 60_000 }, async (t) => {
  const setting = await attemptSetting(t);
  const { studioRoot, projects, ready, giveUp, ledger, sql } = setting;
  const tasks = [await ready({ title: "one" }), await ready({ title: "two", priority: "high" })];
  const fences = [];
  for (const [round, more] of [{}, { taskId: tasks[0], revision: 1 }].entries()) {
    const workers = Array.from({ length: 4 }, () => attemptWorker(t, [["claimTask", { studioRoot, projectId: projects.a, ...more }]]));
    for (const worker of workers) await worker.next();
    for (const worker of workers) worker.go();
    const outcomes = (await Promise.all(workers.map((worker) => worker.next()))).map(({ outcomes: [outcome] }) => outcome);
    const won = outcomes.filter(({ status }) => status === "claimed");
    assert.equal(won.length, 1, JSON.stringify(outcomes));
    const [{ attempt }] = won;
    for (const lost of outcomes.filter((one) => one !== won[0])) {
      // Whoever names the task finds it taken; whoever takes the next one finds the project taken, or no other task.
      assert.ok(lost.error?.details.issues[0].rule === "task.stepNotAllowed" || (lost.why === "writer" && lost.others[0] === attempt.attemptId), JSON.stringify(lost));
      assert.notEqual(lost.isWritten, true);
    }
    assert.equal(attempt.taskId, tasks[1 - round]);
    assert.deepEqual([ledger().leases, ledger().reserved, sql("SELECT count(*) AS count FROM attempts")[0].count], [1, 3, round + 1]);
    fences.push(attempt.fence);
    await giveUp(attempt.attemptId);
  }
  assert.deepEqual(fences, [1, 2]);
});

test("ST-402, T02: whatever is done in whatever order, states, limits and fences are what a simple model says", { timeout: 60_000 }, async (t) => {
  const { ready, claim, start, end, giveUp, restarted, reconcile, read, ledger, attempt: readOne } = await attemptSetting(t);
  const { below, pick } = seededRandom();
  const limits = { attempts: 2, minutes: 9, tokens: 100 };
  const model = new Map();
  for (const title of ["one", "two", "three"]) model.set(await ready({ title, limits }), { state: "ready", attempts: 0, minutes: 0, tokens: 0 });
  let live = null;
  let fence = 0;
  for (let step = 0; step < 20; step += 1) {
    const message = `step ${step}, seed ${SEED}`;
    if (!live) {
      const next = [...model].find(([, { state }]) => state === "ready");
      const claimed = await claim();
      assert.equal(claimed.status, next ? "claimed" : "refused", message);
      if (!next) break;
      const [taskId, known] = next;
      const left = limits.attempts - known.attempts;
      const share = { attempts: 1, minutes: Math.floor((limits.minutes - known.minutes) / left), tokens: Math.floor((limits.tokens - known.tokens) / left) };
      assert.deepEqual([claimed.task.taskId, claimed.share, claimed.attempt.fence], [taskId, share, fence += 1], message);
      known.state = "active";
      live = { known, share, taskId, attempt: claimed.attempt, hasBegun: false };
    } else {
      const { known, share, attempt } = live;
      assert.equal((await claim()).why, [...model.values()].some(({ state }) => state === "ready") ? "writer" : "nothingReady", message);
      const action = live.hasBegun ? pick(["end", "crash"]) : pick(["start", "start", "giveUp"]);
      let used = { minutes: 0, tokens: 0 };
      if (action === "start") {
        assert.equal((await start(attempt)).heard, "accepted", message);
        live.hasBegun = true;
        continue;
      }
      if (action === "giveUp") assert.equal((await giveUp(attempt.attemptId)).taskState, "ready", message);
      else {
        used = pick([{ minutes: below(share.minutes + 1), tokens: null }, { minutes: null, tokens: below(share.tokens * 2) }, { minutes: null, tokens: null }]);
        if (action === "end") assert.equal(await end(attempt, pick(["failed", "interrupted"]), used), "accepted", message);
        else used = { minutes: null, tokens: null };
        restarted(attempt.attemptId);
        await reconcile();
        known.attempts += 1;
      }
      for (const name of ["minutes", "tokens"]) known[name] += used[name] ?? share[name];
      known.state = Object.keys(limits).every((name) => limits[name] - known[name] >= 1) ? "ready" : "failed";
      const found = await readOne(attempt.attemptId);
      assert.deepEqual(found.limits.map(({ dimension, state, used: amount }) => [dimension, state, amount]), [["attempts", "settled", action === "giveUp" ? 0 : 1], ...["minutes", "tokens"].map((name) => [name, used[name] === null ? "unknown" : "settled", used[name]])], message);
      live = null;
    }
    for (const [taskId, { state }] of model) assert.equal((await read(taskId)).state, state, message);
    assert.equal(ledger().leases, live ? 1 : 0, message);
  }
  assert.ok(fence > 2);
});

test("ST-402: a task is claimed only when it is ready, and only as it was seen", async (t) => {
  const { studioRoot, store, projects, create, release, revise, ready, claim, giveUp, read, order, ledger, database, trees } = await attemptSetting(t);
  assert.deepEqual(await claim().then(({ status, why }) => [status, why]), ["refused", "nothingReady"]);
  await assertCodeAsync(claim(createId("task")), "NOT_FOUND_OR_DENIED");
  assert.equal(existsSync(database), false, "asking makes no database");
  const draft = await create();
  await assertCodeAsync(claim(draft), "DIRTY_CONFLICT", "task.stepNotAllowed");
  const waiting = await ready({ title: "waits", dependencies: requires(draft) });
  assert.deepEqual(await claim(waiting).then(({ why, task }) => [why, task.waitsFor[0].reason]), ["notReady", "notAccepted"]);
  assert.equal((await claim()).why, "nothingReady");
  await release(draft);
  await revise(draft, 1, { title: "now" });
  await assertCodeAsync(claim(draft), "DIRTY_CONFLICT", "task.changed");
  for (const options of [{ by: "agent" }, { by: undefined }]) await assertCodeAsync(claim(draft, options), "PERMISSION_DENIED");
  for (const asked of [{ projectId: null }, { projectId: projects.a, taskId: draft }]) await assertCodeAsync(claimTask({ studioRoot, store, by: "human", apply: true, ...asked }), "INVALID_SCHEMA", "claim.incomplete");

  const preview = await claim(draft, { revision: 2, apply: false });
  assert.deepEqual([preview.status, preview.isWritten, preview.attempt, preview.share, preview.place], ["claimed", false, null, { attempts: 1, minutes: 15, tokens: 50_000 }, trees]);
  assert.deepEqual([(await read(draft)).state, existsSync(trees)], ["ready", false]);
  const { attempt, isWritten, task } = await claim(draft, { revision: 2 });
  assert.deepEqual([isWritten, task.state, attempt.standing, attempt.number, attempt.taskRevision], [true, "active", "waiting", 1, 2]);
  // An active one changes only by way of its attempt.
  for (const change of [() => revise(draft, 2, { title: "x" }), () => release(draft, 2), () => claim(draft, { revision: 2 })]) await assertCodeAsync(change(), "DIRTY_CONFLICT", "task.stepNotAllowed");
  assert.deepEqual((await order()).ready, []);

  // Another contract needs another release, and the attempts before it still count.
  await giveUp(attempt.attemptId);
  await revise(draft, 2, { criteria: [criterion({ run: ["other"] })] });
  assert.equal((await read(draft)).state, "draft");
  assert.deepEqual(ledger(), { attempts: ["1 cancelled"], leases: 0, pending: [], reserved: 0 });
  assert.deepEqual(await orderTasks({ studioRoot, projectId: projects.a }).then(({ later }) => later.length), 2);
});

test("ST-402, T02: after the last attempt a task has failed, until a person allows more", async (t) => {
  const { ready, claim, start, end, restarted, reconcile, read, release, revise } = await attemptSetting(t);
  const limits = { attempts: 1, minutes: 10, tokens: 100 };
  const id = await ready({ limits });
  const { attempt } = await claim(id);
  await start(attempt);
  assert.equal(await end(attempt, "failed", { minutes: 1, tokens: 1 }), "accepted");
  restarted(attempt.attemptId);
  await reconcile();
  assert.deepEqual(await read(id).then(({ state, lacks }) => [state, lacks]), ["failed", ["room"]]);
  assert.deepEqual(await release(id).then(({ status, lacks }) => [status, lacks]), ["refused", ["room"]]);
  await assertCodeAsync(claim(id), "DIRTY_CONFLICT", "task.stepNotAllowed");
  assert.equal((await revise(id, 1, { limits: { ...limits, attempts: 2 } })).state, "failed", "limits are no contract");
  assert.deepEqual(await release(id, 2).then(({ previous, state }) => [previous, state]), ["failed", "ready"]);
  // Then taken back while it is ready.
  await revise(id, 2, { limits });
  assert.deepEqual([(await claim(id, { revision: 3 })).why, (await claim()).why], ["room", "room"]);
  await revise(id, 3, { limits: { ...limits, attempts: 2 } });
  const second = await claim(id, { revision: 4 });
  assert.deepEqual([second.attempt.number, second.share], [2, { attempts: 1, minutes: 9, tokens: 99 }]);
});

test("ST-402, T02, W01: only the fence that counts is heard; whatever comes later is kept and changes nothing", async (t) => {
  const { ready, claim, start, renew, end, giveUp, attempt: readOne, markOf, restarted, reconcile, sql, read } = await attemptSetting(t);
  const id = await ready();
  const { attempt: first } = await claim(id);
  const wrong = { ...first, fence: first.fence + 1 };
  assert.deepEqual([(await start(wrong)).heard, await renew(first), await end(first), existsSync(markOf(first.attemptId))], ["late", "late", "late", false], "nobody has begun");
  const begun = await start(first);
  assert.deepEqual([begun.heard, begun.folder, begun.env], ["accepted", first.path, { [ATTEMPT_VARIABLE]: first.attemptId }]);
  assert.deepEqual(JSON.parse(readFileSync(markOf(first.attemptId), "utf8")).pid, process.pid);
  assert.equal((await start(first)).heard, "late", "one process, and no second one");
  const running = await readOne(first.attemptId);
  assert.deepEqual([running.standing, running.fate, running.status, running.processes[0]], ["running", "running", "running", { pid: process.pid, isCertain: true }]);
  assert.deepEqual([await renew(first), await renew(wrong), await end(wrong)], ["accepted", "late", "late"]);

  // Clocks jump. It is silent for years, or was heard in the future: the process is there, so it has it.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 10 * 365 * 86_400_000 });
  assert.deepEqual(await readOne(first.attemptId).then(({ standing, isOverdue }) => [standing, isOverdue]), ["running", true]);
  assert.deepEqual((await reconcile()).attempts.map(({ action }) => action), ["none"]);
  assert.equal(await renew(first), "accepted", "late is not lost");
  t.mock.timers.reset();
  assert.deepEqual(await readOne(first.attemptId).then(({ standing, isOverdue }) => [standing, isOverdue]), ["running", false]);
  assert.equal(await renew(first), "accepted");
  const [{ renewed_at: renewed, expires_at: expires }] = sql("SELECT renewed_at, expires_at FROM leases");
  assert.equal(Date.parse(expires) - Date.parse(renewed), LEASE_SECONDS * 1000);
  assert.equal((await giveUp(first.attemptId, { processesGone: true })).status, "refused", "nobody's word counts against what is seen");

  restarted(first.attemptId);
  await reconcile();
  const { attempt: second } = await claim(id);
  assert.ok(second.fence > first.fence);
  const before = [await read(id), await readOne(second.attemptId), await readOne(first.attemptId)];
  assert.deepEqual([await renew(first), await end(first, "failed", { minutes: 7, tokens: 7 }), (await start(first)).heard], ["late", "late", "late"]);
  assert.deepEqual([await read(id), await readOne(second.attemptId), await readOne(first.attemptId)], before);
  assert.deepEqual(sql("SELECT attempt_id, fence, content FROM late_reports ORDER BY seq DESC LIMIT 2").map(({ content, ...one }) => ({ ...one, said: JSON.parse(content).said })), [
    { attempt_id: first.attemptId, fence: first.fence, said: "start" }, { attempt_id: first.attemptId, fence: first.fence, said: "end" },
  ]);
  for (const used of [undefined, { minutes: -1, tokens: 1 }, { minutes: 1.5, tokens: 1 }, { minutes: 1 }, { minutes: "1", tokens: null }]) await assertCodeAsync(end({ ...second }, "failed", used ?? {}), "INVALID_SCHEMA", "report.invalid");
  await assertCodeAsync(end(second, "completed"), "INVALID_SCHEMA", "report.invalid");
  assert.equal(await renew({ attemptId: createId("attempt"), fence: 1 }), "late");
});

test("ST-402, W02: the command line says what an attempt would not have, whose word is needed, and how an Agent gets to work", { timeout: 60_000 }, async (t) => {
  const { studioRoot, projects, root, ready, attempts, start, restarted, sql } = await attemptSetting(t);
  /** The output names the work tree, for the person at the machine, so not with the helper that forbids paths. */
  const run = async (expected, ...args) => {
    let text = "";
    const code = await main(["task", ...args, "--studio", studioRoot], { out: (more) => { text += more; }, err: (more) => { text += more; } });
    assert.equal(code, expected, `${args.join(" ")}: ${text}`);
    return text;
  };
  const id = await ready({ title: "dig\nClaimed." });
  put(root, { "src/a.txt": "mine\n", "new\u202e.txt": "x" });
  const shown = await run(0, "claim", "--project", projects.a);
  assert.match(shown, /^task_\S+ {2}dig\\nClaimed\. {2}revision 1\nStarts from commit [0-9a-f]{40}, with you on main\nNOT in it, because it is not committed:\n {2}changed {2}src\/a\.txt\n {2}new {6}new\\u202e\.txt\nSet aside for this attempt: 15 minutes and 50000 tokens\n[^]*index and stash stay as they are\.\n/);
  const [, command] = /^ {2}studio (task claim .*) --studio <root> --apply\nPreview only/m.exec(shown);
  assert.deepEqual(await attempts(), []);
  assert.match(await run(0, ...command.split(" ").slice(1), "--apply"), /its work tree is ready, and nobody has begun\. To let Pi work in it: studio task run/);
  const [attempt] = await attempts();
  assert.equal(attempt.taskId, id);
  await ready({ title: "second" });
  assert.match(await run(1, "claim", "--project", projects.a), new RegExp(`^One attempt at a time may write for a project, and there is:\\n {2}${attempt.attemptId}\\n`));
  assert.match(await run(0, "attempt", attempt.attemptId), /Started from snap_[^]*changed {2}src\/a\.txt[^]*These are only named here\. Nothing in Studio can bring them back\.\n$/);

  await start(attempt);
  assert.match(await run(0, "attempts"), /\n {2}at work\n {2}Processes: \d+ \(its own\)/);
  assert.match(await run(1, "give-up", attempt.attemptId, "--processes-gone", "--apply"), /Refused: its own process is running\. Stop that first\.\nNothing changed\.\n$/);
  rmSync(join(root, ".git/worktrees", attempt.attemptId, "studio-run.json"));
  // Its PID is somebody else's now.
  sql("UPDATE leases SET process = json_set(process, '$.startedAt', 'Mon Jan 1 00:00:00 2001')");
  assert.match(await run(3, "reconcile", "--apply"), /QUARANTINED: nobody can say[^]*That proves nothing[^]*restart the computer[^]*Only you can decide this\.\n$/);
  assert.match(await run(1, "give-up", attempt.attemptId), /Refused, because nobody knows/);
  assert.match(await run(1, "remove-tree", attempt.attemptId, "--discard", "--apply"), /Refused, because the attempt has not ended for certain/);
  assert.match(await run(0, "give-up", attempt.attemptId, "--processes-gone"), /On your word[^]*would be ready again[^]*Preview only/);
  restarted(attempt.attemptId);
  assert.match(await run(0, "reconcile", "--apply"), /Now closed\.\n$/);
  assert.match(await run(0, "attempts"), /minutes: use not known, so all 15 count; tokens: use not known, so all 50000 count/);
  put(attempt.path, { "left.txt": "x" });
  assert.match(await run(1, "remove-tree", attempt.attemptId, "--apply"), /nowhere else:\n {2}new {6}left\.txt\nRefused, because there is work in it\. To give that up, add --discard\.\nNothing changed\.\n$/);
  assert.match(await run(0, "remove-tree", attempt.attemptId, "--discard", "--apply"), /Removed\.\n$/);
  assert.equal(await run(0, "reconcile"), "No attempt is at work, and nothing was left undone.\n");
  for (const args of [["claim"], ["claim", id], ["claim", id, "--revision", "0"], ["claim", "--project", projects.a, "--revision", "1"], ["attempt", id], ["give-up"], ["reconcile", id], ["remove-tree", "x"]]) assert.match(await run(2, ...args), /^Usage:/, args.join(" "));
});
