// ST-402, W01, RT02, O01: after a stop of any kind: kills at every step, processes that outlive others, and older databases.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ATTEMPT_VARIABLE } from "../src/execution/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { patchFs } from "./support/fs-faults.mjs";
import { attemptSetting, attemptWorker, bytesOf, isOfAttempts, put, runner } from "./support/attempts.mjs";

const own = (root) => bytesOf(root, isOfAttempts);
/** Runs `work` in a process that is killed at step `stopAt`. Gives the step's name, or null when it was done before that. */
async function killedAt(t, work, stopAt) {
  const worker = attemptWorker(t, [work], stopAt);
  await worker.next();
  worker.go();
  const { step = null } = await worker.next();
  await worker.kill();
  return step;
}

test("ST-402, T02, W01: killed at any step of claiming or removing, everything is there or nothing, and reconciling does the rest once", { timeout: 180_000 }, async (t) => {
  /** One Studio does the even steps, and another the odd ones. */
  async function every(offset) {
    const { studioRoot, projects, root, git, trees, ready, attempts, reconcile, giveUp, read, ledger, sql, attempt: readOne } = await attemptSetting(t);
    const id = await ready();
    const before = own(root);
    const seen = [];
    for (let at = offset, isOver = false; !isOver; at += 2) {
      const claiming = await killedAt(t, ["claimTask", { studioRoot, projectId: projects.a, taskId: id, revision: 1 }], at);
      seen.push(`claim, ${claiming}`);
      const early = (await attempts()).find(({ standing }) => standing !== "closed");
      assert.equal(early !== undefined, !(claiming === "before commit" && at === 0), `${at} ${claiming}`);
      assert.equal((await read(id)).state, early ? "active" : "ready");
      if (!early) continue;
      const { steps } = await reconcile();
      assert.deepEqual(steps.map(({ status }) => status).filter((status) => status !== "done"), [], `${at} ${claiming}: ${steps[0]?.error?.stack}`);
      const { attemptId, path } = early;
      const now = await readOne(attemptId);
      assert.deepEqual([now.standing, now.tree, readFileSync(join(path, "src/a.txt"), "utf8"), now.snapshot.attemptId, ledger().pending], ["waiting", "ready", "one\n", attemptId, []], `${at} ${claiming}`);
      assert.deepEqual((await reconcile()).steps, [], "once");
      assert.deepEqual([own(root), git("worktree", "list").trim().split("\n").length], [before, 2], `${at} ${claiming}`);

      await giveUp(attemptId);
      const removing = await killedAt(t, ["removeAttemptTree", { studioRoot, attemptId }], at);
      seen.push(`remove, ${removing}`);
      await reconcile();
      assert.deepEqual([existsSync(path), own(root), git("branch", "--list", "studio/*"), existsSync(join(trees, `${attemptId}.removing`)), (await readOne(attemptId)).tree, ledger().leases], [false, before, "", false, "removed", 0], `${at} ${removing}`);
      isOver = claiming === null && removing === null;
    }
    // Whatever was killed was claimed only once, and no attempt that never began counts.
    assert.equal(sql("SELECT count(*) AS count FROM reservations WHERE state <> 'settled' OR used <> 0")[0].count, 0);
    return seen;
  }
  const steps = (await Promise.all([every(0), every(1)])).flat();
  for (const step of ["claim, before commit", "claim, after commit", "claim, after git worktree add", "claim, after git reset", "remove, after commit", "remove, after rename", "remove, after git worktree remove", "remove, after git branch"]) assert.ok(steps.includes(step), `${step}: ${steps.join("; ")}`);
});

