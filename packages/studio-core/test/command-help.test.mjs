// ST-604: every command explains itself, out of the one table that also reads it; and what it says about writing is so.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import test from "node:test";
import { formsOf, parseForm, partsOf } from "../scripts/command-line.mjs";
import { COMMANDS, SHAPES, WORDS, main, read } from "../scripts/studio-cli.mjs";
import { backupStudio } from "../src/backup/index.ts";
import { ID_PREFIXES, createId } from "../src/protocol/ids.ts";
import { bytesOf } from "./support/attempts.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { oldStudio } from "./support/old-studios.mjs";

const NAMES = Object.keys(COMMANDS);
async function said(...args) {
  const written = { out: "", err: "" };
  const code = await main(args, { out: (text) => { written.out += text; }, err: (text) => { written.err += text; } });
  return { code, ...written };
}
/** The words of an example as a shell gives them, with a real ID for each `prj_…`. */
const DIGEST = `sha256:${"0".repeat(64)}`;
const IDS = Object.fromEntries(Object.entries(ID_PREFIXES).map(([kind, prefix]) => [`${prefix}_…`, createId(kind)]));
const wordsOf = (example, ids = IDS) => example.match(/(?:"[^"]*"|[^\s"])+/g).map((word) => word.replaceAll('"', "").replaceAll(/\b[a-z]+_…/g, (id) => ids[id]).replace("sha256:…", DIGEST));

test("ST-604: every command says what it does, how it is written, what each part of that means, whether it writes, and gives an example that is right", async () => {
  assert.ok(NAMES.length > 80);
  const used = new Set(["json"]);
  for (const name of NAMES) {
    const { does, says = {}, example, writes } = COMMANDS[name];
    const { code, out, err } = await said(...name.split(" "), "--help");
    assert.deepEqual([code, err], [0, ""], name);
    assert.ok(does && !does.includes("\n") && out.startsWith(`studio ${name}: ${does}\n\nUsage:\n  studio ${name} `), name);
    const parts = partsOf(COMMANDS[name]);
    for (const { option, word } of parts) {
      const part = option ?? word;
      if (word && !word.startsWith("<")) continue;
      const meaning = says[part] ?? WORDS[part];
      if (!(part in says)) used.add(part);
      assert.ok(meaning && !meaning.includes("\n") && out.includes(`  ${meaning}\n`), `${name}: ${part}`);
    }
    for (const part of Object.keys(says)) assert.ok(parts.some(({ option, word }) => part === (option ?? word)), `${name} has no ${part}`);
    for (const form of formsOf(COMMANDS[name])) assert.ok(out.includes(`\n  studio ${name} ${form}\n`), name);
    assert.match(out, /\n(Writes|Only reads)[^\n]*\.\nExample: studio [^\n]+\n$/, name);
    assert.ok(!(writes === true && parts.some(({ option }) => option === "apply")), `${name}: which of both?`);
    assert.ok(example.startsWith(`${name} `) && !read(wordsOf(example)).problem, `${name}: ${example}\n${read(wordsOf(example)).problem}`);
  }
  assert.deepEqual(Object.keys(WORDS).filter((word) => !used.has(word)), [], "nothing is explained that no command has");
  // A shape that no form names would check nothing.
  const named = new Set(NAMES.flatMap((name) => partsOf(COMMANDS[name]).flatMap(({ value, word }) => [value, word])));
  assert.deepEqual(Object.keys(SHAPES).filter((shape) => !named.has(shape)), []);
  // The others are tried below.
  assert.deepEqual(NAMES.filter((name) => COMMANDS[name].writes === true), [
    "init", "backup", "project create", "project export", "project import", "project grant", "project revoke", "project recover", "apply", "resource create", "resource publish", "resource lifecycle", "source approve", "source withdraw", "registry rebuild", "session backup", "task backup",
  ]);
});

test("ST-604: an option is the same kind of thing in every command that has it", () => {
  const kinds = new Map();
  for (const name of NAMES) {
    for (const { option, value } of partsOf(COMMANDS[name])) {
      if (!option) continue;
      assert.equal(kinds.get(option) ?? value !== null, value !== null, `${name}: --${option}`);
      kinds.set(option, value !== null);
    }
  }
});

