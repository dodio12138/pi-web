// ST-601, O01, O02: making a backup of a whole Studio: what goes in, what is named instead, one that holds together while others write, and nothing that looks like one when it was not finished.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backupStudio, findBackups, lastBackup, lookAtBackup, restoreStudio } from "../src/backup/index.ts";
import { deleteTask, listTasks } from "../src/execution/index.ts";
import { createProject, grantRead, openDiskStore, readGrants, readProjects, readSources, rebuildRegistryIndex } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { everythingIn, gistOf, libraryIn, smallStudio } from "./support/backups.mjs";
import { studio } from "./support/cli.mjs";
import { startWorker } from "./support/databases.mjs";
import { onDiskSteps } from "./support/disk-steps.mjs";
import { stateOf } from "./support/drafts.mjs";
import { faults, patchFs, systemError } from "./support/fs-faults.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";

const linesOf = (folder) => readFileSync(join(folder, "backup.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

test("ST-601: what can be made again stays out, what nobody knows is named, and neither a link nor a pipe is followed", async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  const put = (path, text = "x") => { mkdirSync(join(studioRoot, path, ".."), { recursive: true }); writeFileSync(join(studioRoot, path), text); };
  writeFileSync(join(place, "secret"), "OUTSIDE");
  for (const path of ["backups/execution-v1.sqlite", "projects/game/main.gd", ".studio/cache/x", ".studio/db/other.sqlite", ".studio/local/other/x", ".studio/store/blobs/sha256/ab/x", ".studio/local/workflows/x", "notes.txt"]) put(path, "LEFTOUT");
  for (const path of [".studio/store/incoming/blob-x", ".studio/store/quarantine/blob-x", ".studio/db/registry-index.sqlite.damaged-1", "library/.DS_Store", `.studio/local/tasks/.00000009.json.tmp-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`]) put(path, "LEFTOUT");
  symlinkSync(join(place, "secret"), join(studioRoot, "library/link.md"));
  execFileSync("mkfifo", [join(studioRoot, "library/pipe")]);
  put("policies/own.yaml", "MINE");
  put("library/.git/config", "MINE, TOO");
  const made = await backupStudio({ studioRoot, to });
  assert.deepEqual(made.leftOut.map(({ path, why }) => `${why} ${path}`).sort(), [
    "link library/link.md", "oldCopies backups", "special library/pipe",
    ...[".studio/cache", ".studio/db/other.sqlite", ".studio/local/other", ".studio/local/workflows/x", ".studio/store/blobs/sha256/ab/x", "notes.txt", "projects"].map((path) => `unknown ${path}`),
  ]);
  assert.deepEqual(made.problems, []);
  const bytes = readFileSync(join(made.folder, "content-0001.bin"));
  for (const word of ["LEFTOUT", "OUTSIDE"]) assert.ok(!bytes.includes(word), word);
  for (const word of ["MINE", "MINE, TOO", "KEPTNOTE"]) assert.ok(bytes.includes(word), word);
  const [head] = linesOf(made.folder);
  assert.deepEqual(head.notIncluded, ["projectFiles", "hostSessions", "workTrees"], "the backup says so itself");
  assert.ok(!linesOf(made.folder).some((line) => line.path?.includes("backups") || line.path?.includes("registry-index")));
  assert.deepEqual([statSync(made.folder).mode & 0o777, ...readdirSync(made.folder).map((name) => statSync(join(made.folder, name)).mode & 0o777)], [0o700, 0o600, 0o600, 0o600], "for the person alone");
  await restoreStudio({ backup: made.folder, to: join(place, "again") });
  assert.equal(readFileSync(join(place, "again/library/.git/config"), "utf8"), "MINE, TOO");
  assert.equal(statSync(join(place, "again/library/skills/draft/run.sh")).mode & 0o777, 0o755);
});

test("ST-601: a backup goes beside the others, never over one, never into a Studio, and is cut into files of one length", async (t) => {
  const { studioRoot, to, place } = await smallStudio(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const all = [];
  for (const volumeBytes of [undefined, 1000, 4096]) all.push(await backupStudio({ studioRoot, to, volumeBytes }));
  assert.deepEqual(all.map(({ name }) => name), [all[0].name, `${all[0].name} 2`, `${all[0].name} 3`], "in the same second");
  t.mock.timers.reset();
  const parts = readdirSync(all[1].folder).filter((name) => name.startsWith("content-"));
  assert.equal(parts.length, Math.ceil(all[1].sizeBytes / 1000));
  assert.ok(parts.slice(0, -1).every((name) => statSync(join(all[1].folder, name)).size === 1000));
  assert.deepEqual((await lookAtBackup({ backup: all[1].folder })).losses, []);

  const before = stateOf(studioRoot);
  mkdirSync(join(place, "other/inside"), { recursive: true });
  writeFileSync(join(place, "other/studio.yaml"), "x");
  symlinkSync(studioRoot, join(place, "way-in"));
  for (const path of [studioRoot, join(studioRoot, "library"), join(place, "way-in"), join(place, "other/inside")]) await assertCodeAsync(backupStudio({ studioRoot, to: path }), "INVALID_SCHEMA", "backup.insideStudio");
  await assertCodeAsync(backupStudio({ studioRoot, to: join(place, "none") }), "SOURCE_UNAVAILABLE");
  await assertCodeAsync(backupStudio({ studioRoot, to: join(place, "other/studio.yaml") }), "INVALID_SCHEMA", "file.notDirectory");
  await assertCodeAsync(backupStudio({ studioRoot: place, to }), "NOT_FOUND_OR_DENIED");
  process.env.STUDIO_ATTEMPT = "attempt_x";
  t.after(() => { delete process.env.STUDIO_ATTEMPT; });
  await assertCodeAsync(backupStudio({ studioRoot, to }), "PERMISSION_DENIED");
  delete process.env.STUDIO_ATTEMPT;
  assert.deepEqual(stateOf(studioRoot), before);
  assert.equal(readdirSync(to).length, 3);
});

test("ST-601, O02: whichever step fails, there is no backup and no rest of one, the Studio is as it was, and the reason is said", async (t) => {
  const { studioRoot, to } = await smallStudio(t);
  await backupStudio({ studioRoot, to });
  const first = readdirSync(to);
  const before = await everythingIn(studioRoot);
  const steps = [];
  let isLooking = false;
  const looking = async (work) => { isLooking = true; try { return await work(); } finally { isLooking = false; } };
  // As it would be found after a kill at each step: none, or one that is whole.
  const restore = onDiskSteps(to, async (name) => {
    if (isLooking) return;
    steps.push(name);
    const found = await looking(() => findBackups(to));
    if (found.length > 1) assert.deepEqual((await looking(() => lookAtBackup({ backup: found[0].folder }))).losses, [], name);
    else assert.deepEqual(found.map(({ name: known }) => known), first, name);
  });
  const made = await backupStudio({ studioRoot, to, volumeBytes: 100_000 });
  restore();
  rmSync(made.folder, { recursive: true });
  assert.ok(steps.length > 50 && ["mkdir", "create", "write", "sync"].every((name) => steps.some((step) => step.startsWith(name))));
  const isOfBackup = (name) => / Test \d/.test(name);
  const seen = new Set();
  for (const [index, name] of steps.entries()) {
    // Each kind of step once: the others of its kind are the same code.
    const kind = name.replace(/\d+/g, "0");
    if (!isOfBackup(name) || seen.has(kind)) continue;
    seen.add(kind);
    for (const code of ["ENOSPC", "EIO"]) {
      let at = 0;
      const undo = onDiskSteps(to, () => { if (at++ === index) throw systemError(code); });
      const error = await backupStudio({ studioRoot, to, volumeBytes: 100_000 }).then(() => null, (reason) => reason).finally(undo);
      assert.equal(error?.code, "SOURCE_UNAVAILABLE", `${code} at ${name}: ${error?.stack}`);
      assert.equal(error.details.reason, code === "ENOSPC" ? "storageFull" : "unreachable");
      assert.doesNotMatch(JSON.stringify(error), /private|stick/);
      assert.deepEqual(readdirSync(to), first, `${code} at ${name}`);
    }
  }
  assert.ok(seen.size >= 5, [...seen].join());
  assert.deepEqual(await everythingIn(studioRoot), before);

  // No room is said before anything is written, and a disk that does not know is tried.
  const undo = patchFs({ statfs: async () => ({ blocks: 1000, bavail: 1, bsize: 512 }), mkdir: async () => { throw new Error("nothing may be written"); } });
  await assertCodeAsync(backupStudio({ studioRoot, to }), "SOURCE_UNAVAILABLE").finally(undo);
  faults(t, { statfs: async () => ({ blocks: 0, bavail: 0, bsize: 512 }) });
  await backupStudio({ studioRoot, to });
});

test("ST-601: a disk that gives back something else than was written gets no backup, and one that is stopped leaves nothing", async (t) => {
  const { studioRoot, to } = await smallStudio(t);
  let isBroken = true;
  faults(t, { open: async (real, path, ...rest) => {
    const handle = await real(path, ...rest);
    if (isBroken && /content-/.test(path) && rest[0] === "wx") {
      const write = handle.write.bind(handle);
      let count = 0;
      handle.write = (chunk, ...at) => { const bytes = Buffer.from(chunk); if (count++ === 3) bytes[at[0]] ^= 1; return write(bytes, ...at); };
    }
    return handle;
  } });
  const error = await assertCodeAsync(backupStudio({ studioRoot, to }), "INTEGRITY_FAILED");
  assert.match(error.message, /cannot be trusted/);
  isBroken = false;
  assert.deepEqual(readdirSync(to), []);
  for (const part of [0.1, 0.4, 0.6, 0.9]) {
    const stop = new AbortController();
    await assertCodeAsync(backupStudio({ studioRoot, to, signal: stop.signal, onProgress: (done, total) => { if (done / total > part) stop.abort(); } }), "CANCELLED");
    assert.deepEqual(readdirSync(to), [], `stopped at ${part}`);
  }
  await assertCodeAsync(backupStudio({ studioRoot, to, signal: AbortSignal.abort() }), "CANCELLED");
  assert.equal(await lastBackup(studioRoot), null);
});

test("ST-601, O01: while others publish, revoke, write and delete, nothing in a backup leads to something that is not in it", { timeout: 60_000 }, async (t) => {
  const s = await smallStudio(t);
  const { studioRoot, to, place, projects } = s;
  let isOver = false;
  let count = 0;
  const work = [
    async () => { const library = await libraryIn(t, studioRoot, count % 2 ? projects.a : undefined); const release = await library.publish("asset", { files: { "sprites/hero.png": `${count}`, "sprites/tree.png": "t" } }); await library.set(release, "revoked"); },
    async () => { const id = await s.create({ title: `task ${count}` }); if (count % 2) await deleteTask({ studioRoot, projectId: null, taskId: id, revision: 1, by: "human", apply: true }); },
    async () => { const root = join(place, `p${count}`); mkdirSync(root); const { project } = await createProject({ studioRoot, root, name: `p${count}` }); await grantRead({ studioRoot, readerId: projects.a, ownerId: project.projectId }); },
    async () => { writeFileSync(join(studioRoot, "library/skills/draft/SKILL.md"), `# ${"x".repeat(count * 7)}\n`); },
  ];
  const writing = work.map(async (one) => { while (!isOver) { count += 1; await one(); await new Promise(setImmediate); } });
  const made = [];
  while (made.length < 3 || made.at(-1).files < made[0].files + 20) made.push(await backupStudio({ studioRoot, to }));
  isOver = true;
  await Promise.all(writing);
  assert.ok(made.at(-1).files > made[0].files, "they did write meanwhile");
  for (const [index, { folder, problems, counts }] of made.entries()) {
    assert.deepEqual(problems.filter(({ why }) => why !== "changing"), []);
    const again = join(place, `restored-${index}`);
    await restoreStudio({ backup: folder, to: again });
    // Every release with its source and all its content, and everything that names a project.
    const { problems: missing, releases } = await rebuildRegistryIndex({ studioRoot: again, store: openDiskStore(again), verify: true });
    assert.deepEqual([missing, releases], [[], counts.releases]);
    const known = (await readProjects(again)).map(({ projectId }) => projectId);
    assert.ok([...await readSources(again), ...await readGrants(again).then((grants) => grants.map(({ ownerId: projectId }) => ({ projectId })))].every(({ projectId }) => projectId === undefined || known.includes(projectId)));
    // How many there are changes while they are copied. That they open is what the list of what was deleted, copied after them, is for.
    assert.ok((await Promise.all(known.map((projectId) => listTasks({ studioRoot: again, projectId })))).flat().some(({ taskId }) => taskId === s.taskId));
  }
});

test("ST-601: a draft that is being written is read again, a record that is not there is named, and what the Studio has lost before is said by its name", async (t) => {
  const { studioRoot, to, place, releases, taskId, shared } = await smallStudio(t);
  let changes = 0;
  const draft = join(studioRoot, "library/skills/draft/SKILL.md");
  const undo = patchFs({ open: async (real, path, ...rest) => {
    const handle = await real(path, ...rest);
    if (path === draft && changes < 2) { const read = handle.read.bind(handle); handle.read = async (...args) => { const found = await read(...args); writeFileSync(draft, `# Draft ${changes += 1}\n`); return found; }; }
    return handle;
  } });
  const sound = await backupStudio({ studioRoot, to }).finally(undo);
  assert.deepEqual(sound.problems, []);
  assert.ok(readFileSync(join(sound.folder, "content-0001.bin")).includes(readFileSync(draft)));
  assert.ok(!readFileSync(join(sound.folder, "content-0001.bin")).includes("# Draft 1\n"), "the first reading is written over");

  // The Studio's own disk has lost things. All else is saved, and copied as it is.
  const { treeDigest } = (await everythingIn(studioRoot)).catalog[`null ${releases[1].resourceId} 1.0.0`].manifest;
  const { entries } = JSON.parse(readFileSync(join(studioRoot, `.studio/store/trees/sha256/${treeDigest.slice(7, 9)}/${treeDigest.slice(7)}`), "utf8"));
  const [big, index] = entries.map(({ blobDigest }) => join(studioRoot, `.studio/store/blobs/sha256/${blobDigest.slice(7, 9)}/${blobDigest.slice(7)}`));
  chmodSync(big, 0o600);
  writeFileSync(big, "rotten");
  const other = await shared.publish("asset", { slug: "pictures" });
  const log = `.studio/catalog/releases/${other.libraryId}/${other.resourceId}`;
  await shared.publish("asset", { slug: "pictures", resourceId: other.resourceId, version: "1.1.0" });
  rmSync(join(studioRoot, log, "00000001.json"));
  const made = await backupStudio({ studioRoot, to });
  assert.deepEqual(made.problems.map(({ why, release, path }) => `${why} ${release ?? path}`).sort(), ["damaged notes 1.0.0", `missing ${log}/00000001.json`]);
  assert.ok(existsSync(index));
  const look = await lookAtBackup({ backup: made.folder });
  assert.deepEqual([look.losses, look.problems.length], [[], 2], "the backup itself is whole");
  assert.equal((await lookAtBackup({ backup: sound.folder })).problems.length, 0);

  // A database that nobody can read, and one of which the list of what was deleted is lost.
  writeFileSync(join(studioRoot, ".studio/db/context.sqlite"), "not a database");
  for (const suffix of ["-wal", "-shm"]) rmSync(join(studioRoot, `.studio/db/context.sqlite${suffix}`), { force: true });
  rmSync(join(studioRoot, ".studio/local/tasks"), { recursive: true });
  const worse = await backupStudio({ studioRoot, to });
  assert.deepEqual(worse.problems.map(({ why, path }) => `${why} ${path}`).filter((text) => /(db|local)\//.test(text)).sort(), ["damaged .studio/db/context.sqlite", "damaged .studio/local/tasks"]);
  assert.deepEqual([worse.counts.chats, worse.counts.tasks], [null, null]);
  await restoreStudio({ backup: worse.folder, to: join(place, "again") });
  const db = new DatabaseSync(join(place, "again/.studio/db/execution.sqlite"));
  assert.deepEqual(db.prepare("SELECT task_id FROM tasks").all().map((row) => row.task_id), [taskId], "the tasks are there");
  db.close();
});

test("ST-601: a process that is killed in the middle leaves no backup, and the next one works", { timeout: 60_000 }, async (t) => {
  const s = await smallStudio(t);
  const { studioRoot, to } = s;
  const before = await gistOf(studioRoot);
  let steps = 0;
  const undo = onDiskSteps(to, () => { steps += 1; });
  await backupStudio({ studioRoot, to }).finally(undo);
  const kept = readdirSync(to);
  for (const part of [0.3, 0.5, 0.7]) {
    const worker = startWorker(t, "run", { studioRoot: to, stopAt: Math.floor(steps * part), work: [["command", { args: ["backup", "--to", to, "--studio", studioRoot] }]] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.ok((await worker.next()).step);
    assert.equal((await worker.kill()).signal, "SIGKILL");
    assert.deepEqual((await findBackups(to)).map(({ name }) => name), kept, `killed at ${part}`);
  }
  assert.ok(readdirSync(to).length > kept.length, "what it left is there, and is no backup");
  const left = readdirSync(to).find((name) => !kept.includes(name));
  await assertCodeAsync(lookAtBackup({ backup: join(to, left) }), "SOURCE_INCOMPLETE");
  await assertCodeAsync(restoreStudio({ backup: join(to, left), to: join(s.place, "again") }), "SOURCE_INCOMPLETE");
  assert.deepEqual(await gistOf(studioRoot), before);
  const { backup } = await studio(["backup", "--to", to, "--studio", studioRoot, "--json"]);
  assert.deepEqual((await findBackups(to)).map(({ name }) => name).sort(), [...kept, backup.name].sort());
});
