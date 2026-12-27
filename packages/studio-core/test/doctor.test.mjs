// ST-602, O02, R02: whether a whole Studio is sound. The look leaves no trace, goes on behind each damage, takes nothing that is only in the middle of something for damage, and what it says to do puts things right or says what is lost.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { main } from "../scripts/studio-cli.mjs";
import { backupStudio } from "../src/backup/index.ts";
import { createId } from "../src/index.ts";
import { listTasks } from "../src/execution/index.ts";
import { openDiskStore, publishDraft, readGrants, readProjects, readResource } from "../src/registry/index.ts";
import { fullStudio, spoil } from "./support/backups.mjs";
import { startWorker } from "./support/databases.mjs";
import { brief, examine, follow, savepoint } from "./support/doctors.mjs";
import { draftDirectory, stateOf } from "./support/drafts.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";

const inStudio = (root) => (path) => join(root, path);
/** The files of a release's content, by the kind of the object. */
const objects = (root, space) => readdirSync(join(root, ".studio/store", space), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
const holding = (root, text) => objects(root, "blobs").find((path) => readFileSync(path, "utf8") === text);
const solved = { solve: async () => ({ answer: { status: "solved" } }) };

async function isWell({ studioRoot, place, to, database }) {
  // Somebody has the databases open, and one has a journal that was not written back.
  const holder = new DatabaseSync(database);
  holder.exec("PRAGMA journal_mode = WAL");
  holder.prepare("SELECT count(*) FROM tasks").get();
  const before = stateOf(place);
  const progress = [];
  const found = await examine(studioRoot, { verify: true, solver: { port: solved, build: [] }, onProgress: (part) => progress.push(part) });
  assert.deepEqual([found.findings, found.counts, found.backup, found.isVerified], [[], { releases: 9, projects: 2 }, null, true]);
  assert.ok(progress.at(-1) === 1 && progress.every((part, index) => part >= (progress[index - 1] ?? 0)));
  let said = "";
  const code = await main(["doctor", "--studio", studioRoot], { out: (text) => { said += text; }, err: assert.fail });
  // Where the solver is not built, as in most checks on GitHub, that is one thing to look at.
  assert.match(said, code === 0 ? /^Sound: 9 releases, 2 projects\. Never backed up\.\n$/ : /^LOOK.*solver.*\n.*\nNever backed up\.\n$/);
  assert.ok(code === 0 || code === 1);
  assert.deepEqual(stateOf(place), before);
  holder.close();
  const alone = stateOf(place);
  assert.deepEqual((await examine(studioRoot)).findings, []);
  assert.deepEqual(stateOf(place), alone, "and nothing is made beside a closed database");
  await backupStudio({ studioRoot, to });
  assert.equal((await examine(studioRoot)).backup.isThere, true);
  renameSync(to, `${to}-away`);
  const away = await examine(studioRoot);
  assert.deepEqual([away.backup.isThere, away.findings], [false, []], "a stick that is not in is no fault");
}

async function whileOthersWrite(t, { studioRoot, shared }) {
  const { libraryId, sourceId } = shared;
  const work = Array.from({ length: 5 }, (_, index) => {
    const resourceId = createId("resource");
    const draft = draftDirectory(t, { files: { "SKILL.md": `# ${index}\n` }, manifest: { identity: { libraryId, resourceId, slug: `many-${index}` } } });
    return [["resource", "publish", draft], ["resource", "lifecycle", `${libraryId}/${resourceId}@1.0.0`, "revoked", "--irreversible"]].map((args) => ["command", { args: [...args, "--studio", studioRoot, "--source", sourceId] }]);
  }).flat();
  const worker = startWorker(t, "run", { studioRoot, work }, REGISTRY_WORKER);
  await worker.next();
  worker.go();
  let looks = 0;
  for (let isOver = false; !isOver || looks < 3; looks += 1) {
    assert.deepEqual((await examine(studioRoot, { verify: true })).findings, []);
    isOver = await Promise.race([worker.exited.then(() => true), new Promise((resolve) => setImmediate(resolve, false))]);
  }
  assert.deepEqual([...new Set((await worker.next()).map(({ code }) => code))], [0]);
}

/**
 * What is done to a Studio, and what is found: several things at once, so that each is found behind the others.
 * `isNew`: it cannot be mended where it is, and what is whole goes into a new Studio. `lost`: what is gone then.
 */
const DAMAGES = {
  "studio.yaml is gone": { do: ({ at }) => rmSync(at("studio.yaml")), finds: ["studio.missing"] },
  "studio.yaml is damaged": { do: ({ at }) => writeFileSync(at("studio.yaml"), "schemaVersion: 1\nstudioId: ["), finds: ["studio.damaged"] },
  "with a backup: files of releases, the chats and the tasks are damaged, and a project has moved": {
    hasBackup: true,
    do({ root, at, place }) {
      // Shorter than it should be, as after a write that was cut off.
      const cut = holding(root, "# 索引\n");
      chmodSync(cut, 0o644);
      writeFileSync(cut, "# ");
      writeFileSync(at(".studio/db/context.sqlite"), "no database at all, but long enough to be read as a header of one, or so it seems");
      breakPages(at(".studio/db/execution.sqlite"));
      renameSync(join(place, "b"), join(place, "b2"));
    },
    finds: ["database.damaged chats", "database.damaged tasks", "project.gone", "release.content gone 1.0.0", "release.content knowledge 1.0.0", "release.content private 1.0.0"],
    lost: async ({ root, projects }) => assert.equal((await listTasks({ studioRoot: root, projectId: projects.a })).length, 7),
  },
  "with a backup: the whole catalog, the grants, the last record of the projects": {
    hasBackup: true,
    do({ at }) { for (const path of ["catalog", "local/grants", "local/projects/00000002.json"]) rmSync(at(`.studio/${path}`), { recursive: true }); },
    finds: ["records.lost grants", "records.lost projects", "release.lost"],
    async lost({ root }) { assert.deepEqual([(await readProjects(root)).length, (await readGrants(root)).length, (await examine(root)).counts.releases], [2, 2, 9]); },
  },
  "with a backup: the only record of one resource, the last grant, and all of what was deleted": {
    hasBackup: true,
    do({ at, releases: { knowledge } }) { for (const path of [`catalog/releases/${knowledge.libraryId}/${knowledge.resourceId}`, "local/grants/00000003.json", "local/tasks", "local/sessions"]) rmSync(at(`.studio/${path}`), { recursive: true }); },
    finds: ["deletions.missing chats", "deletions.missing tasks", "records.lost grants", "release.lost"],
    lost: async ({ root }) => assert.deepEqual((await readGrants(root)).map(({ status }) => status).sort(), ["inForce", "withdrawn"]),
  },
  "with a backup: studio.yaml, the index, the tasks and their list, to which something was added since": {
    hasBackup: true,
    async do({ at, erase, tasks }) {
      await erase(tasks.draft);
      for (const name of ["00000001", "00000002", "00000003"]) writeFileSync(at(`.studio/local/tasks/${name}.json`), "{");
      breakPages(at(".studio/db/execution.sqlite"));
      writeFileSync(at(".studio/db/registry-index.sqlite"), "nothing that SQLite would know, and long enough for it to look at the first hundred bytes of it, really");
      writeFileSync(at("studio.yaml"), "x: [");
    },
    finds: ["database.damaged tasks", "deletions.damaged tasks", "index.damaged", "studio.damaged"],
  },
  "without a backup: the records of the projects, of which only others speak": { isNew: true, do: ({ at }) => rmSync(at(".studio/local/projects"), { recursive: true }), finds: ["project.unknown", "project.unknown", "records.damaged grants"] },
  "with a backup: bytes of every manifest, every tree and a file": {
    hasBackup: true, do: ({ root }) => { for (const path of [...objects(root, "manifests"), ...objects(root, "trees"), holding(root, "png")]) spoil(path, 1); },
    finds: ["asset", "bundle", "gone", "knowledge", "private", "skill", "template", "workflow"].map((name) => `release.content ${name} ${name === "skill" ? "1.1.0" : "1.0.0"}`),
  },
  "with a backup: a byte of a file, which only reading all of it shows": { hasBackup: true, isHidden: true, do: ({ root }) => spoil(holding(root, "png"), 1), finds: ["release.content asset 1.0.0"] },
  "with a backup: rows that point nowhere, and the chats are gone": { hasBackup: true, do({ at }) { inDatabase(at(".studio/db/execution.sqlite"), "PRAGMA foreign_keys = OFF; DELETE FROM task_revisions"); rmSync(at(".studio/db/context.sqlite")); }, finds: ["database.damaged tasks", "database.missing chats"] },
  "without one: the lists of what was deleted, the mark of a revoked release, the index, project.yaml and a file that is published again": {
    do({ root, at, place, releases: { skill } }) {
      rmSync(at(".studio/local/sessions"), { recursive: true });
      spoil(at(".studio/local/tasks/00000001.json"), 30);
      rmSync(at(`.studio/catalog/releases/${skill.libraryId}/${skill.resourceId}/00000001.revoked.json`));
      writeFileSync(at(".studio/db/registry-index.sqlite"), "nothing that SQLite would know, and long enough for it to look at the first hundred bytes of it, really");
      writeFileSync(join(place, "a/project.yaml"), "{");
      rmSync(holding(root, "png"));
    },
    finds: ["deletions.damaged tasks", "deletions.missing chats", "index.damaged", "project.damaged a", "release.content asset 1.0.0", "release.unmarked skill 1.0.0"],
  },
  "the list of the backups, a folder in the place of the index, a deleted task that is there again, and no project.yaml": {
    hasBackup: true,
    do({ at, tasks, place }) {
      spoil(at(".studio/local/backups/00000001.json"), 30);
      for (const suffix of ["", "-wal", "-shm"]) rmSync(at(`.studio/db/registry-index.sqlite${suffix}`), { force: true });
      mkdirSync(at(".studio/db/registry-index.sqlite"));
      bringBack(at(".studio/db/execution.sqlite"), tasks.deleted);
      rmSync(join(place, "a/project.yaml"));
    },
    finds: ["backups.damaged", "database.behind tasks", "index.damaged", "project.damaged a"],
  },
  "without a backup: the records of the projects and of a release, and the tasks": {
    isNew: true,
    do({ at, releases: { skill } }) {
      spoil(at(".studio/local/projects/00000001.json"), 40);
      spoil(at(`.studio/catalog/releases/${skill.libraryId}/${skill.resourceId}/00000001.json`), 60);
      breakPages(at(".studio/db/execution.sqlite"));
    },
    finds: ["database.damaged tasks", "records.damaged projects", "resource.damaged skill"],
    async lost({ root, releases: { skill } }) {
      assert.deepEqual([await readProjects(root), (await readResource(root, skill)).releases], [[], []]);
    },
  },
  "without a backup: a gap in the sources, a grant, and an event that is gone": {
    isNew: true,
    do({ at, releases: { skill } }) {
      rmSync(at(".studio/local/sources/00000002.json"));
      spoil(at(".studio/local/grants/00000001.json"), 60);
      rmSync(at(`.studio/catalog/events/${skill.libraryId}/${skill.resourceId}/00000001.json`));
    },
    finds: ["records.damaged grants", "records.damaged sources", "resource.damaged skill"],
  },
  "an attempt whose process was stopped with the computer, and a step that nobody finished": { isAtWork: true, do(s) { s.restarted(s.attempt.attemptId); s.sql("UPDATE outbox SET done_at = NULL WHERE attempt_id = ? AND topic = 'tree.make'", s.second); }, finds: ["attempt.over active (1)", "attempt.undone review (1)"] },
  "an attempt of which nothing is seen, and a work tree that the database does not know": {
    isAtWork: true,
    do(s) {
      forget(s);
      for (const rows of ["receipts WHERE result_id IN (SELECT result_id FROM results WHERE attempt_id = ?)", "decisions WHERE attempt_id = ?", "results WHERE attempt_id = ?", "outbox WHERE attempt_id = ?", "reservations WHERE attempt_id = ?", "snapshots WHERE attempt_id = ?", "workspaces WHERE attempt_id = ?", "attempts WHERE attempt_id = ?"]) s.sql(`DELETE FROM ${rows}`, s.second);
    },
    finds: ["attempt.unsure active (1)", "tree.unknown"],
  },
};

const whatOnlyAPersonKnows = ({ place, asset, projects }, { name }) => ({
  "<the folder that it was published from>": asset, "<--project and its ID, or --shared>": "--shared", "<its folder now>": join(place, "b2"), "<its folder>": join(place, name === projects.a ? "a" : "b"),
});
/** Something of the pages behind the first, which SQLite's own check finds. */
function breakPages(path) {
  for (const suffix of ["-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });
  const bytes = readFileSync(path);
  bytes.fill(0xff, 4096 * 2, 4096 * 6);
  writeFileSync(path, bytes);
}
function inDatabase(path, sql) {
  const db = new DatabaseSync(path);
  db.exec(sql);
  db.close();
}
function bringBack(path, taskId) {
  const db = new DatabaseSync(path);
  db.prepare("INSERT INTO tasks SELECT ?, project_id, created_at, 'draft', 1 FROM tasks LIMIT 1").run(taskId);
  db.prepare("INSERT INTO task_revisions SELECT ?, 1, author, recorded_at, content FROM task_revisions LIMIT 1").run(taskId);
  db.close();
}
/** Its process is another one, and the mark says the same. */
function forget({ attempt: { attemptId }, sql, markOf }) {
  const [{ process: known }] = sql("SELECT process FROM leases WHERE attempt_id = ?", attemptId);
  const other = JSON.stringify({ ...JSON.parse(known), pid: 999_999, startedAt: "never" });
  sql("UPDATE leases SET process = ? WHERE attempt_id = ?", other, attemptId);
  writeFileSync(markOf(attemptId), `${other}\n`);
}

test("ST-602, O02, R02: a sound Studio is one line, also while others write, and no look leaves a trace. Each damage is found by its name, all else goes on, and doing what stands there puts it right or says what is lost", { timeout: 180_000 }, async (t) => {
  const s = await fullStudio(t);
  const { studioRoot: root, place, to } = s;
  const asset = draftDirectory(t, { kind: "asset", manifest: { identity: { libraryId: s.shared.libraryId, resourceId: s.releases.asset.resourceId, slug: "asset" } } });
  await publishDraft({ studioRoot: root, store: openDiskStore(root), sourceId: s.shared.sourceId, draft: asset });
  const [{ attempt_id: second }] = s.sql("SELECT attempt_id FROM attempts JOIN tasks USING (task_id) WHERE task_id = ?", s.tasks.review);
  const plain = savepoint(place);
  await t.test("sound, while a run is at work: not a byte of it or its projects is another afterwards", () => isWell(s));
  plain.restore();
  await t.test("while others publish and revoke", (own) => whileOthersWrite(own, s));
  t.after(plain.remove);
  const seen = new Set();
  for (const [name, damage] of Object.entries(DAMAGES)) await t.test(name, async () => {
    plain.restore();
    // Looking at all processes of the machine takes most of the time, and is only needed for these.
    if (!damage.isAtWork) s.close(s.attempt.attemptId);
    if (damage.hasBackup) await backupStudio({ studioRoot: root, to });
    const own = { ...s, root, second, asset, at: inStudio(root) };
    await damage.do(own);
    const before = stateOf(root);
    const quick = await examine(root);
    if (damage.isHidden) assert.deepEqual(brief(quick), []);
    const found = damage.isHidden ? await examine(root, { verify: true }) : quick;
    assert.deepEqual(brief(found), damage.finds);
    for (const { rule } of found.findings) seen.add(rule);
    assert.deepEqual(stateOf(root), before, "it mends nothing by itself");
    // All of it from top to bottom as it is printed, and then another look: what was lost with one thing can ask for more, such as registering the projects again.
    let now = root;
    let looked = found;
    for (let rounds = 0; ; rounds += 1) {
      const open = looked.findings.filter(({ severity }) => severity !== "note");
      if (open.length === 0) break;
      assert.ok(rounds < 4, `it does not end: ${open.map(({ rule }) => rule)}`);
      for (const one of open) await follow(one, whatOnlyAPersonKnows(own, one));
      const isMoved = now === root && existsSync(`${root}-new`);
      if (isMoved) now = `${root}-new`;
      if (isMoved || (rounds === 0 && !damage.isNew)) await damage.lost?.({ ...own, root: now });
      looked = await examine(now, { verify: true });
    }
    assert.equal(now !== root, damage.isNew ?? false);
  });
  assert.ok(seen.size >= 18, [...seen].join());
});
