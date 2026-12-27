// ST-403, RT02, W01: runners that are processes of their own: killed at every step, stopped from elsewhere, deaf, or with something left over.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { attemptSetting, runner } from "./support/attempts.mjs";
import { faults } from "./support/fs-faults.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

const LIMITS = { limits: { attempts: 90, minutes: 9000, tokens: 9_000_000 } };
const isAlive = (pid) => { try { return process.kill(pid, 0); } catch { return false; } };
const until = async (isSo) => { for (let tries = 0; !await isSo(); tries += 1) { assert.ok(tries < 400, "it takes too long"); await delay(50); } };

test("ST-403, RT02, W01: killed at any step, nothing runs again by itself, the ledger holds what was sent, and a person decides", { timeout: 240_000 }, async (t) => {
  async function every(places) {
    const { ready, claim, runAlone, gone, reconcile, giveUp, run, read, sql } = await attemptSetting(t);
    const id = await ready(LIMITS);
    const seen = [];
    for (const dieAt of places) {
      const { attempt } = await claim(id);
      const { attemptId } = attempt;
      const { status, runId, log } = await runAlone(attempt, [["ask"], ["do", "change", "write", "src/b.txt", "new"], ["ask", { tokens: null }]], { dieAt });
      await until(() => /^(died|over)/.test(log().at(-1)));
      const last = log().at(-1);
      await gone(attemptId);
      const { attempt: found, run: known } = await run(attemptId);
      const step = `${dieAt}, ${last}, ${found.status}, ${found.standing}`;
      if (last.startsWith("over")) {
        assert.deepEqual([last.split(",")[0], found.status, found.standing, (await read(id)).state], ["over ended", "completed", "over", "review"], step);
        return seen;
      }
      seen.push(last);
      assert.equal(status === "started", runId !== null);
      const asked = log().filter((line) => line === "ask").length;
      // Nobody else gets in once somebody was let in, and it is not begun a second time.
      if (found.standing !== "waiting") assert.equal((await runAlone(attempt, [["ask"]])).status, "refused", step);
      // What was sent is known as sent, also when no word came back.
      if (known) assert.ok(known.requests.sent >= asked && known.requests.sent - known.requests.unknown <= asked && known.events.every(({ seq }, index) => seq === index + 1), step);
      else assert.equal(asked, 0, step);
      const hasWord = found.status === "completed";
      assert.equal(known?.outcome ?? null, hasWord ? "finished" : null, step);
      const { attempts: [{ action }] } = await reconcile();
      if (found.standing === "waiting") {
        // Before anybody was let in.
        assert.deepEqual([action, asked, known], ["none", 0, null], step);
        await giveUp(attemptId);
        continue;
      }
      assert.deepEqual([found.standing, action], hasWord ? ["over", "closed"] : ["quarantined", "person"], step);
      if (hasWord) {
        sql("UPDATE tasks SET state = 'ready'");
        continue;
      }
      assert.equal((await read(id)).state, "active", step);
      assert.equal((await claim(id).catch((error) => error)).code, "DIRTY_CONFLICT", step);
      const { status: given, taskState } = await giveUp(attemptId, { processesGone: true });
      const { attempt: { limits }, run: after } = await run(attemptId);
      assert.deepEqual([given, taskState, after?.outcome ?? null, limits[2].state], ["changed", "ready", known ? "cancelled" : null, "unknown"], step);
    }
    return seen;
  }
  function* everyOther(from) { for (let place = from; ; place += 2) yield place; }
  const steps = (await Promise.all([every(everyOther(0)), every(everyOther(1))])).flat();
  // A heartbeat that comes in between moves the numbers, and one step may be passed over by both.
  const wanted = ["start", "after a commit", "after link", "after rename", "open", "prompt", "ask", "do", "close"];
  steps.push(...await every(wanted.filter((step) => !steps.includes(`died ${step}`))));
  for (const step of wanted) assert.ok(steps.includes(`died ${step}`), `${step}: ${steps.join("; ")}`);
});

test("ST-403, RT02: stopped at any moment, from another process and twice, there is one result, and nothing works on after it is said", { timeout: 240_000 }, async (t) => {
  async function rounds(seed) {
    const { below } = seededRandom(seed);
    const { ready, claim, runAlone, stop, run, read, ledger, sql } = await attemptSetting(t);
    const id = await ready(LIMITS);
    const seen = [];
    for (let round = 0; round < 7; round += 1) {
      const { attempt } = await claim(id);
      const { attemptId } = attempt;
      const isEarly = round % 3 === 0;
      const pause = below(isEarly ? 1500 : 500);
      const work = Array.from({ length: below(8) }, () => [["ask"], ["wait", 40], ["do", "change", "write", "src/b.txt", `${round}`]]).flat();
      const starting = runAlone(attempt, work);
      const stopping = (isEarly ? Promise.resolve() : starting).then(() => delay(pause)).then(() => Promise.all([stop(attemptId), stop(attemptId)]));
      const [started, stopped] = await Promise.all([starting, stopping]);
      const after = await run(attemptId);
      const message = `round ${round}, seed ${seed}: ${JSON.stringify([started.status, stopped.map(({ status }) => status), after.attempt.status, after.run?.outcome])}`;
      // The model: whoever comes first in the ledger. The rest follows from that.
      const outcome = after.run?.outcome ?? "neverBegan";
      assert.ok(["neverBegan", "cancelled", "finished"].includes(outcome), message);
      assert.deepEqual([after.attempt.status, (await read(id)).state], outcome === "finished" ? ["completed", "review"] : ["cancelled", "ready"], message);
      assert.ok(stopped.every(({ status }) => status === "stopped" || status === "unchanged"), message);
      assert.deepEqual([after.attempt.standing, after.attempt.processes, ledger().leases], ["closed", [], 0], message);
      if (outcome === "neverBegan") assert.deepEqual([after.attempt.limits.map(({ used }) => used), started.runId], [[0, 0, 0], null], message);
      const lines = started.log?.().length ?? 0;
      await delay(150);
      assert.equal(started.log?.().length ?? 0, lines, message);
      assert.equal((await stop(attemptId)).status, "unchanged", message);
      if (after.run) assert.equal(after.run.events.filter(({ type }) => /^run\.(completed|failed|cancelled)$/.test(type)).length, 1, message);
      if (outcome === "finished") sql("UPDATE tasks SET state = 'ready'");
      seen.push(outcome);
    }
    return seen;
  }
  const seen = (await Promise.all([rounds(SEED), rounds(SEED + 1)])).flat();
  assert.ok(new Set(seen).size > 1, seen.join());
});

