// ST-104: making a Studio (M1-ADR-0026). The command line is in registry-cli.test.mjs.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parseYamlDocument } from "../src/index.ts";
import { initStudio, readStudio } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { onDiskSteps, withoutFlushes } from "./support/disk-steps.mjs";
import { stateOf } from "./support/drafts.mjs";
import { systemError } from "./support/fs-faults.mjs";

const MADE = ["library", ...["assets", "bundles", "knowledge", "skills", "templates", "workflows"].map((name) => `library/${name}`), "studio.yaml"];
const all = (path) => readdirSync(path, { recursive: true }).sort();

test("ST-104: init writes studio.yaml and the library's directories, and nothing else", async (t) => {
  withoutFlushes(t);
  const parent = temporaryDirectory(t);
  const path = join(parent, "studio");
  const studio = await initStudio({ path, name: "a: \"工作室\" # 1\n\u0085" });
  assert.deepEqual([all(path), readdirSync(parent)], [MADE, ["studio"]]);
  assert.deepEqual([studio.schemaVersion, studio.name, Object.keys(studio).length], [1, "a: \"工作室\" # 1\n\u0085", 3]);
  assert.match(studio.studioId, /^studio_/);
  assert.deepEqual([parseYamlDocument("StudioManifest", readFileSync(join(path, "studio.yaml"))), await readStudio(path)], [studio, studio]);

  const before = stateOf(path);
  await assertCodeAsync(initStudio({ path, name: "again" }), "DIRTY_CONFLICT", "file.exists");
  assert.deepEqual(stateOf(path), before);
  rmSync(join(path, "library"), { recursive: true });
  await assertCodeAsync(initStudio({ path, name: "again" }), "DIRTY_CONFLICT");
  assert.deepEqual(readdirSync(path), ["studio.yaml"], "not even what is missing is added");
  await assertCodeAsync(initStudio({ path: join(parent, "none/studio"), name: "x" }), "SOURCE_UNAVAILABLE");
  for (const name of ["", "x".repeat(257), 1]) await assertCodeAsync(initStudio({ path: join(parent, "other"), name }), "INVALID_SCHEMA");
  assert.deepEqual(readdirSync(parent), ["studio"], "a refusal leaves nothing");
});

test("ST-104: init leaves what is there alone, follows no link, and only one of two wins", async (t) => {
  withoutFlushes(t);
  const path = temporaryDirectory(t);
  mkdirSync(join(path, "library/skills/mine"), { recursive: true });
  writeFileSync(join(path, "AGENTS.md"), "mine");
  const mine = Object.entries(stateOf(path)).filter(([name]) => name !== "library");
  const results = await Promise.allSettled([1, 2].map((name) => initStudio({ path, name: `studio ${name}` })));
  const [winner] = results.filter(({ status }) => status === "fulfilled");
  assert.deepEqual(results.map(({ status, reason }) => reason?.code ?? status).sort(), ["DIRTY_CONFLICT", "fulfilled"]);
  assert.deepEqual([await readStudio(path), all(path)], [winner.value, ["AGENTS.md", ...MADE, "library/skills/mine"].sort()]);
  const after = stateOf(path);
  for (const [name, state] of mine) assert.equal(after[name], state, name);

  const linked = temporaryDirectory(t);
  symlinkSync(path, join(linked, "library"));
  await assertCodeAsync(initStudio({ path: linked, name: "x" }), "PERMISSION_DENIED");
  assert.deepEqual([readdirSync(linked), stateOf(path)], [["library"], after]);
});

test("O02: an init that failed at any step can be done again", async (t) => {
  const parent = temporaryDirectory(t);
  const steps = async (path, before = () => {}) => {
    const seen = [];
    const restore = onDiskSteps(path, (name) => { seen.push(name); before(seen.length - 1); });
    try { await initStudio({ path, name: "x" }); } finally { restore(); }
    return seen;
  };
  const names = await steps(join(parent, "whole"));
  assert.ok(names.length > 10 && names.some((name) => name.startsWith("link")));
  // Making one library directory fails like making another.
  const chosen = [...names.entries()].filter(([, step]) => !/library\/(?!workflows)/.test(step) && !step.startsWith("sync"));
  assert.ok(chosen.length >= 5, names.join("\n"));
  for (const [index, step] of chosen) {
    const path = join(parent, String(index));
    const error = await steps(path, (at) => { if (at === index) throw systemError("ENOSPC"); }).then(() => null, (reason) => reason);
    if (error) assert.deepEqual([error.code, error.details?.reason], ["SOURCE_UNAVAILABLE", "storageFull"], step);
    // Either there is a whole studio.yaml, or making one now works.
    if (!existsSync(join(path, "studio.yaml"))) await initStudio({ path, name: "x" });
    assert.equal((await readStudio(path)).name, "x", step);
  }
});

test("ST-104: a directory without a sound studio.yaml is not a Studio", async (t) => {
  const path = temporaryDirectory(t);
  const file = join(path, "studio.yaml");
  await assertCodeAsync(readStudio(path), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(readStudio(join(path, "none")), "NOT_FOUND_OR_DENIED");
  const { studioId } = await initStudio({ path, name: "x" });
  for (const [text, code] of [["", "INVALID_SCHEMA"], ["name: x", "INVALID_SCHEMA"], [`schemaVersion: 1\nstudioId: ${studioId}\nname: x\nextra: 1\n`, "INVALID_SCHEMA"], ["x".repeat(70_000), "INVALID_SCHEMA"], ["schemaVersion: 2", "UNSUPPORTED_VERSION"]]) {
    writeFileSync(file, text);
    await assertCodeAsync(readStudio(path), code);
  }
  rmSync(file);
  symlinkSync(join(path, "elsewhere"), file);
  await assertCodeAsync(readStudio(path), "PERMISSION_DENIED");
  await assertCodeAsync(initStudio({ path, name: "x" }), "PERMISSION_DENIED");
});
