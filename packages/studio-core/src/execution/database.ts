// The execution database (M4-ADR-0047):
//
//   .studio/db/execution.sqlite
//
// It is the only copy of what a person wrote down about the tasks, and of what
// became of them: attempts, runs, approvals, results, receipts and workflows, each in a
// migration of the task that needed it. How it is opened, changed and kept in
// line with the log of the deleted tasks is in storage/kept-database.ts.

import { AsyncLocalStorage } from "node:async_hooks";
import { createId } from "#protocol/ids.ts";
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
  }, {
    version: 4,
    name: "commands of a run, and what a person said to them",
    sql: `
      -- One command that an agent wanted to run, once. What it was allowed by stands beside it.
      CREATE TABLE operations (
        operation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES runs(run_id),
        -- The host's own ID of the call.
        call_id TEXT NOT NULL,
        -- JSON: all that is shown, written down and started, and its digest.
        content TEXT NOT NULL,
        digest TEXT NOT NULL,
        rule TEXT NOT NULL,
        marks TEXT NOT NULL,
        asked_at TEXT NOT NULL,
        -- 'dropped': it was not run, and never will be. 'unknown': it was let begin, and nobody knows how far it came.
        state TEXT NOT NULL CHECK (state IN ('waiting', 'approved', 'denied', 'dropped', 'running', 'ended', 'unknown')),
        answer TEXT CHECK (answer IN ('once', 'run', 'no')),
        note TEXT CHECK (note IS NULL OR answer IS NOT NULL),
        answered_at TEXT CHECK ((answered_at IS NULL) = (answer IS NULL)),
        -- Only what was allowed for the rest of the run can be taken back.
        taken_back_at TEXT CHECK (taken_back_at IS NULL OR answer = 'run'),
        -- The earlier one whose answer counted for this one, too.
        allowed_by TEXT REFERENCES operations(operation_id),
        began_at TEXT CHECK ((began_at IS NOT NULL) = (state IN ('running', 'ended', 'unknown'))),
        -- JSON: the process that was started, so that it is found again.
        process TEXT,
        ended_at TEXT,
        result TEXT CHECK ((result IS NOT NULL) = (state = 'ended'))
      ) STRICT;
      CREATE INDEX operations_waiting ON operations(state) WHERE state = 'waiting';
      CREATE INDEX operations_of_run ON operations(run_id);
      CREATE TRIGGER operation_stays BEFORE UPDATE OF operation_id, run_id, call_id, content, digest, rule, marks, asked_at, allowed_by ON operations BEGIN SELECT RAISE(ABORT, 'what was asked for never changes'); END;
      CREATE TRIGGER answer_stays BEFORE UPDATE OF answer, note, answered_at ON operations WHEN OLD.answer IS NOT NULL OR OLD.state <> 'waiting' BEGIN SELECT RAISE(ABORT, 'an answer never changes'); END;
      CREATE TRIGGER operation_steps BEFORE UPDATE OF state ON operations
        WHEN NOT ((OLD.state = 'waiting' AND ((NEW.state = 'approved' AND NEW.answer IN ('once', 'run')) OR (NEW.state = 'denied' AND NEW.answer = 'no') OR NEW.state = 'dropped'))
          OR (OLD.state = 'approved' AND NEW.state IN ('running', 'dropped')) OR (OLD.state = 'running' AND NEW.state IN ('ended', 'unknown', 'dropped')))
        BEGIN SELECT RAISE(ABORT, 'a command begins once'); END;
    `,
  }, {
    version: 5,
    name: "results, receipts, and what a person decided about them",
    sql: `
      -- 'check': Studio runs the checks of the task in the work tree of an attempt that has ended.
      ALTER TABLE leases ADD COLUMN work TEXT NOT NULL DEFAULT 'run' CHECK (work IN ('run', 'check'));

      -- The same table with one more topic.
      CREATE TABLE outbox_5 (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        topic TEXT NOT NULL CHECK (topic IN ('tree.make', 'tree.remove', 'tree.discard', 'refs.drop')),
        attempt_id TEXT NOT NULL REFERENCES workspaces(attempt_id),
        created_at TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        done_at TEXT
      ) STRICT;
      INSERT INTO outbox_5 SELECT seq, event_id, topic, attempt_id, created_at, tries, done_at FROM outbox;
      DROP TABLE outbox;
      ALTER TABLE outbox_5 RENAME TO outbox;
      CREATE INDEX outbox_pending ON outbox(seq) WHERE done_at IS NULL;

      -- What exactly an attempt has made: a commit that Studio made, and what it changes. The same files give the same commit.
      CREATE TABLE results (
        result_id TEXT PRIMARY KEY,
        attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id),
        commit_id TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        digest TEXT NOT NULL,
        content TEXT NOT NULL
      ) STRICT;
      CREATE INDEX results_of_attempt ON results(attempt_id);
      CREATE TRIGGER result_stays BEFORE UPDATE ON results BEGIN SELECT RAISE(ABORT, 'a result never changes'); END;

      -- One look at one criterion of the task, for one result. Written before it begins, and once more when it has ended.
      CREATE TABLE receipts (
        receipt_id TEXT PRIMARY KEY,
        result_id TEXT NOT NULL REFERENCES results(result_id),
        criterion_id TEXT NOT NULL,
        -- JSON: what was checked, against what, by which rules, and where.
        subject TEXT NOT NULL,
        began_at TEXT NOT NULL,
        -- JSON: the process that was started, so that it is found again.
        process TEXT,
        state TEXT NOT NULL CHECK (state IN ('running', 'passed', 'failed', 'couldNotRun')),
        ended_at TEXT CHECK ((ended_at IS NULL) = (state = 'running')),
        content TEXT CHECK ((content IS NULL) = (state = 'running'))
      ) STRICT;
      CREATE INDEX receipts_of_result ON receipts(result_id);
      CREATE TRIGGER receipt_stays BEFORE UPDATE ON receipts
        WHEN OLD.state <> 'running' OR NEW.receipt_id <> OLD.receipt_id OR NEW.result_id <> OLD.result_id OR NEW.criterion_id <> OLD.criterion_id OR NEW.subject <> OLD.subject OR NEW.began_at <> OLD.began_at
        BEGIN SELECT RAISE(ABORT, 'a receipt never changes'); END;

      -- What a person decided about the work of an attempt, in this order.
      CREATE TABLE decisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        attempt_id TEXT NOT NULL REFERENCES attempts(attempt_id),
        -- Null when it was sent back without anybody having made a result of it.
        result_id TEXT REFERENCES results(result_id),
        decision TEXT NOT NULL CHECK (decision IN ('accepted', 'sentBack')),
        author TEXT NOT NULL CHECK (author = 'human'),
        decided_at TEXT NOT NULL,
        -- JSON. Accepted: the receipts that counted. Sent back: the person's words, and whether the next attempt goes on from there.
        content TEXT NOT NULL,
        CHECK (result_id IS NOT NULL OR decision = 'sentBack'),
        FOREIGN KEY (task_id, revision) REFERENCES task_revisions(task_id, revision)
      ) STRICT;
      CREATE INDEX decisions_of_task ON decisions(task_id);
      CREATE TRIGGER decision_stays BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, 'a decision never changes'); END;
    `,
  }, {
    version: 6,
    name: "workflows: what was agreed to, and what cannot be told from the tasks",
    sql: `
      -- Where one stands is computed. Only IDs, names of steps and numbers, so nothing of a task.
      CREATE TABLE workflows (
        workflow_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        -- JSON: its steps, its tasks and their revisions, the model, and how much was agreed to.
        content TEXT NOT NULL,
        digest TEXT NOT NULL,
        paused_at TEXT,
        cancel_requested_at TEXT,
        -- Only when it is known that nothing of it is running any more.
        cancelled_at TEXT CHECK (cancelled_at IS NULL OR cancel_requested_at IS NOT NULL),
        -- JSON: the one process that drives it, so that it is known again.
        driver TEXT,
        heard_at TEXT CHECK ((heard_at IS NULL) = (driver IS NULL))
      ) STRICT;
      CREATE INDEX workflows_of_project ON workflows(project_id);
      CREATE TRIGGER workflow_stays BEFORE UPDATE OF workflow_id, project_id, started_at, content, digest ON workflows BEGIN SELECT RAISE(ABORT, 'what was agreed to never changes'); END;

      -- The attempts that a workflow has claimed, written with the claim.
      CREATE TABLE workflow_attempts (
        attempt_id TEXT PRIMARY KEY REFERENCES attempts(attempt_id),
        workflow_id TEXT NOT NULL REFERENCES workflows(workflow_id),
        claimed_as TEXT NOT NULL CHECK (claimed_as IN ('first', 'retry', 'again'))
      ) STRICT;

      -- A person allows one more attempt at a task, as things stood then.
      CREATE TABLE workflow_permits (
        workflow_id TEXT NOT NULL REFERENCES workflows(workflow_id),
        task_id TEXT NOT NULL REFERENCES tasks(task_id),
        place TEXT NOT NULL,
        given_at TEXT NOT NULL,
        PRIMARY KEY (workflow_id, task_id, place)
      ) STRICT;

      -- Why the driver could not go on with a step, where only trying tells. It counts for this very action.
      CREATE TABLE workflow_halts (
        workflow_id TEXT NOT NULL REFERENCES workflows(workflow_id),
        step_id TEXT NOT NULL,
        content TEXT NOT NULL,
        halted_at TEXT NOT NULL,
        PRIMARY KEY (workflow_id, step_id)
      ) STRICT;
    `,
  }, {
    version: 7,
    name: "what a page has asked for, so that it is done once",
    sql: `
      -- Written with the first change that it makes. No words, only the digest of them.
      CREATE TABLE requests (
        request_id TEXT PRIMARY KEY,
        digest TEXT NOT NULL,
        -- Which of those who brought the same request has done it.
        token TEXT NOT NULL,
        asked_at TEXT NOT NULL
      ) STRICT;
    `,
  }],
});

