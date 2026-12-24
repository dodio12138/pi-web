// ST-105: the projects of a Studio, and libraries that are private to one (M1-ADR-0027). Who may read what is in registry-access.test.mjs.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId, parseYamlDocument } from "../src/index.ts";
import {
  approveSource, createProject, grantRead, initStudio, openRelease, readCatalogSnapshot, readProjects, readSources, readableLibraries, registerProject, searchRegistry, withdrawSource,
} from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { POLICY } from "./support/catalogs.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { stateOf } from "./support/drafts.mjs";
import { faults, systemError } from "./support/fs-faults.mjs";
import { assertDamageIsFound, assertLinksAreRefused, fileName, rewritten } from "./support/logs.mjs";
import { projectSetting, textOf } from "./support/projects.mjs";

const PROJECTS = ".studio/local/projects";
const SOURCES = ".studio/local/sources";

async function setting(t) {
  withoutFlushes(t);
  const place = temporaryDirectory(t);
  const [studioRoot, root] = [join(place, "studio"), join(place, "game")];
  const studio = await initStudio({ path: studioRoot, name: "Test" });
  mkdirSync(root);
  writeFileSync(join(root, "project.godot"), "config_version=5\n");
  return { place, studioRoot, root, studio };
}

test("ST-105: a project is one new file in its directory, and its path stays in .studio/local", async (t) => {
  const { place, studioRoot, root, studio } = await setting(t);
  const godot = stateOf(root);
  const outside = () => Object.entries(stateOf(studioRoot)).filter(([name]) => !name.startsWith(".studio"));
  const before = outside();
  symlinkSync(root, join(place, "link"));
  const { status, project, previousRoot, manifest } = await createProject({ studioRoot, root: join(place, "link"), name: "骨: \"x\" # 1" });
  assert.deepEqual([status, previousRoot, project.root, project.projectId], ["changed", null, root, manifest.projectId], "known by its real path");
  assert.deepEqual([readdirSync(root).sort(), stateOf(root)["project.godot"]], [["project.godot", "project.yaml"], godot["project.godot"]]);
  const text = readFileSync(join(root, "project.yaml"), "utf8");
  assert.deepEqual(parseYamlDocument("ProjectManifest", text), manifest);
  assert.deepEqual([manifest.studioId, manifest.name, manifest.bindings], [studio.studioId, "骨: \"x\" # 1", []]);
  assert.ok(!text.includes(place));
  assert.deepEqual([await readProjects(studioRoot), readdirSync(join(studioRoot, ".studio")), outside()], [[project], ["local"], before]);

  // Nothing is overwritten, and a refusal leaves nothing.
  const all = stateOf(place);
  await assertCodeAsync(createProject({ studioRoot, root, name: "again" }), "DIRTY_CONFLICT", "file.exists");
  mkdirSync(join(place, "other"));
  await assertCodeAsync(createProject({ studioRoot, root: join(place, "other"), name: "" }), "INVALID_SCHEMA");
  await assertCodeAsync(createProject({ studioRoot, root: join(place, "none"), name: "x" }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(createProject({ studioRoot: join(place, "other"), root: join(place, "other"), name: "x" }), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(readdirSync(join(place, "other")), []);
  symlinkSync("elsewhere", join(place, "other/project.yaml"));
  await assertCodeAsync(createProject({ studioRoot, root: join(place, "other"), name: "x" }), "PERMISSION_DENIED");
  assert.deepEqual(Object.entries(stateOf(place)).filter(([name]) => !name.startsWith("other")), Object.entries(all));
});

test("ST-105: registering finds a project again where it is now, with the IDs its grants use", async (t) => {
  const { place, studioRoot, root } = await setting(t);
  const { project } = await createProject({ studioRoot, root, name: "x" });
  const before = stateOf(studioRoot);
  assert.deepEqual([(await registerProject({ studioRoot, root })).status, stateOf(studioRoot)], ["unchanged", before]);
  const clone = join(place, "clone");
  cpSync(root, clone, { recursive: true });
  const inClone = stateOf(clone);
  const moved = await registerProject({ studioRoot, root: clone });
  assert.deepEqual([moved.status, moved.previousRoot, moved.project.root, moved.project.scopeId, moved.project.actorId], ["changed", root, clone, project.scopeId, project.actorId]);
  assert.deepEqual([await readProjects(studioRoot), stateOf(clone)], [[moved.project], inClone], "the last one wins, and the directory is only read");

  // As on another machine, where nothing under .studio/local came along.
  rmSync(join(studioRoot, ".studio/local"), { recursive: true });
  assert.deepEqual([(await registerProject({ studioRoot, root })).project.projectId, (await readProjects(studioRoot)).length], [project.projectId, 1]);

  await assertCodeAsync(registerProject({ studioRoot, root: place }), "NOT_FOUND_OR_DENIED");
  const other = join(place, "another studio");
  await initStudio({ path: other, name: "Other" });
  assert.equal((await assertCodeAsync(registerProject({ studioRoot: other, root }), "PERMISSION_DENIED")).details.reason, "policy");
  assert.ok(!existsSync(join(other, ".studio")));
  writeFileSync(join(root, "project.yaml"), "schemaVersion: 2\n");
  await assertCodeAsync(registerProject({ studioRoot, root }), "UNSUPPORTED_VERSION");
});

test("O02: a project that could not be registered can be registered later, and a damaged log stops it earlier", async (t) => {
  const { studioRoot, root } = await setting(t);
  const restore = faults(t, { link: async (real, from, to) => { if (String(to).includes(PROJECTS)) throw systemError("ENOSPC"); return real(from, to); } });
  await assertCodeAsync(createProject({ studioRoot, root, name: "x" }), "SOURCE_UNAVAILABLE");
  restore();
  assert.deepEqual([await readProjects(studioRoot), readdirSync(root).sort()], [[], ["project.godot", "project.yaml"]]);
  assert.equal((await registerProject({ studioRoot, root })).status, "changed");

  rmSync(join(root, "project.yaml"));
  writeFileSync(join(studioRoot, PROJECTS, fileName(1)), "x");
  await assertCodeAsync(createProject({ studioRoot, root, name: "x" }), "INTEGRITY_FAILED");
  assert.deepEqual(readdirSync(root), ["project.godot"]);
});

test("R04: a library is shared or private to one project, from its first approval on", async (t) => {
  const { studioRoot, projects, libraries, sources } = await projectSetting(t, ["a", "b"]);
  const { projectId, type } = (await readSources(studioRoot)).find(({ sourceId }) => sourceId === sources.a);
  assert.deepEqual([type, projectId], ["project", projects.a]);
  const approve = (library, changes = {}) => approveSource({ studioRoot, sourceId: createId("source"), libraryId: libraries[library], allow: ["publish"], ...changes });
  // Its first source may be gone: what that published is still there.
  for (const sourceId of [sources.a, sources.shared]) await withdrawSource({ studioRoot, sourceId });
  const before = stateOf(studioRoot);
  for (const [library, owner] of [["a", undefined], ["a", projects.b], ["shared", projects.a]]) {
    for (const sourceId of [createId("source"), sources[library]]) assert.equal((await assertCodeAsync(approve(library, { sourceId, projectId: owner }), "IDENTITY_CONFLICT")).details.reason, "duplicateId");
  }
  const libraryId = createId("library");
  await assertCodeAsync(approve("a", { libraryId, projectId: createId("project") }), "NOT_FOUND_OR_DENIED");
  for (const wrong of [{ type: "project" }, { type: "local", projectId: projects.a }, { projectId: "prj_1" }, { projectId: null }]) await assertCodeAsync(approve("a", { libraryId, ...wrong }), "INVALID_SCHEMA");
  assert.deepEqual(stateOf(studioRoot), before);
  // More sources of the same owner are fine.
  assert.equal((await approve("a", { projectId: projects.a })).status, "changed");
  assert.equal((await approve("shared")).status, "changed");

  // Decided against whatever another process approved in the meantime.
  const contested = createId("library");
  let isFirst = true;
  const restore = faults(t, { link: async (real, ...args) => { if (isFirst) { isFirst = false; await approve("a", { libraryId: contested }); } return real(...args); } });
  await assertCodeAsync(approve("a", { libraryId: contested, projectId: projects.a }), "IDENTITY_CONFLICT");
  restore();

  // Entries that say otherwise are damage: nobody could tell whose the library is.
  const file = join(studioRoot, SOURCES, fileName(1));
  const text = readFileSync(file, "utf8");
  for (const change of [(entry) => { delete entry.projectId; }, (entry) => { entry.type = "local"; }, (entry) => { entry.projectId = projects.b; }, (entry) => { entry.type = "local"; delete entry.projectId; }]) {
    writeFileSync(file, rewritten(text, (body) => change(body.change)));
    await assertCodeAsync(readSources(studioRoot), "INTEGRITY_FAILED");
  }
});

test("R04: approvals written before there were projects read as before", async (t) => {
  const studioRoot = temporaryDirectory(t);
  mkdirSync(join(studioRoot, SOURCES), { recursive: true });
  // As ST-103 wrote them.
  const source = { sourceId: "src_a3d26012-4474-42bf-88a2-c81374d08524", libraryId: "lib_1aea95be-4263-427f-8a21-d76cbf0057f2", type: "local" };
  const [approved, withdrawn] = [
    { schemaVersion: 1, sequence: 1, change: { eventId: "evt_d405e3da-95bd-43af-b555-a966f6e18a94", recordedAt: "2026-12-24T10:10:25.977Z", action: "approve", ...source, allow: ["lifecycle", "publish"] }, entryDigest: "sha256:18cef77fb0b810ae06eba2311785d5a87dadacc7f351df1711280490584640da" },
    { schemaVersion: 1, sequence: 2, change: { eventId: "evt_35686347-8ee3-47aa-b772-0505da780c35", recordedAt: "2026-12-24T10:10:26.148Z", action: "withdraw", sourceId: source.sourceId }, entryDigest: "sha256:950fe91f293520d39d40e3586224513588b499c5e577cd46b68e3e54f6185706" },
  ];
  writeFileSync(join(studioRoot, SOURCES, fileName(1)), JSON.stringify(approved));
  assert.deepEqual(await readSources(studioRoot), [{ ...source, status: "approved", allow: ["lifecycle", "publish"], changedAt: "2026-12-24T10:10:25.977Z" }]);
  writeFileSync(join(studioRoot, SOURCES, fileName(2)), JSON.stringify(withdrawn));
  assert.deepEqual(await readSources(studioRoot), [{ ...source, status: "withdrawn", allow: [], changedAt: "2026-12-24T10:10:26.148Z" }]);
});

test("ST-105: publishing, states, search and the snapshot treat a private library as any other", async (t) => {
  const { studioRoot, store, projects, libraries, add, set, open } = await projectSetting(t, ["a"]);
  const first = await add("a", { files: { "SKILL.md": "one" } });
  await set("a", await add("a", { resourceId: first.resourceId, version: "1.1.0" }), "deprecated");
  const { resources, problems } = await searchRegistry({ studioRoot, store, libraries: [libraries.a] });
  assert.deepEqual([problems, resources.map(({ version, lifecycle, otherVersions }) => [version, lifecycle, otherVersions])], [[], [["1.1.0", "deprecated", 1]]]);
  const everything = await readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId: null });
  await assertCodeAsync(readCatalogSnapshot({ studioRoot, store, policy: POLICY }), "INVALID_SCHEMA", "id.invalid");
  assert.deepEqual([everything.problems, everything.snapshot.releases.length, everything.snapshot.sources.every(({ complete }) => complete)], [[], 2, true]);
  assert.deepEqual(await readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId: projects.a }), everything);
  assert.equal(await textOf(await open("a", first), "SKILL.md"), "one");
});

