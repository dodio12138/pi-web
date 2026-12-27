// SQLite result codes as Studio errors. SQLite's own message can hold table
// contents and paths, so it stays in `cause`.

import { StudioError, invalid, toStudioError } from "#protocol/errors.ts";

/** Primary SQLite result code, or null when the error does not come from SQLite. */
export function sqliteCode(error: unknown): number | null {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" ? code & 0xff : null;
}

const CONSTRAINTS: Record<number, string> = {
  275: "check", 787: "foreignKey", 1299: "notNull", 1555: "primaryKey", 1811: "trigger", 2067: "unique", 2579: "rowId", 3091: "dataType",
};

/**
 * `isFull` says whether the disk has no room left. SQLite itself says so only
 * of the database and its journal: when there is no room for the index of the
 * journal, which reading needs, too, it only knows that something went wrong.
 */
export function storageError(error: unknown, isFull: () => boolean = () => false): StudioError {
  const options = { cause: error };
  const code = sqliteCode(error);
  switch (code !== null && [10, 14].includes(code) && isFull() ? 13 : code) {
    case 5: // BUSY
    case 6: // LOCKED
      // Another connection holds the lock and this statement did nothing.
      return new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { ...options, message: "The database is in use by another process.", retryable: true });
    case 11: // CORRUPT
    case 26: // NOTADB
      return new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { ...options, message: "The database is damaged or is not a database." });
    case 13: // FULL
      return new StudioError("SOURCE_UNAVAILABLE", { reason: "storageFull" }, { ...options, message: "The disk is full, so the database cannot be used." });
    case 3: // PERM
    case 8: // READONLY
    case 10: // IOERR
    case 14: // CANTOPEN
    case 23: // AUTH
      return new StudioError("SOURCE_UNAVAILABLE", { reason: "unreachable" }, { ...options, message: "The database file cannot be read or written." });
    case 19: { // CONSTRAINT
      const kind = CONSTRAINTS[(error as { errcode: number }).errcode] ?? "constraint";
      return invalid([{ pointer: "", rule: `storage.${kind}` }], "DatabaseRow", error);
    }
    default:
      return toStudioError(error);
  }
}

/** Also when that is only why something else is not known. */
export const isStorageFull = (error: unknown): boolean => error instanceof StudioError
  && ((error.code === "SOURCE_UNAVAILABLE" && (error as StudioError<"SOURCE_UNAVAILABLE">).details.reason === "storageFull") || isStorageFull(error.cause));

export function isBusy(error: unknown): boolean {
  return error instanceof StudioError && error.code === "SOURCE_UNAVAILABLE" && (error as StudioError<"SOURCE_UNAVAILABLE">).details.reason === "busy";
}

/** Whether a row was refused by a constraint of this kind, such as `unique`. */
export function isConstraint(error: unknown, kind: string): boolean {
  return error instanceof StudioError && error.code === "INVALID_SCHEMA"
    && (error as StudioError<"INVALID_SCHEMA">).details.issues.some((issue) => issue.rule === `storage.${kind}`);
}

export const damaged = (message: string, cause?: unknown) => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message, cause });
