// Studios that earlier versions of this program really made (M6, ST-603). Each
// is one file in fixtures/old, with what that version said about it; the script
// scripts/old-studios.mjs makes them anew, with the code of then out of Git.
import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";
import { main } from "../../scripts/studio-cli.mjs";
import { blobDigest, canonicalBytes } from "../../src/index.ts";
import { temporaryDirectory } from "./databases.mjs";

/** The commits at which a stage was accepted, and between them those whose databases have another version. */
export const STAGES = {
  m1: { commit: "6249a12b", databases: {} },
  m2: { commit: "c9e17a8d", databases: {} },
  "st-302": { commit: "1bae907a", databases: { context: 1 } },
  m3: { commit: "ac3203b1", databases: { context: 2 } },
  "st-401": { commit: "7220a539", databases: { context: 2, execution: 1 } },
  "st-402": { commit: "ee23f390", databases: { context: 2, execution: 2 } },
  "st-403": { commit: "5bc31dcd", databases: { context: 2, execution: 3 } },
  "st-404": { commit: "d69b4e49", databases: { context: 2, execution: 4 } },
  "st-405": { commit: "c95089d0", databases: { context: 2, execution: 5 } },
  "st-406": { commit: "0ad668ec", databases: { context: 2, execution: 6 } },
  m4: { commit: "9ab16593", databases: { context: 2, execution: 7 } },
  m5: { commit: "84b25589", databases: { context: 2, execution: 7 } },
};

/**
 * Where they stand in the files. Databases and Git hold whole paths, and a file
 * of SQLite can only have a text replaced by one of the same length, so every
 * place that they are made in or put to has exactly this many characters.
 */
const LENGTH = 160;
const PLACE = `/${"studio-of-then-".repeat(LENGTH).slice(0, LENGTH - 1)}`;
/** A new folder with a path of that length. */
export function placeBelow(directory) {
  const name = "-".repeat(LENGTH - directory.length - 1);
  if (name.length < 1) throw new Error("the folder for temporary files has too long a path");
  const place = join(directory, `p${name.slice(1)}`);
  mkdirSync(place);
  return place;
}

const fileOf = (stage) => fileURLToPath(new URL(`../fixtures/old/${stage}.br`, import.meta.url));
function replaced(bytes, from, to) {
  if (from.length !== to.length) throw new Error("not the same length");
  const result = Buffer.from(bytes);
  for (let at = result.indexOf(from); at !== -1; at = result.indexOf(from, at)) at += result.write(to, at, "latin1");
  return result;
}

const digestOf = (value) => blobDigest(canonicalBytes(value));
/** What has a digest over a path: where projects are registered, and the commands of runs. Each as `[digest that stands there, the right one]`. */
export function seals(studioRoot) {
  const logs = join(studioRoot, ".studio/local/projects");
  const found = readdirSync(logs).map((name) => {
    const { entryDigest, ...entry } = JSON.parse(readFileSync(join(logs, name), "utf8"));
    return { file: join(logs, name), was: entryDigest, is: digestOf(entry) };
  });
  const file = join(studioRoot, ".studio/db/execution.sqlite");
  if (!existsSync(file)) return found;
  const db = new DatabaseSync(new URL(`${pathToFileURL(file).href}?immutable=1`), { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operations'").get()) return found;
    return [...found, ...db.prepare("SELECT content, digest FROM operations").all().map(({ content, digest }) => ({ file, was: digest, is: digestOf(JSON.parse(content)) }))];
  } finally {
    db.close();
  }
}

/** `others`: more texts that are of the machine it was made on, by what stands for them. */
export function pack(stage, place, about, others = {}) {
  const files = [];
  const parts = [];
  const clean = (bytes) => Object.entries({ [place]: PLACE, ...others }).reduce((result, [from, to]) => replaced(result, from, to), Buffer.from(bytes));
  for (const name of readdirSync(place, { recursive: true }).sort()) {
    const path = join(place, name);
    const stat = lstatSync(path);
    const content = stat.isDirectory() ? null : clean(stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path));
    files.push([name, stat.isDirectory() ? "folder" : stat.isSymbolicLink() ? "link" : "file", stat.mode & 0o777, content?.length ?? 0]);
    if (content) parts.push(content);
  }
  const head = clean(JSON.stringify({ about, files }));
  const all = Buffer.concat([Buffer.from(`${head.length}\n`), head, ...parts]);
  const packed = brotliCompressSync(all, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: all.length } });
  mkdirSync(dirname(fileOf(stage)), { recursive: true });
  writeFileSync(fileOf(stage), packed);
  return { all, packed: packed.length };
}