test("ST-604: help runs nothing, wherever it is asked for and whatever stands beside it", async (t) => {
  for (const name of NAMES) t.mock.method(COMMANDS[name], "run", () => { throw new Error("it ran"); });
  const listed = await said("--help");
  for (const name of NAMES) {
    assert.match(listed.out, new RegExp(`^  ${name} {2,}\\S`, "m"));
    const words = name.split(" ");
    const { out } = await said(...words, "--help");
    for (const args of [[...words, "-h"], ["--help", ...words], [...wordsOf(COMMANDS[name].example), "--help"], [...words, "x", "--nothing", "--studio", "-h"], [words[0], "--help", ...words.slice(1), "--json"]]) assert.deepEqual(await said(...args), { code: 0, out, err: "" }, args.join(" "));
  }
  for (const group of new Set(NAMES.filter((name) => name.includes(" ")).map((name) => name.split(" ")[0]))) {
    const { code, out } = await said(group, "-h");
    assert.deepEqual([code, out.match(/^ {2}[a-z][a-z -]*?(?= {2,})/gm).map((name) => name.trim())], [0, NAMES.filter((name) => name.startsWith(`${group} `))]);
  }
  assert.deepEqual(await said("-h"), listed);
  // Behind -- it is a word like any other.
  assert.equal((await said("registry", "search", "--studio", "x", "--", "--help")).code, 3);
});

test("ST-604: a mistake is answered by the nearest name, or by nothing when there is none", async () => {
  const last = async (...args) => { const { code, out, err } = await said(...args); assert.deepEqual([code, out], [2, ""]); assert.match(err, /^Usage:/); return err.trimEnd().split("\n").at(-1); };
  const nearest = async (...args) => /The nearest is: (.+)$/.exec(await last(...args))?.[1] ?? null;
  assert.deepEqual([
    await nearest("resouce", "kep", "x"), await nearest("resouce"), await nearest("bakup", "--to", "x"), await nearest("task", "lst"), await nearest("project", "bnid", "--help"), await nearest("--studio", "x", "docter"), await nearest("banana"), await nearest("task", "banana"), await nearest("constructor", "name"),
  ], ["studio resource keep", "studio resource", "studio backup", "studio task list", "studio project bind", "studio doctor", null, null, null]);
  assert.deepEqual([await nearest("task", "list", "--studoi", "x"), await nearest("task", "list", "--studio", "x", "--banana"), await nearest("project", "unbind", "x", "--rnage", "y")], ["--studio", null, null], "only what this command has");
  assert.equal(await last("project", "unbind", "x", "--range", "y"), "It has no option --range.");
  assert.equal(await last("project", "bind", "x"), "Still needed: --studio");
  assert.match(await last("resolve", createId("project"), "--preview", "--studio", "x", "--keep", "-x"), /^An option lacks its value/);
  const { err } = await said("/some/where\u202e", "--\u202eevil=/private/x");
  assert.ok(!err.includes("some") && !err.includes("\u202e"), "what is no name is not repeated");
});

test("ST-604: the way a command is written is what is accepted", () => {
  assert.deepEqual(parseForm("<a b>... new [--one <x> | --two]... (--yes | --no)"), [
    { word: "<a b>", isMany: true }, { word: "new", isMany: false },
    { choices: [[{ option: "one", value: "<x>", isMany: true }], [{ option: "two", value: null, isMany: false }]], isOptional: true }, { choices: [[{ option: "yes", value: null, isMany: false }], [{ option: "no", value: null, isMany: false }]], isOptional: false },
  ]);
  const [project, attempt, digest] = [createId("project"), createId("attempt"), DIGEST];
  const isRight = (line) => !read(line.split(" ")).problem;
  for (const [right, wrong] of [
    // One of two, both or none, once only, one inside of the other, and exactly one.
    [`resource keep a --project ${project} --studio s --new`, `resource keep a --project ${project} --studio s --new --target ${createId("library")}/${createId("resource")}`],
    [`resource keep a --project ${project} --studio s --digest ${digest} --apply`, `resource keep a --project ${project} --studio s --apply`],
    [`task review ${attempt} --studio s --criterion a`, `task review ${attempt} --studio s --criterion a --criterion b`],
    [`task check ${attempt} --digest ${digest} --studio s --criterion a --criterion b`, `task check ${attempt} --digest ${digest} --studio s --criterion a --criterion=`],
    [`restore b --to d --apply`, `restore b --apply`],
    [`task judge ${attempt} --digest ${digest} --criterion a --passed --studio s`, `task judge ${attempt} --digest ${digest} --criterion a --studio s`],
    [`source approve new --allow publish --studio s`, `source approve new --allow publish --studio s --source ${createId("source")}`],
  ]) assert.deepEqual([isRight(right), isRight(wrong)], [true, false], wrong);
});

