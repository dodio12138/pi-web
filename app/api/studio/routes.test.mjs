// Studio's routes without a solver (UI-ADR-0035): the settings, the project in
// a folder, its resources and bindings, and who is turned away.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { withProjectLock } from "../../../packages/studio-core/src/project/index.ts";
import { grantRead, readStudio, registerProject, revokeGrant } from "../../../packages/studio-core/src/registry/index.ts";
import { projectSetting } from "../../../packages/studio-core/test/support/projects.mjs";
import { NEW_KEY, agentDir, allowFolders, base, get, post, put, requestsFor, send } from "./__fixtures__/studio-routes.mjs";

const settingsFile = join(agentDir, "pi-web-studio.json");
const saved = () => JSON.parse(readFileSync(settingsFile, "utf8"));
const keyOf = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;
const codeOf = ({ error }) => error.code;

/** projectSetting() that Pi Web is set to, with its projects open. */
async function openSetting(t, names = ["a", "b"]) {
  const setting = await projectSetting(t, names);
  const rootOf = (name) => join(setting.place, name);
  await put({ studioRoot: setting.studioRoot, enabled: true });
  allowFolders(...names.map(rootOf));
  return { ...setting, rootOf };
}

test("settings: a Studio is chosen or made, and nothing wrong is saved", async () => {
  const studioRoot = join(base, "studio");
  const plain = join(base, "plain");
  mkdirSync(plain);
  assert.equal(codeOf(await put({ enabled: true }, 400)), "INVALID_SCHEMA", "no folder yet");
  assert.equal(codeOf(await put({ studioRoot: plain, enabled: true }, 404)), "NOT_FOUND_OR_DENIED", "not a Studio");
  for (const body of [{ studioRoot: "studio" }, { studioRoot: "" }, { studioRoot, create: {} }, { create: { name: "Mine" } }, { enabled: "yes" }, { solverPath: "solver" }, { root: studioRoot }, null, [], "not JSON"]) {
    assert.equal(codeOf(await put(body, 400)), "INVALID_SCHEMA", JSON.stringify(body));
  }
  assert.ok(!existsSync(settingsFile) && !existsSync(studioRoot));

  const made = await put({ studioRoot, create: { name: "Mine" }, enabled: true });
  assert.deepEqual([made.enabled, made.studioRoot, made.solverPath, made.studio.name], [true, studioRoot, null, "Mine"]);
  assert.deepEqual(made.studio.studioId, (await readStudio(studioRoot)).studioId);
  assert.deepEqual(saved(), { schemaVersion: 1, enabled: true, studioRoot });
  assert.equal(codeOf(await put({ studioRoot, create: { name: "Again" } }, 409)), "DIRTY_CONFLICT");

  const solverPath = join(base, "no-solver");
  assert.deepEqual((await put({ solverPath })).solver, { from: "settings", isFound: false });
  assert.deepEqual(saved(), { schemaVersion: 1, enabled: true, studioRoot, solverPath }, "the rest is kept");
  assert.equal((await put({ solverPath: null })).solverPath, null);
  assert.deepEqual(saved(), { schemaVersion: 1, enabled: true, studioRoot });

  // The folder is gone, perhaps on a disk that is not there: said, and not made anew.
  rmSync(studioRoot, { recursive: true });
  const { enabled, studio, studioError } = await get("settings");
  assert.deepEqual([enabled, studio, studioError.code], [true, null, "SOURCE_UNAVAILABLE"]);
  allowFolders(plain);
  for (const [name, request] of requestsFor(plain)) assert.equal(codeOf((await send(name, request)).body), "SOURCE_UNAVAILABLE", name);
  assert.ok(!existsSync(studioRoot));
  assert.deepEqual(readdirSync(plain), []);
  assert.equal((await put({ enabled: false })).enabled, false, "it can be switched off all the same");

  writeFileSync(settingsFile, "{");
  assert.equal(codeOf(await get("settings", {}, 500)), "INTEGRITY_FAILED");
  assert.equal(codeOf(await put({ studioRoot, enabled: true, create: { name: "Mine" } }, 500)), "INTEGRITY_FAILED");
  for (const [name, request] of requestsFor(plain)) assert.equal(codeOf((await send(name, request)).body), "INTEGRITY_FAILED", `${name}: never off`);
  assert.equal(readFileSync(settingsFile, "utf8"), "{");
  assert.ok(!existsSync(studioRoot));
  rmSync(settingsFile);
});