/** Tasks that were deleted since, but are still here. */
export const deletedTasks = (handle: ReadHandle, deleted: Deletions): string[] =>
  handle.all<{ task_id: string }>("SELECT task_id FROM tasks").flatMap(({ task_id: id }) => (deleted.has(id) ? [id] : []));

const kept = keptDatabase({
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
      // What kept its results in the repositories goes, too: see steps.ts.
      for (const { attempt_id: attemptId } of handle.all<{ attempt_id: string }>("SELECT attempt_id FROM attempts WHERE task_id = ? AND started_at IS NOT NULL", id)) {
        handle.run("INSERT INTO outbox (event_id, topic, attempt_id, created_at) VALUES (?, 'refs.drop', ?, ?)", createId("event"), attemptId, new Date().toISOString());
      }
      handle.run("DELETE FROM decisions WHERE task_id = ?", id);
      handle.run("DELETE FROM receipts WHERE result_id IN (SELECT result_id FROM results JOIN attempts USING (attempt_id) WHERE task_id = ?)", id);
      for (const table of ["operations", "run_events"]) handle.run(`DELETE FROM ${table} WHERE run_id IN (SELECT run_id FROM runs JOIN attempts USING (attempt_id) WHERE task_id = ?)`, id);
      for (const table of ["workflow_attempts", "results", "runs", "stop_requests", "reservations", "snapshots", "late_reports"]) handle.run(`DELETE FROM ${table} WHERE attempt_id IN (SELECT attempt_id FROM attempts WHERE task_id = ?)`, id);
      for (const table of ["workflow_permits", "attempts", "task_edges", "task_revisions", "tasks"]) handle.run(`DELETE FROM ${table} WHERE task_id = ?`, id);
    }
  }),
});

/** Runs at the start of every transaction that changes something for a request: see requests.ts. */
export const requested = new AsyncLocalStorage<(handle: WriteHandle) => void>();
export const keptExecution: typeof kept = {
  ...kept,
  change(studioRoot, work, after) {
    const note = requested.getStore();
    return kept.change(studioRoot, note ? (handle, log) => { note(handle); return work(handle, log); } : work, after);
  },
};