test("ST-403, RT02: a runner that begins and is gone with its last word, at any two moments between a look at the ledger and one at the processes, has stopped", async (t) => {
  const { ready, claim, start, end, stop } = await attemptSetting(t);
  const id = await ready(LIMITS);
  let between = null;
  faults(t, {
    // Its mark is looked at after the ledger was read, and before the processes are.
    lstat: async (real, path, ...rest) => {
      const act = String(path).endsWith("/studio-run.json") && between;
      if (act) {
        // What is done then looks at it, too.
        between = null;
        await act();
        between = act;
      }
      return real(path, ...rest);
    },
  });
  for (const [beginsAt, endsAt] of [[1, 2], [1, 4], [1, 6], [2, 3], [2, 5], [2, 7], [2, 9], [3, 4]]) {
    const { attempt } = await claim(id);
    const { pid, stop: leave } = await runner(t);
    let [looks, hasBegun] = [0, false];
    between = async () => {
      looks += 1;
      if (looks === beginsAt) hasBegun = await start(attempt, pid).then(() => true, () => false);
      if (looks !== endsAt) return;
      if (hasBegun) await end(attempt, "cancelled");
      await leave();
    };
    const { status, attempt: found } = await stop(attempt.attemptId);
    between = null;
    await leave();
    assert.deepEqual([["stopped", "unchanged"].includes(status), found.status, found.standing], [true, "cancelled", "closed"], `${beginsAt}, ${endsAt}: ${status}`);
  }
});

test("ST-403, W01: one that does not listen is ended, what it left over too, and what cannot be known is not said to have stopped", { timeout: 120_000 }, async (t) => {
  const { ready, claim, runAlone, stop, run, read, giveUp, reconcile } = await attemptSetting(t);
  const id = await ready(LIMITS);
  const begin = async (options) => {
    const { attempt } = await claim(id);
    const { status, log } = await runAlone(attempt, [["ask", { never: true }]], options);
    assert.equal(status, "started");
    await until(() => log().includes("ask"));
    const child = Number(log().find((line) => line.startsWith("child"))?.slice(6)) || null;
    if (child) t.after(() => { if (isAlive(child)) process.kill(child, "SIGKILL"); });
    return { attemptId: attempt.attemptId, child };
  };
  // Its host never stops, but the process ends all the same, and says so. A child in a group of its own goes with it.
  const first = await begin({ isStubborn: true, timing: { abort: 100 }, child: { detached: true, cwd: "/" } });
  assert.ok(isAlive(first.child));
  assert.deepEqual(await stop(first.attemptId).then(({ status, outcome }) => [status, outcome, isAlive(first.child)]), ["stopped", "cancelled", false]);
  assert.equal((await run(first.attemptId)).attempt.limits[2].state, "unknown", "a request was on its way");

  // The same when it ends by itself, and nobody asks.
  const { attempt: quiet } = await claim(id);
  const { log } = await runAlone(quiet, [["ask"], ["end", "failed", "model"]], { child: { detached: true, cwd: "/" } });
  await until(() => log().at(-1).startsWith("over"));
  assert.equal(isAlive(Number(log()[0].slice(6))), false);
  await until(async () => (await run(quiet.attemptId)).attempt.standing === "over");
  assert.equal((await reconcile()).attempts[0].action, "closed");

  // It neither looks nor hears. It is ended, and as it gave no word, nobody knows what else it has started.
  const second = await begin({ isDeaf: true, timing: { look: 600_000 } });
  const { status, attempt } = await stop(second.attemptId, { waitMs: 200, graceMs: 1000 });
  assert.deepEqual([status, attempt.standing, attempt.fate, attempt.processes], ["unconfirmed", "quarantined", "unseen", []]);
  assert.equal((await read(id)).state, "active");
  assert.deepEqual(await giveUp(second.attemptId, { processesGone: true }).then(({ taskState }) => taskState), "ready");

  // It does not look, but the system can still tell it to end.
  const third = await begin({ timing: { look: 600_000 } });
  assert.deepEqual(await stop(third.attemptId, { waitMs: 200, graceMs: 20_000 }).then((answer) => [answer.status, answer.outcome]), ["stopped", "cancelled"]);

  // A child that hides in every way outlives it, and Studio does not know. That is a limit, written down in ADR 0051.
  const fourth = await begin({ child: { detached: true, cwd: "/", env: {} } });
  assert.equal((await stop(fourth.attemptId)).status, "stopped");
  assert.ok(isAlive(fourth.child));
  assert.ok(existsSync(attempt.path));
});
