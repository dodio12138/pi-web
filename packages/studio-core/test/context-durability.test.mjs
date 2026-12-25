// ST-301: the context database is authoritative: damage is named, a backup brings
// it back, and neither other processes nor a kill leave anything half done.
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { reply, text } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { StudioError, toStudioError } from "../src/index.ts";
import { CONTEXT_FILE, contextDatabase, listSessions } from "../src/context/index.ts";
import { openDiskStore, rebuildRegistryIndex } from "../src/registry/index.ts";
import { backupDatabase, migrateDatabase, rebuildDatabase, restoreDatabase } from "../src/storage/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { LINES, PLACE, contextSetting, entryIds, rawDatabase } from "./support/contexts.mjs";
import { startWorker } from "./support/databases.mjs";
import { REGISTRY_WORKER, assertSurvivesInterruption } from "./support/logs.mjs";

const command = (...args) => ["command", { args }];
const worker = (t, studioRoot, options, ...work) => startWorker(t, "run", { studioRoot, ...options, work }, REGISTRY_WORKER);

test("ST-301: a damaged, foreign or newer database is an error that names itself, and stays as it is", async (t) => {
  const { at, projects, database, file, assign, record, read } = await contextSetting(t);
  const path = file();
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const good = readFileSync(database);
  const sql = (statements) => { const db = new DatabaseSync(database); db.exec(statements); db.close(); };
  const damages = {
    "not a database": [() => writeFileSync(database, "garbage ".repeat(2000)), "INTEGRITY_FAILED"],
    "cut short": [() => truncateSync(database, 5000), "INTEGRITY_FAILED"],
    empty: [() => truncateSync(database, 0), "RECOVERY_REQUIRED"],
    "gone, but not its journal": [() => { rmSync(database); writeFileSync(`${database}-wal`, "x"); }, "INTEGRITY_FAILED"],
    "without its history": [() => sql("DELETE FROM studio_migrations"), "INTEGRITY_FAILED"],
    newer: [() => sql("INSERT INTO studio_migrations VALUES (2, 'later', 'x', 'x'); PRAGMA user_version = 2"), "UNSUPPORTED_VERSION"],
    "another application": [() => sql("PRAGMA application_id = 1"), "INVALID_SCHEMA"],
  };
  for (const [name, [damage, code]] of Object.entries(damages)) {
    damage();
    const bytes = rawDatabase(database);
    for (const attempt of [() => listSessions({ ...at, projectId: projects.a }), () => listSessions({ ...at, projectId: null }), () => read(sessionId, "a"), () => assign(path, "b"), () => record(sessionId)]) {
      const error = await attempt().then(() => assert.fail(name), (reason) => reason);
      assert.ok(error instanceof StudioError && error.code === code, `${name}: ${error.stack}`);
      assert.ok(error.message.startsWith(`${CONTEXT_FILE}: `) || error.details.documentType === "Database:context", `${name}: ${error.message}`);
    }
    assert.ok(rawDatabase(database).equals(bytes), name);
    for (const suffix of ["-wal", "-shm"]) rmSync(`${database}${suffix}`, { force: true });
    writeFileSync(database, good);
  }
  sql("UPDATE source_events SET payload = '{' WHERE seq = 3");
  assert.ok((await assertCodeAsync(read(sessionId, "a"), "INTEGRITY_FAILED")).message.startsWith(CONTEXT_FILE));
  // SQLite itself keeps a session in one project.
  assert.throws(() => sql("INSERT INTO sessions (session_id, host, host_session_id, project_id, assigned_at, path) SELECT 'x', host, host_session_id, 'y', assigned_at, '/x' FROM sessions"), /UNIQUE/);
});

test("ST-301: no rebuild touches it, and a backup brings back what was recorded", async (t) => {
  const { studioRoot, at, projects, database, file, assign, record, read } = await contextSetting(t);
  const path = file();
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const before = await read(sessionId, "a");
  await rebuildRegistryIndex({ studioRoot, store: openDiskStore(studioRoot) });
  await assertCodeAsync(rebuildDatabase({ path: database, definition: contextDatabase, populate() {} }), "UNSUPPORTED_CAPABILITY");
  assert.deepEqual((await migrateDatabase({ path: database, definition: contextDatabase })).applied, []);
  const backup = join(studioRoot, "backup.sqlite");
  await backupDatabase({ path: database, definition: contextDatabase, target: backup });
  appendFileSync(path, text([reply("a4", "a3")]));
  await record(sessionId);
  rmSync(database);
  await restoreDatabase({ backup, definition: contextDatabase, target: database });
  assert.deepEqual(await read(sessionId, "a"), before);
  assert.equal((await listSessions({ ...at, projectId: projects.a }))[0].state, "grown");
  assert.equal((await record(sessionId)).added, 1);
  assert.deepEqual(entryIds(await read(sessionId, "a")), ["u1", "a1", "u2", "a2", "u3", "a3", "a4"]);
});

test("ST-301: the first assignment survives every failure and a kill at every step", { timeout: 120_000 }, async (t) => {
  const settings = new Map();
  const prepare = async () => {
    const setting = await contextSetting(t, ["a"]);
    settings.set(setting.studioRoot, { ...setting, path: setting.file() });
    return setting.studioRoot;
  };
  const steps = await assertSurvivesInterruption(t, {
    prepare,
    work: (root) => settings.get(root).assign(settings.get(root).path, "a"),
    job: (root) => command("session", "assign", settings.get(root).path, "--project", settings.get(root).projects.a, "--studio", root, "--apply"),
    read: async (root) => String((await listSessions({ ...settings.get(root).at, projectId: null })).length),
    old: "0", next: "1",
  });
  assert.ok(steps.some((step) => step.startsWith("link")));
});