test("R04: a damaged list of projects is an error for whatever needs it, never access", async (t) => {
  const { studioRoot, store, projects, libraries, add, place } = await projectSetting(t, ["a", "b"]);
  const release = await add("a");
  const projectId = projects.a;
  const attempts = [
    () => readProjects(studioRoot), () => readableLibraries(studioRoot, projectId), () => openRelease({ studioRoot, store, projectId, release }), () => searchRegistry({ studioRoot, store, projectId }),
    () => readCatalogSnapshot({ studioRoot, store, policy: POLICY, projectId }), () => grantRead({ studioRoot, readerId: projects.b, ownerId: projects.a }), () => registerProject({ studioRoot, root: join(place, "a") }),
    () => approveSource({ studioRoot, sourceId: createId("source"), libraryId: libraries.a, projectId, allow: ["publish"] }),
  ];
  await assertDamageIsFound(studioRoot, PROJECTS, attempts);
  await assertLinksAreRefused(t, studioRoot, PROJECTS, attempts.slice(0, 3));

  // Two projects that share an ID would share their grants, and a project that changed one would lose or gain some.
  const [first, second] = [1, 2].map((sequence) => JSON.parse(readFileSync(join(studioRoot, PROJECTS, fileName(sequence)), "utf8")).registration);
  const file = join(studioRoot, PROJECTS, fileName(2));
  const text = readFileSync(file, "utf8");
  for (const change of [{ actorId: first.actorId }, { scopeId: first.scopeId }, { projectId: first.projectId }, { ...first, scopeId: second.scopeId }]) {
    writeFileSync(file, rewritten(text, (body) => { Object.assign(body.registration, change); }));
    await assertCodeAsync(readProjects(studioRoot), "INTEGRITY_FAILED");
  }
  writeFileSync(file, text);
  assert.equal((await readProjects(studioRoot)).length, 2);

  // Without the log no project is known, so none may read, not even what is shared.
  renameSync(join(studioRoot, PROJECTS), join(place, "aside"));
  for (const attempt of attempts.slice(1, 6)) await assertCodeAsync(attempt(), "NOT_FOUND_OR_DENIED");
});
