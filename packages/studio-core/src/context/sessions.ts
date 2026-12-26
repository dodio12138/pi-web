// Which session belongs to which project (M3-ADR-0038). Only a person says so,
// file by file. A session is known by its host's own ID, not by its path, and
// is in one project at a time. Each project has its own record of it, which
// begins with nothing, so none ever holds what another one's record holds.

import { basename, dirname, resolve } from "node:path";
import { endKey, noteDeletion } from "#context/closings.ts";
import { changeContext, eraseDeleted, readContext, type ReadHandle } from "#context/database.ts";
import { StudioError, type PublicError } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { createId, isId, type StudioId } from "#protocol/ids.ts";
import type { BlobDigest } from "#protocol/schema/common.ts";
import type { HostSession, SessionHost, SessionRevision } from "#protocol/session.ts";
import { digestOf } from "#protocol/sha256.ts";
import { readProject } from "#registry/projects.ts";

export interface SessionRow {
  session_id: StudioId<"session">;
  host: string;
  host_session_id: string;
  project_id: StudioId<"project">;
  assigned_at: string;
  ended_at: string | null;
  path: string | null;
  byte_length: number | null;
  digest: BlobDigest | null;
  recorded_at: string | null;
}

export const revisionOf = ({ byte_length: byteLength, digest }: SessionRow): SessionRevision | null =>
  (byteLength === null || digest === null ? null : { byteLength, digest });

const COUNTS = `(SELECT count(*) FROM source_events WHERE session_id = sessions.session_id) AS events,
  (SELECT count(*) FROM branches WHERE session_id = sessions.session_id) AS branches`;

/** The same for what is hidden and what does not exist. */
export const hidden = () => new StudioError("NOT_FOUND_OR_DENIED", {});

/**
 * The one place that decides who may see a session: the project it is in now,
 * and `null`, the Studio's owner, who sees every record. A grant between
 * projects opens libraries and no session (M1-ADR-0027).
 */
export function sessionFor(handle: ReadHandle, sessionId: string, projectId: StudioId<"project"> | null): SessionRow {
  const row = isId("session", sessionId) ? handle.get<SessionRow>("SELECT * FROM sessions WHERE session_id = ?", sessionId) : undefined;
  if (!row || (projectId !== null && (row.project_id !== projectId || row.ended_at !== null))) throw hidden();
  return row;
}

/** Left out by mistake, a project must not mean the owner. One that is not registered gets the answer that everybody gets for what they may not see. */
export async function assertReader(studioRoot: string, projectId: StudioId<"project"> | null): Promise<void> {
  if (projectId !== null) await readProject(studioRoot, projectId).catch((error: unknown) => { throw error instanceof StudioError && error.code === "NOT_FOUND_OR_DENIED" ? hidden() : error; });
}

/** Reads what belongs to one session, for whom it is asked. */
export async function readFor<T>(
  { studioRoot, projectId, sessionId }: SessionRequest, work: (handle: ReadHandle, row: SessionRow) => T,
): Promise<T> {
  await assertReader(studioRoot, projectId);
  const found = await readContext(studioRoot, (handle) => ({ value: work(handle, sessionFor(handle, sessionId, projectId)) }));
  if (!found) throw hidden();
  return found.value;
}
export interface SessionRequest {
  studioRoot: string;
  /** For whom: a project sees only its own sessions. `null` is the owner of the Studio, and has to be written out. */
  projectId: StudioId<"project"> | null;
  sessionId: StudioId<"session">;
}

/** The record that a project has now of a host's session. Null when it has none, wherever the session is instead. */
export async function findSession({ studioRoot, projectId, host, hostSessionId }: { studioRoot: string; projectId: StudioId<"project">; host: SessionHost; hostSessionId: string }): Promise<StudioId<"session"> | null> {
  await assertReader(studioRoot, projectId);
  const row = await readContext(studioRoot, (handle) => handle.get<Pick<SessionRow, "session_id">>(
    "SELECT session_id FROM sessions WHERE host = ? AND host_session_id = ? AND project_id = ? AND ended_at IS NULL", host.name, hostSessionId, projectId));
  return row?.session_id ?? null;
}

const fileIsGone = (cause: unknown) => new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, {
  message: "The session file is not there, or cannot be read. If it was moved, assign it to the project again from its new place.", cause,
});
/** Work on a session file, for somebody who may know that it exists. */
async function onFile<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw error instanceof StudioError && error.code === "NOT_FOUND_OR_DENIED" ? fileIsGone(error) : error;
  }
}

/** The path of a record's file. */
export function placeOf({ path, host: hostName }: SessionRow, host: SessionHost): string {
  if (hostName !== host.name) throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "session.otherHost" });
  if (path === null) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "The session was taken out of the project, so Studio no longer knows its file. What was recorded is still there." });
  return path;
}
export const openFile = (host: SessionHost, path: string): Promise<HostSession> => onFile(() => host.open(path));

