import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { isStudioSolverFound, readStudioSettings, studioSolver, writeStudioSettings } = await jiti.import("./studio-settings.ts");
const { StudioRequestError, answerStudio, studioErrorStatus } = await jiti.import("./studio-http.ts");

const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-studio-settings-")));
test.after(() => rmSync(base, { recursive: true, force: true }));

test("no file is off, a file is read back, and a damaged one is an error that leaves it as it is", () => {
  const path = join(base, "agent", "pi-web-studio.json");
  assert.equal(readStudioSettings(path), null);
  assert.ok(!existsSync(join(base, "agent")));
  const settings = { enabled: true, studioRoot: "/somewhere/studio", solverPath: "/somewhere/solver" };
  writeStudioSettings(settings, path);
  assert.deepEqual(readStudioSettings(path), settings);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).schemaVersion, 1);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(base, "agent")), ["pi-web-studio.json"], "no temporary file is left");

  const sound = { schemaVersion: 1, enabled: false, studioRoot: "/x" };
  for (const text of [
    "", "{", "null", "[]", "{}", JSON.stringify({ ...sound, schemaVersion: 2 }), JSON.stringify({ ...sound, enabled: "yes" }), JSON.stringify({ ...sound, studioRoot: "x" }),
    JSON.stringify({ ...sound, studioRoot: undefined }), JSON.stringify({ ...sound, solverPath: "solver" }), JSON.stringify({ ...sound, solverPath: null }), JSON.stringify({ ...sound, more: 1 }), " ".repeat(70_000),
  ]) {
    writeFileSync(path, text);
    assert.throws(() => readStudioSettings(path), (error) => error instanceof StudioRequestError && error.status === 500 && error.code === "INTEGRITY_FAILED" && !error.message.includes(base), text.slice(0, 80));
    assert.equal(readFileSync(path, "utf8"), text);
  }
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => readStudioSettings(path), StudioRequestError, "a directory");
});

test("the solver is the configured one, the environment's, or the checkout's, and never another than was configured", () => {
  const program = join(base, "solver");
  writeFileSync(program, "");
  assert.deepEqual(studioSolver({ solverPath: "/a/solver" }, { STUDIO_SOLVER_PATH: program }), { path: "/a/solver", from: "settings" });
  assert.deepEqual(studioSolver({}, { STUDIO_SOLVER_PATH: program }), { path: program, from: "environment" });
  const { path, from } = studioSolver(null, {});
  assert.equal(from, "checkout");
  assert.ok(path.startsWith(join(process.cwd(), "packages/studio-solver/target/release/")));
  assert.equal(isStudioSolverFound({ path: program }), false, "it cannot be run");
  chmodSync(program, 0o755);
  assert.equal(isStudioSolverFound({ path: program }), true);
  assert.equal(isStudioSolverFound({ path: base }), false, "a directory");
  assert.equal(isStudioSolverFound({ path: join(base, "none") }), false);
});

test("an unexpected error is a 500 without its text, and a held lock is a conflict", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const request = new Request("http://localhost/api/studio/x", { headers: { host: "localhost" } });
  const answer = await answerStudio(request, () => null, async () => { throw new Error(`ENOENT: ${base}/secret`); });
  assert.equal(answer.status, 500);
  assert.deepEqual(await answer.json(), { error: { code: "UNKNOWN", message: "Something went wrong in Studio. The server's log says more.", details: {} } });
  assert.match(String(log.mock.calls[0].arguments[1]), /secret/, "the log has it");

  const status = (code, details = {}) => studioErrorStatus({ code, message: "x", details });
  assert.deepEqual([status("SOURCE_UNAVAILABLE", { reason: "busy" }), status("SOURCE_UNAVAILABLE", { reason: "unreachable" })], [409, 503]);
  assert.deepEqual(["PLAN_STALE", "DIRTY_CONFLICT", "NOT_FOUND_OR_DENIED", "UNSATISFIABLE"].map((code) => status(code)), [409, 409, 404, 422]);
});
