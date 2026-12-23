// One command per process; see startWorker() in databases.mjs.
import { writeSync } from "node:fs";
import { once } from "node:events";
import { StudioError } from "../../src/index.ts";
import { backupDatabase, migrateDatabase, openDatabase, rebuildDatabase } from "../../src/storage/index.ts";
import { claimTask, consumeOnce, consumerProof, countEffect, dispatchOutbox, endAttempt, executionProof } from "../../src/storage/proof/execution.ts";
import { notes, wrappedDriver } from "./databases.mjs";

const [command, json] = process.argv.slice(2);
const options = JSON.parse(json);
const report = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
const execution = () => openDatabase({ path: options.path, definition: executionProof, busyTimeoutMs: 20_000 });
async function ready() {
  report("ready");
  await once(process.stdin, "data");
  process.stdin.pause();
}
/** Stops the whole process where it stands, for the parent to kill. */
function hang(value) {
  report(value);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
async function outcome(work) {
  try {
    return { ok: await work() };
  } catch (error) {
    return { error: error instanceof StudioError ? error.code : String(error?.stack) };
  }
}

const commands = {
  async claim() {
    const db = execution();
    await ready();
    report(options.claims.map((claim) => claimTask(db, claim)));
  },
  /** Claims and ends one task until it has won `rounds` times. */
  async cycle() {
    const db = execution();
    await ready();
    const fences = [];
    while (fences.length < options.rounds) {
      const { state_version: stateVersion } = db.read((handle) => handle.get("SELECT state_version FROM tasks WHERE task_id = ?", options.taskId));
      const claim = claimTask(db, { ...options, stateVersion });
      if (claim.status !== "claimed") continue;
      fences.push(claim.fence);
      endAttempt(db, { ...claim, status: "interrupted" });
    }
    report(fences);
  },
  /** Claims and ends until killed. */
  async write() {
    const db = execution();
    report("writing");
    for (;;) {
      const { state_version: stateVersion } = db.read((handle) => handle.get("SELECT state_version FROM tasks WHERE task_id = ?", options.taskId));
      endAttempt(db, { ...claimTask(db, { ...options, stateVersion }), status: "interrupted" });
    }
  },
  async migrate() {
    const definition = notes(options.versions);
    await ready();
    report(await outcome(() => migrateDatabase({ ...options, definition })));
  },
  /** Stops right before the migration commits. */
  async migrateAndHang() {
    const driver = wrappedDriver({ exec: (sql) => { if (sql === "COMMIT") hang("before commit"); } });
    await migrateDatabase({ ...options, definition: notes(options.versions), driver });
  },
  /** Stops with the pages copied but nothing published. */
  async backupAndHang() {
    const driver = wrappedDriver({ backup: async (copy) => { await copy(); hang("copied"); } });
    await backupDatabase({ path: options.path, target: options.target, definition: notes(2), driver });
  },
  /** Stops inside a claim's transaction or right after its commit. */
  async claimAndHang() {
    const driver = wrappedDriver({
      // A tiny cache makes SQLite write uncommitted pages to the WAL.
      opened: (connection) => connection.exec("PRAGMA cache_size = 5"),
      exec: (sql) => { if (sql === "COMMIT" && options.at === "beforeCommit") hang("before commit"); },
    });
    const db = openDatabase({ path: options.path, definition: executionProof, driver });
    if (options.at === "beforeCommit") {
      db.transaction((handle) => {
        handle.run("UPDATE tasks SET state = 'active', state_version = state_version + 1");
        for (let index = 0; index < 2000; index += 1) handle.run("INSERT INTO outbox (event_id, topic, payload_ref) VALUES (?, 'lost', ?)", `lost-${index}`, "x".repeat(500));
      });
    }
    claimTask(db, options.claim);
    hang("after commit");
  },
  /** Lets the consumer apply the event, then stops before the outbox learns of it. */
  async deliverAndHang() {
    const consumer = openDatabase({ path: options.consumerPath, definition: consumerProof });
    await dispatchOutbox(execution(), (event) => {
      consumeOnce(consumer, event, (handle) => countEffect(handle, event.topic));
      hang(event.eventId);
    });
  },
  async openAndClose() {
    await ready();
    report(await outcome(() => {
      for (let index = 0; index < options.rounds; index += 1) {
        const db = execution();
        db.transaction((handle) => handle.run("INSERT INTO outbox (event_id, topic, payload_ref) VALUES (?, 'x', 'x')", `${process.pid}-${index}`));
        db.close();
      }
    }));
  },
  async rebuild() {
    const definition = notes(3, { authority: "rebuildable" });
    await ready();
    report(await outcome(() => rebuildDatabase({ path: options.path, definition, populate: (handle) => { handle.run("INSERT INTO notes (body) VALUES ('rebuilt')"); } })));
  },
};
await commands[command]();