test("only a page of Pi Web gets in, and only with JSON", async (t) => {
  const { rootOf } = await openSetting(t, ["a"]);
  const manifest = readFileSync(join(rootOf("a"), "project.yaml"));
  for (const [name, request] of [["settings", {}], ["settings", { method: "PUT", body: { enabled: false } }], ...requestsFor(rootOf("a"))]) {
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: "https://elsewhere.example" }, { host: "elsewhere.example" }]) {
      const { status, body } = await send(name, { ...request, headers });
      assert.deepEqual([status, codeOf(body)], [403, "PERMISSION_DENIED"], `${name} ${JSON.stringify(headers)}`);
    }
    if (!request.method) continue;
    assert.equal((await send(name, { ...request, headers: { "content-type": "text/plain" } })).status, 415, name);
    assert.equal((await send(name, { ...request, body: "{" })).status, 400, name);
    assert.equal((await send(name, { ...request, body: { ...request.body, more: 1 } })).status, 400, name);
  }
  assert.equal(saved().enabled, true);
  assert.deepEqual(readFileSync(join(rootOf("a"), "project.yaml")), manifest);
});

test("a folder that Pi Web may not work in is refused by every route, however it is written", async (t) => {
  const { place, rootOf } = await openSetting(t);
  allowFolders(rootOf("a"));
  symlinkSync(rootOf("b"), join(rootOf("a"), "link"));
  mkdirSync(join(rootOf("a"), ".git"));
  writeFileSync(join(rootOf("a"), "file"), "");
  const manifests = () => ["a", "b"].map((name) => readFileSync(join(rootOf(name), "project.yaml"), "utf8"));
  const before = manifests();
  const forged = {
    "another project": [rootOf("b"), 403], "the folder above": [place, 403], "the Studio": [join(place, "studio"), 403], "a link out": [join(rootOf("a"), "link"), 403],
    "dots": [`${rootOf("a")}/../b`, 403], "dots behind a link": [`${rootOf("a")}/link/..`, 403], "Git's own": [join(rootOf("a"), ".git"), 403], "root": ["/", 403],
    "nothing there": [join(rootOf("a"), "none"), 404], "a file": [join(rootOf("a"), "file"), 400], "relative": ["a", 400],
  };
  for (const [title, [cwd, status]] of Object.entries(forged)) {
    for (const [name, request] of requestsFor(cwd)) assert.equal((await send(name, request)).status, status, `${name}: ${title}`);
  }
  for (const name of ["project", "resources"]) await get(name, {}, 400);
  assert.deepEqual(manifests(), before);
  assert.ok(!existsSync(join(rootOf("b"), ".studio")) && !existsSync(join(rootOf("a"), ".studio")));
});

