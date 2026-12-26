// The execution database (M4-ADR-0047):
//
//   .studio/db/execution.sqlite
//
// It is the only copy of what a person wrote down about the tasks, and of what
// became of them: attempts, and later runs, approvals and receipts, each in a
// migration of the task that needs it. How it is opened, changed and kept in
// line with the log of the deleted tasks is in storage/kept-database.ts.

import { beginDeletions, readDeletions, type Deletions } from "#execution/deletions.ts";
import { DATABASE_DIRECTORY, type ReadHandle, type WriteHandle, defineDatabase, keptDatabase } from "#storage/index.ts";

export type { ReadHandle, WriteHandle };

export const EXECUTION_FILE = `${DATABASE_DIRECTORY}/execution.sqlite`;

export const executionDatabase = defineDatabase({
  name: "execution",
  applicationId: 0x53744501,
  authority: "authoritative",
  migrations: [{
    version: 1,
    name: "tasks, their revisions and dependencies",
    sql: `
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY,
        -- Never changes.
        project_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        -- 'blocked' is not among them: it follows from other tasks and is computed.
        state TEXT NOT NULL CHECK (state IN ('draft', 'ready', 'active', 'review', 'accepted', 'failed', 'cancelled')),
        -- One more with every change of the task, a new revision included.
        state_version INTEGER NOT NULL CHECK (state_version >= 1),
        UNIQUE (project_id, task_id)
      ) STRICT;

      -- What the task says, the newest last. No row is ever changed.
      CREATE TABLE task_revisions (
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        revision INTEGER NOT NULL CHECK (revision >= 1),
        author TEXT NOT NULL CHECK (author = 'human'),
        recorded_at TEXT NOT NULL,
        -- JSON, without the dependencies.
        content TEXT NOT NULL,
        PRIMARY KEY (task_id, revision)
      ) STRICT;

      -- What one revision depends on, always in the same project.
      CREATE TABLE task_edges (
        task_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        ord INTEGER NOT NULL CHECK (ord >= 0),
        type TEXT NOT NULL CHECK (type IN ('requires', 'consumes')),
        -- No foreign key: the task may have been deleted since, and then this one waits until a person revises it.
        target_id TEXT NOT NULL CHECK (target_id <> task_id),
        artifact_kind TEXT CHECK ((artifact_kind IS NOT NULL) = (type = 'consumes')),
        PRIMARY KEY (task_id, revision, ord),
        FOREIGN KEY (task_id, revision) REFERENCES task_revisions(task_id, revision)
      ) STRICT;
    `,
  }, {
    version: 2,
    name: "attempts, their work trees, leases, limits and snapshots",
    sql: `
      -- Counts up for each project and never back, whatever becomes of its attempts.
      CREATE TABLE fences (project_id TEXT PRIMARY KEY, last_fence INTEGER NOT NULL CHECK (last_fence >= 1)) STRICT;

      CREATE TABLE attempts (
        attempt_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        -- The first, second, ... of its task.
        number INTEGER NOT NULL CHECK (number >= 1),
        fence INTEGER NOT NULL CHECK (fence >= 1),
        status TEXT NOT NULL CHECK (status IN ('claimed', 'running', 'failed', 'interrupted', 'cancelled')),
        claimed_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT CHECK ((ended_at IS NULL) = (status IN ('claimed', 'running'))),
        -- JSON: what was there when it was claimed. Never changes.
        basis TEXT NOT NULL,
        UNIQUE (task_id, number),
        UNIQUE (project_id, fence),
        FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, task_id),
        FOREIGN KEY (task_id, revision) REFERENCES task_revisions(task_id, revision)
      ) STRICT;
      CREATE UNIQUE INDEX attempt_live ON attempts(task_id) WHERE status IN ('claimed', 'running');

      -- A Git work tree that Studio makes, one for each attempt. It outlives its task, so nothing here points at one.
      CREATE TABLE workspaces (
        attempt_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        -- Absolute: Git's own directory of the repository, and the work tree.
        repository TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        -- Where in it the project is, with a "/" at the end, or empty.
        prefix TEXT NOT NULL,
        branch TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('making', 'ready', 'removing', 'removed'))
      ) STRICT;

      -- There as long as somebody may be writing in the work tree. Time alone takes none away.
      CREATE TABLE leases (
        attempt_id TEXT PRIMARY KEY REFERENCES workspaces(attempt_id),
        project_id TEXT NOT NULL,
        -- JSON: the process that holds it. Null until one begins, and then the times are, too.
        process TEXT,
        renewed_at TEXT CHECK ((renewed_at IS NULL) = (process IS NULL)),
        expires_at TEXT CHECK ((expires_at IS NULL) = (process IS NULL))
      ) STRICT;

      CREATE TABLE reservations (
        attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id),
        dimension TEXT NOT NULL CHECK (dimension IN ('attempts', 'minutes', 'tokens')),
        reserved INTEGER NOT NULL CHECK (reserved >= 1),
        state TEXT NOT NULL CHECK (state IN ('reserved', 'settled', 'unknown')),
        used INTEGER CHECK (used >= 0 AND (used IS NOT NULL) = (state = 'settled')),
        PRIMARY KEY (attempt_id, dimension)
      ) STRICT;

      -- What an attempt started from, as JSON.
      CREATE TABLE snapshots (attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id), content TEXT NOT NULL) STRICT;
      CREATE TRIGGER snapshot_stays BEFORE UPDATE ON snapshots BEGIN SELECT RAISE(ABORT, 'a snapshot never changes'); END;

      -- What has to happen outside of the database, in this order. Only IDs, so nothing of a task.
      CREATE TABLE outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        topic TEXT NOT NULL CHECK (topic IN ('tree.make', 'tree.remove', 'tree.discard')),
        attempt_id TEXT NOT NULL REFERENCES workspaces(attempt_id),
        created_at TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        done_at TEXT
      ) STRICT;
      CREATE INDEX outbox_pending ON outbox(seq) WHERE done_at IS NULL;

      -- What somebody said whose attempt was no longer his. It changes nothing.
      CREATE TABLE late_reports (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        attempt_id TEXT NOT NULL,
        fence INTEGER NOT NULL,
        received_at TEXT NOT NULL,
        content TEXT NOT NULL
      ) STRICT;
    `,
  }, {
    version: 3,
    name: "runs, their events, and requests to stop",
    sql: `
      -- The same table with one more status, which SQLite can only change by making it anew.
      CREATE TABLE attempts_3 (
        attempt_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        number INTEGER NOT NULL CHECK (number >= 1),
        fence INTEGER NOT NULL CHECK (fence >= 1),
        -- 'completed': its run ended by itself. That proves nothing about the work.
        status TEXT NOT NULL CHECK (status IN ('claimed', 'running', 'completed', 'failed', 'interrupted', 'cancelled')),
        claimed_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT CHECK ((ended_at IS NULL) = (status IN ('claimed', 'running'))),
        basis TEXT NOT NULL,
        UNIQUE (task_id, number),
        UNIQUE (project_id, fence),
        FOREIGN KEY (project_id, task_id) REFERENCES tasks(project_id, task_id),
        FOREIGN KEY (task_id, revision) REFERENCES task_revisions(task_id, revision)
      ) STRICT;
      INSERT INTO attempts_3 SELECT attempt_id, project_id, task_id, revision, number, fence, status, claimed_at, started_at, ended_at, basis FROM attempts;
      DROP TABLE attempts;
      ALTER TABLE attempts_3 RENAME TO attempts;
      CREATE UNIQUE INDEX attempt_live ON attempts(task_id) WHERE status IN ('claimed', 'running');

      -- One session of a host for an attempt. There is one at most, because only one process is ever let in.
      CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts(attempt_id),
        started_at TEXT NOT NULL,
        -- JSON: which host, model and rules.
        profile TEXT NOT NULL,
        -- JSON: exactly what the agent was told.
        handoff TEXT NOT NULL,
        -- The host's own ID and file. What was said is only there.
        session_id TEXT,
        session_path TEXT CHECK ((session_path IS NULL) = (session_id IS NULL)),
        outcome TEXT CHECK (outcome IN ('finished', 'failed', 'cancelled', 'limit', 'interrupted')),
        reason TEXT,
        ended_at TEXT CHECK ((ended_at IS NULL) = (outcome IS NULL))
      ) STRICT;
      CREATE TRIGGER run_stays BEFORE UPDATE OF run_id, attempt_id, started_at, profile, handoff ON runs BEGIN SELECT RAISE(ABORT, 'what a run began with never changes'); END;

      -- What happened in a run, in the order in which it was told. Names what is in the host's session, and repeats nothing of it.
      CREATE TABLE run_events (
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        seq INTEGER NOT NULL CHECK (seq >= 1),
        -- The same for the same event, however often it is told.
        event_key TEXT NOT NULL,
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        PRIMARY KEY (run_id, seq),
        UNIQUE (run_id, event_key)
      ) STRICT;
      CREATE TRIGGER run_event_stays BEFORE UPDATE ON run_events BEGIN SELECT RAISE(ABORT, 'an event never changes'); END;

      -- A person wants an attempt to stop. Whoever works on it looks here.
      CREATE TABLE stop_requests (attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id), requested_at TEXT NOT NULL) STRICT;
    `,
  }],
});

