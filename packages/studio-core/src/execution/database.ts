// The execution database (M4-ADR-0047):
//
//   .studio/db/execution.sqlite
//
// It is the only copy of what a person wrote down about the tasks. Later it
// also holds what became of them: attempts, runs, approvals and receipts, each
// in a migration of the task that needs it. How it is opened, changed and kept
// in line with the log of the deleted tasks is in storage/kept-database.ts.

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
  settle: (db, deleted) => db.remove((handle) => {
    for (const id of deletedTasks(handle, deleted)) for (const table of ["task_edges", "task_revisions", "tasks"]) handle.run(`DELETE FROM ${table} WHERE task_id = ?`, id);
  }),
});
