// ST-604: a command on the page can be pasted as it stands, the command line of Studio takes it, and it is the one that leads on.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main, read } from "../packages/studio-core/scripts/studio-cli.mjs";
import { collectResult, readOverview } from "../packages/studio-core/src/execution/index.ts";
import { createId } from "../packages/studio-core/src/index.ts";
import { put } from "../packages/studio-core/test/support/attempts.mjs";
import { LIMITS, counted, manual, workflowSetting } from "../packages/studio-core/test/support/workflows.mjs";
import { REASONS, commandFor, pasteable } from "./studio-commands.ts";
import { momentsOf } from "./studio-task-moments.ts";

/** What a shell makes of a line: the words after `npm`. */
const wordsOf = (line) => execFileSync("sh", ["-c", line.replace(/^npm /, "printf '%s\\0' ")], { encoding: "utf8" }).split("\0").slice(0, -1);
const [HOME, ROOT] = ["/程序/it's \"here\"/studio-core", "/我的 文件夹/it's $HOME \"Studio\""];
const START = ["--prefix", HOME, "run", "--silent", "studio", "--"];

test("ST-604: for every reason the line is whole for a shell and right for the command line, also in a folder with a space, quotes and Chinese; or there is none", () => {
  const [attempt, other, workflow] = [createId("attempt"), createId("attempt"), createId("workflow")];
  const given = {};
  for (const why of REASONS) {
    const standing = { attempt: { attemptId: attempt }, workflow: { workflowId: workflow, model: "some one/a model", steps: [{ why, halt: { about: [{ attemptId: other, commit: null }] } }] } };
    const line = commandFor(why, standing, { studioRoot: ROOT, home: HOME });
    if (line === null) continue;
    const words = wordsOf(line);
    assert.deepEqual(words.slice(0, START.length), START, why);
    const { problem, options } = read(words.slice(START.length));
    assert.deepEqual([problem, options?.studio], [undefined, ROOT], why);
    given[why] = words.slice(START.length, -2).join(" ").replace(attempt, "ATTEMPT").replace(other, "OTHER").replace(workflow, "WORKFLOW");
  }
  assert.deepEqual(given, {
    place: "task give-up OTHER", unseen: "task give-up ATTEMPT --processes-gone", unknownTree: "task reconcile --apply", byHand: "task run ATTEMPT --model some one/a model",
    problems: "task collect ATTEMPT --apply", otherTree: "task collect ATTEMPT --apply", damaged: "task attempt ATTEMPT", error: "workflow show WORKFLOW", noProgress: "workflow show WORKFLOW",
  });
  assert.equal(commandFor("place", { attempt: null, workflow: { workflowId: workflow, model: "a/b", steps: [] } }, { studioRoot: ROOT, home: HOME }), null, "half of one is none");
  assert.equal(commandFor("unseen", { attempt: null, workflow: null }, { studioRoot: ROOT, home: HOME }), null);
  assert.deepEqual(wordsOf(pasteable(["studio", "doctor", "--studio", ROOT], HOME)), [...START, "doctor", "--studio", ROOT]);
});

/** `commanded`: does what stands on the page, and with `isMeant` what that leads to. */
async function stuckSetting(t) {
  const s = await workflowSetting(t);
  const { studioRoot, projects } = s;
  const place = { studioRoot, home: HOME };
  const standing = async (id) => {
    const { tasks } = await readOverview({ studioRoot, projectId: projects.a });
    const index = tasks.findIndex(({ task }) => task.taskId === id);
    const { moment, why } = momentsOf(tasks, () => ({}))[index];
    return { moment, why, command: moment === "stuck" ? commandFor(why, tasks[index], place) : null };
  };
  return {
    ...s, now: async (id) => { const { moment, why } = await standing(id); return `${moment} ${why}`; },
    async commanded(id, { isMeant = false, code = 0 } = {}) {
      const { command } = await standing(id);
      let said = "";
      const add = (text) => { said += text; };
      assert.equal(await main([...wordsOf(command).slice(START.length), ...(isMeant ? ["--apply"] : [])], { out: add, err: add }), code, said);
      return said;
    },
  };
}
/** Its runner was let in, and is never heard again. */
const silentIn = ({ start, attempt, sql, markOf }) => async ({ attemptId }) => {
  await start(await attempt(attemptId));
  const [{ process }] = sql("SELECT process FROM leases WHERE attempt_id = ?", attemptId);
  const other = JSON.stringify({ ...JSON.parse(process), pid: 999_999 });
  sql("UPDATE leases SET process = ?, expires_at = '2020-01-01T00:00:00.000Z' WHERE attempt_id = ?", other, attemptId);
  writeFileSync(markOf(attemptId), other);
  return { status: "unknown", why: null };
};

