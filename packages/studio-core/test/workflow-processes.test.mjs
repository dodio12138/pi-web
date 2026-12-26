// ST-406, T03, W01: workflows with real processes: killed at every step, two at once, paused, cancelled, and a person who does something meanwhile.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { listWorkflows } from "../src/execution/index.ts";
import { waitsForPerson } from "../src/execution/workflow-rules.ts";
import { LIMITS, counted, manual, until, workflowSetting } from "./support/workflows.mjs";

const isThere = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("ST-406, T03: killed again and again, at another step each time, the next driver goes on, and no model is asked twice and no check run twice", { timeout: 240_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { ready, begin, driver, goOn, show, states, sql, runs, log, checked, giveUp, lastOf, read, ledger } = s;
  const id = await ready({ criteria: [counted(log)], limits: LIMITS });
  const workflow = await begin({ retries: 5 });
  const died = [];
  let looks = 0;
  /** What was written down so far. As long as it stays the same, the next one gets further. Claiming, making a result and checking have tests of their own that stop at every single step. */
  const written = () => JSON.stringify(["SELECT state FROM workspaces", "SELECT status FROM attempts", "SELECT work FROM leases", "SELECT commit_id FROM results", "SELECT state FROM receipts"].map((statement) => sql(statement)));
  for (let [round, dieAt, before] = [0, 0, written()]; ; round += 1) {
    assert.ok(round < 60, `it does not get on: ${died}`);
    const worker = driver(workflow, [["ask"], ["do", "change", "write", "src/made.txt", "x"]], { dieAt });
    assert.deepEqual(await worker.next(), dieAt === 0 ? { died: "commit" } : { begun: true }, `step ${dieAt}: ${died}`);
    const end = dieAt === 0 ? { died: "commit" } : await worker.next();
    await worker.exited;
    assert.ok(sql("SELECT count(*) AS count FROM attempts")[0].count <= 1 && sql("SELECT count(*) AS count FROM runs")[0].count <= 1 && checked().length <= 1, `after ${died}`);
    if (end.died) {
      died.push(end.died);
      dieAt = written() === before ? dieAt + 2 : 1;
      before = written();
      continue;
    }
    assert.equal(end.status, "left", JSON.stringify(end));
    const found = states(await show(workflow));
    if (found["task-1-checks"] !== "needsLook unseen") {
      // A check of which nobody saw the end is not a pass, and is not run again.
      assert.deepEqual([["needsLook checkUnseen", "done"].includes(found["task-1-checks"]), found["task-1-work"], found["task-1-review"]], [true, "done", "waiting review"], JSON.stringify(found));
      break;
    }
    looks += 1;
    // The person has looked, and nothing of it runs.
    await giveUp(lastOf(id), { processesGone: true });
    await goOn(workflow);
  }
  assert.ok(died.length > 7 && new Set(died).size > 2, `${died}`);
  assert.deepEqual([runs().filter((line) => line.startsWith("prompt")).length, checked().length <= 1, looks <= 3, (await read(id)).state, ledger().leases, ledger().pending], [1, true, true, "review", 0, []], `${died}`);
});

