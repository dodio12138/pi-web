// Synthetic Pi sessions. Nothing here was ever a real conversation.
import { chmodSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const T = "2026-01-01T00:00:00.000Z";
const USAGE = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export const header = (extra = {}) => ({ type: "session", version: 3, id: "11111111-1111-4111-8111-111111111111", timestamp: T, cwd: "/tmp/project", ...extra });
export const entry = (type, id, parentId, fields = {}) => ({ type, id, parentId, timestamp: T, ...fields });
export const user = (id, parentId, text = `问 ${id}`) => entry("message", id, parentId, { message: { role: "user", content: [{ type: "text", text }], timestamp: 1 } });
export const reply = (id, parentId, text = `答 ${id}`, extra = {}) =>
  entry("message", id, parentId, { message: { role: "assistant", content: [{ type: "text", text }], api: "x", provider: "stub", model: "stub-1", usage: USAGE, stopReason: "stop", timestamp: 1, ...extra } });

/**
 * Two sibling branches after a1; the second is compacted.
 *   u1 - a1 - u2a - a2a
 *          \ u2b - a2b - c1 - u3b
 */
export const BRANCHY = [
  header(), user("u1", null, "根：引擎用 Rust 🦀"), reply("a1", "u1", "好的 e\u0301"), user("u2a", "a1", "分支甲"), reply("a2a", "u2a", "甲答"), user("u2b", "a1", "分支乙"), reply("a2b", "u2b", "乙答"),
  entry("compaction", "c1", "a2b", { summary: "摘要", firstKeptEntryId: "u2b", tokensBefore: 10 }), user("u3b", "c1", "压缩后"),
];

export const text = (entries, { end = "\n", newline = "\n" } = {}) => entries.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(newline) + end;
export const bytes = (entries, options) => new TextEncoder().encode(typeof entries === "string" ? entries : text(entries, options));

export const ids = (entries) => entries.map(({ id }) => id);

export function temporaryDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "studio-pi-")));
  t.after(() => {
    // A test may have made a directory in here read-only.
    for (const { name } of readdirSync(directory, { withFileTypes: true }).filter((item) => item.isDirectory())) chmodSync(join(directory, name), 0o755);
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });
  return directory;
}
