// What the settings say about backups (M6-ADR-0077): when the last one was, what a person has to know of one, and what to do next.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { BackupOutcome } = await jiti.import("./StudioBackup.tsx");
const { backupError, isOld, isWorthSaying, sizeOf } = await jiti.import("./backup-view.ts");
const { enMessages } = await jiti.import("@/lib/i18n/messages/en.ts");
const say = (key, params = {}) => enMessages[key].replace(/\{(\w+)\}/g, (_, name) => params[name]);

const noop = () => {};
const none = { shown: [], count: 0 };
const startedAt = "2026-12-01T08:00:00.000Z";
const job = (answer, more) => ({ id: "j", kind: "look", folder: "/stick", state: "done", part: 1, answer, ...more });
const html = (one) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(BackupOutcome, { job: one, onAsk: noop, onPick: noop, onUse: noop })));
const text = (one) => html(one).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const buttons = (one) => [...html(one).matchAll(/<button\b[^>]*>(.*?)<\/button>/gs)].map(([, body]) => body.replace(/<[^>]+>/g, " ").trim());
const look = (more) => job({ kind: "look", studioName: "Mine", startedAt, sizeBytes: 3 * 2 ** 30, counts: { resources: 8, releases: 9, projects: 2, chats: null, tasks: 3 }, knowsSince: false, losses: none, problems: none, ...more });

test("ST-601: a backup in order says nothing more, and one that lacks something names it", () => {
  const made = (more) => job({ kind: "backup", startedAt, sizeBytes: 1, isNoted: true, problems: none, leftOut: none, ...more }, { kind: "backup" });
  assert.equal(isWorthSaying(made(), say), false);
  const poor = made({ problems: { shown: [{ name: "hero 1.0.0", why: "damaged" }], count: 3 }, leftOut: { shown: [{ name: "notes.txt", why: "unknown" }], count: 1 } });
  assert.equal(isWorthSaying(poor, say), true);
  assert.match(text(poor), /Already damaged in Studio before the backup: hero 1\.0\.0 and 2 more Not backed up: notes\.txt Close$/);
  assert.equal(isWorthSaying(job(undefined, { state: "running" }), say), false);
  const unknown = made({ isNoted: false });
  assert.equal(isWorthSaying(unknown, say), true, "or it would say that there is no backup");
  assert.match(text(unknown), /^Backed up, but Studio's own disk is full/);
});

test("ST-601: before it is put back a person sees which one it is, what is lost of it and what comes back, and only the button that fits", () => {
  const shown = text(look());
  assert.match(shown, /^Mine .*3\.0 GB Resources: 8 Tasks: 3 What was deleted or revoked since then comes back\. Restore to… Cancel$/);
  assert.ok(!/Chats/.test(shown), "what nobody could count is not a 0");
  assert.match(text(look({ knowsSince: true })), /What you deleted or revoked since then stays so\./);
  const damaged = look({ losses: { shown: [{ what: "tasks", name: null }, { what: "release", name: "hero 1.0.0" }, { what: "file", name: "library/a.md" }], count: 3 } });
  assert.match(text(damaged), /This cannot be restored: All tasks The files of hero 1\.0\.0 library\/a\.md /);
  assert.deepEqual(buttons(damaged), ["Restore the rest to…", "Cancel"]);
  assert.match(html(damaged), /role="alert"/);
  const before = look({ problems: { shown: [{ name: "hero 1.0.0", why: "damaged" }], count: 1 } });
  assert.deepEqual(buttons(before), ["Restore the rest to…", "Cancel"], "with the rest, what was damaged before would come back damaged");
  const several = job({ kind: "found", backups: [{ name: "a", studioName: "Mine", startedAt, sizeBytes: 1 }, { name: "b", studioName: "Mine", startedAt, sizeBytes: 1 }] });
  assert.equal(buttons(several).length, 3);
});

test("ST-601, ST-604: a new Studio is used by one press; what had begun then has ended; and that there are two now is said only when there are", () => {
  const restored = (more) => job({ kind: "restored", folder: "/new/Mine", studioName: "Mine", startedAt, knowsSince: false, untold: [], losses: none, ...more }, { kind: "restore" });
  assert.equal(text(restored()), "Restored to /new/Mine What had begun and was not done has ended. Its tasks can be begun again. Use this Studio Close");
  assert.match(text(restored({ knowsSince: true })), /Use only one of the two from now on/);
  assert.match(text(restored({ knowsSince: true, untold: ["tasks"] })), /Some of it may be back\./);
});

test("ST-601: an error says what to do about it, in the words of a backup and without a path", () => {
  const told = (code, details, kind = "backup") => backupError({ code, message: "RAW /private", details }, kind, say);
  assert.deepEqual([
    told("SOURCE_UNAVAILABLE", { reason: "storageFull" }), told("SOURCE_UNAVAILABLE", { reason: "unreachable" }), told("SOURCE_INCOMPLETE", { reason: "metadata" }, "look"), told("INTEGRITY_FAILED", { reason: "digestMismatch" }), told("INTEGRITY_FAILED", { reason: "digestMismatch" }, "restore"),
    told("INVALID_SCHEMA", { issues: [{ pointer: "", rule: "backup.insideStudio" }] }), told("UNSUPPORTED_CAPABILITY", { capability: "filesystem.hardLinks" }, "restore"), told("UNSUPPORTED_VERSION", { direction: "newer" }, "look"),
  ].map((words) => /RAW/.test(words) ? words : words.split(".")[0]), [
    "There is not enough room on this disk", "This folder cannot be read or written", "There is no finished backup in this folder", "This disk gives back something else than was written", "This backup is damaged",
    "Choose a folder outside of Studio and of its backups", "Studio cannot work on this disk", "A newer version of Studio made this backup",
  ]);
  const now = Date.parse(startedAt);
  assert.deepEqual([isOld(startedAt, now + 29 * 86_400_000), isOld(startedAt, now + 31 * 86_400_000)], [false, true]);
  assert.deepEqual([sizeOf(10), sizeOf(5 * 2 ** 20), sizeOf(1.5 * 2 ** 30)], ["10 B", "5.0 MB", "1.5 GB"]);
});

test("ST-601: the browser gets no code of the engine", async () => {
  for (const name of ["StudioBackup.tsx", "backup-view.ts"]) {
    const imports = [...(await readFile(new URL(name, import.meta.url), "utf8")).matchAll(/^import (type )?.* from "([^"]+)"/gm)];
    assert.ok(imports.every(([, isType, from]) => isType || !/studio-core|lib\/studio-backup/.test(from)));
  }
});
