// ST-602, O02: the ways to put a Studio right that are new: its own file, what the store has lost, and one database of a backup of all. Each does only what cannot be wrong, shows it first, and refuses the rest.
import assert from "node:assert/strict";
import { chmodSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { backupStudio, restoreLost, restoreStudio } from "../src/backup/index.ts";
import { commandLine } from "../src/doctor/index.ts";
import { createId } from "../src/index.ts";
import { listTasks } from "../src/execution/index.ts";
import { grantRead, initStudio, openDiskStore, readCatalogSnapshot, readStudio } from "../src/registry/index.ts";
import { copyAsItStands, lookIntoDatabase, migrateDatabase, openDatabase } from "../src/storage/index.ts";
import { assertCode, assertCodeAsync } from "./helpers.mjs";
import { attemptSetting, put } from "./support/attempts.mjs";
import { smallStudio, spoil } from "./support/backups.mjs";
import { main } from "../scripts/studio-cli.mjs";
import { printed, studio } from "./support/cli.mjs";
import { notes, temporaryDirectory } from "./support/databases.mjs";
import { brief, examine, follow } from "./support/doctors.mjs";
import { draftDirectory, stateOf } from "./support/drafts.mjs";


const objects = (root, space) => readdirSync(join(root, ".studio/store", space), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
const POLICY = { kinds: ["skill", "knowledge", "asset"], permissions: [], environment: {} };

test("ST-602: a Studio that has lost its own file is the same one again, by what its projects say, and never another", async (t) => {
  const { studioRoot, place } = await smallStudio(t);
  const { studioId } = await readStudio(studioRoot);
  rmSync(join(studioRoot, "studio.yaml"));
  // The first project is at another place, and the second says it.
  renameSync(join(place, "a"), join(place, "away"));
  assert.deepEqual(await initStudio({ path: studioRoot, name: "Again" }), { schemaVersion: 1, studioId, name: "Again" });
  assert.deepEqual(brief(await examine(studioRoot)), ["project.gone"]);

  rmSync(join(studioRoot, "studio.yaml"));
  writeFileSync(join(place, "b/project.yaml"), readFileSync(join(place, "b/project.yaml"), "utf8").replace(studioId, createId("studio")));
  renameSync(join(place, "away"), join(place, "a"));
  for (const what of ["they name two", "none is there"]) {
    if (what === "none is there") for (const name of ["a", "b"]) renameSync(join(place, name), join(place, `${name}-away`));
    const before = stateOf(studioRoot);
    await assertCodeAsync(initStudio({ path: studioRoot, name: "Again" }), "RECOVERY_REQUIRED");
    assert.deepEqual(stateOf(studioRoot), before, what);
  }
  assert.deepEqual(brief(await examine(studioRoot)), ["studio.missing"]);
});

const only = ({ isWritten, files, records, lost, others }) => ({ isWritten, files, records, lost, others });
test("ST-602: what the store has lost comes back from a backup, and nothing else: shown first, not from another Studio, and not what is damaged there, too", async (t) => {
  const s = await smallStudio(t);
  const { studioRoot, to, place } = s;
  const { folder } = await backupStudio({ studioRoot, to });
  await s.create({ title: "since" });
  assert.match(await printed(["restore", to, "--lost", "--studio", studioRoot, "--apply"]), /^Nothing that this backup holds is missing or damaged here\.\n$/);
  const [gone, changed] = objects(studioRoot, "blobs");
  const bytes = [gone, changed].map((path) => readFileSync(path));
  rmSync(gone);
  spoil(changed, 0);
  const before = stateOf(studioRoot);
  assert.match(await printed(["restore", to, "--lost", "--studio", studioRoot]), /^2 files of releases would be put back, .*\nPreview only/);
  assert.deepEqual(stateOf(studioRoot), before);

  const other = join(place, "other");
  await initStudio({ path: other, name: "Other" });
  await assertCodeAsync(restoreLost({ backup: folder, studioRoot: other, apply: true }), "PERMISSION_DENIED");
  // One of the two is damaged in the backup as well.
  const content = join(folder, "content-0001.bin");
  const all = readFileSync(content);
  const mend = spoil(content, all.indexOf(bytes[0]));
  const { restoring } = await studio(["restore", to, "--lost", "--studio", studioRoot, "--apply", "--json"], 3);
  assert.deepEqual(only(restoring), { isWritten: true, files: 1, records: 0, lost: 1, others: [] });
  assert.deepEqual(readFileSync(changed), bytes[1]);
  mend();
  assert.deepEqual(only(await restoreLost({ backup: folder, studioRoot, apply: true })), { isWritten: true, files: 1, records: 0, lost: 0, others: [] });
  assert.deepEqual([readFileSync(gone), brief(await examine(studioRoot, { verify: true }))], [bytes[0], []]);
  assert.equal((await listTasks({ studioRoot, projectId: s.projects.a })).length, 2, "and all else is as it is now");

  // The second mark of a revoked release is no entry of a log, and comes back like one.
  const { libraryId, resourceId } = s.releases[0];
  const mark = join(studioRoot, ".studio/catalog/releases", libraryId, resourceId, "00000001.revoked.json");
  const marked = readFileSync(mark);
  spoil(mark, 40);
  const [{ rule, commands }] = (await examine(studioRoot)).findings;
  assert.deepEqual([rule, commands], ["resource.damaged", [["studio", "restore", folder, "--lost", "--studio", studioRoot, "--apply"]]]);
  await studio(commands[0].slice(1));
  assert.deepEqual([readFileSync(mark), brief(await examine(studioRoot))], [marked, []]);

  // Only one database, of a backup of all: which one, when there are several, is for the person to say.
  await backupStudio({ studioRoot, to });
  const words = ["task", "restore", to, "--replaced", join(place, "replaced.sqlite"), "--studio", studioRoot];
  assert.match(await printed(words, 1), /^There are several backups\. Name one:/);
  words[2] = folder;
  const { restoring: preview } = await studio([...words, "--json"]);
  assert.deepEqual([preview.isWritten, preview.tasks, preview.missing.length], [false, 1, 1], "it says what goes with that");
  await studio([...words, "--apply"]);
  assert.equal((await listTasks({ studioRoot, projectId: s.projects.a })).length, 1);
});

test("ST-602: when nobody has the content any more, revoking the version is a way out; and the files of a project put it back when they are published again", async (t) => {
  const s = await smallStudio(t);
  const { studioRoot, projects, place } = s;
  put(join(place, "a"), { "notes/index.md": "# Kept\n", "notes/more.md": "more\n" });
  const words = ["resource", "keep", "notes", "--kind", "knowledge", "--description", "d", "--project", projects.a, "--studio", studioRoot];
  const { digest } = await studio([...words, "--json"]);
  await studio([...words, "--digest", digest, "--apply"]);
  const kept = objects(studioRoot, "blobs").find((path) => readFileSync(path, "utf8") === "more\n");
  rmSync(kept);
  const [{ commands: [command] }] = (await examine(studioRoot)).findings;
  assert.deepEqual([command.slice(0, 3), command.slice(-2)], [["studio", "resource", "keep"], ["--", "notes"]], "where the files are is known");
  const again = await studio(["--json", ...command.slice(1)]);
  assert.equal((await studio(["--digest", again.digest, "--apply", "--json", ...command.slice(1)])).status, "unchanged");
  assert.deepEqual([readFileSync(kept, "utf8"), (await examine(studioRoot, { verify: true })).findings], ["more\n", []]);
  // Changed since, so it is not that file any more, and nothing wrong is stored.
  rmSync(kept);
  writeFileSync(join(place, "a/notes/more.md"), "other\n");
  assert.deepEqual(brief(await examine(studioRoot)), ["release.content notes 1.0.0"]);

  const [, notesRelease] = s.releases;
  for (const path of objects(studioRoot, "manifests")) if (JSON.parse(readFileSync(path, "utf8")).identity.resourceId === notesRelease.resourceId) rmSync(path);
  const catalog = () => readCatalogSnapshot({ studioRoot, store: openDiskStore(studioRoot), policy: POLICY, projectId: null });
  assert.equal((await catalog()).problems.length, 1);
  await s.shared.set(notesRelease, "revoked");
  assert.deepEqual((await catalog()).problems, [], "its library is whole again");
  // What is left is the other one, which is called the same and lacks a file.
  assert.equal(brief(await examine(studioRoot)).length, 1);
});

test("ST-602: a new Studio from what is whole has none of what was damaged before the backup, and says so", async (t) => {
  const { studioRoot, to, place, releases: [skill] } = await smallStudio(t);
  spoil(join(studioRoot, `.studio/catalog/releases/${skill.libraryId}/${skill.resourceId}/00000001.json`), 80);
  writeFileSync(join(studioRoot, ".studio/db/execution.sqlite"), "no database, but long enough that SQLite has to look at what it says there first of all");
  const { folder } = await backupStudio({ studioRoot, to });
  const as = await restoreStudio({ backup: folder, to: join(place, "as-it-was") });
  assert.deepEqual([as.losses, brief(await examine(as.studioRoot))], [[], ["database.missing tasks", "resource.damaged skill"]]);
  const rest = await restoreStudio({ backup: folder, to: join(place, "the-rest"), isPartly: true });
  assert.deepEqual([rest.losses.map(({ what, name }) => `${what} ${name}`).sort(), (await examine(rest.studioRoot, { verify: true })).findings], [["resource skill", "tasks null"], []]);
});

test("ST-602: what cannot be read is no damage, and the command line says that there is no whole answer", async (t) => {
  const { studioRoot, shared } = await smallStudio(t);
  if (process.getuid() === 0) return t.skip("nothing is closed to root");
  const closed = join(studioRoot, ".studio/catalog/releases", shared.libraryId);
  chmodSync(closed, 0);
  const { diagnosis } = await studio(["doctor", "--studio", studioRoot, "--json"], 3).finally(() => chmodSync(closed, 0o755));
  assert.ok(diagnosis.findings.some(({ rule, severity }) => rule === "path.unreadable" && severity === "broken"));
  assert.ok(!JSON.stringify(diagnosis.findings).includes("damaged"), JSON.stringify(diagnosis.findings));
  await printed(["doctor", "--studio", join(studioRoot, "nowhere")], 1);
});

test("ST-602: a look into a database waits for no lock, sees what stands in the journal only, and tells an older version from damage", async (t) => {
  const place = temporaryDirectory(t);
  const path = join(place, "notes.sqlite");
  await migrateDatabase({ path, definition: notes(2), create: true });
  const count = (handle) => handle.get("SELECT count(*) AS count FROM notes").count;
  const look = (definition = notes(2)) => lookIntoDatabase({ path, definition, work: count });
  assert.equal(await look(), 1);
  const writer = openDatabase({ path, definition: notes(2) });
  writer.transaction((handle) => handle.run("INSERT INTO notes (body) VALUES ('second')"));
  const holder = new DatabaseSync(path);
  holder.exec("BEGIN IMMEDIATE");
  const names = readdirSync(place);
  assert.equal(await look(), 2, "also while somebody writes");
  holder.exec("ROLLBACK");
  // A journal without its index, as after copying the two: read elsewhere, and nothing is made here.
  const copy = join(place, "copied.sqlite");
  await copyAsItStands(path, copy);
  assert.deepEqual([await lookIntoDatabase({ path: copy, definition: notes(2), work: count }), readdirSync(place)], [2, [...names, "copied.sqlite", "copied.sqlite-wal"].sort()]);
  holder.close();
  writer.close();
  // Somebody has it for themselves for a moment, just while it is read as if nobody could change it.
  let looks = 0;
  const seen = await lookIntoDatabase({ path, definition: notes(2), work(handle) {
    if ((looks += 1) === 1) {
      const other = openDatabase({ path, definition: notes(2) });
      other.transaction((writing) => writing.run("INSERT INTO notes (body) VALUES ('third')"));
      other.close();
    }
    return count(handle);
  } });
  assert.deepEqual([seen, looks], [3, 2]);
  const error = await look(notes(3)).then(() => null, (reason) => reason);
  assertCode(() => { throw error; }, "UNSUPPORTED_VERSION");
  assert.equal(error.details.direction, "older");
  assert.equal(await lookIntoDatabase({ path: join(place, "none.sqlite"), definition: notes(2), work: count }), null);
});

const of = ({ findings }, rule) => findings.find((one) => one.rule === rule);

test("ST-602: a catalog that is gone without a backup is told by the store and the index; one manifest without a record is no damage; and nothing at all is not called sound", async (t) => {
  const { studioRoot, to, place, shared } = await smallStudio(t);
  const files = { "SKILL.md": "# Third\n" };
  const draft = draftDirectory(t, { files, manifest: { identity: { libraryId: shared.libraryId, resourceId: createId("resource"), slug: "third" } } });
  await printed(["resource", "publish", draft, "--source", shared.sourceId, "--studio", studioRoot]);
  await printed(["registry", "rebuild", "--studio", studioRoot]);
  await backupStudio({ studioRoot, to });
  renameSync(join(studioRoot, ".studio/local/backups"), join(place, "no-backups"));
  const [catalog, index] = [join(studioRoot, ".studio/catalog"), join(studioRoot, ".studio/db/registry-index.sqlite")];
  assert.deepEqual((await examine(studioRoot)).findings, []);
  // The only record of one: the store alone would say no more than after a publishing that was stopped.
  const only = join(catalog, "releases", shared.libraryId, JSON.parse(readFileSync(join(draft, "resource.yaml"), "utf8")).identity.resourceId);
  renameSync(only, join(place, "only"));
  assert.deepEqual(of(await examine(studioRoot), "release.lost").names, ["third 1.0.0"], "by the index");
  renameSync(join(place, "only"), only);
  renameSync(catalog, join(place, "catalog"));
  assert.deepEqual([of(await examine(studioRoot), "release.lost").count, of(await examine(studioRoot), "release.lost").names], [3, ["notes 1.0.0", "skill 1.0.0", "third 1.0.0"]]);
  rmSync(index);
  const lost = of(await examine(studioRoot), "release.lost");
  assert.deepEqual([lost.severity, lost.count], ["broken", 3], "by the store alone, too");
  // Published again from its folder, that one is there again.
  await follow(lost, { "<the folder that it was published from>": draft });
  assert.deepEqual([of(await examine(studioRoot), "release.lost"), of(await examine(studioRoot), "release.nameless").count], [undefined, 2], "two that have none are as after a publishing that was stopped");
  rmSync(catalog, { recursive: true });
  renameSync(join(place, "catalog"), catalog);
  assert.deepEqual((await examine(studioRoot)).findings, []);

  renameSync(join(studioRoot, ".studio"), join(place, "all"));
  let said = "";
  await main(["doctor", "--studio", studioRoot], { out: (text) => { said += text; }, err: assert.fail });
  assert.match(said, /There is nothing in this Studio yet\. If there was, its folder \.studio is gone/);
  assert.doesNotMatch(said, /Sound/);
  await follow(of(await examine(studioRoot), "studio.empty"), { "<a backup>": to });
  assert.equal((await examine(`${studioRoot}-new`)).counts.releases, 3);
  // A new one is the same, and is no failure.
  await initStudio({ path: join(place, "fresh"), name: "Fresh" });
  assert.deepEqual((await examine(join(place, "fresh"))).findings.map(({ rule, severity }) => `${rule} ${severity}`), ["studio.empty note"]);
});

test("ST-602: where something else was written after a loss nothing is put in between, and a list that was begun anew is no loss", async (t) => {
  const s = await smallStudio(t);
  const { studioRoot, to, projects } = s;
  const grant = () => grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  await grant();
  await backupStudio({ studioRoot, to });
  rmSync(join(studioRoot, ".studio/local/grants"), { recursive: true });
  rmSync(join(studioRoot, ".studio/local/tasks"), { recursive: true });
  await printed(["task", "new-log", "--studio", studioRoot, "--apply"]);
  await grant();
  const before = stateOf(join(studioRoot, ".studio/local"));
  const { findings } = await examine(studioRoot);
  assert.deepEqual(brief({ findings }), ["records.other grants"]);
  const { restoring } = await studio(["restore", to, "--lost", "--studio", studioRoot, "--apply", "--json"], 3);
  assert.deepEqual(restoring.others.sort(), [".studio/local/grants"]);
  assert.deepEqual(stateOf(join(studioRoot, ".studio/local")), before);
  await follow(findings[0]);
  assert.deepEqual(brief(await examine(`${studioRoot}-as-backed-up`)), []);
});

test("ST-602: what a person has just written in project.yaml is kept, the mistake is shown, and what an earlier repair kept stays", async (t) => {
  const s = await attemptSetting(t);
  const path = join(s.root, "project.yaml");
  const good = readFileSync(path, "utf8");
  for (const time of [1, 2]) {
    const mine = `${good}# mine, ${time}\nname: [`;
    writeFileSync(path, mine);
    const found = of(await examine(s.studioRoot), "project.damaged");
    assert.equal(found.at.line, mine.split("\n").length, JSON.stringify(found.at));
    assert.match(await printed(["doctor", "--studio", s.studioRoot], 1), /cannot be read \(line \d+, column \d+.*yours is kept beside it/);
    await follow(found);
    assert.deepEqual([readFileSync(path, "utf8"), readFileSync(`${path}.damaged${time === 1 ? "" : "-2"}`, "utf8")], [good, mine]);
  }
  // The same way for whatever is moved out of a Studio, also a folder.
  for (const time of [1, 2]) {
    writeFileSync(join(s.studioRoot, "studio.yaml"), `x: [ # ${time}`);
    await follow(of(await examine(s.studioRoot), "studio.damaged"));
    assert.equal(readFileSync(`${s.studioRoot}-studio.yaml.damaged${time === 1 ? "" : "-2"}`, "utf8"), `x: [ # ${time}`);
  }
});

test("ST-602: what is not there any more a moment later is not told", async (t) => {
  const { studioRoot } = await smallStudio(t);
  let asked = 0;
  const port = { solve: async () => ((asked += 1) === 2 ? { failure: "crashed" } : { answer: { status: "solved" } }) };
  const solver = { port, build: ["cargo", "build"] };
  assert.deepEqual([(await examine(studioRoot, { solver })).findings, asked], [[], 1]);
  assert.deepEqual([(await examine(studioRoot, { solver })).findings, asked], [[], 3], "the first of its two looks saw it");
  assert.deepEqual(brief(await examine(studioRoot, { solver: { port: { solve: async () => ({ failure: "missing" }) }, build: ["cargo", "build"] } })), ["solver.missing"]);
});

test("ST-602: a command can be pasted, whatever the names in it are", () => {
  assert.equal(commandLine(["studio", "restore", "/U disk/it's $HOME", "--apply"], "npm run studio --"), `npm run studio -- restore '/U disk/it'\\''s $HOME' --apply`);
  assert.equal(commandLine(["mv", "a\nb\u202e"]), "mv $'a\\nb\\xe2\\x80\\xae'");
});
