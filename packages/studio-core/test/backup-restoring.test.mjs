// ST-601, O01, C08, P01, P03: putting a Studio back: from a damaged backup, from one that somebody made up, from another version, over nothing that is there, and without what was deleted since.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backupStudio, findBackups, lastBackup, lookAtBackup, restoreStudio } from "../src/backup/index.ts";
import { createId } from "../src/index.ts";
import { deleteNote, deleteSession, listSessions, readNotes, removeSession } from "../src/context/index.ts";
import { contextDatabase } from "../src/context/database.ts";
import { executionDatabase, listTasks } from "../src/execution/index.ts";
import { initStudio, readGrants, readResource, readSources, readStudio, revokeGrant, withdrawSource } from "../src/registry/index.ts";
import { defineDatabase, migrateDatabase } from "../src/storage/index.ts";
import { piSessions } from "../../studio-adapter-pi/src/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { chatIn, everythingIn, fullStudio, gistOf, smallStudio, spoil } from "./support/backups.mjs";
import { printed, studio } from "./support/cli.mjs";
import { startWorker } from "./support/databases.mjs";
import { onDiskSteps } from "./support/disk-steps.mjs";
import { stateOf } from "./support/drafts.mjs";
import { patchFs, systemError } from "./support/fs-faults.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";

