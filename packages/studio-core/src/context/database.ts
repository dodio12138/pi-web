// The context database (M3-ADR-0038):
//
//   .studio/db/context.sqlite
//
// It is the only copy of who may read which session and of what was recorded.
// What was said stays in the session files. How it is opened, changed and kept
// in line with the log of what was taken out and deleted (M3-ADR-0039) is the
// same for every such database: storage/kept-database.ts.

import { type Closings, type End, beginClosings, endKey, noteEnds, readClosings } from "#context/closings.ts";
import {
  ATTEMPTS, DATABASE_DIRECTORY, type ReadHandle, type StudioDatabase, type WriteHandle, defineDatabase, keptDatabase, unfinished,
} from "#storage/index.ts";

export { ATTEMPTS, type ReadHandle, type WriteHandle };

export const CONTEXT_FILE = `${DATABASE_DIRECTORY}/context.sqlite`;

export const contextDatabase = defineDatabase({
  name: "context",
  applicationId: 0x53744301,
  authority: "authoritative",
  migrations: [{
    version: 1,
    name: "sessions, their branches and events",
    sql: `
      -- One record of a host's session for one project. The project never changes: for another one there is another record.
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        host_session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        assigned_at TEXT NOT NULL,
        -- Set when the session was taken out of the project. The record stays.
        ended_at TEXT,
        -- Where the file is on this machine. No other column holds a path, and it goes when the session is taken out.
        path TEXT,
        -- The file as it was when last recorded.
        byte_length INTEGER CHECK (byte_length >= 0),
        digest TEXT,
        recorded_at TEXT,
        CHECK ((ended_at IS NULL) = (path IS NOT NULL)),
        CHECK ((byte_length IS NULL) = (digest IS NULL) AND (digest IS NULL) = (recorded_at IS NULL))
      ) STRICT;
      CREATE UNIQUE INDEX session_in_one_project ON sessions (host, host_session_id) WHERE ended_at IS NULL;
      CREATE INDEX sessions_of_host ON sessions (host, host_session_id);

      CREATE TABLE branches (
        branch_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        first_entry_id TEXT NOT NULL,
        -- The last event of the branch it left that belongs to its history. NULL for one that begins the session.
        cutoff_event_id TEXT REFERENCES source_events(event_id),
        UNIQUE (session_id, first_entry_id),
        UNIQUE (session_id, branch_id)
      ) STRICT;

      CREATE TABLE source_events (
        event_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        seq INTEGER NOT NULL CHECK (seq >= 0),
        -- NULL only for the event of the session itself.
        branch_id TEXT CHECK ((branch_id IS NULL) = (seq = 0)),
        host_event_id TEXT NOT NULL,
        parent_event_id TEXT REFERENCES source_events(event_id),
        type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        payload_ref TEXT,
        payload TEXT NOT NULL,
        UNIQUE (session_id, seq),
        FOREIGN KEY (session_id, branch_id) REFERENCES branches(session_id, branch_id)
      ) STRICT;
      -- An entry may have the same ID as the session.
      CREATE UNIQUE INDEX event_of_entry ON source_events (session_id, host_event_id) WHERE seq > 0;
    `,
  }, {
    version: 2,
    name: "notes of the person",
    sql: `
      -- Belongs to one record of a session, and to one exact quote in it. Neither changes.
      CREATE TABLE notes (
        note_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(session_id),
        entry_id TEXT NOT NULL,
        -- The node it was put on. NULL for a quote that the person picked.
        node_id TEXT,
        -- A SourceSpan. It holds digests, and no text.
        span TEXT NOT NULL,
        UNIQUE (session_id, note_id)
      ) STRICT;

      -- What the note says, the newest last. No row is ever changed.
      CREATE TABLE note_revisions (
        note_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        session_id TEXT NOT NULL,
        author TEXT NOT NULL CHECK (author = 'human'),
        recorded_at TEXT NOT NULL,
        body TEXT NOT NULL,
        kind TEXT,
        state TEXT NOT NULL,
        follow_up INTEGER NOT NULL CHECK (follow_up IN (0, 1)),
        PRIMARY KEY (note_id, revision),
        FOREIGN KEY (session_id, note_id) REFERENCES notes(session_id, note_id)
      ) STRICT;

      -- What one revision says about other notes of the same record.
      CREATE TABLE note_links (
        note_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        type TEXT NOT NULL CHECK (type IN ('supersedes', 'derivedFrom', 'contradicts')),
        target_id TEXT NOT NULL CHECK (target_id <> note_id),
        session_id TEXT NOT NULL,
        PRIMARY KEY (note_id, revision, type, target_id),
        FOREIGN KEY (note_id, revision) REFERENCES note_revisions(note_id, revision),
        FOREIGN KEY (session_id, target_id) REFERENCES notes(session_id, note_id)
      ) STRICT;
    `,
  }],
});