test("ST-402, W01: Git that goes on after its command was killed is waited for, and never joined by a second one", { timeout: 60_000 }, async (t) => {
  const { studioRoot, projects, place, ready, attempts, reconcile, attempt: readOne } = await attemptSetting(t);
  await ready();
  // A Git that takes its time in the middle of writing the files.
  const real = process.env.PATH.split(":").map((directory) => join(directory, "git")).find(existsSync);
  mkdirSync(join(place, "bin"));
  writeFileSync(join(place, "bin/git"), `#!/bin/sh\ncase " $* " in *" reset "*) if [ ! -e '${place}/go' ]; then touch '${place}/slow'; while [ -e '${place}/slow' ] && [ ! -e '${place}/go' ]; do sleep 0.1; done; fi;; esac\nexec '${real}' "$@"\n`);
  chmodSync(join(place, "bin/git"), 0o755);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = `${join(place, "bin")}:${path}`;
  const worker = attemptWorker(t, [["claimTask", { studioRoot, projectId: projects.a }]]);
  process.env.PATH = path;
  await worker.next();
  worker.go();
  while (!existsSync(join(place, "slow"))) await delay(50);
  await worker.kill();
  const [{ attemptId }] = await attempts();
  const { steps: [step], attempts: [found] } = await reconcile();
  assert.deepEqual([step.status, step.error.details.reason, step.error.retryable, found.attempt.standing], ["waiting", "busy", true, "preparing"]);
  writeFileSync(join(place, "go"), "");
  for (let tries = 0; (await reconcile()).steps[0]?.status === "waiting"; tries += 1) { assert.ok(tries < 50); await delay(100); }
  assert.deepEqual(await readOne(attemptId).then(({ standing, tree }) => [standing, tree]), ["waiting", "ready"]);
});

test("ST-402, W01, RT02: a process that is gone proves nothing about its children; a person says so, or the computer was started anew", { timeout: 60_000 }, async (t) => {
  const { ready, claim, start, giveUp, reconcile, attempt: readOne, sql, markOf, restarted, read, claim: again } = await attemptSetting(t);
  const id = await ready({ limits: { attempts: 9, minutes: 90, tokens: 90 } });
  /** What a runner leaves behind when it is killed: `how` says how it starts a child, whose PID it prints. */
  const child = (options) => `const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], ${options}); c.unref(); process.stdout.write(c.pid + "\\n")`;
  const cases = {
    "in its group": { script: child(`{ stdio: "ignore", env: {}, cwd: "/" }`), fate: "traces" },
    "with the variable, in a group of its own": { script: child(`{ stdio: "ignore", detached: true, cwd: "/" }`), fate: "traces" },
    "in the folder, in a group of its own": { script: child(`{ stdio: "ignore", detached: true, env: {}, cwd: process.env.PLACE }`), fate: "traces" },
    "hidden in every way": { script: child(`{ stdio: "ignore", detached: true, env: {}, cwd: "/" }`), fate: "unseen" },
  };
  for (const [name, { script, fate }] of Object.entries(cases)) {
    const { attempt, status } = await claim(id);
    assert.equal(status, "claimed", name);
    const process_ = await runner(t, { script, env: { [ATTEMPT_VARIABLE]: attempt.attemptId, PLACE: attempt.path } });
    const left = Number(process_.said[0]);
    t.after(() => { try { process.kill(left, "SIGKILL"); } catch { /* It has ended. */ } });
    await start(attempt, process_.pid);
    assert.deepEqual(await readOne(attempt.attemptId).then(({ standing }) => standing), "running", name);
    await process_.stop();
    const { attempts: [{ action, attempt: found }] } = await reconcile();
    assert.deepEqual([action, found.standing, found.fate, found.processes.map(({ pid }) => pid)], ["person", "quarantined", fate, fate === "traces" ? [left] : []], name);
    assert.equal((await again(id).catch((error) => error)).code, "DIRTY_CONFLICT", "nobody else gets the task");
    assert.equal((await giveUp(attempt.attemptId)).status, "refused", name);
    assert.equal((await read(id)).state, "active", name);
    process.kill(left, "SIGKILL");
    const { status: given, taskState } = await giveUp(attempt.attemptId, { processesGone: true });
    assert.deepEqual([given, taskState, (await readOne(attempt.attemptId)).limits.map(({ state }) => state)], ["changed", "ready", ["settled", "unknown", "unknown"]], name);
  }

  // The PID is used again: by this very process, which began at another time.
  const { attempt } = await claim(id);
  await start(attempt);
  const other = JSON.stringify({ ...JSON.parse(readFileSync(markOf(attempt.attemptId), "utf8")), startedAt: "Mon Jan 1 00:00:00 2001" });
  writeFileSync(markOf(attempt.attemptId), other);
  sql("UPDATE leases SET process = ?", other);
  assert.deepEqual(await readOne(attempt.attemptId).then(({ standing, fate, processes }) => [standing, fate, processes]), ["quarantined", "unseen", []]);
  // A mark that says nothing proves nothing, whatever the database says.
  writeFileSync(markOf(attempt.attemptId), "{}");
  sql("UPDATE leases SET process = NULL, renewed_at = NULL, expires_at = NULL");
  assert.equal((await readOne(attempt.attemptId)).standing, "quarantined");
  writeFileSync(markOf(attempt.attemptId), other);
  sql("UPDATE leases SET process = ?, renewed_at = '2026', expires_at = '2026'", other);
  restarted(attempt.attemptId);
  const preview = await reconcile({ apply: false });
  assert.deepEqual([preview.attempts[0].action, preview.isWritten, (await read(id)).state], ["closed", false, "active"]);
  assert.equal((await reconcile()).attempts[0].action, "closed");
  assert.deepEqual([(await read(id)).state, (await readOne(attempt.attemptId)).status], ["ready", "interrupted"]);
});