test("ST-406, W01: one process drives it, known by itself and not by a time; a pause lets go on what runs, and cancelling ends it from the top down", { timeout: 180_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { studioRoot, projects, ready, begin, driver, goOn, pause, cancel, show, states, sql, read, lastOf, answerNext, log, collect, attempt, place, review } = s;
  const id = await ready({ criteria: [manual()], limits: LIMITS });
  const workflow = await begin();
  const steps = [["ask"], ["run", "echo hello"], ["hang"]];
  const first = driver(workflow, steps);
  assert.deepEqual(await first.next(), { begun: true });
  // It waits for an answer: nobody asks the model, and the list says so.
  const asking = await until(async () => { const [found] = await listWorkflows({ studioRoot, projectId: projects.a }); return found.steps[0].why === "answer" && found; });
  assert.deepEqual([asking.state, asking.steps.filter(waitsForPerson).map(({ stepId }) => stepId)], ["running", ["task-1-work"]]);
  // It was silent for long, as after a sleep. That is no reason for a second one.
  sql("UPDATE workflows SET heard_at = '2020-01-01T00:00:00.000Z'");
  assert.equal((await show(workflow)).driver.isSilent, true);
  assert.deepEqual(await driver(workflow, steps).next(), { status: "driven", steps: 0 });
  await answerNext("once");
  await until(async () => (await show(workflow)).steps[0].why === null);

  assert.equal((await pause(workflow, { apply: false })).isWritten, false);
  assert.equal((await pause(workflow)).status, "changed");
  assert.equal((await first.next()).status, "left");
  assert.deepEqual([(await show(workflow)).state, (await read(id)).state, (await attempt(lastOf(id))).standing, (await pause(workflow)).status], ["paused", "active", "running", "unchanged"]);
  assert.equal((await goOn(workflow)).status, "changed");
  const second = driver(workflow, steps);
  await second.next();
  await second.kill();
  assert.deepEqual([(await listWorkflows({ studioRoot, projectId: null }))[0].state, (await show(workflow)).state], ["running", "idle"], "only the one looks whether it is there");

  const preview = await cancel(workflow, { apply: false });
  assert.deepEqual([preview.isWritten, preview.open.map(({ attemptId }) => attemptId)], [false, [lastOf(id)]]);
  const done = await cancel(workflow);
  assert.deepEqual([done.status, done.workflow.state, (await read(id)).state, sql("SELECT outcome FROM runs"), sql("SELECT * FROM leases")], ["cancelled", "cancelled", "ready", [{ outcome: "cancelled" }], []]);
  assert.deepEqual([(await cancel(workflow)).status, (await goOn(workflow)).status], ["unchanged", "over"]);
  assert.deepEqual(await driver(workflow, steps).next(), { status: "refused", steps: 1 });

  // While a check runs, and with a driver that does not hear at first.
  const pid = join(place, "pid");
  const slow = await ready({ criteria: [counted(log, "slow", `require("node:fs").writeFileSync(${JSON.stringify(pid)}, String(process.pid)); setInterval(() => {}, 1000)`), counted(log, "next")], limits: LIMITS, title: "slow" });
  const other = await begin({ tasks: [{ taskId: slow }] });
  const third = driver(other, [["ask"]]);
  await third.next();
  await until(() => existsSync(pid) && readFileSync(pid, "utf8") !== "" && sql("SELECT 1 FROM receipts WHERE process IS NOT NULL").length > 0);
  const known = Number(readFileSync(pid, "utf8"));
  t.after(() => { if (isThere(known)) process.kill(known, "SIGKILL"); });
  const { driver: text } = sql("SELECT driver FROM workflows WHERE workflow_id = ?", other)[0];
  process.kill(JSON.parse(text).pid, "SIGSTOP");
  const open = await cancel(other, { driverMs: 0 });
  assert.deepEqual([open.status, open.isDriven, open.workflow.state, isThere(known)], ["unconfirmed", true, "cancelling", true]);
  process.kill(JSON.parse(text).pid, "SIGCONT");
  assert.deepEqual([(await cancel(other)).status, isThere(known), (await third.next()).status], ["cancelled", false, "left"]);
  // What was there stays, and says what became of it.
  const { result, standings } = await review(lastOf(slow));
  assert.deepEqual([standings.map(({ state }) => state), (await read(slow)).state, states(await show(other))["task-1-work"]], [["couldNotRun", "open"], "review", "done"]);
  assert.equal((await collect(lastOf(slow))).result.digest, result.digest);
});

test("ST-406: what a person does to a task while its checks run counts, and the workflow goes by it", { timeout: 120_000 }, async (t) => {
  const s = await workflowSetting(t);
  const { ready, begin, drive, sql, sendBack, review, lastOf, erase, checked, log, place, pause, goOn } = s;
  const [go, up] = [join(place, "go"), join(place, "up")];
  const wait = `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(up)}, ""); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) clearInterval(timer); }, 20)`;
  /** Does `work` while the first check runs. */
  const meanwhile = async (title, work, criteria = [counted(log, "first", wait), counted(log, "then")]) => {
    const id = await ready({ title, criteria, limits: LIMITS });
    const workflow = await begin({ tasks: [{ taskId: id }] });
    for (const path of [go, up]) rmSync(path, { force: true });
    writeFileSync(log, "");
    const driving = drive(workflow, undefined, { timing: { patience: 100 } });
    await until(() => existsSync(up));
    await work(id, workflow);
    writeFileSync(go, "");
    return { id, workflow, end: await driving };
  };
  const back = await meanwhile("back", async (id) => { await sendBack(lastOf(id), (await review(lastOf(id))).result.digest); });
  assert.deepEqual([back.end["task-1-work"], checked(), sql("SELECT state FROM receipts").map(({ state }) => state)], ["waiting sentBack", ["first"], ["passed"]], "what was seen is written down, and nothing more is run");
  const gone = await meanwhile("gone", (id) => erase(id));
  assert.deepEqual([gone.end["task-1-work"], checked()], ["stopped deleted", ["first"]]);
  const paused = await meanwhile("paused", (_, workflow) => pause(workflow));
  assert.deepEqual([checked(), sql("SELECT count(*) AS count FROM leases")[0].count], [["first"], 0]);
  await goOn(paused.workflow);
  assert.deepEqual([(await drive(paused.workflow))["task-1-checks"], checked()], ["done", ["first", "then"]]);
  // Another database in its place, which knows another driver: this one ends what it is at, and writes nothing more.
  const ended = await meanwhile("other", () => { sql("UPDATE workflows SET driver = json_set(driver, '$.pid', 1) WHERE driver IS NOT NULL"); }, [counted(log, "first", `${wait}; setInterval(() => {}, 1000)`), counted(log, "then")]);
  assert.deepEqual([ended.end, checked(), sql("SELECT json_extract(driver, '$.pid') AS pid FROM workflows WHERE workflow_id = ?", ended.workflow)], ["late", ["first"], [{ pid: 1 }]]);
});
