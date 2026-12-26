// The process that Studio's work on a chat runs in (UI-ADR-0043): it is ended
// when it is too slow, too large or not wanted any more, and none stays behind.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { CONTEXT_LIMITS, runContext } = await jiti.import("./studio-context.ts");
const request = { action: "view", studioRoot: "/none" };
const until = async (what) => { for (const end = Date.now() + 20_000; !what();) { assert.ok(Date.now() < end, "in time"); await new Promise((resolve) => setTimeout(resolve, 20)); } };
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** A program in place of Studio's. It notes its process ID in `pid`. */
function setting(t, code) {
  const place = mkdtempSync(join(tmpdir(), "studio-child-"));
  const [file, pid] = [join(place, "child.mjs"), join(place, "pid")];
  writeFileSync(file, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(pid)}, process.pid + "\\n");\n${code}`);
  const limits = { ...CONTEXT_LIMITS };
  const { error } = console;
  const logged = [];
  console.error = (...parts) => logged.push(parts.join(" "));
  const pids = () => (existsSync(pid) ? readFileSync(pid, "utf8").trim().split("\n").map(Number) : []);
  t.after(() => {
    console.error = error;
    Object.assign(CONTEXT_LIMITS, limits);
    // After a failure they would compute for ever.
    for (const one of pids()) if (isAlive(one)) process.kill(one, "SIGKILL");
    rmSync(place, { recursive: true, force: true });
  });
  return { file, pids, logged };
}
const BUSY = "for (;;);";

test("the answer is handed on as it is, and what the child is told is only the request", async (t) => {
  process.env.STUDIO_TEST_SECRET = "s";
  t.after(() => { delete process.env.STUDIO_TEST_SECRET; });
  const { file } = setting(t, "let text = ''; for await (const chunk of process.stdin) text += chunk; process.stdout.write(JSON.stringify({ text, env: Object.keys(process.env) }));");
  const { text, env } = JSON.parse(await runContext(request, undefined, file));
  assert.deepEqual(JSON.parse(text), request);
  assert.ok(!env.includes("STUDIO_TEST_SECRET") && !env.includes("NODE_OPTIONS") && !env.includes("HOME"));
});

test("Studio's own error keeps its code, and any other end says nothing but that", async (t) => {
  const known = setting(t, "process.stdout.write(JSON.stringify({ code: 'SOURCE_UNAVAILABLE', message: 'Busy.', details: { reason: 'busy' } }), () => process.exit(3));");
  await assert.rejects(runContext(request, undefined, known.file), (error) => error.status === 409 && error.toPublic().details.reason === "busy");
  const broken = setting(t, "console.error('at /secret/place'); process.exit(1);");
  await assert.rejects(runContext(request, undefined, broken.file), (error) => !error.toPublic && !error.message.includes("secret"));
  assert.match(broken.logged.join(), /secret/, "the server's log has the reason");
  const killed = setting(t, "process.kill(process.pid, 'SIGKILL');");
  await assert.rejects(runContext(request, undefined, killed.file), /SIGKILL/);
});

test("one that computes for too long, or says too much, is ended", async (t) => {
  const slow = setting(t, BUSY);
  CONTEXT_LIMITS.timeoutMs = 1500;
  await assert.rejects(runContext(request, undefined, slow.file), (error) => error.status === 503 && error.toPublic().details.reason === "timeout");
  assert.ok(!isAlive(slow.pids()[0]));
  CONTEXT_LIMITS.timeoutMs = 60_000;
  CONTEXT_LIMITS.maxOutputBytes = 1000;
  const loud = setting(t, "const more = () => process.stdout.write('x'.repeat(65536), more); more();");
  await assert.rejects(runContext(request, undefined, loud.file), (error) => error.toPublic().code === "BUDGET_EXCEEDED");
  assert.ok(!isAlive(loud.pids()[0]));
});

test("when the page goes away it ends, also one that has not begun; and two run at once, no more", async (t) => {
  const { file, pids } = setting(t, BUSY);
  const pages = Array.from({ length: 4 }, () => new AbortController());
  const ends = pages.map((page) => runContext(request, page.signal, file).then(() => assert.fail(), (error) => error.toPublic().details.reason));
  await until(() => pids().length === 2);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(pids().length, 2);
  pages[2].abort();
  pages[0].abort();
  assert.equal(await ends[0], "requested");
  assert.equal(await ends[2], "requested");
  await until(() => pids().length === 3);
  for (const page of pages) page.abort();
  assert.deepEqual(await Promise.all(ends), Array(4).fill("requested"));
  assert.equal(pids().length, 3, "the one that gave up never began");
  assert.ok(pids().every((pid) => !isAlive(pid)));
  const quick = setting(t, "process.stdout.write('{}');");
  assert.equal(await runContext(request, undefined, quick.file), "{}", "and the places are free again");
});

test("Studio's program ends by itself when the server is gone, in the middle of its work", { skip: process.platform === "win32" }, async (t) => {
  const { file, pids } = setting(t, "");
  // The watch of the real program, in one that never comes to an end.
  const source = readFileSync(new URL("./studio-context-child.ts", import.meta.url), "utf8");
  const [watch] = /new Worker\(.*$/m.exec(source);
  writeFileSync(file, `import { Worker } from "node:worker_threads"; ${readFileSync(file, "utf8")}\n${watch}\n// The worker has to be up.\nawait new Promise((resolve) => setTimeout(resolve, 300));\n${BUSY}`);
  const server = spawn(process.execPath, ["-e", `require("node:child_process").spawn(process.execPath, [${JSON.stringify(file)}], { stdio: "ignore" }); setInterval(() => {}, 1000);`], { stdio: "ignore" });
  await until(() => pids().length === 1);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  assert.ok(isAlive(pids()[0]), "as long as the server is there it works on");
  server.kill("SIGKILL");
  await until(() => !isAlive(pids()[0]));
});

test("the log says where an unforeseen error happened, and none of the words that it repeats", (t) => {
  const source = readFileSync(new URL("./studio-context-child.ts", import.meta.url), "utf8");
  class StudioError extends Error { code = "INTEGRITY_FAILED"; }
  const logOf = new Function("StudioError", `${stripTypeScriptTypes(/^function logOf[\s\S]*?^}$/m.exec(source)[0])}; return logOf;`)(StudioError);
  const { error } = console;
  const logged = [];
  console.error = (text) => logged.push(text);
  t.after(() => { console.error = error; });
  logOf(new StudioError("A note is damaged.", { cause: new TypeError("MARKED\n    at MARKED") }));
  logOf("MARKED");
  assert.match(logged[0], /^INTEGRITY_FAILED: A note is damaged\.\n\s+at .*studio-context\.test/);
  assert.match(logged[1], /^TypeError\n\s+at .*studio-context\.test/);
  assert.equal(logged.length, 3);
  assert.doesNotMatch(logged.join(), /MARKED/);
});