test("ST-301: killed right before a commit, a recording left nothing, and the next one is complete", async (t) => {
  const { studioRoot, projects, file, assign, record, read } = await contextSetting(t);
  const path = file();
  const { sessionId } = await assign(path, "a");
  const stopped = async (...args) => {
    const process = worker(t, studioRoot, { stopAtCommit: true }, command("session", ...args, "--studio", studioRoot, "--apply"));
    await process.next();
    process.go();
    assert.deepEqual(await process.next(), { step: "commit" });
    assert.equal((await process.kill()).signal, "SIGKILL");
  };
  await stopped("record", sessionId);
  assert.equal((await read(sessionId, "a")).events.length, 0);
  assert.equal((await record(sessionId)).added, 7);
  await stopped("assign", path, "--project", projects.b);
  assert.equal((await read(sessionId, "a")).events.length, 7, "neither closed there nor begun here");
  await stopped("remove", sessionId);
  assert.equal((await read(sessionId, "a")).events.length, 7);
});

test("ST-301: processes that assign and record at once, while the file grows, record everything once", { timeout: 60_000 }, async (t) => {
  const { studioRoot, at, projects, file, assign, record, read } = await contextSetting(t);
  const path = file();
  const { a, b } = projects;
  const together = async (...commands) => {
    const processes = commands.map((args) => worker(t, studioRoot, {}, ...args.map((one) => command("session", ...one, "--studio", studioRoot, "--apply", "--json"))));
    for (const process of processes) await process.next();
    for (const process of processes) process.go();
    return processes;
  };
  const results = async (processes) => (await Promise.all(processes.map((process) => process.next()))).flat().map(({ code, text: written }) => ({ code, ...JSON.parse(written) }));
  const assigned = await results(await together([["assign", path, "--project", a]], [["assign", path, "--project", b]], [["assign", path, "--project", a]]));
  assert.deepEqual(assigned.map(({ code }) => code), [0, 0, 0]);
  assert.equal((await listSessions({ ...at, projectId: a })).length + (await listSessions({ ...at, projectId: b })).length, 1);

  const { sessionId } = await assign(path, "a");
  const recording = await together(...[0, 1, 2].map(() => Array(12).fill(["record", sessionId])));
  const lines = Array.from({ length: 60 }, (_, index) => text([reply(`n${index}`, index === 0 ? "a3" : `n${index - 1}`)]));
  for (const line of lines) {
    appendFileSync(path, line.slice(0, 50));
    await new Promise((resolve) => setTimeout(resolve, 2));
    appendFileSync(path, line.slice(50));
  }
  const outcomes = await results(recording);
  // Giving way ten times in a row is allowed, and says that trying again helps.
  assert.deepEqual(outcomes.filter(({ code, recording, error }) => (code === 0 ? recording.status === "stale" : !error.retryable)), []);
  await record(sessionId);
  const { events } = await read(sessionId, "a");
  assert.deepEqual(entryIds({ events }), [...LINES.slice(1).map(({ id }) => id), ...lines.map((_, index) => `n${index}`)]);
});

test("ST-301: another process that was faster is noticed, not overwritten", async (t) => {
  const { at, file, assign, record, read } = await contextSetting(t);
  const path = file();
  const { sessionId } = await assign(path, "a");
  let turns = 0;
  /** While this process has read the file, `other` happens. */
  const racing = (other) => ({ ...at.host, open: async (where) => {
    const opened = await at.host.open(where);
    if (turns++ === 0) await other();
    return opened;
  } });
  const result = await record(sessionId, { host: racing(async () => { appendFileSync(path, text([reply("a4", "a3")])); await record(sessionId); }) });
  assert.deepEqual([result.status, result.events, turns], ["unchanged", 8, 2]);
  turns = 0;
  appendFileSync(path, text([reply("a5", "a4")]));
  await assertCodeAsync(record(sessionId, { host: racing(() => assign(path, "b")) }), "SOURCE_UNAVAILABLE");
  assert.equal((await read(sessionId)).events.length, 8);
  let extra = 0;
  await assign(path, "a");
  const grow = () => { appendFileSync(path, text([reply(`e${extra}`, extra === 0 ? "a5" : `e${extra - 1}`)])); extra += 1; };
  const endless = { ...at.host, open: async (where) => {
    grow();
    const opened = await at.host.open(where);
    grow();
    await record(sessionId);
    return opened;
  } };
  assert.equal((await assertCodeAsync(record(sessionId, { host: endless }), "SOURCE_UNAVAILABLE")).retryable, true);
});

test("ST-301: errors hold no path, whatever goes wrong with the Studio's own files", async (t) => {
  const { studioRoot, database, file, assign } = await contextSetting(t);
  const path = file();
  mkdirSync(dirname(database));
  mkdirSync(database);
  for (const attempt of [() => assign(path, "a"), () => listSessions({ studioRoot, projectId: null })]) {
    const error = toStudioError(await attempt().then(() => assert.fail("expected an error"), (reason) => reason));
    assert.equal(error.code, "SOURCE_UNAVAILABLE");
    assert.doesNotMatch(JSON.stringify(error), new RegExp(`${PLACE}|studio-storage`));
  }
  rmSync(database, { recursive: true });
  copyFileSync(path, join(studioRoot, "elsewhere"));
  renameSync(dirname(database), join(studioRoot, "db"));
  writeFileSync(dirname(database), "a file");
  await assertCodeAsync(assign(path, "a"), "INVALID_SCHEMA");
  assert.ok(existsSync(join(studioRoot, "db")));
});
