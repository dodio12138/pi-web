// ST-602, O02: a disk that is really full, read-only or gone, before and in the middle of everything that writes. Each piece of work is tried with a little more room each time until it gets through, so it stops at every place where it asks for room, however fast the machine is. After each time the reason is said, nothing that was there is lost or half, and the Studio is sound; and with room the same request ends well.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { main } from "../scripts/studio-cli.mjs";
import { createId } from "../src/index.ts";
import { lastBackup } from "../src/backup/index.ts";
import { applyPlan, bindResource, previewApply, publishBundle, tryBundle } from "../src/project/index.ts";
import { libraryIn } from "./support/backups.mjs";
import { attemptSetting, put } from "./support/attempts.mjs";
import { smallDisk } from "./support/disks.mjs";
import { onDiskSteps } from "./support/disk-steps.mjs";
import { brief, examine } from "./support/doctors.mjs";
import { draftDirectory } from "./support/drafts.mjs";
import { LIMITS, manual } from "./support/workflows.mjs";

/** How much is free each time: nothing, one block, more than SQLite asks for at once, and then until it is enough. */
const ROOM = [0, 4, 40, 160, 640, 4096].map((kilobytes) => kilobytes * 1024);
const LARGE = Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`part-${index}.txt`, `${index} `.repeat(20_000)]));
/** Everything here has one version, so the first of each is what goes together. */
const port = { solve: async ({ packages }) => ({ answer: { protocol: 1, solver: "test", steps: 1, solves: 1, status: "solved", selected: packages.map(() => 0) } }) };

async function command(...args) {
  let text = "";
  const add = (more) => { text += more; };
  const code = await main(args, { out: add, err: add });
  if (code !== 0) throw Object.assign(new Error(text), { said: text });
  return args.includes("--json") ? JSON.parse(text) : text;
}

/** Every file below with its digest, but for what comes and goes with each piece of work. */
function filesOf(root) {
  const isPassing = (name) => /(^|\/)(\.filler|\.fseventsd|\.Trashes|write-lock\.sqlite)|\.studio\/(staging|db|store\/(incoming|quarantine))(\/|$)|\.tmp-|\.git(\/|$)/.test(name);
  return new Map(readdirSync(root, { recursive: true }).filter((name) => !isPassing(name)).flatMap((name) => {
    const stat = lstatSync(join(root, name));
    return stat.isDirectory() ? [] : [[name, stat.isSymbolicLink() ? readlinkSync(join(root, name)) : createHash("sha256").update(readFileSync(join(root, name))).digest("hex")]];
  }));
}
/** What both databases say, row by row. */
function rowsOf(studioRoot) {
  return Object.fromEntries(["execution", "context"].flatMap((name) => {
    const path = join(studioRoot, `.studio/db/${name}.sqlite`);
    if (!existsSync(path)) return [];
    const db = new DatabaseSync(path);
    const rows = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map((table) => [table.name, JSON.stringify(db.prepare(`SELECT * FROM "${table.name}"`).all())]);
    db.close();
    return rows.map(([table, all]) => [`${name}.${table}`, all]);
  }));
}

async function setting(t) {
  const [studioDisk, projectDisk] = [smallDisk(t, "studio"), smallDisk(t, "project")];
  if (!studioDisk || !projectDisk) return null;
  const s = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", ...Object.fromEntries(Object.entries(LARGE).map(([name, text]) => [`src/${name}`, text])) }, studioRoot: join(studioDisk.path, "studio"), rootOf: (name) => join(projectDisk.path, name) });
  const library = await libraryIn(t, s.studioRoot);
  return { ...s, library, studioDisk, projectDisk, projectId: s.projects.a, at: ["--studio", s.studioRoot] };
}
const more = { criteria: [manual()], limits: LIMITS };

/**
 * Each: which disk is full, and the work. `prepare` runs once, with room.
 * `writes`: also what failed leaves a word in the database, as an attempt that could not begin.
 */
