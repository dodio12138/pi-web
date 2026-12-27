// Two small disks, one with a Studio and one with a project, and work that is
// tried with a little more room each time until it gets through.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { main } from "../../scripts/studio-cli.mjs";
import { attemptSetting } from "./attempts.mjs";
import { libraryIn } from "./backups.mjs";
import { smallDisk } from "./disks.mjs";
import { brief, examine } from "./doctors.mjs";
import { LIMITS, manual } from "./workflows.mjs";

/** How much is free each time: nothing, one block, more than SQLite asks for at once, and then until it is enough. */
const ROOM = [0, 4, 40, 160, 640, 4096].map((kilobytes) => kilobytes * 1024);
export const LARGE = Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`part-${index}.txt`, `${index} `.repeat(20_000)]));
/** Everything here has one version, so the first of each is what goes together. */
export const port = { solve: async ({ packages }) => ({ answer: { protocol: 1, solver: "test", steps: 1, solves: 1, status: "solved", selected: packages.map(() => 0) } }) };

export async function command(...args) {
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

export async function setting(t) {
  const [studioDisk, projectDisk] = [smallDisk(t, "studio"), smallDisk(t, "project")];
  if (!studioDisk || !projectDisk) return null;
  const s = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", ...Object.fromEntries(Object.entries(LARGE).map(([name, text]) => [`src/${name}`, text])) }, studioRoot: join(studioDisk.path, "studio"), rootOf: (name) => join(projectDisk.path, name) });
  const library = await libraryIn(t, s.studioRoot);
  const all = { ...s, library, studioDisk, projectDisk, projectId: s.projects.a, at: ["--studio", s.studioRoot] };
  all.madeAt = async (title) => s.worked(await s.ready({ title, ...more }), { "src/a.txt": `${title}\n`, ...Object.fromEntries(Object.entries(LARGE).map(([name, text]) => [`src/new-${name}`, `${title} ${text}`])) });
  all.leave = async ({ attempt }) => { await s.giveUp(attempt.attemptId); await s.removeTree(attempt.attemptId, { discard: true }); };
  return all;
}
export const more = { criteria: [manual()], limits: LIMITS };

const isFull = (outcome) => {
  const said = outcome instanceof Error ? outcome.said ?? outcome.message : outcome?.error?.message;
  return said !== undefined && said !== null && /disk is full/.test(said) ? true : said;
};

/**
 * Each: which disk is full, and the work. `prepare` runs once, with room.
 * `writes`: also what failed leaves a word in the database, as an attempt that could not begin.
 */
export async function tryEach(t, s, works) {
  for (const [name, { on, prepare = () => {}, work, after = () => {}, writes = false, finds = [], mayFind = [] }] of Object.entries(works)) await t.test(name, async (own) => {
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
}
