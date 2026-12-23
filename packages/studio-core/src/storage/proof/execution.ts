// M0 PROOF SCHEMA. It exists to prove claims, fences and the outbox (ST-004A)
// and is not the execution database: no scheduler, budget or service uses it,
// and M4 starts from its own first migration.

import { StudioError } from "#protocol/errors.ts";
import { createId } from "#protocol/ids.ts";
import type { StudioDatabase, WriteHandle } from "#storage/connection.ts";
import { defineDatabase } from "#storage/definition.ts";
import { isConstraint } from "#storage/errors.ts";

export const executionProof = defineDatabase({
  name: "m0ExecutionProof",
  applicationId: 0x53744d01,
  authority: "authoritative",
  migrations: [{
    version: 1,
    name: "tasks, attempts and outbox",
    sql: `
      CREATE TABLE projects (project_id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE workspaces (
        workspace_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id),
        -- Kept here, not derived from attempts, so it never goes back when attempts are removed.
        last_fence INTEGER NOT NULL DEFAULT 0 CHECK (last_fence >= 0),
        UNIQUE (workspace_id, project_id)
      ) STRICT;
      CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id),
        state TEXT NOT NULL CHECK (state IN ('ready', 'active', 'review')),
        state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
        UNIQUE (task_id, project_id)
      ) STRICT;
      CREATE TABLE attempts (
        attempt_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, workspace_id TEXT NOT NULL,
        fence INTEGER NOT NULL CHECK (fence >= 1),
        status TEXT NOT NULL CHECK (status IN ('claimed', 'running', 'waiting', 'stopping', 'completed', 'interrupted')),
        -- Both through the project: a task cannot be claimed into another project's workspace.
        FOREIGN KEY (task_id, project_id) REFERENCES tasks(task_id, project_id),
        FOREIGN KEY (workspace_id, project_id) REFERENCES workspaces(workspace_id, project_id),
        UNIQUE (workspace_id, fence)
      ) STRICT;
      CREATE UNIQUE INDEX attempt_live_writer ON attempts(workspace_id) WHERE status IN ('claimed', 'running', 'waiting', 'stopping');
      CREATE TABLE late_reports (
        report_id INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL, fence INTEGER NOT NULL, reported_status TEXT NOT NULL
      ) STRICT;
      CREATE TABLE outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE, topic TEXT NOT NULL, payload_ref TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1))
      ) STRICT;
      CREATE INDEX outbox_pending ON outbox(seq) WHERE delivered = 0;
    `,
  }],
});

export type ClaimResult =
  | { status: "claimed"; attemptId: string; fence: number; stateVersion: number }
  /** Somebody changed the task since it was read; `workspaceBusy`: its workspace has a live writer. */
  | { status: "stale" | "workspaceBusy" };

function enqueue(handle: WriteHandle, topic: string, payloadRef: string): void {
  handle.run("INSERT INTO outbox (event_id, topic, payload_ref) VALUES (?, ?, ?)", createId("event"), topic, payloadRef);
}

/** Compare-and-swap on the task, the next fence, the attempt and its event: together or not at all. */
export function claimTask(db: StudioDatabase, claim: { taskId: string; workspaceId: string; stateVersion: number }): ClaimResult {
  const attemptId = createId("attempt");
  try {
    return db.transaction((handle): ClaimResult => {
      const swapped = handle.run(
        "UPDATE tasks SET state = 'active', state_version = state_version + 1 WHERE task_id = ? AND state = 'ready' AND state_version = ?",
        claim.taskId, claim.stateVersion);
      if (swapped !== 1) return { status: "stale" };
      const workspace = handle.get<{ last_fence: number }>("UPDATE workspaces SET last_fence = last_fence + 1 WHERE workspace_id = ? RETURNING last_fence", claim.workspaceId);
      if (!workspace) throw new StudioError("NOT_FOUND_OR_DENIED", {});
      handle.run(
        "INSERT INTO attempts (attempt_id, project_id, task_id, workspace_id, fence, status) SELECT ?, project_id, task_id, ?, ?, 'claimed' FROM tasks WHERE task_id = ?",
        attemptId, claim.workspaceId, workspace.last_fence, claim.taskId);
      enqueue(handle, "attempt.claimed", attemptId);
      return { status: "claimed", attemptId, fence: workspace.last_fence, stateVersion: claim.stateVersion + 1 };
    });
  } catch (error) {
    // Thrown, not returned, so that the swap and the fence above are undone.
    if (isConstraint(error, "unique")) return { status: "workspaceBusy" };
    throw error;
  }
}