/** Tasks that were deleted since, but are still here. */
export const deletedTasks = (handle: ReadHandle, deleted: Deletions): string[] =>
  handle.all<{ task_id: string }>("SELECT task_id FROM tasks").flatMap(({ task_id: id }) => (deleted.has(id) ? [id] : []));

export const keptExecution = keptDatabase({
  definition: executionDatabase,
  file: EXECUTION_FILE,
  upgradeCommand: "studio task upgrade",
  busyMessage: "Other processes keep deleting tasks.",
  readLog: readDeletions,
  beginLog: beginDeletions,
  differences: (handle, deleted: Deletions) => (deletedTasks(handle, deleted).length > 0 ? { toSettle: true, toErase: true } : null),
  // The work tree of an attempt stays, and with it what says who may be writing there.
  settle: (db, deleted) => db.remove((handle) => {
    for (const id of deletedTasks(handle, deleted)) {
      handle.run("DELETE FROM run_events WHERE run_id IN (SELECT run_id FROM runs JOIN attempts USING (attempt_id) WHERE task_id = ?)", id);
      for (const table of ["runs", "stop_requests", "reservations", "snapshots", "late_reports"]) handle.run(`DELETE FROM ${table} WHERE attempt_id IN (SELECT attempt_id FROM attempts WHERE task_id = ?)`, id);
      for (const table of ["attempts", "task_edges", "task_revisions", "tasks"]) handle.run(`DELETE FROM ${table} WHERE task_id = ?`, id);
    }
  }),
});