/** The file's own path without links in the directories, so that it is known by one name only. */
async function realPath(path: string): Promise<string> {
  const absolute = resolve(path);
  return onFile(async () => (await resolveInsideRoot(dirname(absolute), basename(absolute))).absolutePath);
}

export interface AssignOptions {
  studioRoot: string;
  host: SessionHost;
  /** The session file. */
  path: string;
  projectId: StudioId<"project">;
  /** Begins a new record when the file does not go on from what was recorded. The old record stays as it is, closed. */
  restart?: boolean;
  /** Without it nothing is written. */
  apply?: boolean;
}

export interface Assignment {
  /**
   * `new`: the project gets a record of this session. `resumed`: it goes on with the one it had before.
   * `moved`: the same record, and the file is at another place now. `conflict`: the file does not begin
   * with what was recorded under its ID: it was rewritten, or is another session with the same ID.
   */
  status: "new" | "resumed" | "moved" | "unchanged" | "conflict";
  isWritten: boolean;
  /** Of the project's record, or with `conflict` of the one that stands against it. Null for one that is not written yet. */
  sessionId: StudioId<"session"> | null;
  hostSessionId: string;
  /** The record that is closed for this one: another project's, or with `restart` an older one. */
  closes: { sessionId: StudioId<"session">; projectId: StudioId<"project"> } | null;
  /** Where the session says it ran. A hint for the person: nothing is decided by it. Private like `Project.root`. */
  folder: string | null;
}

/** Puts a session into a project, or says what that would do. */
export async function assignSession({ studioRoot, host, path, projectId, restart = false, apply = false }: AssignOptions): Promise<Assignment> {
  await readProject(studioRoot, projectId);
  const place = await realPath(path);
  const file = await openFile(host, place);
  const { hostSessionId, folder = null } = file;
  const goesOn = (row: SessionRow) => {
    const revision = revisionOf(row);
    return revision === null || file.changeSince(revision) !== "stale";
  };
  const decide = (handle: ReadHandle) => {
    const known = handle.all<SessionRow>("SELECT * FROM sessions WHERE host = ? AND host_session_id = ? ORDER BY byte_length DESC, ended_at DESC", host.name, hostSessionId);
    const open = known.find((row) => row.ended_at === null);
    if (open && !goesOn(open)) {
      if (!restart) return { status: "conflict" as const, row: open, open: undefined };
    } else if (open?.project_id === projectId) {
      return { status: open.path === place ? "unchanged" as const : "moved" as const, row: open, open: undefined };
    }
    // Of several that still fit, the one that holds most: an empty one always fits.
    const earlier = known.find((row) => row !== open && row.project_id === projectId && goesOn(row));
    return { status: earlier ? "resumed" as const : "new" as const, row: earlier, open };
  };
  type Decision = ReturnType<typeof decide>;
  const answer = ({ status, row, open }: Decision, isWritten: boolean, sessionId = row?.session_id ?? null): Assignment =>
    ({ status, isWritten, sessionId, hostSessionId, closes: open ? { sessionId: open.session_id, projectId: open.project_id } : null, folder });

  if (!apply) return answer(await readContext(studioRoot, decide) ?? { status: "new", row: undefined, open: undefined }, false);
  return changeContext(studioRoot, (handle, { ended }) => {
    const decision = decide(handle);
    const { status, row, open } = decision;
    if (status === "conflict" || status === "unchanged") return answer(decision, false);
    // Each time in a project has a beginning of its own, whatever the clock says: by it the log of what ended knows it.
    let time = Date.now();
    while (row && ended.has(endKey({ session_id: row.session_id, assigned_at: new Date(time).toISOString() }))) time += 1;
    const now = new Date(time).toISOString();
    if (open) handle.run("UPDATE sessions SET ended_at = ?, path = NULL WHERE session_id = ?", now, open.session_id);
    if (row) {
      handle.run("UPDATE sessions SET path = ?, ended_at = NULL, assigned_at = ? WHERE session_id = ?", place, status === "moved" ? row.assigned_at : now, row.session_id);
      return answer(decision, true);
    }
    const sessionId = createId("session");
    handle.run("INSERT INTO sessions (session_id, host, host_session_id, project_id, assigned_at, path) VALUES (?, ?, ?, ?, ?, ?)", sessionId, host.name, hostSessionId, projectId, now, place);
    return answer(decision, true, sessionId);
  });
}

export interface Removal {
  status: "changed" | "unchanged";
  isWritten: boolean;
  projectId: StudioId<"project">;
}

