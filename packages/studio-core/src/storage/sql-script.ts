// Just enough SQL lexing to know where statements start. Neither a migration nor
// a caller's statement may end or escape the transaction it runs in, and SQLite
// would let it: a `COMMIT` makes everything before it permanent.

import { invalid } from "#protocol/errors.ts";

/** What a migration may begin a statement with. Anything else, PRAGMA and ATTACH included, is refused. */
const ALLOWED = new Set(["ALTER", "CREATE", "DELETE", "DROP", "INSERT", "REINDEX", "REPLACE", "SELECT", "UPDATE", "WITH"]);
/** What a caller may run inside a transaction: rows only. The schema belongs to migrations, settings to the connection. */
const WRITING = new Set(["DELETE", "INSERT", "REPLACE", "SELECT", "UPDATE", "VALUES", "WITH"]);
/** `WITH` can also begin a write, which `query_only` stops. */
const READING = new Set(["SELECT", "VALUES", "WITH"]);

// Comments, quoted text and quoted names are skipped whole. As in SQLite, an unclosed comment runs to the end.
const TOKEN = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[\p{L}_][\p{L}\p{N}_$]*|;|\s+|[\s\S]/gu;

/** The words and semicolons of each statement. A trigger's body ends at `; END ;`, as in sqlite3_complete(). */
function statements(sql: string): string[][] {
  const found: string[][] = [];
  let current: string[] = [];
  for (const [token] of sql.matchAll(TOKEN)) {
    if (/^\s/.test(token) || token.startsWith("--") || token.startsWith("/*")) continue;
    if (token !== ";") {
      current.push(token.toUpperCase());
      continue;
    }
    const isTrigger = current[0] === "CREATE" && (current[1] === "TRIGGER" || (/^TEMP(ORARY)?$/.test(current[1]) && current[2] === "TRIGGER"));
    if (isTrigger && !(current.at(-1) === "END" && current.at(-2) === ";")) {
      current.push(token);
      continue;
    }
    if (current.length > 0) found.push(current);
    current = [];
  }
  if (current.length > 0) found.push(current);
  return found;
}

/** Why a script cannot be a migration, or null. */
export function migrationSqlProblem(sql: string): "migration.empty" | "migration.nul" | "migration.statementNotAllowed" | null {
  if (sql.includes("\0")) return "migration.nul"; // SQLite would stop reading there.
  const all = statements(sql);
  if (all.length === 0) return "migration.empty";
  return all.every(([first]) => ALLOWED.has(first)) ? null : "migration.statementNotAllowed";
}

interface ParsedStatement {
  first: string;
  /** How many `?` it has, or null when it uses another kind of placeholder. */
  parameters: number | null;
}

/** By SQL text: callers repeat a few statements with other parameters. */
const parsed = new Map<string, ParsedStatement>();
const MAX_PARSED = 500;

const refused = (rule: string) => invalid([{ pointer: "", rule }], "SqlStatement");

function parseStatement(sql: string): ParsedStatement {
  const known = parsed.get(sql);
  if (known) return known;
  if (sql.includes("\0")) throw refused("storage.sqlNul");
  const all = statements(sql);
  if (all.length !== 1) throw refused("storage.notOneStatement");
  const [words] = all;
  const other = words.some((word, index) => /^[:@$#]$/.test(word) || (word === "?" && /^\d$/.test(words[index + 1] ?? "")));
  const result = { first: words[0], parameters: other ? null : words.filter((word) => word === "?").length };
  if (parsed.size >= MAX_PARSED) parsed.clear();
  parsed.set(sql, result);
  return result;
}

/**
 * Exactly one statement with a value for every `?`. SQLite prepares the first
 * statement and says nothing about the rest, and reads a missing value as NULL.
 */
export function assertOneStatement(sql: string, parameters: number): void {
  if (parseStatement(sql).parameters !== parameters) throw refused("storage.parameterCount");
}

/** Whether a caller's handle may run this statement. */
export function assertHandleStatement(sql: string, access: "read" | "write"): void {
  if (!(access === "read" ? READING : WRITING).has(parseStatement(sql).first)) throw refused("storage.statementNotAllowed");
}
