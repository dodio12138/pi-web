// The one process that does all work on Studio's tasks beside the server (M4-ADR-0068): kept while somebody asks, gone soon after, and never a reason to lose an answer without a word.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { TASK_LIMITS, askStudioTasks, endStudioTasks } = await jiti.import("./studio-tasks.ts");
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (what) => { for (const end = Date.now() + 30_000; !what();) { assert.ok(Date.now() < end, "in time"); await new Promise((resolve) => setTimeout(resolve, 20)); } };

/** A program in place of Studio's: `code` answers `{ id, request }`. */
function setting(t, code) {
  const place = mkdtempSync(join(tmpdir(), "studio-tasks-"));
  const [file, log] = [join(place, "child.mjs"), join(place, "pids")];
  appendFileSync(log, "");
  writeFileSync(file, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(log)}, process.pid + "\\n");
const answer = (id, value, code = 0) => process.send({ id, code, text: JSON.stringify(value) });
process.on("disconnect", () => process.exit(0));
process.on("message", ({ id, request }) => { ${code} });`);
  const limits = { ...TASK_LIMITS };
  // The process is no reason for its server to stay. A server listens; this has to stay by itself.
  const staying = setInterval(() => {}, 1000);
  const pids = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(Number);
  t.after(async () => {
    clearInterval(staying);
    Object.assign(TASK_LIMITS, limits);
    endStudioTasks();
    for (const pid of pids()) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    if (existsSync(place)) rmSync(place, { recursive: true, force: true });
  });
  return { file, pids, ask: (request) => askStudioTasks(request, file).then(JSON.parse) };
}

test("ST-407: many questions have one process, which has nothing of Pi Web's own secrets and goes when nobody asks", async (t) => {
  Object.assign(process.env, { PI_WEB_PASSWORD: "s", STUDIO_TEST_KEY: "k" });
  t.after(() => { delete process.env.PI_WEB_PASSWORD; delete process.env.STUDIO_TEST_KEY; });
  TASK_LIMITS.idleMs = 400;
  const { ask, pids } = setting(t, "setTimeout(() => answer(id, { action: request.action, env: Object.keys(process.env) }), request.action === 'slow' ? 300 : 0);");
  const answers = await Promise.all(["slow", "a", "b"].map((action) => ask({ action })));
  assert.deepEqual(answers.map(({ action }) => action), ["slow", "a", "b"], "each its own");
  assert.equal(pids().length, 1);
  const { env } = answers[0];
  assert.ok(env.includes("STUDIO_TEST_KEY") && env.includes("PATH"), "a model may need any of these");
  assert.ok(!env.some((name) => /^(PI_WEB_|NEXT_|NODE_ENV)/.test(name)));
  await until(() => !isAlive(pids()[0]));
  assert.equal((await ask({ action: "again" })).action, "again");
  assert.equal(pids().length, 2);
});

test("ST-407: a check that goes on after its answer keeps the process", async (t) => {
  TASK_LIMITS.idleMs = 100;
  const { ask, pids } = setting(t, "process.send({ working: 1 }); answer(id, {}); setTimeout(() => process.send({ working: 0 }), 1200);");
  await ask({ action: "check", request: "x" });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(isAlive(pids()[0]));
  await until(() => !isAlive(pids()[0]));
});

test("ST-407, A01: when it ends in the middle, whoever waits hears that there was no answer, and the next question starts another", async (t) => {
  const { ask, pids } = setting(t, "if (request.action === 'die') process.exit(1); if (request.action === 'no') return answer(id, { code: 'DIRTY_CONFLICT', message: 'No.', details: { issues: [] } }, 3); if (request.action !== 'hang') answer(id, {});");
  const both = await Promise.allSettled([ask({ action: "hang", request: "x" }), ask({ action: "die" })]);
  for (const { reason } of both) assert.deepEqual([reason.status, reason.code], [503, "CANCELLED"]);
  await assert.rejects(ask({ action: "no" }), (error) => error.status === 409 && error.code === "DIRTY_CONFLICT");
  assert.equal(pids().length, 2);
  // It is killed, and the next request comes before anybody has heard of that.
  for (let round = 0; round < 3; round += 1) {
    process.kill(pids().at(-1), "SIGKILL");
    // Nothing else of this process gets a turn meanwhile.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    await assert.rejects(ask({ action: "a" }), { code: "CANCELLED" });
    assert.deepEqual(await ask({ action: "a" }), {});
  }
  const alive = pids().at(-1);
  // A question that never gets an answer ends, and takes a process that hangs with it. A decision is waited for.
  TASK_LIMITS.readMs = 300;
  const decided = ask({ action: "hang", request: "y" });
  await assert.rejects(ask({ action: "hang" }), (error) => error.details.reason === "timeout");
  assert.ok(isAlive(alive));
  endStudioTasks();
  await assert.rejects(decided, { code: "CANCELLED" });
  await assert.rejects(ask({ action: "hang" }), { code: "CANCELLED" });
  await until(() => !isAlive(pids().at(-1)));
});

test("ST-605: looking into a workflow ends like any other question, and publishing one is waited for", async (t) => {
  TASK_LIMITS.readMs = 200;
  const { ask, pids } = setting(t, "if (!request.set.isAnswered) return; setTimeout(() => answer(id, {}), 600);");
  const published = ask({ set: { action: "publish", isAnswered: true } });
  for (const action of ["read", "look"]) await assert.rejects(ask({ set: { action } }), (error) => error.details.reason === "timeout");
  assert.deepEqual(await published, {});
  await assert.rejects(ask({ set: { action: "read" } }), { code: "CANCELLED" });
  await until(() => !isAlive(pids()[0]));
});

test("ST-505: a look into a project has no time limit, and is stopped when nobody waits for it any more", async (t) => {
  TASK_LIMITS.readMs = 100;
  const { file } = setting(t, "");
  writeFileSync(file, `let open; process.on("disconnect", () => process.exit(0));
process.on("message", (message) => { if ("cancel" in message) process.send({ id: open, code: 3, text: JSON.stringify({ code: "CANCELLED", message: "stopped " + (message.cancel === open), details: { reason: "requested" } }) }); else { open = message.id; process.send({ working: 0 }); } });`);
  const own = new AbortController();
  let isOver = false;
  const looking = askStudioTasks({ keep: { action: "look" } }, file, own.signal).finally(() => { isOver = true; });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(isOver, false);
  own.abort();
  await assert.rejects(looking, { code: "CANCELLED", message: "stopped true" });
});