/** Puts one where a test can work in it. Gives its place and what the program of then said. */
export function oldStudio(t, stage) {
  const place = placeBelow(temporaryDirectory(t));
  const all = replaced(brotliDecompressSync(readFileSync(fileOf(stage))), PLACE, place);
  const start = all.indexOf("\n") + 1;
  let at = start + Number(all.subarray(0, start));
  let head = all.subarray(start, at);
  const { files } = JSON.parse(head);
  const folders = [];
  for (const [name, type, mode, size] of files) {
    const path = join(place, name);
    const content = all.subarray(at, at += size);
    if (type === "folder") folders.push([path, mode]);
    if (type === "folder") mkdirSync(path);
    else if (type === "link") symlinkSync(content.toString(), path);
    else {
      writeFileSync(path, content);
      chmodSync(path, mode);
    }
  }
  const studioRoot = join(place, "studio");
  for (const { file, was, is } of seals(studioRoot)) {
    writeFileSync(file, replaced(readFileSync(file), was, is));
    head = replaced(head, was, is);
  }
  for (const [path, mode] of folders.reverse()) chmodSync(path, mode);
  return { place, studioRoot, ...JSON.parse(head).about };
}

async function command(studioRoot, args) {
  let text = "";
  const add = (more) => { text += more; };
  const code = await main([...args, "--studio", studioRoot, "--json"], { out: add, err: add });
  return { code, answer: JSON.parse(text) };
}
/** One that has to succeed. */
export async function done(studioRoot, ...args) {
  const { code, answer } = await command(studioRoot, args);
  assert.equal(code, 0, `${args.slice(0, 2).join(" ")}: ${JSON.stringify(answer).slice(0, 1000)}`);
  return answer;
}
/** Where what is said now is not what was said then. What has been added since is none. */
function differences(was, is, at = "") {
  if (typeof was !== "object" || was === null || typeof is !== "object" || is === null || Array.isArray(was) !== Array.isArray(is)) return was === is ? [] : [`${at}: ${JSON.stringify(was)} is ${JSON.stringify(is)}`];
  if (Array.isArray(was) && was.length !== is.length) return [`${at}: ${was.length} are ${is.length}`];
  return Object.keys(was).flatMap((key) => differences(was[key], is[key], `${at}/${key}`));
}
/** What hangs on the clock and on the computer: that has been started anew since, so a process of then is known to be gone. */
const OF_THE_MOMENT = /\/(isOverdue|standing|fate): /;
/** M3-ADR-0046: a plan is of its rules, and says which. Those of M3 chose in another way. */
const OF_OLD_RULES = /^\/plan\//;
export async function assertStillSo({ studioRoot, said }) {
  for (const { args, code, answer } of said) {
    const now = await command(studioRoot, args);
    const hasOldRules = args[1] === "plan" && answer.plan.rules.plan !== now.answer.plan?.rules.plan;
    const found = differences({ code, answer }, { code: now.code, answer: now.answer }).map((line) => line.replace(/^\/answer/, "")).filter((line) => !OF_THE_MOMENT.test(line) && !(hasOldRules && OF_OLD_RULES.test(line)));
    assert.deepEqual(found, [], args.join(" "));
  }
}
