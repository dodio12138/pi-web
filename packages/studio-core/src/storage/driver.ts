// The only file that knows which SQLite binding is used (M0-ADR-0010). Another
// binding replaces `nodeSqliteDriver`; nothing else in storage/ changes.
//
// The binding is looked up when a database is opened, not when this file is
// loaded: with every Studio feature off, nothing here runs and Node 22 prints
// no ExperimentalWarning.

import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { StudioError, invalid } from "#protocol/errors.ts";
import { storageError } from "#storage/errors.ts";
import { isFull } from "#storage/room.ts";
import { assertOneStatement } from "#storage/sql-script.ts";

export type SqlValue = string | number | bigint | Uint8Array | null;
export type SqlRow = Record<string, SqlValue>;

export interface SqlConnection {
  /** Runs any number of statements, without parameters. */
  exec(sql: string): void;
  /** Runs one statement and returns the number of rows it changed. Like `get` and `all`, refuses more than one. */
  run(sql: string, ...params: SqlValue[]): number;
  get<T = SqlRow>(sql: string, ...params: SqlValue[]): T | undefined;
  all<T = SqlRow>(sql: string, ...params: SqlValue[]): T[];
  readonly inTransaction: boolean;
  close(): void;
}

export interface SqlOpenOptions {
  readOnly: boolean;
  busyTimeoutMs: number;
}

export interface SqlDriver {
  open(path: string, options: SqlOpenOptions): SqlConnection;
  /** Copies a consistent snapshot of `source` over `targetPath`. The caller makes sure the target is its own file. */
  backup(source: SqlConnection, targetPath: string): Promise<void>;
}

/**
 * SQLite would accept these and hand back something else: text is cut at NUL,
 * lone surrogates become U+FFFD, NaN becomes NULL, and an integer beyond 2^53
 * makes the row unreadable.
 */
function assertStorable(params: readonly SqlValue[]): void {
  params.forEach((value, index) => {
    const rule = typeof value === "string" ? (value.includes("\0") || !value.isWellFormed() ? "storage.unstorableText" : null)
      : typeof value === "number" ? (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) ? "storage.unstorableNumber" : null)
        : typeof value === "bigint" ? (Number.isSafeInteger(Number(value)) ? null : "storage.unstorableNumber")
          : value === null || value instanceof Uint8Array ? null : "storage.unstorableType";
    if (rule) throw invalid([{ pointer: `/${index}`, rule }], "SqlParameters");
  });
}

function guarded<T>(path: string, work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw storageError(error, () => isFull(dirname(path)));
  }
}

function assertRunnable(sql: string, params: readonly SqlValue[]): void {
  assertOneStatement(sql, params.length);
  assertStorable(params);
}

class NodeSqliteConnection implements SqlConnection {
  readonly database: DatabaseSync;
  readonly path: string;

  constructor(database: DatabaseSync, path: string) {
    this.database = database;
    this.path = path;
  }

  exec(sql: string): void {
    guarded(this.path, () => this.database.exec(sql));
  }

  run(sql: string, ...params: SqlValue[]): number {
    assertRunnable(sql, params);
    return guarded(this.path, () => Number(this.database.prepare(sql).run(...params).changes));
  }

  get<T>(sql: string, ...params: SqlValue[]): T | undefined {
    assertRunnable(sql, params);
    return guarded(this.path, () => this.database.prepare(sql).get(...params) as T | undefined);
  }

  all<T>(sql: string, ...params: SqlValue[]): T[] {
    assertRunnable(sql, params);
    return guarded(this.path, () => this.database.prepare(sql).all(...params) as T[]);
  }

  get inTransaction(): boolean {
    return this.database.isOpen && this.database.isTransaction;
  }

  close(): void {
    if (this.database.isOpen) this.database.close();
  }
}

function binding(): typeof import("node:sqlite") {
  const sqlite = process.getBuiltinModule("node:sqlite");
  // Node built without SQLite, or started with --no-experimental-sqlite.
  if (!sqlite) throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "storage.sqlite" });
  return sqlite;
}

export const nodeSqliteDriver: SqlDriver = {
  open(path, { readOnly, busyTimeoutMs }) {
    const { DatabaseSync } = binding();
    return guarded(path, () => new NodeSqliteConnection(new DatabaseSync(path, {
      readOnly,
      timeout: busyTimeoutMs,
      enableForeignKeyConstraints: true,
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
    }), path));
  },
  async backup(source, targetPath) {
    if (!(source instanceof NodeSqliteConnection)) throw new TypeError("The connection belongs to another driver");
    try {
      // One step for all pages. In smaller steps SQLite starts over whenever
      // another process commits in between, which a busy writer can do forever.
      await binding().backup(source.database, targetPath, { rate: 0x7fffffff });
    } catch (error) {
      throw storageError(error, () => isFull(dirname(targetPath)));
    }
  },
};
