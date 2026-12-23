// ST-005: whatever goes wrong with the solver program has its own result, and
// is never taken for "there is no solution". The programs here are fakes.
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { SOLVER_PROTOCOL, decodeSolverAnswer, prepare, processSolver, resolveProject } from "../src/resolver/index.ts";
import { project, request, snapshot } from "./support/catalogs.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { solver, solverTest } from "./support/solver.mjs";

const REQUEST = request(snapshot({ "a@1.0.0": {}, "a@1.1.0": { requires: { b: "*" } }, "b@1.0.0": {} }), project({ a: "*" }));
const HEADER = { protocol: SOLVER_PROTOCOL, solver: "fake", steps: 1, solves: 1 };
const CORE = { roots: [0], edges: [], exclusions: [], minimal: true };
/** Positions are by resource key, so ask the request which package is `a`. */
const { solverRequest } = prepare(REQUEST);
const good = { ...HEADER, status: "solved", selected: solverRequest.packages.map(() => 0) };

let count = 0;
/** A program that runs this JavaScript. `answer` writes a value; `input` is what it was sent. */
function program(t, body) {
  const path = join(temporaryDirectory(t), `fake-${count++}.cjs`);
  writeFileSync(path, `#!${process.execPath}\nconst answer = (value) => process.stdout.write(typeof value === "string" ? value : JSON.stringify(value));\n`
    + `const fs = require("node:fs");\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}
const run = (command, options = {}, { signal } = {}) => resolveProject(REQUEST, { solver: processSolver({ command, ...options }), signal });

function assertFailure(result, solverFailure, code, details) {
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(result.solverFailure, solverFailure, JSON.stringify(result));
  assert.equal(result.error.code, code);
  if (details) assert.deepEqual(result.error.details, details);
  assert.equal(result.explanation, undefined);
}

test("a program that cannot be started is a missing capability", async (t) => {
  const directory = temporaryDirectory(t);
  const plain = join(directory, "plain");
  writeFileSync(plain, "not a program");
  for (const command of [join(directory, "nowhere"), plain, directory]) assertFailure(await run(command), "missing", "UNSUPPORTED_CAPABILITY", { capability: "resolver.solver" });
  assert.throws(() => processSolver({ command: "studio-solver" }), TypeError, "PATH is never searched");
});

test("a program that fails says nothing about the project, whatever it printed before", async (t) => {
  const refusal = { ...HEADER, status: "unsolvable", blockedBy: [], core: CORE };
  for (const body of ["process.exit(3);", `answer(${JSON.stringify(refusal)}); process.exitCode = 1;`, "process.kill(process.pid, 'SIGSEGV'); setTimeout(() => {}, 1e5);", "throw new Error('secret');", `answer(${JSON.stringify(good)}); process.exitCode = 1;`]) {
    const result = await run(program(t, body));
    assertFailure(result, "crashed", "UNKNOWN");
    assert.doesNotMatch(JSON.stringify(result), /secret|fake-/);
  }
});

test("an answer is used only if it is exactly one for this request", async (t) => {
  const unsolvable = { ...HEADER, status: "unsolvable", blockedBy: [], core: CORE };
  const bad = [
    "", "{", "null", "[]", "garbage", `${JSON.stringify(good)}{}`, "\ufeff{}", `{"status":"solved",${JSON.stringify(good).slice(1)}`,
    { ...good, extra: 1 }, { ...good, protocol: "1" }, { ...good, protocol: undefined }, { ...good, status: "maybe" }, { ...good, steps: -1 },
    { ...good, selected: [0] }, { ...good, selected: [0, 99] }, { ...good, selected: [0, "0"] }, { ...good, selected: [0, 0.5] },
    { ...unsolvable, core: undefined }, { ...unsolvable, core: { ...CORE, roots: [] } }, { ...unsolvable, core: { ...CORE, roots: [7] } }, { ...unsolvable, core: { ...CORE, edges: [7] } },
    { ...unsolvable, core: { ...CORE, exclusions: [0] } }, { ...unsolvable, blockedBy: ["weather"] }, { ...unsolvable, blockedBy: ["cycle"] }, { ...unsolvable, cycle: [[0, 0]] }, { ...unsolvable, blockedBy: ["cycle"], cycle: [[0, 9]] },
  ].map((value) => (typeof value === "string" ? value : JSON.stringify(value)));
  for (const text of bad) assert.deepEqual(decodeSolverAnswer(Buffer.from(text), solverRequest).failure, "invalidAnswer", text);
  assert.equal(decodeSolverAnswer(Buffer.from([0x22, 0xff, 0x22]), solverRequest).failure, "invalidAnswer");
  for (const answer of [good, unsolvable]) assert.equal(decodeSolverAnswer(Buffer.from(JSON.stringify(answer)), solverRequest).ok, true);
  for (const text of ["", "garbage"]) assertFailure(await run(program(t, `answer(${JSON.stringify(text)});`)), "invalidAnswer", "UNKNOWN");
});

test("a solver of another protocol is named as such", async (t) => {
  for (const [answer, found, direction] of [
    [{ protocol: 2, anything: true }, 2, "newer"],
    [{ ...HEADER, protocol: 2, status: "solved", selected: [0, 0] }, 2, "newer"],
  ]) assertFailure(await run(program(t, `answer(${JSON.stringify(answer)});`)), "protocol", "UNSUPPORTED_VERSION", { documentType: "SolverAnswer", found, supported: 1, direction });
  assertFailure(await run(program(t, `answer(${JSON.stringify({ ...HEADER, status: "unsupportedProtocol" })});`)), "protocol", "UNSUPPORTED_VERSION");
});

test("a solution that is wrong does not get past the verifier", async (t) => {
  const wrong = solverRequest.packages.map((candidates) => (candidates === 2 ? 0 : null)); // a@1.1.0 without b.
  assertFailure(await run(program(t, `answer(${JSON.stringify({ ...good, selected: wrong })});`)), "unverified", "UNKNOWN");
  assertFailure(await run(program(t, `answer(${JSON.stringify({ ...good, selected: [null, null] })});`)), "unverified", "UNKNOWN");
  assertFailure(await run(program(t, `answer(${JSON.stringify({ ...HEADER, status: "invalidRequest", message: "no" })});`)), "rejectedRequest", "UNKNOWN");
});

const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
async function assertGone(path) {
  const pid = Number(readFileSync(path, "utf8"));
  for (let tries = 0; isAlive(pid) && tries < 200; tries++) await delay(10);
  assert.equal(isAlive(pid), false, "the program is gone");
}

test("time out and abort end the program, even one that does not want to end", async (t) => {
  const started = join(temporaryDirectory(t), "pid");
  const stubborn = program(t, `process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(started)}, String(process.pid)); setTimeout(() => {}, 20_000);`);
  // On a busy machine the program may be stopped before it has begun, which would prove nothing.
  for (let timeoutMs = 1000; !existsSync(started); timeoutMs *= 2) {
    assertFailure(await run(stubborn, { timeoutMs }), "timeout", "CANCELLED", { reason: "timeout" });
  }
  await assertGone(started);

  const controller = new AbortController();
  writeFileSync(started, "");
  const pending = run(stubborn, {}, { signal: controller.signal });
  while (readFileSync(started, "utf8") === "") await delay(10);
  controller.abort();
  assertFailure(await pending, "aborted", "CANCELLED", { reason: "requested" });
  await assertGone(started);

  // Aborted before it began: nothing is started at all.
  const never = join(temporaryDirectory(t), "never");
  assertFailure(await run(program(t, `fs.writeFileSync(${JSON.stringify(never)}, "");`), {}, { signal: AbortSignal.abort() }), "aborted", "CANCELLED");
  // The port itself keeps to that too: the abort may come while the request is prepared.
  const port = processSolver({ command: program(t, `fs.writeFileSync(${JSON.stringify(never)}, "");`) });
  assert.deepEqual(await port.solve(solverRequest, { signal: AbortSignal.abort() }), { failure: "aborted" });
  assert.equal(existsSync(never), false);
});

test("input and output are bounded, and a program that does not read is no problem", async (t) => {
  assertFailure(await run(program(t, "const block = 'x'.repeat(65536); const more = () => { while (process.stdout.write(block)); process.stdout.once('drain', more); }; more();"), { maxOutputBytes: 1_000_000 }), "outputTooLarge", "BUDGET_EXCEEDED", { dimension: "solver.outputBytes" });
  assertFailure(await run(program(t, ""), { maxInputBytes: 10 }), "inputTooLarge", "BUDGET_EXCEEDED", { dimension: "solver.inputBytes" });
  const big = { ...solverRequest, first: Array.from({ length: 500_000 }, () => 0) };
  const reply = await processSolver({ command: program(t, `fs.closeSync(0); answer(${JSON.stringify(good)});`) }).solve(big);
  assert.deepEqual(reply.answer, good);
});

test("the program gets the request, no arguments and none of our environment", async (t) => {
  const seen = join(temporaryDirectory(t), "seen");
  process.env.STUDIO_TEST_CANARY = "secret";
  t.after(() => { delete process.env.STUDIO_TEST_CANARY; });
  const result = await run(program(t, `const input = fs.readFileSync(0, "utf8"); fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ input: JSON.parse(input), args: process.argv.slice(2), env: Object.keys(process.env) })); answer(${JSON.stringify(good)});`));
  assert.equal(result.status, "resolved");
  const { input, args, env } = JSON.parse(readFileSync(seen, "utf8"));
  assert.deepEqual([input, args], [solverRequest, []]);
  assert.deepEqual(env.filter((name) => /STUDIO|HOME|PATH|TOKEN|KEY/.test(name)), []);
});

test("a port that throws is a failed solver, not an answer", async () => {
  const result = await resolveProject(REQUEST, { solver: { solve: () => Promise.reject(new Error("secret")) } });
  assertFailure(result, "crashed", "UNKNOWN");
  assert.doesNotMatch(JSON.stringify(result), /secret/);
});

solverTest("the real program speaks this protocol, and refuses another version and a broken request by name", async () => {
  assert.ok("answer" in await solver.solve(solverRequest));
  assert.equal((await solver.solve({ ...solverRequest, protocol: 2 })).failure, "protocol");
  assert.equal((await solver.solve({ ...solverRequest, roots: [{ target: 9, allowed: [] }] })).answer.status, "invalidRequest");
  assert.equal((await solver.solve({ ...solverRequest, surprise: 1 })).answer.status, "invalidRequest");
});