/**
 * A worker's last word. It counts only while its attempt is live and its fence
 * is the workspace's newest; otherwise it is recorded and changes nothing.
 */
export function endAttempt(db: StudioDatabase, report: { attemptId: string; fence: number; status: "completed" | "interrupted" }): "accepted" | "late" {
  return db.transaction((handle) => {
    const ended = handle.run(`
      UPDATE attempts SET status = ? WHERE attempt_id = ? AND fence = ? AND status IN ('claimed', 'running', 'waiting', 'stopping')
        AND fence = (SELECT last_fence FROM workspaces WHERE workspaces.workspace_id = attempts.workspace_id)`,
    report.status, report.attemptId, report.fence);
    if (ended !== 1) {
      handle.run("INSERT INTO late_reports (attempt_id, fence, reported_status) VALUES (?, ?, ?)", report.attemptId, report.fence, report.status);
      return "late";
    }
    const moved = handle.run(
      "UPDATE tasks SET state = ?, state_version = state_version + 1 WHERE state = 'active' AND task_id = (SELECT task_id FROM attempts WHERE attempt_id = ?)",
      report.status === "completed" ? "review" : "ready", report.attemptId);
    if (moved !== 1) throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" });
    enqueue(handle, `attempt.${report.status}`, report.attemptId);
    return "accepted";
  });
}

export interface OutboxEvent {
  seq: number;
  eventId: string;
  topic: string;
  payloadRef: string;
}

/**
 * Hands every pending event to `deliver`, in order, and marks it after `deliver`
 * returns. A crash in between delivers it again: at least once, never exactly
 * once. Stops at the first failure, which stays pending, so order is kept.
 */
export async function dispatchOutbox(db: StudioDatabase, deliver: (event: OutboxEvent) => void | Promise<void>): Promise<number> {
  for (let delivered = 0; ; delivered += 1) {
    const event = db.transaction((handle) => {
      const next = handle.get<{ [K in keyof OutboxEvent]: OutboxEvent[K] }>(
        "SELECT seq, event_id AS eventId, topic, payload_ref AS payloadRef FROM outbox WHERE delivered = 0 ORDER BY seq LIMIT 1");
      if (next) handle.run("UPDATE outbox SET attempts = attempts + 1 WHERE seq = ?", next.seq);
      return next;
    });
    if (!event) return delivered;
    await deliver({ ...event });
    db.transaction((handle) => handle.run("UPDATE outbox SET delivered = 1 WHERE seq = ?", event.seq));
  }
}

/** The receiving side, a database of its own: it remembers what it has applied. */
export const consumerProof = defineDatabase({
  name: "m0ConsumerProof",
  applicationId: 0x53744d02,
  authority: "authoritative",
  migrations: [{
    version: 1,
    name: "inbox and one effect",
    sql: `
      CREATE TABLE inbox (event_id TEXT PRIMARY KEY, payload_ref TEXT NOT NULL) STRICT;
      CREATE TABLE effects (topic TEXT PRIMARY KEY, applied INTEGER NOT NULL) STRICT;
    `,
  }],
});

/** Applies an event once however often it arrives: the note and the effect commit together. */
export function consumeOnce(db: StudioDatabase, event: OutboxEvent, apply: (handle: WriteHandle) => void): "applied" | "duplicate" {
  return db.transaction((handle) => {
    if (handle.run("INSERT INTO inbox (event_id, payload_ref) VALUES (?, ?) ON CONFLICT (event_id) DO NOTHING", event.eventId, event.payloadRef) === 1) {
      apply(handle);
      return "applied";
    }
    const known = handle.get<{ payload_ref: string }>("SELECT payload_ref FROM inbox WHERE event_id = ?", event.eventId);
    if (known?.payload_ref !== event.payloadRef) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" });
    return "duplicate";
  });
}

export function countEffect(handle: WriteHandle, topic: string): void {
  handle.run("INSERT INTO effects (topic, applied) VALUES (?, 1) ON CONFLICT (topic) DO UPDATE SET applied = applied + 1", topic);
}