test("ST-604, W01: nobody knows whether it still runs: the page says so and not that Pi is at work; after a restart of the computer 'Go on' finds out, or the command says it", { timeout: 120_000 }, async (t) => {
  const s = await stuckSetting(t);
  const { ready, begin, drive, goOn, now, commanded, restarted, lastOf, numberOf } = s;
  const id = await ready({ criteria: [manual()], limits: LIMITS });
  const workflow = await begin();
  await drive(workflow, undefined, { start: silentIn(s) });
  assert.equal(await now(id), "stuck unseen");
  await goOn(workflow);
  await drive(workflow);
  assert.equal(await now(id), "stuck unseen", "asking again proves nothing");
  restarted(lastOf(id));
  assert.equal(await now(id), "stuck unseen", "it is seen by going on, for which the page has its button");
  assert.equal((await goOn(workflow)).status, "changed");
  await drive(workflow);
  assert.deepEqual([await now(id), numberOf(id)], ["again interrupted", 1], "and another attempt is the person's to say");

  // Once more, without a restart, by whoever has looked.
  await goOn(workflow, { again: [id] });
  await drive(workflow, undefined, { start: silentIn(s) });
  assert.equal(await now(id), "stuck unseen");
  assert.match(await commanded(id), /--apply/);
  assert.equal(await now(id), "stuck unseen", "only shown");
  await commanded(id, { isMeant: true });
  assert.match(await now(id), /^again /);
});

test("ST-604: each of the other commands leads on where it stands", { timeout: 180_000 }, async (t) => {
  const s = await stuckSetting(t);
  const { ready, begin, drive, goOn, now, commanded, claim, lastOf, attempt, giveUp, sql, log, studioRoot, show } = s;
  // An attempt of the person's lies in the way.
  const [mine, id] = [await ready({ criteria: [manual()], limits: LIMITS, title: "mine" }), await ready({ criteria: [counted(log), manual()], limits: LIMITS })];
  await claim(mine);
  const workflow = await begin({ tasks: [{ taskId: id }] });
  await drive(workflow);
  assert.equal(await now(id), "stuck place");
  await commanded(id);
  await commanded(id, { isMeant: true });
  await goOn(workflow);

  // What it left cannot go into a result: the command says what, and once that is gone it goes on.
  const agent = (_count, { path }) => { symlinkSync("/etc/hosts", join(path, "src/hosts")); return [["ask"], ["do", "change", "write", "src/made.txt", "x"]]; };
  await drive(workflow, agent);
  assert.equal(await now(id), "stuck problems");
  assert.match(await commanded(id, { code: 1 }), /src\/hosts/);
  const { path } = await attempt(lastOf(id));
  rmSync(join(path, "src/hosts"));
  await goOn(workflow);
  await drive(workflow);
  assert.equal(await now(id), "result null");

  // Somebody has changed its files since the result, before the checks.
  const next = await ready({ criteria: [counted(log), manual()], limits: LIMITS, title: "next" });
  const flow = await begin({ tasks: [{ taskId: next }] });
  const ending = new AbortController();
  await drive(flow, undefined, { signal: ending.signal, start: async (request) => { ending.abort(); await s.runHere(await attempt(request.attemptId), [["ask"], ["do", "change", "write", "src/made.txt", "x"]]); s.restarted(request.attemptId); return { status: "started", why: null }; } });
  await collectResult({ studioRoot, projectId: null, attemptId: lastOf(next), by: "human", apply: true });
  put((await attempt(lastOf(next))).path, { "src/made.txt": "y" });
  await goOn(flow);
  await drive(flow);
  assert.equal(await now(next), "stuck otherTree");
  await commanded(next);
  await goOn(flow);
  await drive(flow);
  assert.equal(await now(next), "result null");

  // Claimed by hand: Pi can work there with the model that was agreed to, or the person gives it up.
  const last = await ready({ criteria: [manual()], limits: LIMITS, title: "last" });
  const own = await begin({ tasks: [{ taskId: last }] });
  const { attempt: { attemptId } } = await claim(last);
  await drive(own);
  assert.deepEqual([await now(last), (await show(own)).model], ["stuck byHand", "one"]);
  await giveUp(attemptId);

  // What is written down does not fit together: nothing mends that, but the work can be found.
  sql("UPDATE tasks SET state = 'active' WHERE task_id = ?", last);
  assert.equal(await now(last), "stuck damaged");
  assert.ok((await commanded(last)).includes((await attempt(attemptId)).path));
});