const LISTS = ["backup.jsonl", "backup-2.jsonl"];
/** The files of a backup, with where each begins in the content. */
function filesOf(folder) {
  let start = 0;
  return readFileSync(join(folder, LISTS[0]), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter(({ path }) => path).map((file) => { const found = { ...file, start }; start += file.sizeBytes; return found; });
}
/** Writes both lists anew, with a seal that fits: what somebody could make up. */
function forge(folder, change) {
  const lines = readFileSync(join(folder, LISTS[0]), "utf8").trim().split("\n").slice(0, -1).map((line) => JSON.parse(line));
  const text = change(lines).map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`).join("");
  for (const name of LISTS) writeFileSync(join(folder, name), `${text}${JSON.stringify({ seal: `sha256:${createHash("sha256").update(text).digest("hex")}` })}\n`);
}
const said = (losses) => losses.map(({ what, name }) => (name === null ? what : `${what} ${name}`)).sort();

test("ST-601, O01: each file of a backup changed by one bit: it is found, nothing comes back without a word, and with it all the rest does", { timeout: 90_000 }, async (t) => {
  const { studioRoot, to, place, releases } = await smallStudio(t);
  const { folder } = await backupStudio({ studioRoot, to });
  const whole = await gistOf(studioRoot);
  const content = join(folder, "content-0001.bin");
  const files = filesOf(folder).filter(({ sizeBytes }) => sizeBytes > 0);
  const [skill, notes] = releases.map(({ resourceId }) => resourceId);
  const expected = (path) => {
    if (path === "studio.yaml") return [];
    if (path.startsWith("library/")) return [`file ${path}`];
    if (path.includes("context.sqlite")) return ["chats"];
    if (path.includes("execution.sqlite")) return ["tasks"];
    const log = /^\.studio\/local\/(\w+)/.exec(path)?.[1];
    if (log) return { projects: ["grants", "projects"], sessions: ["deletions"], tasks: ["deletions"] }[log] ?? [log];
    if (path.includes(skill)) return ["resource skill"];
    if (path.includes(notes)) return ["resource notes"];
    return null;
  };
  let count = 0;
  for (const [index, { path, start, sizeBytes }] of files.entries()) {
    const undo = spoil(content, start + ((index * 7919) % sizeBytes));
    const { losses } = await lookAtBackup({ backup: folder });
    const wanted = expected(path);
    // An object of the store costs the releases that need it.
    if (wanted) assert.deepEqual(said(losses), wanted, path);
    else assert.ok(losses.length > 0 && losses.every(({ what, name }) => what === "release" && /^(skill|notes) 1\.0\.0$/.test(name)), `${path}: ${said(losses)}`);
    const target = join(place, `again-${count += 1}`);
    if (losses.length > 0) {
      await assertCodeAsync(restoreStudio({ backup: folder, to: target }), "INTEGRITY_FAILED");
      assert.ok(!existsSync(target), path);
    }
    const restored = await restoreStudio({ backup: folder, to: target, isPartly: true });
    assert.deepEqual(said(restored.losses), said(losses), path);
    const gist = await gistOf(target);
    const [what] = wanted ?? ["release"];
    // Whatever is not lost is there as it was, and what is there can be read.
    if (what === undefined || what === "deletions") assert.deepEqual(gist, whole, path);
    if (what === "chats") assert.deepEqual(gist, { ...whole, chats: 0 });
    if (what === "tasks") assert.deepEqual(gist, { ...whole, tasks: 0 });
    if (what?.startsWith("file")) assert.deepEqual(gist, { ...whole, drafts: whole.drafts - 1 });
    if (what?.startsWith("resource")) assert.deepEqual([gist.problems, gist.releases.length, gist.tasks, gist.chats], [0, 1, 1, 1], "never a revoked release that looks like a good one");
    if (["grants", "projects", "sources", "release"].includes(what)) assert.equal(gist.drafts, whole.drafts);
    assert.equal(await lastBackup(target) === null, losses.length > 0, "one that lacks something is not backed up there");
    undo();
    rmSync(target, { recursive: true });
  }
  assert.ok(files.length > 20);
  assert.deepEqual((await lookAtBackup({ backup: folder })).losses, []);
});

test("ST-601: a file of the backup that is missing, cut short, a link or a pipe is lost, and only what was in it", async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  const { folder } = await backupStudio({ studioRoot, to, volumeBytes: 20_000 });
  const parts = readdirSync(folder).filter((name) => name.startsWith("content-"));
  assert.ok(parts.length > 3);
  writeFileSync(join(place, "outside"), "x".repeat(30_000));
  let moved = 0;
  const ways = {
    missing: (path) => rmSync(path), "cut short": (path) => truncateSync(path, 10), empty: (path) => truncateSync(path, 0),
    "a link": (path) => { rmSync(path); symlinkSync(join(place, "outside"), path); }, "a link to the right bytes": (path) => { const there = join(place, `moved-${moved += 1}`); renameSync(path, there); symlinkSync(there, path); }, "a link to nothing": (path) => { rmSync(path); symlinkSync("none", path); },
    "a pipe": (path) => { rmSync(path); execFileSync("mkfifo", [path]); }, "a folder": (path) => { rmSync(path); mkdirSync(path); },
  };
  for (const [name, damage] of Object.entries(ways)) for (const part of [parts[0], parts.at(-1)]) {
    const copy = join(place, "copy");
    cpSync(folder, copy, { recursive: true });
    damage(join(copy, part));
    const { losses } = await lookAtBackup({ backup: copy });
    assert.ok(losses.length > 0, `${name} ${part}`);
    await assertCodeAsync(restoreStudio({ backup: copy, to: join(place, "again") }), "INTEGRITY_FAILED");
    assert.ok(!existsSync(join(place, "again")));
    rmSync(copy, { recursive: true });
  }
  // One list is enough, whatever has become of the other.
  for (const [index, list] of LISTS.entries()) for (const [name, damage] of [...Object.entries(ways), ["another bit", (path) => spoil(path, 100)], ["an old end", (path) => truncateSync(path, statSync(path).size - 90)]]) {
    const copy = join(place, "copy");
    cpSync(folder, copy, { recursive: true });
    damage(join(copy, list));
    assert.deepEqual((await lookAtBackup({ backup: copy })).losses, [], `${name} ${list}`);
    damage(join(copy, LISTS[1 - index]));
    await assertCodeAsync(lookAtBackup({ backup: copy }), name === "another bit" ? "INTEGRITY_FAILED" : "SOURCE_INCOMPLETE");
    assert.deepEqual((await findBackups(place)).filter(({ folder: known }) => known === copy), [], "and is not offered");
    rmSync(copy, { recursive: true });
  }
  // What others put beside it is nothing to it: a cloud program, Finder, a person.
  for (const name of [".DS_Store", "._backup.jsonl", "content-0001 (1).bin", "content-9999.bin", "desktop.ini"]) writeFileSync(join(folder, name), "x");
  symlinkSync("/", join(folder, "way out"));
  assert.deepEqual((await lookAtBackup({ backup: folder })).losses, []);
});

test("ST-601, P01, P03: nothing in a list is believed: paths, numbers, versions, and databases that are none", async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  const { folder } = await backupStudio({ studioRoot, to });
  const target = join(place, "inside", "again");
  mkdirSync(join(place, "inside"));
  const refused = async (change, code, rule) => {
    const copy = join(place, "copy");
    cpSync(folder, copy, { recursive: true });
    forge(copy, change);
    await assertCodeAsync(lookAtBackup({ backup: copy }), code, rule);
    await assertCodeAsync(restoreStudio({ backup: copy, to: target, isPartly: true }), code, rule);
    assert.deepEqual(readdirSync(join(place, "inside")), [], "nothing was written");
    rmSync(copy, { recursive: true });
  };
  const withPath = (path) => (lines) => lines.map((line, index) => (index === 1 ? { ...line, path } : line));
  const [library, resource] = [createId("library"), createId("resource")];
  for (const path of [
    "../outside", "/etc/passwd", "library/../../outside", "library//x", "library/", "library/./x", "library/a\0b", "Library/x", ".Studio/local/projects/00000001.json", "notes.txt", ".studio/write-lock.sqlite", ".studio/db/registry-index.sqlite", ".studio/db/context.sqlite-wal",
    `.studio/store/blobs/sha256/ab/${"cd".repeat(32)}`, ".studio/store/blobs/sha256/ab/x", ".studio/local/backups/00000001.json", ".studio/local/projects/1.json", `.studio/catalog/releases/${library}/x/00000001.json`, `.studio/catalog/events/${library}/${resource}/00000001.revoked.json`,
    ".studio/local/workflows/a.b.c", `library/${"x".repeat(766)}`, "studio.yaml/x",
  ]) await refused(withPath(path), "INVALID_SCHEMA", "backup.path");
  await refused(withPath(filesOf(folder)[1].path), "INVALID_SCHEMA", "path.duplicate");
  await refused((lines) => [...lines, lines[1]], "INVALID_SCHEMA", "backup.list");
  await refused((lines) => lines.slice(0, -1), "INVALID_SCHEMA", "backup.list");
  await refused((lines) => lines.slice(1), "INVALID_SCHEMA", "backup.list");
  await refused((lines) => [{ ...lines[0], volumeBytes: 0 }, ...lines.slice(1)], "INVALID_SCHEMA", "backup.list");
  await refused((lines) => [...lines.slice(0, -1), { ...lines.at(-1), sizeBytes: 1 }], "INVALID_SCHEMA", "backup.list");
  await refused((lines) => [lines[0], { ...lines[1], sizeBytes: Number.MAX_SAFE_INTEGER }, ...lines.slice(2)], "INVALID_SCHEMA", "backup.list");
  await refused((lines) => [lines[0], `{"folder":"library/a","folder":"library/b"}`, ...lines.slice(1)], "INVALID_SCHEMA", "backup.list");
  await refused((lines) => [lines[0], "x".repeat(70_000), ...lines.slice(1)], "INVALID_SCHEMA", "backup.list");
  await refused((lines) => [{ schemaVersion: 2, anything: true }, ...lines.slice(1)], "UNSUPPORTED_VERSION");
  // It names one Studio, and holds another's.
  await refused((lines) => [{ ...lines[0], studioId: createId("studio") }, ...lines.slice(1)], "INTEGRITY_FAILED");
});

test("ST-601, P01: a backup of an older version is brought to this one, and that of a newer version is refused before anything is written", async (t) => {
  const { studioRoot, to, place, taskId, chat } = await smallStudio(t);
  const now = await backupStudio({ studioRoot, to });
  // As an earlier build left them: the tasks of version 1, the chats without notes.
  const older = [["execution", executionDatabase, ["tasks", "task_revisions", "task_edges"]], ["context", contextDatabase, ["sessions", "branches", "source_events"]]];
  for (const [name, definition, tables] of older) {
    const path = join(studioRoot, `.studio/db/${name}.sqlite`);
    const old = join(place, `${name}-old.sqlite`);
    await migrateDatabase({ path: old, definition: defineDatabase({ ...definition, migrations: definition.migrations.slice(0, 1) }), create: true });
    const db = new DatabaseSync(old);
    db.exec(`PRAGMA foreign_keys = OFF; ATTACH '${path}' AS new`);
    for (const table of tables) db.exec(`INSERT INTO main.${table} SELECT * FROM new.${table}`);
    db.exec("DETACH new; PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
    copyFileSync(old, path);
  }
  const before = stateOf(join(studioRoot, ".studio/db"));
  const old = await backupStudio({ studioRoot, to });
  assert.deepEqual([old.problems, old.counts.tasks, old.counts.chats], [[], null, null], "a backup does not upgrade");
  assert.deepEqual(Object.keys(stateOf(join(studioRoot, ".studio/db"))).filter((name) => /^(context|execution)\.sqlite$/.test(name)), Object.keys(before).filter((name) => /^(context|execution)\.sqlite$/.test(name)));
  const target = join(place, "again");
  await restoreStudio({ backup: old.folder, to: target });
  assert.deepEqual([(await gistOf(target)).tasks, (await listSessions({ studioRoot: target, host: piSessions, projectId: null })).map(({ sessionId }) => sessionId)], [1, [chat]]);
  assert.equal((await listTasks({ studioRoot: target, projectId: (await everythingIn(target)).projects[0].projectId }))[0].taskId, taskId);

  // A later build has made this one.
  const manifest = filesOf(now.folder).find(({ path }) => path.endsWith("execution.sqlite.manifest.json"));
  const content = join(now.folder, "content-0001.bin");
  const bytes = readFileSync(content);
  const text = bytes.subarray(manifest.start, manifest.start + manifest.sizeBytes).toString();
  const newer = text.replace(/"databaseVersion":\d/, '"databaseVersion":9');
  assert.equal(newer.length, text.length);
  bytes.write(newer, manifest.start);
  writeFileSync(content, bytes);
  forge(now.folder, (lines) => lines.map((line) => (line.path === manifest.path ? { ...line, digest: `sha256:${createHash("sha256").update(newer).digest("hex")}` } : line)));
  const error = await assertCodeAsync(lookAtBackup({ backup: now.folder }), "UNSUPPORTED_VERSION");
  assert.deepEqual([error.details.direction, error.details.found], ["newer", 9]);
  await assertCodeAsync(restoreStudio({ backup: now.folder, to: join(place, "newer"), isPartly: true }), "UNSUPPORTED_VERSION");
  assert.ok(!existsSync(join(place, "newer")));
});

test("ST-601, C08: what was deleted, revoked or withdrawn since stays so while the Studio is still there, and comes back when nobody can tell", { timeout: 60_000 }, async (t) => {
  const s = await fullStudio(t);
  const { studioRoot, to, place, projects, chats, notes, tasks, releases, shared, ofA, grant } = s;
  const more = [await chatIn(s, 5), await chatIn(s, 6)];
  const { folder } = await backupStudio({ studioRoot, to });
  await deleteSession({ studioRoot, sessionId: more[0], apply: true });
  await removeSession({ studioRoot, sessionId: more[1], apply: true });
  await deleteNote({ studioRoot, noteId: notes.kept, by: "human", apply: true });
  await s.erase(tasks.draft);
  await revokeGrant({ studioRoot, grantId: grant.grantId });
  await shared.set(releases.knowledge, "revoked", "Wrong since.");
  await withdrawSource({ studioRoot, sourceId: ofA.sourceId });
  mkdirSync(join(studioRoot, ".studio/local/workflows"), { recursive: true });
  const begun = `${s.workflow}.${tasks.ready}.${createId("attempt")}`;
  writeFileSync(join(studioRoot, ".studio/local/workflows", begun), "");
  const untouched = stateOf(studioRoot);

  assert.equal((await lookAtBackup({ backup: folder, beside: studioRoot })).knowsSince, true);
  const restored = await restoreStudio({ backup: folder, to: join(place, "again"), beside: studioRoot });
  assert.deepEqual([restored.knowsSince, restored.untold, restored.losses], [true, [], []]);
  const at = (root) => ({
    sessions: async () => (await listSessions({ studioRoot: root, host: piSessions, projectId: projects.a })).map(({ sessionId }) => sessionId),
    notes: async () => (await readNotes({ studioRoot: root, host: piSessions, projectId: null, sessionId: chats.noted })).length,
    tasks: async () => (await listTasks({ studioRoot: root, projectId: projects.a })).some(({ taskId }) => taskId === tasks.draft),
    grant: async () => (await readGrants(root)).find(({ grantId }) => grantId === grant.grantId).status,
    release: async () => (await readResource(root, releases.knowledge)).releases[0].lifecycle,
    source: async () => (await readSources(root)).find(({ sourceId }) => sourceId === ofA.sourceId).status,
  });
  const look = async (root) => Object.fromEntries(await Promise.all(Object.entries(at(root)).map(async ([name, read]) => [name, await read()])));
  const gone = { sessions: [chats.noted], notes: 0, tasks: false, grant: "withdrawn", release: "revoked", source: "withdrawn" };
  assert.deepEqual(await look(join(place, "again")), gone);
  assert.deepEqual(await look(studioRoot), gone);
  const raw = readFileSync(join(place, "again/.studio/db/context.sqlite"));
  assert.ok(!raw.includes("KEPTNOTE"), "not a byte of it");
  assert.ok(existsSync(join(place, "again/.studio/local/workflows", begun)), "what was begun since is not begun again");
  const isDatabase = (name) => /sqlite/.test(name) || name === ".studio/db";
  assert.deepEqual(Object.entries(stateOf(studioRoot)).filter(([name]) => !isDatabase(name)), Object.entries(untouched).filter(([name]) => !isDatabase(name)), "the other one is as it was");

  // On an empty disk, or beside another Studio, nobody knows.
  await initStudio({ path: join(place, "stranger"), name: "Other" });
  for (const [index, beside] of [null, join(place, "stranger"), join(place, "none")].entries()) {
    const { knowsSince } = await restoreStudio({ backup: folder, to: join(place, `empty-${index}`), beside });
    assert.equal(knowsSince, false);
  }
  const back = await look(join(place, "empty-0"));
  assert.deepEqual([back.sessions.length, back.notes, back.tasks, back.grant, back.release, back.source], [3, 1, true, "inForce", "published", "approved"]);
  // One that is damaged itself says what it can.
  rmSync(join(studioRoot, ".studio/local/tasks"), { recursive: true });
  const partly = await restoreStudio({ backup: folder, to: join(place, "partly"), beside: studioRoot });
  assert.deepEqual(partly.untold, ["tasks"]);
  assert.deepEqual(await look(join(place, "partly")), { ...gone, tasks: true });
});

test("ST-601, O02: it goes into a new folder only, and whatever stops it leaves nothing there", { timeout: 60_000 }, async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  const { folder } = await backupStudio({ studioRoot, to });
  const whole = await gistOf(studioRoot);
  const before = stateOf(studioRoot);
  mkdirSync(join(place, "full"));
  writeFileSync(join(place, "full/mine"), "x");
  for (const [path, code, rule] of [[studioRoot, "DIRTY_CONFLICT", "file.exists"], [join(place, "full"), "DIRTY_CONFLICT", "file.exists"], [join(place, "full/mine"), "DIRTY_CONFLICT", "file.exists"], [join(studioRoot, "library/again"), "INVALID_SCHEMA", "backup.insideStudio"], [join(folder, "again"), "INVALID_SCHEMA", "backup.insideBackup"], [join(place, "none/again"), "SOURCE_UNAVAILABLE"]]) {
    await assertCodeAsync(restoreStudio({ backup: folder, to: path }), code, rule);
  }
  assert.deepEqual(stateOf(studioRoot), before);
  // Named by the folder around it, it gets a new one with the Studio's name, unless that is empty.
  mkdirSync(join(place, "empty"));
  const parents = [];
  for (const name of ["full", "full", "empty"]) parents.push((await restoreStudio({ backup: folder, to: join(place, name), isParent: true })).studioRoot);
  assert.deepEqual(parents, ["full/Test", "full/Test 2", "empty"].map((name) => join(place, name)));
  assert.equal(readFileSync(join(place, "full/mine"), "utf8"), "x");
  assert.deepEqual(await gistOf(join(place, "empty")), whole);

  const parent = join(place, "parent");
  mkdirSync(parent);
  const target = join(parent, "again");
  const steps = [];
  const watching = onDiskSteps(parent, (name) => {
    steps.push(name);
    // As a kill would leave it: all of it, or nothing by that name.
    assert.ok(!existsSync(target) || existsSync(join(target, "studio.yaml")), name);
  });
  await restoreStudio({ backup: folder, to: target }).finally(watching);
  assert.deepEqual(await gistOf(target), whole);
  rmSync(target, { recursive: true });
  const seen = new Set();
  for (const [index, name] of steps.entries()) {
    const kind = name.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "").replace(/\d+/g, "0").replace(/<[^>]+>/g, "");
    if (seen.has(kind) || name.startsWith("rm ")) continue;
    seen.add(kind);
    let at = 0;
    const undo = onDiskSteps(parent, () => { if (at++ === index) throw systemError("ENOSPC"); });
    const error = await restoreStudio({ backup: folder, to: target }).then(() => null, (reason) => reason).finally(undo);
    // After the last step, it is there.
    if (existsSync(target)) assert.deepEqual(await gistOf(target), whole, name);
    else assert.equal(error?.code, "SOURCE_UNAVAILABLE", `${name}: ${error?.stack}`);
    assert.deepEqual(readdirSync(parent).filter((left) => left !== "again"), [], name);
    rmSync(target, { recursive: true, force: true });
  }
  assert.ok(seen.size > 15, String(seen.size));
  for (const part of [0.2, 0.7]) {
    const stop = new AbortController();
    await assertCodeAsync(restoreStudio({ backup: folder, to: target, signal: stop.signal, onProgress: (done, total) => { if (done / total > part) stop.abort(); } }), "CANCELLED");
    assert.deepEqual(readdirSync(parent), []);
  }
  await assertCodeAsync(lookAtBackup({ backup: folder, signal: AbortSignal.abort() }), "CANCELLED");

  const undo = patchFs({ statfs: async () => ({ blocks: 1000, bavail: 1, bsize: 512 }) });
  await assertCodeAsync(restoreStudio({ backup: folder, to: target }), "SOURCE_UNAVAILABLE").finally(undo);
  const noLinks = patchFs({ link: async () => { throw systemError("ENOTSUP"); } });
  await assertCodeAsync(restoreStudio({ backup: folder, to: target }), "UNSUPPORTED_CAPABILITY").finally(noLinks);
  assert.deepEqual(readdirSync(parent), []);

  // Killed for real, in the middle: nothing has the name, and the next one works.
  for (const part of [0.3, 0.8]) {
    const worker = startWorker(t, "run", { studioRoot: parent, stopAt: Math.floor(steps.length * part), work: [["command", { args: ["restore", folder, "--to", target, "--apply"] }]] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.ok((await worker.next()).step);
    await worker.kill();
    assert.ok(!existsSync(target));
  }
  await studio(["restore", folder, "--to", target, "--apply", "--json"]);
  assert.deepEqual(await gistOf(target), whole);
});

test("ST-601: two files whose names differ in case only are both in the backup, and on a disk that cannot tell them apart nobody loses one unknowingly", async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  const { folder } = await backupStudio({ studioRoot, to });
  const draft = filesOf(folder).find(({ path }) => path === "library/skills/draft/SKILL.md");
  forge(folder, (lines) => lines.map((line) => (line.path === "library/skills/draft/run.sh" ? { ...line, path: "library/skills/draft/skill.md" } : line)));
  const isSensitive = (() => { writeFileSync(join(place, "Case"), ""); return !existsSync(join(place, "case")); })();
  const target = join(place, "again");
  assert.deepEqual((await lookAtBackup({ backup: folder })).losses, []);
  if (!isSensitive) {
    await assertCodeAsync(restoreStudio({ backup: folder, to: target }), "DIRTY_CONFLICT", "path.collision");
    assert.ok(!existsSync(target));
    const { losses } = await restoreStudio({ backup: folder, to: target, isPartly: true });
    assert.equal(losses.length, 1);
    // The same with a folder where the other has a file.
    forge(folder, (lines) => lines.map((line) => (line.path === "library/skills/draft/skill.md" ? { ...line, path: "library/skills/draft/skill.md/x" } : line)));
    await assertCodeAsync(restoreStudio({ backup: folder, to: join(place, "third") }), "DIRTY_CONFLICT", "path.collision");
  } else await restoreStudio({ backup: folder, to: target });
  assert.equal(readFileSync(join(target, draft.path), "utf8"), "# Draft\n");
  // Its own manifest says nothing that the list does not say, too.
  forge(folder, (lines) => lines.map((line) => (line.path === "studio.yaml" ? { ...line, path: "library/was-studio.yaml" } : line)));
  assert.equal((await readStudio((await restoreStudio({ backup: folder, to: join(place, "nameless"), isPartly: true })).studioRoot)).name, "Test");
});

test("ST-601: the command line shows first, asks which when there are several, and says what is lost", async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  const line = await studio(["backup", "--to", to, "--studio", studioRoot]);
  assert.match(line, /^Backed up and checked: \d+ bytes in Test .*\n2 resources, 2 releases, 2 projects, 1 chat, 1 task\nNot in it: the projects' own files, Pi's sessions, and the work trees of attempts\.\n$/);
  const target = join(place, "again");
  const shown = await studio(["restore", to]);
  assert.match(shown, /comes back: only the same Studio could tell, named by --studio\.\nPreview only: nothing was written\. Add --to <new dir> --apply to do it\.\n$/);
  assert.match(await studio(["restore", to, "--studio", studioRoot]), /in the Studio that you use now stays so\./);
  assert.match(await studio(["restore", to, "--to", target, "--apply", "--studio", studioRoot]), /^Restored as it was at .*\nFrom now on use only one of the two/);
  await studio(["backup", "--to", to, "--studio", target]);
  assert.match(await studio(["restore", to], 1), /^There are several backups\. Name one:\n {2}Test .*\n {2}Test /);
  const [{ folder }] = await findBackups(to);
  const { start } = filesOf(folder).find(({ path }) => path.startsWith("library/"));
  spoil(join(folder, "content-0001.bin"), start);
  assert.match(await printed(["restore", folder], 3), /Damaged in the backup, so it does not come back:\n {2}library\/skills\/draft\/SKILL\.md\n[^]*Add --to <new dir> --partly --apply/);
  await printed(["restore", folder, "--to", join(place, "third"), "--apply"], 3);
  assert.match(await printed(["restore", folder, "--to", join(place, "third"), "--partly", "--apply"], 3), /^Restored as it was/);
  for (const args of [["restore"], ["restore", folder, "--apply"], ["backup", "--studio", studioRoot], ["restore", folder, "--digest", "x"]]) await printed(args, 2);
});

test("ST-601: a name as long as some systems allow stops neither a backup nor what comes back, and on a disk that does not take it only that file is lost", async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  // 300 bytes, which macOS takes and most of Linux does not.
  const long = `${"汉".repeat(99)}.md`;
  const isTaken = (() => { try { writeFileSync(join(studioRoot, "library", long), "MINE"); return true; } catch { return false; } })();
  const { folder, problems } = await backupStudio({ studioRoot, to });
  assert.deepEqual(problems, []);
  const target = join(place, "again");
  if (!isTaken) {
    forge(folder, (lines) => lines.map((line) => (line.path === "library/skills/draft/run.sh" ? { ...line, path: `library/${long}` } : line)));
    await assertCodeAsync(restoreStudio({ backup: folder, to: target }), "DIRTY_CONFLICT", "path.tooLong");
    assert.deepEqual((await restoreStudio({ backup: folder, to: target, isPartly: true })).losses, [{ what: "file", name: `library/${long}` }]);
  } else {
    await restoreStudio({ backup: folder, to: target });
    assert.equal(readFileSync(join(target, "library", long), "utf8"), "MINE");
  }
  assert.equal(readFileSync(join(target, "library/skills/draft/SKILL.md"), "utf8"), "# Draft\n");
});
