// The context database (M3-ADR-0038):
//
//   .studio/db/context.sqlite
//
// It is the only copy of who may read which session and of what was recorded,
// so nothing here drops it or takes a damaged one for an empty one. What was
// said stays in the session files.

import { StudioError } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { ensureDirectory, fileError, publishFile, removeDatabaseFiles, temporaryPath } from "#storage/files.ts";
import { defineDatabase, migrateDatabase, openDatabase, type ReadHandle, type StudioDatabase, type WriteHandle } from "#storage/index.ts";

export type { ReadHandle, WriteHandle };

const DATABASE_DIRECTORY = ".studio/db";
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
  }],
});

const isMissing = (error: unknown) => error instanceof StudioError && error.code === "SOURCE_UNAVAILABLE" && (error as StudioError<"SOURCE_UNAVAILABLE">).details.reason === "missingContent";

/** Says which database it is that is damaged or of another version. */
function named(error: unknown): unknown {
  if (!(error instanceof StudioError) || !["INTEGRITY_FAILED", "UNSUPPORTED_VERSION", "RECOVERY_REQUIRED"].includes(error.code)) return error;
  // It gets its name when it is complete, so an empty one was not left by an interruption.
  const message = error.code === "RECOVERY_REQUIRED" ? "The database is empty, which it never was. Restore a backup." : error.message;
  return new StudioError(error.code, error.details, { message: `${CONTEXT_FILE}: ${message}`, cause: error });
}

/** Opens it, or gives null when there is none. */
function openIfThere(path: string): StudioDatabase | null {
  try {
    return openDatabase({ path, definition: contextDatabase });
  } catch (error) {
    if (isMissing(error)) return null;
    throw named(error);
  }
}

function using<T>(db: StudioDatabase, work: (db: StudioDatabase) => T): T {
  try {
    return work(db);
  } catch (error) {
    throw named(error);
  } finally {
    db.close();
  }
}

/** Makes it under another name first: whoever finds it finds all of it. */
async function create(path: string): Promise<void> {
  const temporary = temporaryPath(path);
  try {
    await migrateDatabase({ path: temporary, definition: contextDatabase, create: true });
    await publishFile(temporary, path);
  } catch (error) {
    // Another process was faster, and its database is as good.
    if (!(error instanceof StudioError && error.code === "INVALID_SCHEMA" && (error as StudioError<"INVALID_SCHEMA">).details.issues[0].rule === "file.exists")) throw fileError(error);
  } finally {
    await removeDatabaseFiles(temporary).catch(() => {});
  }
}

const contextPath = async (studioRoot: string) => (await resolveInsideRoot(studioRoot, CONTEXT_FILE)).absolutePath;

/** Reads in one transaction. Null when no session was ever assigned: reading makes no database. */
export async function readContext<T>(studioRoot: string, work: (handle: ReadHandle) => T): Promise<T | null> {
  const db = openIfThere(await contextPath(studioRoot));
  return db && using(db, () => db.read(work));
}

/** Changes it in one transaction, all or nothing, and makes it before the first change. */
export async function changeContext<T>(studioRoot: string, work: (handle: WriteHandle) => T): Promise<T> {
  const path = await contextPath(studioRoot);
  let db = openIfThere(path);
  if (!db) {
    await ensureDirectory(studioRoot, DATABASE_DIRECTORY);
    await create(path);
    db = openDatabase({ path, definition: contextDatabase });
  }
  const opened = db;
  return using(opened, () => opened.transaction(work));
}