test("ST-604: what stands for a value says what is accepted, and an ID of another kind is not", () => {
  const key = `${createId("library")}/${createId("resource")}`;
  const values = {
    "<library>/<resource>": [key, createId("library")], "<library>/<resource>@<version>": [`${key}@1.0.0`, key], "<name>=<task>": [`a=${createId("task")}`, createId("task")], "<note or none>": ["none", createId("task")],
    "<kind>": ["bundle", "game"], "<note kind>": ["none", "skill"], "<note state>": ["confirmed", "published"], "<state>": ["yanked", "revoked"], "<mode>": ["frozen", "updateAll"], "<actions>": ["publish,lifecycle", "publish,publish"],
    "<revision>": ["12", "0"], "<tokens>": ["0", "2k"], "<hits>": ["100", "101"], "<retries>": ["5", "6"], "<time>": ["2030-01-31T00:00:00Z", "2030-01-31"],
  };
  for (const [shape, accepts] of Object.entries(SHAPES)) {
    const [right, wrong] = values[shape] ?? [createId(shape.slice(1, -1)), createId("event")];
    assert.deepEqual([accepts(right), accepts(wrong)], [true, false], shape);
  }
});

test("ST-604: what help says about writing is so: each command that only reads, or that has --apply or --preview, changes nothing in a Studio with something of everything", { timeout: 120_000 }, async (t) => {
  withoutFlushes(t);
  const { place, studioRoot, projects, releases, chats, notes, tasks, attempts, workflows, said: then } = oldStudio(t, "m5");
  const stick = join(place, "stick");
  mkdirSync(stick);
  await backupStudio({ studioRoot, to: stick });
  assert.equal((await said("registry", "rebuild", "--studio", studioRoot)).code, 0, "the index, which searching would make");
  await said("task", "show", tasks.draft, "--yaml", "--studio", studioRoot).then(({ out }) => writeFileSync(join(place, "task.yaml"), out));
  const release = releases["light 1.0.0"];
  const ids = { ...IDS, "prj_…": projects.bone, "ses_…": chats.noted, "branch_…": then.find(({ args }) => args.includes("--branch")).args.at(-1), "note_…": notes.kept, "task_…": tasks.draft, "attempt_…": attempts.accepted, "wf_…": workflows.open };
  const before = bytesOf(place);
  const codes = {};
  for (const name of NAMES) {
    const { writes, example, ...command } = COMMANDS[name];
    const isShown = partsOf(command).some(({ option }) => option === "preview");
    // These two ask Pi which models there are, and have tests of their own.
    if ((writes === true && !isShown) || ["task run", "workflow start"].includes(name)) continue;
    const args = wordsOf(example.replaceAll("lib_…/res_…@1.0.0", release).replaceAll("lib_…/res_…", release.split("@")[0]), ids).filter((word) => word !== "--apply" && word !== "--adopt").map((word) => (
      word === "~/Studio" ? studioRoot : word === "/Volumes/Stick" ? stick : word === "task.yaml" ? join(place, word) : word === "~/sessions/chat.jsonl" ? join(place, "chats/noted.jsonl") : word.startsWith("~/") ? join(place, basename(word)) : word));
    const { code, err } = await said(...args, ...(name === "project register" ? ["--adopt"] : []));
    assert.notEqual(code, 2, `${name}: ${err}`);
    codes[code] = (codes[code] ?? 0) + 1;
    assert.deepEqual(bytesOf(place), before, name);
  }
  assert.ok(codes[0] > 25, `most of them had something to show: ${JSON.stringify(codes)}`);
});