test("ST-402, W01: whoever is let in while a person gives the attempt up is not overlooked", async (t) => {
  const { ready, claim, start, giveUp, attempt: readOne, markOf } = await attemptSetting(t);
  await ready();
  const { attempt } = await claim();
  let isLetIn = false;
  // Right after it was seen that nobody has begun.
  const restore = patchFs({
    async lstat(real, path, ...rest) {
      const found = await real(path, ...rest).catch((error) => ({ error }));
      if (!isLetIn && path === markOf(attempt.attemptId)) {
        isLetIn = true;
        assert.equal((await start(attempt)).heard, "accepted");
      }
      if (found.error) throw found.error;
      return found;
    },
  });
  try {
    await assertCodeAsync(giveUp(attempt.attemptId), "DIRTY_CONFLICT", "attempt.changed");
  } finally {
    restore();
  }
  assert.deepEqual(await readOne(attempt.attemptId).then(({ status, standing }) => [status, standing]), ["running", "running"]);
});

test("ST-402, O01, W01: an older database in the middle of an attempt neither starts it again nor writes over its work", { timeout: 120_000 }, async (t) => {
  const setting = await attemptSetting(t);
  const { root, ready, claim, start, giveUp, backup, restore, reconcile, attempts, attempt: readOne, removeTree, read, restarted, sql, erase, studioRoot, projects } = setting;
  const id = await ready();
  const other = await ready({ title: "other" });
  const beforeClaim = await backup();

  // As it was right after the claim, before its work tree was made.
  await killedAt(t, ["claimTask", { studioRoot, projectId: projects.a, taskId: id, revision: 1 }], 1);
  const whileMaking = await backup();
  await reconcile();
  const [first] = await attempts();
  // A person has put something there by hand. Made again, as that database asks for, the work tree still has it.
  put(first.path, { "by-hand.txt": "x" });
  await restore(whileMaking);
  assert.deepEqual((await reconcile()).steps.map(({ topic, status }) => [topic, status]), [["tree.make", "done"]]);
  assert.deepEqual((await readOne(first.attemptId)).snapshot.beyondCommit, ["by-hand.txt"]);
  const waiting = await backup();
  const process_ = await runner(t);
  await start(first, process_.pid);
  put(first.path, { "src/a.txt": "work\n" });

  // One that says that nobody has begun: the mark beside the work tree says otherwise.
  for (const [name, copy] of Object.entries({ waiting, whileMaking })) {
    assert.deepEqual((await restore(copy, { apply: false })).atWorkThen, [first.attemptId], name);
    await restore(copy);
    // Its place says that somebody was let in, so nobody else is.
    if (copy === waiting) assert.equal((await start(first)).heard, "late");
    else await assertCodeAsync(start(first), "SOURCE_UNAVAILABLE");
  }
  // The work tree is still to be made, as this database has it. What is there is taken as it is.
  assert.deepEqual([(await reconcile()).attempts[0].action, (await reconcile()).attempts[0].action], ["repeated", "none"]);
  assert.deepEqual([(await readOne(first.attemptId)).standing, readFileSync(join(first.path, "src/a.txt"), "utf8")], ["running", "work\n"]);
  assert.equal((await giveUp(first.attemptId, { processesGone: true })).status, "refused");

  // One that knows nothing of it. Its work tree is found, and nothing is claimed beside it.
  const { atWorkNow, atWorkThen } = await restore(beforeClaim);
  assert.deepEqual([atWorkNow, atWorkThen], [[first.attemptId], []]);
  assert.deepEqual(await attempts(), []);
  for (const apply of [false, true]) assert.deepEqual(await claim(other, { apply }).then(({ status, why, others }) => [status, why, others]), ["refused", "unknownTree", [first.attemptId]]);
  const { attempts: [found] } = await reconcile();
  assert.deepEqual([found.wasUnknown, found.action, found.attempt.taskId, found.attempt.standing, found.attempt.processes.map(({ pid }) => pid)], [true, "none", null, "running", [process_.pid]]);
  assert.equal((await claim(other)).why, "writer");
  await process_.stop();
  assert.equal((await reconcile()).attempts[0].action, "person");
  assert.equal((await giveUp(first.attemptId)).status, "refused");
  assert.deepEqual(await giveUp(first.attemptId, { processesGone: true }).then(({ status, taskState }) => [status, taskState]), ["changed", null]);
  assert.deepEqual((await removeTree(first.attemptId)).work.changed, ["src/a.txt"]);
  assert.ok((await reconcile()).attempts.length === 0 && existsSync(first.path));
  const { attempt: second } = await claim(other);
  assert.ok(second.fence > first.fence, "a fence that was seen is not given out again");

  // Deleting the task leaves the work tree, and its folder may go before anybody asks.
  await giveUp(second.attemptId);
  assert.equal((await erase(other, 1)).task.trees, 1);
  assert.deepEqual((await attempts()).map(({ attemptId, taskId }) => [attemptId, taskId]).sort(), [[first.attemptId, null], [second.attemptId, null]].sort());
  assert.equal((await removeTree(second.attemptId)).status, "changed");
  assert.equal((await removeTree(first.attemptId, { discard: true })).status, "changed");

  // A database that says "waiting" about something long gone.
  const { attempt: third } = await claim(id);
  const old = await backup();
  await giveUp(third.attemptId);
  await removeTree(third.attemptId);
  await restore(old);
  assert.deepEqual(await reconcile().then(({ attempts: [{ action, attempt }] }) => [action, attempt.standing, attempt.tree]), ["person", "quarantined", "gone"]);
  assert.equal((await start(third).catch((error) => error)).heard, undefined);
  assert.equal((await giveUp(third.attemptId, { processesGone: true })).taskState, "ready");
  assert.equal((await removeTree(third.attemptId)).status, "changed");
  assert.deepEqual([(await read(id)).state, sql("SELECT count(*) AS count FROM leases")[0].count], ["ready", 0]);

  // A work tree that nobody was let into, or that is from before the last start, needs no person.
  const empty = await backup();
  const { attempt: fourth } = await claim(id);
  await restore(empty);
  assert.deepEqual((await reconcile()).attempts.map(({ action, wasUnknown }) => [action, wasUnknown]), [["closed", true]]);
  await removeTree(fourth.attemptId);
  const { attempt: fifth } = await claim(id);
  await start(fifth);
  restarted(fifth.attemptId);
  await restore(empty);
  assert.deepEqual((await reconcile()).attempts.map(({ action }) => action), ["closed"]);
  assert.equal((await claim(id)).status, "claimed");

  // A project whose repository cannot be looked at is named: there may be more.
  renameSync(join(root, ".git"), join(root, "moved"));
  writeFileSync(join(root, ".git"), "gitdir: /nowhere\n");
  assert.deepEqual((await reconcile()).unread.map(({ projectId }) => projectId), [projects.a]);
  rmSync(join(root, ".git"));
  renameSync(join(root, "moved"), join(root, ".git"));
  await assertCodeAsync(setting.start({ attemptId: fifth.attemptId, fence: 0 }), "INVALID_SCHEMA", "report.invalid");
});