test("a folder is no project, another Studio's, not registered, registered elsewhere, or ready", async (t) => {
  const { place, projects, rootOf } = await openSetting(t, ["a"]);
  const [empty, clone] = [join(place, "empty"), join(place, "clone")];
  mkdirSync(empty);
  allowFolders(rootOf("a"), empty, clone);
  assert.deepEqual(await get("project", { cwd: empty }), { state: "none" });
  assert.equal(codeOf(await get("resources", { cwd: empty }, 404)), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(readdirSync(empty), [], "looking makes nothing");

  assert.equal(codeOf(await post("project", { cwd: empty, action: "create", name: "x".repeat(4000) }, 422)), "INVALID_SCHEMA");
  const { projectId, ...made } = await post("project", { cwd: empty, action: "create", name: "New" });
  assert.deepEqual(made, { status: "changed", wasElsewhere: false });
  assert.deepEqual(await get("project", { cwd: empty }), { state: "ready", projectId, name: "New", hasLock: false, isInterrupted: false, bindings: [], problems: [] });
  assert.equal(codeOf(await post("project", { cwd: empty, action: "create", name: "Again" }, 409)), "DIRTY_CONFLICT");

  // A copy of the files, such as a worktree, works where it is and stays unregistered until somebody asks.
  cpSync(rootOf("a"), clone, { recursive: true });
  assert.equal((await get("project", { cwd: clone })).state, "elsewhere");
  assert.deepEqual((await get("resources", { cwd: clone })).resources, []);
  assert.equal((await get("project", { cwd: rootOf("a") })).state, "ready");
  assert.deepEqual(await post("project", { cwd: clone, action: "register" }), { status: "changed", projectId: projects.a, wasElsewhere: true });
  assert.deepEqual(await post("project", { cwd: clone, action: "register" }), { status: "unchanged", projectId: projects.a, wasElsewhere: false });
  assert.deepEqual([(await get("project", { cwd: clone })).state, (await get("project", { cwd: rootOf("a") })).state], ["ready", "elsewhere"]);

  const manifest = readFileSync(join(empty, "project.yaml"), "utf8");
  writeFileSync(join(empty, "project.yaml"), manifest.replace(projectId, createId("project")));
  assert.equal((await get("project", { cwd: empty })).state, "unregistered");
  for (const [name, request] of requestsFor(empty).slice(3)) assert.equal((await send(name, request)).status, 404, name);
  writeFileSync(join(empty, "project.yaml"), manifest.replace(/studio_[-0-9a-f]+/, createId("studio")));
  assert.equal((await get("project", { cwd: empty })).state, "otherStudio");
  for (const [name, request] of requestsFor(empty).slice(2)) assert.equal((await send(name, request)).status, 403, name);
  writeFileSync(join(empty, "project.yaml"), "bindings: [");
  assert.match((await get("project", { cwd: empty }, 422)).error.message, /^project\.yaml: /);
  assert.ok(!existsSync(join(empty, ".studio")), "a refusal leaves nothing behind");
});

test("resources: a project finds and opens what it may read, and the rest is as if it were not there", async (t) => {
  const { add, set, studioRoot, projects, rootOf } = await openSetting(t);
  const cwd = rootOf("a");
  const shared = await add("shared", { slug: "pixel-art", files: { "SKILL.md": "# 像素\n", "big.txt": "x".repeat(256 * 1024 + 1), "whole.txt": "x".repeat(256 * 1024), "a.bin": "a\0b" } });
  const hidden = await add("b", { slug: "secret" });
  const search = async (query) => (await get("resources", { cwd, ...query })).resources.map(({ slug }) => slug);
  assert.deepEqual([await search({}), await search({ q: "pixel" }), await search({ q: "none" }), await search({ kind: "skill" }), await search({ kind: "asset" })], [["pixel-art"], ["pixel-art"], [], ["pixel-art"], []]);
  await get("resources", { cwd, kind: "cheese" }, 400);

  const open = ({ libraryId, resourceId, version }, status = 200, query = {}) => get("release", { cwd, ...query }, status, { library: libraryId, resource: resourceId, version });
  const opened = await open(shared);
  assert.deepEqual(Object.keys(opened).sort(), ["lifecycle", "manifest", "needs", "record", "source", "tree"]);
  assert.deepEqual([opened.lifecycle, opened.manifest.identity.slug, opened.tree.entries.length], ["published", "pixel-art", 4]);
  assert.deepEqual(await open(shared, 200, { file: "SKILL.md" }), { file: { path: "SKILL.md", text: "# 像素\n" } });
  assert.equal((await open(shared, 200, { file: "whole.txt" })).file.text.length, 256 * 1024);
  assert.equal(codeOf(await open(shared, 422, { file: "big.txt" })), "BUDGET_EXCEEDED");
  assert.equal(codeOf(await open(shared, 422, { file: "a.bin" })), "UNSUPPORTED_CAPABILITY");
  for (const file of ["none.md", "../SKILL.md", "/etc/hosts", ""]) assert.equal(codeOf(await open(shared, 404, { file })), "NOT_FOUND_OR_DENIED");

  // Hidden and missing are one answer.
  const missing = { ...hidden, resourceId: createId("resource") };
  assert.deepEqual(await open(hidden, 404), await open(missing, 404));
  assert.deepEqual(await open({ ...shared, version: "9.9.9" }, 404), await open(missing, 404));
  const bind = ({ libraryId, resourceId }) => post("bind", { cwd, resource: `${libraryId}/${resourceId}`, apply: true }, 404);
  assert.deepEqual(await bind(hidden), await bind(missing));
  await open({ ...shared, libraryId: "lib_x" }, 422);

  const { grant } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  assert.equal((await open(hidden)).manifest.identity.slug, "secret");
  assert.deepEqual(await search({ q: "secret" }), ["secret"]);
  await revokeGrant({ studioRoot, grantId: grant.grantId });
  await open(hidden, 404);
  await set("shared", shared, "revoked");
  await open(shared, 403);
});

test("bindings: shown first, written when told to, and listed with what there is to know", async (t) => {
  const { add, rootOf, set } = await openSetting(t, ["a"]);
  const cwd = rootOf("a");
  const skill = await add("shared", { slug: "tool", license: { status: "unknown" } });
  const asset = await add("shared", { slug: "tree", kind: "asset", files: { "tree.png": "x" }, entrypoints: { main: "tree.png" } });
  const [tool, tree] = [keyOf(skill), keyOf(asset)];
  assert.deepEqual((await get("resources", { cwd })).resources.map(({ slug }) => slug), ["tool", "tree"]);
  const file = join(cwd, "project.yaml");
  const before = readFileSync(file, "utf8");

  const shown = await post("bind", { cwd, resource: tool, apply: false });
  assert.deepEqual([shown.status, shown.isWritten, shown.slug, shown.kind, shown.binding.range], ["changed", false, "tool", "skill", "^1.0.0"]);
  await post("bind", { cwd, resource: tool }, 400);
  await post("unbind", { cwd, resource: tool }, 400);
  assert.equal(readFileSync(file, "utf8"), before, "nothing is written unless it is said");

  assert.equal((await post("bind", { cwd, resource: tool, apply: true, isPinned: true, range: "~1.0.0" })).isWritten, true);
  assert.equal(codeOf(await post("bind", { cwd, resource: tree, apply: true }, 422)), "PLAN_INVALID", "an asset needs a mount");
  assert.equal(codeOf(await post("bind", { cwd, resource: tree, apply: true, mountPath: "../out" }, 422)), "INVALID_SCHEMA");
  assert.equal(codeOf(await post("bind", { cwd, resource: tool, apply: true, range: "^7.0.0" }, 422)), "UNSATISFIABLE");
  await post("bind", { cwd, resource: tree, apply: true, mountPath: "art/tree" });

  await add("shared", { slug: "tool", resourceId: skill.resourceId, version: "1.2.0" });
  const { version: yanked } = await add("shared", { slug: "tool", resourceId: skill.resourceId, version: "1.3.0" });
  await set("shared", { ...skill, version: yanked }, "yanked");
  const { bindings, hasLock } = await get("project", { cwd });
  assert.equal(hasLock, false);
  assert.deepEqual(bindings.map(({ slug, kind, range, updateMode, mount, lockedVersion, bestVersion, isLicenseUnknown }) => [slug, kind, range, updateMode, mount.path ?? null, lockedVersion, bestVersion, isLicenseUnknown]), [
    ["tool", "skill", "~1.0.0", "pinned", null, null, "1.2.0", false], ["tree", "asset", "^1.0.0", "manual", "art/tree", null, "1.0.0", false],
  ]);

  // Written by hand, so a program would lose the comment.
  const written = readFileSync(file, "utf8");
  writeFileSync(file, written.replace("bindings:", "bindings: # mine"));
  const refused = await post("unbind", { cwd, resource: tree, apply: true }, 409);
  assert.equal(codeOf(refused), "DIRTY_CONFLICT");
  assert.match(refused.change.yaml, /^bindings:/);
  writeFileSync(file, written);
  assert.equal((await post("unbind", { cwd, resource: tree, apply: false })).isWritten, false);
  assert.equal(readFileSync(file, "utf8"), written);
  for (const resource of [tree, tool]) await post("unbind", { cwd, resource, apply: true });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.equal((await post("unbind", { cwd, resource: NEW_KEY, apply: true })).status, "unchanged");
  await post("unbind", { cwd, resource: "tree", apply: true }, 422);
});

test("while something else changes a project it is a conflict, and an interrupted change is shown and stops the rest", async (t) => {
  const { rootOf, add } = await openSetting(t, ["a"]);
  const cwd = rootOf("a");
  const resource = keyOf(await add("shared"));
  await withProjectLock(cwd, async () => {
    const { error } = await post("bind", { cwd, resource, apply: true }, 409);
    assert.deepEqual([error.code, error.details.reason, error.retryable], ["SOURCE_UNAVAILABLE", "busy", true]);
  });
  assert.deepEqual(await post("project", { cwd, action: "recover" }), { status: "nothing" });
  // Something that says it began, and that nobody can read: Studio leaves it to a person.
  const operation = join(cwd, ".studio/staging", createId("operation"));
  mkdirSync(operation, { recursive: true });
  writeFileSync(join(operation, "journal.json"), "{");
  assert.equal((await get("project", { cwd })).isInterrupted, true);
  assert.equal(codeOf(await post("project", { cwd, action: "recover" }, 409)), "RECOVERY_REQUIRED");
  assert.equal(codeOf(await post("preview", { cwd }, 409)), "RECOVERY_REQUIRED");
});

test("a project that somebody registers meanwhile, and many requests at once, get one answer each", async (t) => {
  const { studioRoot, rootOf, add } = await openSetting(t, ["a"]);
  const cwd = rootOf("a");
  const keys = [];
  for (const slug of ["one", "two", "three"]) keys.push(keyOf(await add("shared", { slug })));
  await registerProject({ studioRoot, root: cwd });
  const answers = await Promise.all(keys.map((resource) => send("bind", { method: "POST", body: { cwd, resource, apply: true } })));
  const written = answers.filter(({ status }) => status === 200).length;
  assert.ok(written >= 1 && answers.every(({ status, body }) => status === 200 || body.error.code === "PLAN_STALE"), JSON.stringify(answers));
  assert.equal((await get("project", { cwd })).bindings.length, written, "none is lost without a word");
});
