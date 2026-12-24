// ST-202: reading what a registered project wants and has locked (M2-ADR-0029).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../src/index.ts";
import { readProjectFiles } from "../src/project/index.ts";
import { createProject, initStudio, registerProject } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { lockOf, project as projectOf, snapshot } from "./support/catalogs.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { stateOf } from "./support/drafts.mjs";

/** Two projects of one Studio, `game` with a sound lock of two releases, one of which needs the other. */
async function setting(t) {
  withoutFlushes(t);
  const place = temporaryDirectory(t);
  const studioRoot = join(place, "studio");
  await initStudio({ path: studioRoot, name: "Test" });
  const manifests = {};
  for (const name of ["game", "other"]) {
    mkdirSync(join(place, name));
    ({ manifest: manifests[name] } = await createProject({ studioRoot, root: join(place, name), name }));
  }
  const { projectId } = manifests.game;
  const lock = lockOf(snapshot({ "a@1.0.0": { requires: { b: "*" } }, "b@1.0.0": {} }), { ...projectOf({ a: "*" }), projectId }, { a: "1.0.0", b: "1.0.0" });
  const [manifestFile, lockFile] = ["project.yaml", "project.lock.yaml"].map((name) => join(place, "game", name));
  return { place, studioRoot, manifests, projectId, lock, manifestFile, lockFile, read: () => readProjectFiles(studioRoot, projectId) };
}
/** An error with this code that says which file it is about and no private path. */
async function refused(promise, code, name, rule) {
  const error = await assertCodeAsync(promise, code, rule);
  assert.ok(error.message.startsWith(`${name}: `), error.message);
  assert.doesNotMatch(JSON.stringify(error), /studio-storage|private/);
  return error;
}

test("ST-202: a project is read with its lock, or with null where there is none", async (t) => {
  const { studioRoot, manifests, projectId, lock, lockFile, place, read } = await setting(t);
  const before = stateOf(place);
  assert.deepEqual([(await read()).manifest, (await read()).lock, stateOf(place)], [manifests.game, null, before]);
  writeFileSync(lockFile, JSON.stringify(lock));
  const files = await read();
  assert.deepEqual([files.lock, files.project.root], [lock, join(place, "game")]);
  assert.equal((await readProjectFiles(studioRoot, manifests.other.projectId)).lock, null);
  await assertCodeAsync(readProjectFiles(studioRoot, createId("project")), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(readProjectFiles(studioRoot, "prj_1"), "INVALID_SCHEMA", "id.invalid");
  await assertCodeAsync(readProjectFiles(place, projectId), "NOT_FOUND_OR_DENIED");
});

test("ST-202: a project.yaml of another project or Studio, a damaged one, a link or none is an error", async (t) => {
  const { place, studioRoot, manifestFile, read } = await setting(t);
  const own = readFileSync(manifestFile, "utf8");
  const other = readFileSync(join(place, "other/project.yaml"), "utf8");
  for (const [text, code, rule] of [
    [other, "NOT_FOUND_OR_DENIED"], [own.replace(/studio_[-0-9a-f]+/, createId("studio")), "PERMISSION_DENIED"], ["", "INVALID_SCHEMA", "input.empty"], ["a: [", "INVALID_SCHEMA", "yaml.syntax"],
    [own.replace("schemaVersion: 1", "schemaVersion: 2"), "UNSUPPORTED_VERSION"], [`${own}extra: 1\n`, "INVALID_SCHEMA", "schema.unknownField"],
  ]) {
    writeFileSync(manifestFile, text);
    await refused(read(), code, "project.yaml", rule);
  }
  rmSync(manifestFile);
  symlinkSync(join(place, "other/project.yaml"), manifestFile);
  await refused(read(), "PERMISSION_DENIED", "project.yaml");
  rmSync(manifestFile);
  assert.match((await refused(read(), "NOT_FOUND_OR_DENIED", "project.yaml")).message, /register it there/);

  // Moved away: an error until it is registered where it is now.
  writeFileSync(manifestFile, own);
  renameSync(join(place, "game"), join(place, "moved"));
  await refused(read(), "NOT_FOUND_OR_DENIED", "project.yaml");
  await registerProject({ studioRoot, root: join(place, "moved") });
  assert.equal((await read()).project.root, join(place, "moved"));
});

test("ST-202: a lock that is damaged, a link or of another project is an error, never no lock", async (t) => {
  const { place, manifests, lock, lockFile, read } = await setting(t);
  const text = JSON.stringify(lock, null, 2);
  const { instances: [first, second] } = lock;
  const otherLock = { ...lock, projectId: manifests.other.projectId };
  for (const [content, code, rule] of [
    ["", "INVALID_SCHEMA", "input.empty"], ["null", "INVALID_SCHEMA"], [text.slice(0, 300), "INVALID_SCHEMA", "yaml.syntax"], [`<<<<<<< ours\n${text}`, "INVALID_SCHEMA"],
    [text.replace("\"schemaVersion\": 1", "\"schemaVersion\": 2"), "UNSUPPORTED_VERSION"], [JSON.stringify(otherLock), "PLAN_INVALID", "lock.otherProject"],
    // Still a lock by its shape, but one digit is wrong, or something is missing.
    [text.replace(first.revisionDigest, `sha256:${"1".repeat(64)}`), "PLAN_INVALID", "lock.instanceIdMismatch"], [JSON.stringify({ ...lock, instances: [first] }), "PLAN_INVALID"], [JSON.stringify({ ...lock, instances: [second] }), "PLAN_INVALID"],
  ]) {
    writeFileSync(lockFile, content);
    await refused(read(), code, "project.lock.yaml", rule);
  }
  rmSync(lockFile);
  writeFileSync(join(place, "elsewhere"), text);
  for (const target of [join(place, "elsewhere"), "nowhere"]) {
    symlinkSync(target, lockFile);
    await refused(read(), "PERMISSION_DENIED", "project.lock.yaml");
    rmSync(lockFile);
  }
  mkdirSync(lockFile);
  await refused(read(), "NOT_FOUND_OR_DENIED", "project.lock.yaml");
  rmSync(lockFile, { recursive: true });
  if (process.getuid?.() !== 0) {
    writeFileSync(lockFile, text);
    chmodSync(lockFile, 0);
    await refused(read(), "NOT_FOUND_OR_DENIED", "project.lock.yaml");
  }
});

test("ST-202: a lock may be longer than what a person writes", async (t) => {
  const { lock, lockFile, read } = await setting(t);
  writeFileSync(lockFile, `${"# much\n".repeat(200_000)}${JSON.stringify(lock)}`);
  assert.deepEqual((await read()).lock, lock);
});
