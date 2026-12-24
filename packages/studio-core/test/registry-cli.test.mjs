// ST-101: the command line. Exit codes and output are what scripts rely on.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../scripts/studio-cli.mjs";
import { publishDraft } from "../src/registry/index.ts";
import { temporaryDirectory } from "./support/databases.mjs";
import { KINDS, SOURCE, draftDirectory, stateOf } from "./support/drafts.mjs";
import { memoryStore } from "./support/memory-store.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/studio.mjs", import.meta.url));

function checked(args, { status, stdout, stderr }) {
  const output = stdout + stderr;
  assert.ok(!/\n\s+at /.test(output), `a stack trace: ${output}`);
  for (const path of args.filter((arg) => arg.startsWith("/"))) assert.ok(!output.includes(dirname(path)), `a private path: ${output}`);
  return { status, stdout, stderr };
}
/** In this process, which is much faster than starting one each time. */
async function studio(...args) {
  const written = { stdout: "", stderr: "" };
  const status = await main(args, { out: (text) => { written.stdout += text; }, err: (text) => { written.stderr += text; } });
  return checked(args, { status, ...written });
}
const studioProcess = (...args) => checked(args, spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", SCRIPT, ...args], { encoding: "utf8" }));

test("ST-101: the script itself passes on output and exit code", async (t) => {
  const draft = draftDirectory(t);
  assert.deepEqual(studioProcess("resource", "validate", draft), await studio("resource", "validate", draft));
  assert.deepEqual(studioProcess("resource", "publish", draft), await studio("resource", "publish", draft));
});

test("ST-101: validate reports for people and for programs, and exits 0 or 1", async (t) => {
  const good = draftDirectory(t, { files: { ...KINDS.skill.files, ".DS_Store": "x" } });
  const text = await studio("resource", "validate", good);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /^The draft is valid\.\n {2}skill sample 1\.0\.0\n/);
  assert.match(text.stdout, /Not in the package:\n {2}\.DS_Store {2}exclude\.systemFile\n/);
  const json = JSON.parse((await studio("resource", "validate", good, "--json")).stdout);
  assert.deepEqual([json.ok, json.report.draft.manifest.version, json.report.exclusions.length], [true, "1.0.0", 2]);

  const bad = draftDirectory(t, { files: { ...KINDS.skill.files, ".env": "x", "a\u202eb": "x", "a\nb": "x" } });
  const refused = await studio("resource", "validate", bad);
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /\.env {2}secret\.fileName/);
  assert.ok(refused.stdout.includes("a\\u202eb  path.bidiControl") && refused.stdout.includes("a\\nb  path.controlCharacter"), "no name can disguise itself");
  const raw = await studio("resource", "validate", bad, "--json");
  assert.ok(!raw.stdout.includes("\u202e"));
  const report = JSON.parse(raw.stdout);
  assert.deepEqual([report.ok, report.report.problems.map((problem) => problem.path), report.report.error.code], [false, [".env", "a\nb", "a\u202eb"], "INVALID_SCHEMA"]);
});

test("ST-101: publish --preview tells the outcome and writes nothing", async (t) => {
  const root = temporaryDirectory(t);
  const draft = draftDirectory(t);
  const preview = (directory, ...rest) => studio("resource", "publish", directory, "--preview", "--studio", root, ...rest);
  const first = await preview(draft);
  assert.deepEqual([first.status, readdirSync(root)], [0, []]);
  assert.match(first.stdout, /Publishing would add this version\.\nPreview only: nothing was written\.\n$/);

  await publishDraft({ draft, studioRoot: root, source: SOURCE, store: memoryStore() });
  const before = stateOf(root);
  const same = await preview(draft, "--json");
  assert.deepEqual([same.status, JSON.parse(same.stdout).outcome.status], [0, "identical"]);
  writeFileSync(join(draft, "SKILL.md"), "changed");
  const other = await preview(draft, "--json");
  assert.deepEqual([other.status, JSON.parse(other.stdout).ok, JSON.parse(other.stdout).outcome.reason], [1, false, "content"]);
  assert.match((await preview(draft)).stdout, /Conflict: this version is already published with other content/);
  assert.deepEqual(stateOf(root), before);
});

test("ST-101: publishing for real is refused as unsupported, and changes nothing", async (t) => {
  const root = temporaryDirectory(t);
  const draft = draftDirectory(t);
  for (const args of [[draft, "--studio", root], [draft]]) {
    const { status, stdout, stderr } = await studio("resource", "publish", ...args);
    assert.deepEqual([status, stdout], [3, ""]);
    assert.match(stderr, /^UNSUPPORTED_CAPABILITY: .*which sources may publish.*--preview/);
  }
  const { error, ok } = JSON.parse((await studio("resource", "publish", draft, "--json")).stdout);
  assert.deepEqual([ok, error.code, error.details], [false, "UNSUPPORTED_CAPABILITY", { capability: "resource.publish" }]);
  assert.deepEqual(readdirSync(root), []);
});

test("ST-101: a wrong command line exits 2, and a question without an answer 3", async (t) => {
  const draft = draftDirectory(t);
  for (const args of [[], ["resource", "remove", draft], ["resource", "validate", draft, "--yes"], ["resource", "publish", draft, "--preview"], ["resource", "validate", draft, "--preview"]]) {
    const { status, stderr } = await studio(...args);
    assert.equal(status, 2, args.map((arg) => basename(arg)).join(" "));
    assert.match(stderr, /^Usage:/);
  }
  assert.equal((await studio("resource", "validate", join(draft, "none"))).status, 3);
  assert.equal((await studio("resource", "publish", draft, "--preview", "--studio", join(draft, "none"))).status, 3);
});