/** Takes a session out of its project. From then on the project reads nothing of it; the record stays for the owner. */
export async function removeSession({ studioRoot, sessionId, apply = false }: { studioRoot: string; sessionId: StudioId<"session">; apply?: boolean }): Promise<Removal> {
  const { project_id: projectId, ended_at: endedAt } = await readFor({ studioRoot, projectId: null, sessionId }, (_, row) => row);
  if (endedAt !== null) return { status: "unchanged", isWritten: false, projectId };
  const isWritten = apply && await changeContext(studioRoot, (handle) =>
    handle.run("UPDATE sessions SET ended_at = ?, path = NULL WHERE session_id = ? AND ended_at IS NULL", new Date().toISOString(), sessionId)) === 1;
  return { status: apply && !isWritten ? "unchanged" : "changed", isWritten, projectId };
}

export interface Deletion {
  /** `unchanged`: it was deleted before. */
  status: "changed" | "unchanged";
  isWritten: boolean;
  /** What goes, or null when it is gone. */
  record: { projectId: StudioId<"project">; hostSessionId: string; events: number; branches: number; notes: number; isInProject: boolean } | null;
}

/**
 * Deletes one record for good, for the Studio's owner: nobody reads it again,
 * also not from an older backup. If it is in its project, this takes it out.
 * The host's session file stays, and can be assigned again as a new record.
 */
export async function deleteSession({ studioRoot, sessionId, apply = false }: { studioRoot: string; sessionId: StudioId<"session">; apply?: boolean }): Promise<Deletion> {
  const found = await readContext(studioRoot, (handle, { deleted }) => {
    if (deleted.has(sessionId)) return { record: null };
    const row = sessionFor(handle, sessionId, null);
    const { events, branches, notes } = handle.get<{ events: number; branches: number; notes: number }>(`SELECT ${COUNTS}, (SELECT count(*) FROM notes WHERE session_id = sessions.session_id) AS notes FROM sessions WHERE session_id = ?`, sessionId)!;
    return { record: { projectId: row.project_id, hostSessionId: row.host_session_id, events, branches, notes, isInProject: row.ended_at === null } };
  });
  if (!found) throw hidden();
  // The log comes first. From then on every other command does the rest, too, if this one is stopped.
  const isWritten = apply && await noteDeletion(studioRoot, sessionId);
  if (apply) await eraseDeleted(studioRoot);
  const { record } = found;
  return { status: record === null || (apply && !isWritten) ? "unchanged" : "changed", isWritten, record };
}

export interface ListedSession {
  sessionId: StudioId<"session">;
  projectId: StudioId<"project">;
  hostSessionId: string;
  assignedAt: string;
  recordedAt: string | null;
  events: number;
  branches: number;
  /**
   * The file now, compared with what was recorded. `notRecorded`: nothing was yet. `grown`: there is more to record.
   * `stale`: its recorded part changed. `unavailable`: see `error`. `removed`: taken out of the project.
   */
  state: "notRecorded" | "current" | "grown" | "stale" | "unavailable" | "removed";
  error?: PublicError;
  /** Private like `Project.root`: for the person at this machine, never for an answer to anybody else. */
  path: string | null;
}

const NOTHING: SessionRevision = { byteLength: 0, digest: digestOf(new Uint8Array()) };
const STATES = { same: "current", appended: "grown", stale: "stale" } as const;

/** The sessions of a project; with `null` every record there is. Looks at each file, and records nothing. */
export async function listSessions({ studioRoot, host, projectId }: { studioRoot: string; host: SessionHost; projectId: StudioId<"project"> | null }): Promise<ListedSession[]> {
  await assertReader(studioRoot, projectId);
  const rows = await readContext(studioRoot, (handle) => handle.all<SessionRow & { events: number; branches: number }>(`
    SELECT sessions.*, ${COUNTS} FROM sessions WHERE ${projectId === null ? "?" : "project_id = ? AND ended_at"} IS NULL ORDER BY assigned_at, session_id`, projectId)) ?? [];
  const listed: ListedSession[] = [];
  for (const row of rows) {
    const revision = revisionOf(row);
    let state: Pick<ListedSession, "state" | "error"> = { state: "removed" };
    if (row.ended_at === null) {
      state = await onFile(() => host.compare(placeOf(row, host), revision ?? NOTHING)).then(
        (change) => ({ state: revision ? STATES[change] : "notRecorded" }),
        (error: unknown) => {
          if (!(error instanceof StudioError)) throw error;
          return { state: "unavailable", error: error.toPublic() };
        },
      );
    }
    listed.push({
      sessionId: row.session_id, projectId: row.project_id, hostSessionId: row.host_session_id, assignedAt: row.assigned_at, recordedAt: row.recorded_at,
      events: row.events, branches: row.branches, ...state, path: row.path,
    });
  }
  return listed;
}