const WORK = {
  "publishing files": { on: "studio", prepare: ({ t, library: { libraryId } }) => draftDirectory(t, { files: { "SKILL.md": "# Large\n", ...LARGE }, manifest: { identity: { libraryId, resourceId: createId("resource"), slug: "large" } } }), work: ({ at, library }, draft) => command("resource", "publish", draft, "--source", library.sourceId, ...at) },
  "files of a project into the library": { on: "studio", prepare: () => ["resource", "keep", "src", "--kind", "asset", "--entry", "a.txt", "--description", "d", "--version", "1.0.0"], async work({ at, projectId }, words) {
    const { digest } = await command(...words, "--project", projectId, ...at, "--json");
    return command(...words, "--project", projectId, "--digest", digest, "--apply", ...at);
  } },
  "a workflow into the library": { on: "studio", prepare: (s) => s.create({ title: "in a workflow", objective: "long ".repeat(4000), ...more }), async work({ at, projectId }, task) {
    const words = ["workflow", "keep", task, "--project", projectId, "--new", "--name", "Flow", "--description", "d"];
    const { digest, look } = await command(...words, ...at, "--json");
    return command(...words, "--digest", digest ?? look.digest, "--apply", ...at);
  } },
  "a bundle": { on: "studio", async prepare({ library, studioRoot, store, projectId }) {
    const part = await library.publish("knowledge", { slug: "part" });
    const options = { studioRoot, store, projectId, solver: port, bundle: null, selected: [{ target: { libraryId: part.libraryId, resourceId: part.resourceId } }] };
    return { options, trial: await tryBundle(options), resourceId: createId("resource") };
  }, work: (_, { options, trial, resourceId }) => publishBundle({ ...options, resourceId, words: { name: "Bundle", description: "d", version: "1.0.0" }, parts: trial.parts.map(({ resource, range }) => ({ resource, range })) }) },
  "making the index": { on: "studio", work: ({ at }) => command("registry", "rebuild", ...at) },
  "a source": { on: "studio", work: ({ at }) => command("source", "approve", "new", "--allow", "publish", ...at) },
  "a task": { on: "studio", work: (s) => s.create({ title: "written", objective: "long ".repeat(8000), ...more }) },
  "another version of a task": { on: "studio", prepare: (s) => s.create({ title: "to change", ...more }), work: (s, task) => s.revise(task, 1, { title: "changed", objective: "long ".repeat(8000), ...more }) },
  "deleting a task": { on: "studio", prepare: (s) => s.create({ title: "to go", ...more }), work: (s, task) => s.erase(task), writes: true, mayFind: ["database.behind tasks"] },
  "claiming, with no room for the records": { on: "studio", prepare: (s) => s.ready({ title: "claimed", ...more }), async work(s, task) { s.done = await s.claim(task); return s.done; }, after: (s) => s.leave(s.done), writes: true },
  "claiming, with no room for the work tree": { on: "project", prepare: (s) => s.ready({ title: "claimed there", ...more }), async work(s, task) { s.done = await s.claim(task); return s.done; }, after: (s) => s.leave(s.done), writes: true },
  "collecting a result, with no room for the record": { on: "studio", prepare: (s) => s.madeAt("collected"), work: (s, { attemptId }) => s.collect(attemptId) },
  "collecting a result, with no room in the repository": { on: "project", prepare: (s) => s.madeAt("collected there"), work: (s, { attemptId }) => s.collect(attemptId) },
  "a check": { on: "studio", async prepare(s) {
    const task = await s.ready({ title: "checked", limits: LIMITS, criteria: [{ criterionId: "says", kind: "command", description: "d", timeoutSeconds: 60, run: [process.execPath, "-e", "console.log('said '.repeat(9000))"] }] });
    const { attemptId } = await s.worked(task, { "src/new.txt": "new" });
    return { attemptId, digest: (await s.collect(attemptId)).result.digest };
  }, work: (s, { attemptId, digest }) => s.check(attemptId, digest), writes: true },
  "accepting": { on: "studio", async prepare(s) {
    const { attemptId } = await s.madeAt("accepted");
    const { result: { digest } } = await s.collect(attemptId);
    await s.judge(attemptId, digest, "look");
    return { attemptId, digest };
  }, work: (s, { attemptId, digest }) => s.accept(attemptId, digest) },
  "upgrading the database": { on: "studio", prepare({ database, studioDisk }) {
    const db = new DatabaseSync(database);
    db.exec("DROP TABLE requests; DELETE FROM studio_migrations WHERE version = 7; PRAGMA user_version = 6");
    db.close();
    return studioDisk.folder("before-upgrades");
  }, work: ({ at }, to) => command("task", "upgrade", "--to", to, "--apply", ...at), finds: ["database.older tasks"] },
  "binding a resource": { on: "project", prepare: async ({ library }) => library.publish("asset", { slug: "bound", files: { "sprites/hero.png": "png", ...LARGE } }), work: ({ studioRoot, store, projectId }, { libraryId, resourceId }) => bindResource({ studioRoot, store, projectId, target: { libraryId, resourceId }, mountPath: "assets/bound", apply: true }) },
  "applying, with files that give way": { on: "project", async prepare({ root, studioRoot, store, projectId }) {
    put(root, { "assets/bound/part-1.txt": "mine", "assets/bound/part-3.txt": "mine, too" });
    const options = { studioRoot, store, projectId, mode: { type: "install" }, solver: port, choices: { replace: ["assets/bound/"] } };
    const { plan } = await previewApply(options);
    assert.ok(plan.decisions.length === 2 && plan.conflicts.length === 0, JSON.stringify(plan.conflicts));
    return { ...options, planDigest: plan.digest };
  }, work: (_, options) => applyPlan(options) },
};

