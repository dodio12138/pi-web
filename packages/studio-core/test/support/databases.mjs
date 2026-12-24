// Definitions, temporary directories and process control for the storage tests.
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createId } from "../../src/index.ts";
import { defineDatabase, migrateDatabase, nodeSqliteDriver, openDatabase } from "../../src/storage/index.ts";
import { executionProof } from "../../src/storage/proof/execution.ts";

const MIGRATIONS = [
  { version: 1, name: "notes", sql: "CREATE TABLE notes (note_id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT; INSERT INTO notes (body) VALUES ('first');" },
  { version: 2, name: "note tags", sql: "CREATE TABLE tags (note_id INTEGER NOT NULL REFERENCES notes(note_id) ON DELETE CASCADE, tag TEXT NOT NULL) STRICT; INSERT INTO tags SELECT note_id, 'old' FROM notes;" },
  { version: 3, name: "note titles", sql: "ALTER TABLE notes ADD COLUMN title TEXT NOT NULL DEFAULT '';" },
];

/** The notes database as a build that knows `versions` migrations defines it. */
export function notes(versions, { authority = "authoritative", migrations = MIGRATIONS.slice(0, versions) } = {}) {
  return defineDatabase({ name: "notes", applicationId: 0x53745401, authority, migrations });
}

export function temporaryDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "studio-storage-")));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

/** An execution proof database with one project, `tasks` ready tasks and a workspace for each. */
export async function executionDatabase(t, directory, tasks = 1) {
  const path = join(directory, "execution.sqlite");
  await migrateDatabase({ path, definition: executionProof, create: true });
  const db = openDatabase({ path, definition: executionProof });
  t.after(() => db.close());
  const projectId = createId("project");
  const pairs = Array.from({ length: tasks }, () => ({ taskId: createId("task"), workspaceId: createId("workspace") }));
  db.transaction((handle) => {
    handle.run("INSERT INTO projects VALUES (?)", projectId);
    for (const { taskId, workspaceId } of pairs) {
      handle.run("INSERT INTO workspaces (workspace_id, project_id) VALUES (?, ?)", workspaceId, projectId);
      handle.run("INSERT INTO tasks (task_id, project_id, state) VALUES (?, ?, 'ready')", taskId, projectId);
    }
  });
  return { path, db, projectId, pairs };
}

export const one = (db, sql, ...params) => db.read((handle) => Object.values(handle.get(sql, ...params))[0]);

/** Wraps the real driver: `exec` sees every statement first, `open` may use another address for the file. */
export function wrappedDriver({ exec = () => {}, opened = () => {}, address = (path) => path, backup = (run) => run() }) {
  return {
    open(path, options) {
      const real = nodeSqliteDriver.open(address(path), options);
      opened(real);
      const connection = Object.create(real);
      connection.exec = (sql) => {
        exec(sql, real);
        real.exec(sql);
      };
      return connection;
    },
    backup: (source, target) => backup(() => nodeSqliteDriver.backup(source, target)),
  };
}

const WORKER = fileURLToPath(new URL("./db-worker.mjs", import.meta.url));

/** A separate process running one command of db-worker.mjs, or of another script of its kind. It reports JSON lines and is killed when the test ends. */
export function startWorker(t, command, options, script = WORKER) {
  const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", script, command, JSON.stringify(options)], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text) => { stderr += text; });
  child.stdin.on("error", () => {}); // It may be gone already.
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = new Promise((resolve) => { child.once("close", (code, signal) => resolve({ code, signal, stderr })); });
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    return exited;
  };
  t.after(kill);
  return {
    kill,
    exited,
    go: () => child.stdin.write("go\n"),
    async next() {
      const { value, done } = await lines.next();
      if (done) throw new Error(`The worker ended early: ${JSON.stringify(await exited)}`);
      return JSON.parse(value);
    },
  };
}

/** Starts the workers, waits until all are ready, releases them together and returns what each reports. */
export async function race(t, count, command, optionsOf, script = WORKER) {
  const workers = Array.from({ length: count }, (_, index) => startWorker(t, command, optionsOf(index), script));
  for (const worker of workers) await worker.next();
  for (const worker of workers) worker.go();
  return Promise.all(workers.map((worker) => worker.next()));
}