interface Assigned extends End {
  ended_at: string | null;
}

/** Where the database and the log of what ended differ. */
export function differences(handle: ReadHandle, { deleted, ended }: Closings) {
  const rows = handle.all<Assigned>("SELECT session_id, assigned_at, ended_at FROM sessions");
  const left = rows.filter((row) => !deleted.has(row.session_id));
  const isNoted = (row: Assigned) => ended.has(endKey(row));
  return {
    /** Deleted since, but still here. */
    deleted: rows.filter((row) => deleted.has(row.session_id)).map((row) => row.session_id),
    /** Taken out since, but still in the project here. */
    ended: left.filter((row) => row.ended_at === null && isNoted(row)),
    /** Taken out here, and not in the log yet. */
    unnoted: left.filter((row) => row.ended_at !== null && !isNoted(row)),
  };
}

/** Single notes that were deleted since, but are still here. Not for a database of an older version. */
const deletedNotes = (handle: ReadHandle, { deleted }: Closings): string[] =>
  handle.all<{ note_id: string }>("SELECT note_id FROM notes").flatMap(({ note_id: id }) => (deleted.has(id) ? [id] : []));

/** Takes out of the database what the log says is gone. */
export function settle(db: StudioDatabase, closings: Closings): void {
  db.remove((handle) => {
    const { deleted, ended } = differences(handle, closings);
    for (const id of deletedNotes(handle, closings)) {
      handle.run("DELETE FROM note_links WHERE note_id = ? OR target_id = ?", id, id);
      for (const table of ["note_revisions", "notes"]) handle.run(`DELETE FROM ${table} WHERE note_id = ?`, id);
    }
    for (const table of ["note_links", "note_revisions", "notes", "source_events", "branches", "sessions"]) for (const id of deleted) handle.run(`DELETE FROM ${table} WHERE session_id = ?`, id);
    for (const row of ended) handle.run("UPDATE sessions SET ended_at = ?, path = NULL WHERE session_id = ?", closings.ended.get(endKey(row))!, row.session_id);
  });
}

const notNoted = unfinished("The change was made, but it is not certain that it holds after an older backup is restored.");

export const keptContext = keptDatabase({
  definition: contextDatabase,
  file: CONTEXT_FILE,
  upgradeCommand: "studio session upgrade",
  busyMessage: "Other processes keep changing which sessions are in a project.",
  readLog: readClosings,
  beginLog: beginClosings,
  settle,
  differences(handle, closings: Closings) {
    const { deleted, ended, unnoted } = differences(handle, closings);
    const toErase = deleted.length + deletedNotes(handle, closings).length > 0;
    const toSettle = toErase || ended.length > 0;
    return toSettle || unnoted.length > 0 ? { toSettle, toErase, unnoted } : null;
  },
  completeLog: (studioRoot, { unnoted }) => noteEnds(studioRoot, unnoted),
});

/** Reads in one transaction. Null when no session was ever assigned: reading makes no database. */
export const readContext = keptContext.read;
/** Leaves nothing of what was deleted in the database's files. */
export const eraseDeleted = keptContext.erase;

/** Changes it in one transaction, all or nothing, and makes it before the first change. */
export const changeContext = <T>(studioRoot: string, work: (handle: WriteHandle, closings: Closings) => T): Promise<T> =>
  keptContext.change(studioRoot, work, async (db, closings) => {
    const { unnoted } = keptContext.inDatabase(() => db.read((handle) => differences(handle, closings)));
    await noteEnds(studioRoot, unnoted).catch((error: unknown) => { throw notNoted(error); });
  });