const isFull = (outcome) => {
  const said = outcome instanceof Error ? outcome.said ?? outcome.message : outcome?.error?.message;
  return said !== undefined && said !== null && /disk is full/.test(said) ? true : said;
};

test("ST-602, O02: a full disk costs nothing but what was being done", { timeout: 240_000 }, async (t) => {
  const s = await setting(t);
  if (!s) return t.skip("no disk of its own here");
  s.madeAt = async (title) => s.worked(await s.ready({ title, ...more }), { "src/a.txt": `${title}\n`, ...Object.fromEntries(Object.entries(LARGE).map(([name, text]) => [`src/new-${name}`, `${title} ${text}`])) });
  s.leave = async ({ attempt }) => { await s.giveUp(attempt.attemptId); await s.removeTree(attempt.attemptId, { discard: true }); };
  for (const [name, { on, prepare = () => {}, work, after = () => {}, writes = false, finds = [], mayFind = [] }] of Object.entries(WORK)) await t.test(name, async (own) => {
    const disk = s[`${on}Disk`];
    const prepared = await prepare({ ...s, t: own });
    const stops = [];
    const filesNow = () => new Map([...filesOf(s.studioDisk.path), ...filesOf(s.projectDisk.path)]);
    let [files, rows] = [filesNow(), rowsOf(s.studioRoot)];
    for (const left of ROOM) {
      disk.fill(left);
      const outcome = await Promise.resolve().then(() => work(s, prepared)).catch((error) => error);
      disk.empty();
      const isOver = !(outcome instanceof Error) && !["failed", "unfinished"].includes(outcome?.status);
      if (isOver) {
        assert.ok(stops.length > 0, "it never asked for room");
        await after(s);
        assert.deepEqual(brief(await examine(s.studioRoot, { verify: true })), []);
        own.diagnostic(`${stops.length} stops`);
        return;
      }
      stops.push(left);
      assert.equal(isFull(outcome), true, `${left}: ${outcome.stack ?? JSON.stringify(outcome)} ${outcome.cause?.stack}`);
      const now = filesNow();
      for (const [path, digest] of files) assert.equal(now.get(path), digest, `${left}: ${path}`);
      const rowsAfter = rowsOf(s.studioRoot);
      if (!writes) assert.deepEqual(rowsAfter, rows, `${left}`);
      [files, rows] = [now, rowsAfter];
      assert.deepEqual(brief(await examine(s.studioRoot)).filter((one) => !mayFind.includes(one)), finds, `${left}`);
    }
    assert.fail("it does not get through");
  });
  const isSound = async () => assert.deepEqual(brief(await examine(s.studioRoot, { verify: true })), []);

  await t.test("a run: what cannot be written down ends it, and its task can be begun again", async () => {
    for (const hasRoomAtTheEnd of [false, true]) {
      const task = await s.ready({ title: `run ${hasRoomAtTheEnd}`, ...more });
      const { attempt } = await s.claim(task);
      let asked = 0;
      const end = await s.runHere(attempt, [["ask"], ["do", "change", "write", "src/made.txt", "made"], ["ask"], ["ask"], ["ask"]], { onStep(name) {
        if (name === "ask" && (asked += 1) === 2) s.studioDisk.fill();
        if (name === "close" && hasRoomAtTheEnd) s.studioDisk.empty();
      } });
      s.studioDisk.empty();
      assert.deepEqual([end.status, end.outcome, end.reason], [hasRoomAtTheEnd ? "ended" : "unwritten", "failed", "ledger"]);
      assert.ok(asked < 4, "and asks no model any more");
      assert.equal(readFileSync(join(attempt.path, "src/made.txt"), "utf8"), "made");
      if (hasRoomAtTheEnd) {
        s.close(attempt.attemptId);
        continue;
      }
      s.restarted(attempt.attemptId);
      assert.deepEqual(brief(await examine(s.studioRoot)), [`attempt.over run ${hasRoomAtTheEnd} (1)`]);
      await s.reconcile();
      s.done = await s.claim(task);
      assert.equal(s.done.status, "claimed");
      await s.leave(s.done);
      await isSound();
    }
  });

  await t.test("a backup from a Studio whose disk is full, or can only be read", async () => {
    const gone = await s.create({ title: "GONETASK", ...more });
    await s.erase(gone);
    for (const [name, spoil, mend] of [["full", () => s.studioDisk.fill(), () => s.studioDisk.empty()], ["read-only", () => s.studioDisk.readOnly(), () => s.studioDisk.back()]]) {
      const stick = join(s.place, `stick-${name}`);
      mkdirSync(stick);
      spoil();
      const { backup } = await command("backup", "--to", stick, ...s.at, "--json").finally(mend);
      assert.deepEqual([backup.isNoted, backup.problems], [false, []], name);
      assert.ok(backup.counts.tasks > 5 && backup.counts.chats === 0, JSON.stringify(backup.counts));
      assert.ok(!readFileSync(join(stick, backup.name, "content-0001.bin")).includes("GONETASK"));
      const { look } = await command("restore", stick, "--json");
      assert.deepEqual([look.losses, look.counts], [[], backup.counts]);
    }
    assert.equal(await lastBackup(s.studioRoot), null);
    // The stick itself is full in the middle.
    const stick = s.projectDisk.folder("stick");
    s.projectDisk.fill(600 * 1024);
    const error = await command("backup", "--to", stick, ...s.at).then(() => null, (reason) => reason).finally(() => s.projectDisk.empty());
    assert.match(error.said, /not enough room|disk is full/);
    assert.deepEqual(readdirSync(stick), []);
    await isSound();
  });

  const publishing = async () => { const draft = draftDirectory(t, { files: { "SKILL.md": "# Again\n", ...LARGE }, manifest: { identity: { libraryId: s.library.libraryId, resourceId: createId("resource"), slug: "again" } } }); return () => command("resource", "publish", draft, "--source", s.library.sourceId, ...s.at); };
  const REFUSED = /can only be read|cannot be (read|written)|not a Studio|not available|could not be (made|started)|not in the directory|no longer where|Not found/;
  const refused = async (work, name) => {
    const outcome = await work().catch((error) => error);
    const said = outcome.said ?? outcome.error?.message ?? outcome.message;
    assert.match(String(said), REFUSED, `${name}: ${outcome.stack}`);
  };
  await t.test("a disk that can only be read", async () => {
    const task = await s.ready({ title: "read-only", ...more });
    const publish = await publishing();
    const writing = { "studio": { publish, "a task": () => s.create({ title: "not there", ...more }), rebuild: () => command("registry", "rebuild", ...s.at) }, "project": { claim: () => s.claim(task), unbind: async () => { const { projects: [{ projectId }] } = await command("project", "list", ...s.at, "--json"); const manifest = readFileSync(join(s.root, "project.yaml"), "utf8"); const [, key] = /libraryId: (\S+)/.exec(manifest); return command("project", "unbind", projectId, `${key}/${/resourceId: (\S+)/.exec(manifest)[1]}`, "--apply", ...s.at); } } };
    for (const [on, works] of Object.entries(writing)) {
      const disk = s[`${on}Disk`];
      disk.readOnly();
      try {
        for (const [name, work] of Object.entries(works)) await refused(work, name);
        assert.deepEqual(brief(await examine(s.studioRoot)), ["disk.readOnly"]);
      } finally {
        disk.back();
      }
      await isSound();
      for (const work of Object.values(works)) await work();
      await isSound();
    }
  });

  await t.test("a disk that is taken away in the middle", async () => {
    const names = [];
    const record = onDiskSteps(s.studioDisk.path, (name) => { names.push(name); });
    await (await publishing())();
    record();
    for (const part of [0.3, 0.95]) {
      const publish = await publishing();
      let count = 0;
      const restore = onDiskSteps(s.studioDisk.path, () => { if ((count += 1) === Math.floor(names.length * part)) s.studioDisk.leave(); });
      await refused(publish, `${part}`).finally(() => { restore(); s.studioDisk.back(); });
      await isSound();
      await publish();
    }
    s.studioDisk.leave();
    const { findings } = await examine(s.studioRoot).finally(() => s.studioDisk.back());
    assert.deepEqual(brief({ findings }), ["studio.missing"]);
    await isSound();
  });
  s.git("fsck", "--strict");
});
