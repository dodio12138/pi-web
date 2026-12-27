// ST-505, T05, R01, R04, P03: files of a project as a release in the person's own library. The project stays as it is, exactly what was shown is published, and it is published once.
import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../src/index.ts";
import {
  LARGE_FILE_BYTES, ORIGIN, approveSource, changeLifecycle, createProject, initStudio, lookAtFiles, openDiskStore, openRelease, publishDraft, publishFiles, readReleaseLog, readSources, searchRegistry, withdrawSource,
} from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { startWorker, temporaryDirectory } from "./support/databases.mjs";
import { onDiskSteps, withoutFlushes } from "./support/disk-steps.mjs";
import { draftDirectory, manifestOf, stateOf, writeFiles } from "./support/drafts.mjs";
import { faults } from "./support/fs-faults.mjs";
import { textOf } from "./support/projects.mjs";

const WORKER = new URL("./support/registry-worker.mjs", import.meta.url).pathname;
const skill = (name = "sprite-painter", description = "Draws pixel sprites.") => `---\nname: ${name}\ndescription: ${description}\nlicense: MIT\n---\n\n# How\n`;
const FILES = { "skills/painter/SKILL.md": skill(), "skills/painter/scripts/run.sh": ["echo done\n", 0o755], "skills/painter/empty": null, "src/main.gd": "extends Node\n", "docs/a.md": "# A\n", "docs/b.md": "# B\n" };

/** A Studio without a library, and a project with files. */
async function setting(t, files = FILES) {
  withoutFlushes(t);
  const place = temporaryDirectory(t);
  const [studioRoot, root] = [join(place, "studio"), join(place, "game")];
  mkdirSync(root);
  await initStudio({ path: studioRoot, name: "Test" });
  const { project: { projectId } } = await createProject({ studioRoot, root, name: "game" });
  writeFiles(root, files);
  const store = openDiskStore(studioRoot);
  const at = { studioRoot, store };
  const fromOf = (paths, more) => ({ projectId, root, folder: "game", commit: null, uncommitted: [], paths, ...more });
  const look = (paths, { from, ...more } = {}) => lookAtFiles({ ...at, from: fromOf(paths, from), ...more });
  /** What the page sends after a look: the person's own words over those that were found, and all files but these. */
  const requestOf = (paths, seen, { words, without = [], from, resourceId = seen.target.resourceId ?? createId("resource"), ...more } = {}) => ({
    ...at, from: fromOf(paths, from), target: { libraryId: seen.target.libraryId, resourceId }, isNew: seen.last === null, words: { ...seen.words, ...words }, entries: seen.entries.filter(({ path }) => !without.includes(path)), basis: seen.basis, ...more,
  });
  const keep = async (paths, options = {}) => publishFiles(requestOf(paths, await look(paths, options.look), options));
  const releases = async ({ libraryId, resourceId }) => (await readReleaseLog(studioRoot, { libraryId, resourceId })).entries.map(({ record }) => record);
  const open = (release) => openRelease({ ...at, projectId, release: { libraryId: release.libraryId, resourceId: release.resourceId, version: release.version } });
  return { place, studioRoot, root, projectId, store, look, requestOf, keep, releases, open, all: async () => (await searchRegistry({ ...at, projectId })).resources };
}
const rulesOf = (findings) => findings.map(({ path, rule, line }) => [path, rule, ...(line ? [line] : [])]);

test("ST-505: a Skill folder of a project becomes a release in a library that is made with it, and the project stays as it is", async (t) => {
  const { studioRoot, root, projectId, look, requestOf, open, all } = await setting(t);
  const before = [stateOf(root), stateOf(studioRoot)];
  const seen = await look(["skills/painter"]);
  assert.deepEqual([stateOf(root), stateOf(studioRoot)], before, "a look writes nothing");
  assert.deepEqual(seen.words, { kind: "skill", name: "sprite-painter", slug: "sprite-painter", description: "Draws pixel sprites.", version: "1.0.0", entry: "SKILL.md", license: "MIT", licenseFile: null });
  assert.deepEqual([seen.base, seen.last, seen.target, seen.problems, seen.leftOut, seen.changes, seen.gone], ["skills/painter", null, { libraryId: null, resourceId: null }, [], [], {}, []]);
  assert.deepEqual(seen.entries.map(({ type, path, executable }) => [type, path, executable]).sort(), [["directory", "empty", undefined], ["file", "SKILL.md", false], ["file", "scripts/run.sh", true]].sort());

  const request = requestOf(["skills/painter"], seen, { from: { commit: "a".repeat(40) } , words: { name: "Sprite painter" } });
  await assertCodeAsync(publishFiles(request), "PLAN_STALE");
  assert.deepEqual(await readSources(studioRoot), [], "no library is made for nothing");
  const { status, record } = await publishFiles({ ...request, from: { ...request.from, commit: null } });
  assert.equal(status, "published");
  assert.deepEqual(stateOf(root), before[0], "the project is only read");
  const [source, ...more] = await readSources(studioRoot);
  assert.deepEqual([more, source.type, source.libraryId, source.allow, source.sourceId], [[], "local", record.libraryId, ["lifecycle", "publish"], record.sourceId]);
  const release = await open(record);
  assert.deepEqual(release.manifest.provenance, { sourceProjectId: projectId, sourceFiles: ["skills/painter"] });
  assert.deepEqual([release.manifest.metadata.name, release.manifest.license, release.manifest.entrypoints], ["Sprite painter", { status: "declared", expression: "MIT" }, { skill: "SKILL.md" }]);
  assert.equal(await textOf(release, "scripts/run.sh"), "echo done\n");
  assert.deepEqual((await all()).map(({ name, version }) => [name, version]), [["Sprite painter", "1.0.0"]]);
});

test("ST-505, A01: the same request finds what it did, whatever has become of the project since; the same version with anything else is refused", async (t) => {
  const { studioRoot, root, look, requestOf, releases } = await setting(t);
  const request = requestOf(["skills/painter"], await look(["skills/painter"]));
  const { record } = await publishFiles(request);
  rmSync(join(root, "skills"), { recursive: true });
  const before = stateOf(studioRoot);
  assert.deepEqual(await publishFiles(request), { status: "unchanged", record });
  for (const change of [{ words: { ...request.words, description: "Other" } }, { entries: request.entries.slice(1) }]) await assertCodeAsync(publishFiles({ ...request, ...change }), "IDENTITY_CONFLICT");
  await assertCodeAsync(publishFiles({ ...request, words: { ...request.words, version: "1.1.0" } }), "IDENTITY_CONFLICT", undefined, "a new one with the ID of another");
  assert.deepEqual([stateOf(studioRoot), await releases(record)], [before, [record]]);
});

test("ST-505: what is published is what was shown: another content of a file is found out, another file does not come along, and one that was left out may change", async (t) => {
  const { root, look, requestOf, open } = await setting(t);
  const paths = ["skills/painter"];
  const seen = await look(paths);
  const request = requestOf(paths, seen, { without: ["scripts/run.sh"] });
  writeFileSync(join(root, "skills/painter/scripts/run.sh"), "rm -rf\n");
  writeFileSync(join(root, "skills/painter/later.md"), "came later\n");
  for (const change of [() => writeFileSync(join(root, "skills/painter/SKILL.md"), skill("other")), () => chmodSync(join(root, "skills/painter/SKILL.md"), 0o755), () => rmSync(join(root, "skills/painter/SKILL.md"))]) {
    change();
    const error = await publishFiles(request).then(() => assert.fail("published"), (reason) => reason);
    assert.ok(["PLAN_STALE", "INVALID_SCHEMA"].includes(error.code), error.stack);
    writeFiles(root, { "skills/painter/SKILL.md": skill() });
  }
  const { record } = await publishFiles(request);
  assert.deepEqual((await open(record)).tree.entries.map(({ path }) => path).sort(), ["SKILL.md", "empty"]);
});

test("ST-505: a new version knows its resource by where it came from, says what is new, and carries along what nobody sees here", async (t) => {
  const { root, studioRoot, look, requestOf, keep, releases, open, store } = await setting(t);
  const paths = ["skills/painter"];
  const { record: first } = await keep(paths, { words: { description: "My own words" } });
  assert.equal((await look(["docs"])).last, null, "another place is another resource");

  writeFiles(root, { "skills/painter/SKILL.md": skill("pixel-painter", "Draws better.") });
  assert.equal((await look(paths)).words.version, "1.0.1", "other text in the same files");
  writeFiles(root, { "skills/painter/notes.md": "new\n" });
  rmSync(join(root, "skills/painter/scripts"), { recursive: true });
  const seen = await look(paths);
  assert.deepEqual([seen.last.key, seen.last.isFound, seen.last.isOtherwise, seen.changes, seen.gone], [{ libraryId: first.libraryId, resourceId: first.resourceId }, true, false, { "SKILL.md": "changed", "notes.md": "added" }, ["scripts/run.sh"]]);
  assert.deepEqual([seen.words.name, seen.words.description, seen.words.slug, seen.words.version], ["pixel-painter", "My own words", "sprite-painter", "1.1.0"], "a word of SKILL.md's follows it, one of the person's stays");
  assert.equal((await look(paths, { resource: null })).last, null);
  assert.deepEqual((await look(["docs"], { resource: seen.last.key })).last.key, seen.last.key, "and from another place, when the person says so");
  const { record: second } = await publishFiles(requestOf(paths, seen));
  assert.deepEqual((await releases(first)).map(({ version }) => version), ["1.0.0", "1.1.0"]);

  // The same content once more is said, and does nothing, whatever number it is given.
  const again = await look(paths);
  assert.deepEqual([again.changes, again.gone, again.words.version, again.words.name], [{}, [], "1.1.1", "pixel-painter"]);
  assert.deepEqual(await publishFiles(requestOf(paths, again, { words: { version: "2.0.0" } })), { status: "unchanged", record: second });
  assert.equal((await releases(first)).length, 2);
  await assertCodeAsync(publishFiles(requestOf(paths, again, { words: { version: "1.0.5", description: "x" } })), "INVALID_SCHEMA", "version.notHigher");
  for (const name of ["name", "description"]) await assertCodeAsync(publishFiles(requestOf(paths, again, { words: { version: "2.0.0", [name]: " " } })), "INVALID_SCHEMA", "text.blank");
  await assertCodeAsync(publishFiles(requestOf(paths, again, { words: { version: "next", description: "x" } })), "INVALID_SCHEMA");

  // Another version, published elsewhere, with what this page does not show.
  const needs = { target: { libraryId: first.libraryId, resourceId: createId("resource") }, range: "^1.0.0", type: "required" };
  const manifest = { ...(await open(second)).manifest, version: "1.2.0", dependencies: [needs], permissionsRequested: ["process.execute"], metadata: { name: "n", description: "d", tags: ["pixel"], authors: ["A"] }, extensions: { "org.example.tool": { a: 1 } }, environment: { godot: ">=4" } };
  delete manifest.treeDigest;
  delete manifest.provenance;
  await publishDraft({ studioRoot, store, sourceId: first.sourceId, draft: draftDirectory(t, { files: { "SKILL.md": skill() }, source: JSON.stringify(manifest) }) });
  const named = await look(paths);
  assert.deepEqual([named.last.key, named.last.words.version], [seen.last.key, "1.2.0"], "an older release is enough to know it by");
  await assertCodeAsync(publishFiles(requestOf(paths, again, { words: { version: "1.3.0", description: "x" } })), "PLAN_STALE");
  assert.deepEqual([named.carried.permissionsRequested, named.carried.dependencies, named.words.version], [["process.execute"], [needs], "1.3.0"]);
  const { record: last } = await publishFiles(requestOf(paths, named));
  const made = (await open(last)).manifest;
  assert.deepEqual([made.dependencies, made.permissionsRequested, made.metadata.tags, made.metadata.authors, made.extensions, made.environment], [[needs], ["process.execute"], ["pixel"], ["A"], { "org.example.tool": { a: 1 } }, { godot: ">=4" }]);
});

test("ST-505: several files share their folder, and what nobody has said is asked for all together", async (t) => {
  const { root, look, keep, open } = await setting(t, { ...FILES, "素材/船.png": "png", "素材/灯.png": "png", "one/deep/only.wav": "wav" });
  const two = await look(["docs/a.md", "docs/b.md"]);
  assert.deepEqual([two.base, two.words.kind, two.words.entry, two.words.description, two.words.name], ["docs", null, null, null, "docs"]);
  const far = await look(["docs/a.md", "src"]);
  assert.deepEqual([far.base, far.words.name, far.entries.map(({ path }) => path)], ["", "game", ["docs/a.md", "src/main.gd"]]);
  assert.deepEqual((await look(["one/deep/only.wav"])).words.entry, "only.wav", "of one file nobody has to say where it begins");
  const chinese = await look(["素材"]);
  assert.deepEqual([chinese.words.name, chinese.words.slug], ["素材", null]);
  const { record } = await keep(["素材"], { words: { kind: "asset", entry: "船.png", slug: "boats", description: "船和灯" } });
  assert.deepEqual((await open(record)).manifest.license, { status: "unknown" });
  await assertCodeAsync(keep(["docs"], { words: { kind: "skill", entry: "SKILL.md", description: "d" } }), "INVALID_SCHEMA", "entrypoint.notInTree");
  await assertCodeAsync(keep(["docs"], { words: { kind: "knowledge", entry: "none.md", description: "d" } }), "INVALID_SCHEMA", "entrypoint.notInTree");
  await assertCodeAsync(keep(["docs"], { words: { kind: "knowledge", entry: "a.md", description: "d" }, without: ["a.md", "b.md"] }), "INVALID_SCHEMA", "paths.none");
  // Overlapping picks, a file beside a folder, and names that only look alike.
  writeFiles(root, { "docs2/c.md": "c\n" });
  assert.deepEqual((await look(["docs", "docs/a.md", "docs2"])).entries.map(({ path }) => path), ["docs/a.md", "docs/b.md", "docs2/c.md"]);
});

test("P03: nothing outside of the project is read, and what may never go into a library is refused by its place, also when it was picked itself", async (t) => {
  const { place, root, look, requestOf } = await setting(t, { ...FILES, ".git/config": "x", ".studio/state": "x", ".ssh/id_rsa": "x", "a/.env": "K=1\n", "a/ok.md": "ok\n" });
  writeFiles(place, { "secret.txt": "outside\n" });
  symlinkSync(join(place, "secret.txt"), join(root, "a/link.txt"));
  symlinkSync(place, join(root, "a/out"));
  linkSync(join(place, "secret.txt"), join(root, "a/hard.txt"));
  const seen = await look(["a"]);
  assert.deepEqual(rulesOf(seen.problems), [[".env", "secret.fileName"], ["hard.txt", "file.hardLink"], ["link.txt", "file.symlink"], ["out", "file.symlink"]]);
  assert.deepEqual(seen.entries.map(({ path }) => path), ["ok.md"], "the rest can still be published");
  for (const [path, rule, where = path] of [[".git", "exclude.versionControl"], [".git/config", "exclude.versionControl"], [".studio/state", "exclude.studioState"], [".ssh", "secret.fileName"], [".ssh/id_rsa", "secret.fileName"], ["a/out/secret.txt", "file.symlink"], ["gone/x.md", "file.missing"]]) {
    const found = await look([path, "src/main.gd"]);
    assert.deepEqual([...rulesOf(found.problems), ...rulesOf(found.leftOut)], [[where, rule]], path);
    assert.ok(!JSON.stringify(found.entries).includes("secret"), path);
  }
  for (const path of ["../secret.txt", "/etc/hosts", "a/../../secret.txt", ""]) await assertCodeAsync(look([path]), "INVALID_SCHEMA");
  await assertCodeAsync(look(["a/out"]), "PERMISSION_DENIED");
  await assertCodeAsync(look([]), "INVALID_SCHEMA", "paths.none");
  // What is sent back is only believed once it was read again.
  const request = requestOf(["a"], seen, { words: { kind: "knowledge", entry: "ok.md", description: "d" } });
  for (const path of ["link.txt", "out/secret.txt", "../src/main.gd", "hard.txt"]) await assert.rejects(publishFiles({ ...request, entries: [...request.entries, { ...request.entries[0], path }] }), { code: "INVALID_SCHEMA" }, path);
  // The folder becomes a link between two looks at it.
  renameSync(join(root, "a"), join(place, "moved"));
  symlinkSync(join(place, "moved"), join(root, "a"));
  await assertCodeAsync(publishFiles(request), "PERMISSION_DENIED");
});

test("ST-505: a key keeps a file out and is never repeated, a folder of this machine is only pointed at", async (t) => {
  // Put together here, so that this file holds none.
  const [token, assigned, key] = [["gh", "p_a1B2c3D4e5F6g7H8i9J0k1L2"].join(""), ["passw", "ord\": \"hunter2hunter2"].join(""), ["-----BEGIN PRIV", "ATE KEY-----\n"].join("")];
  const { look, requestOf, open } = await setting(t, {
    "k/index.md": "# Notes\n", "k/token.sh": `one\ntwo\nexport T=${token}\n`, "k/key.pem.txt": key, "k/pointer.png": "version https://git-lfs.github.com/spec/v1\noid sha256:1\nsize 9\n", "k/paths.md": "see /home/someone/game\n\nby someone, not someoneelse\n",
    "k/config.json": `{\n "${assigned}"\n}\n`, "k/bin.dat": Buffer.concat([Buffer.from([0]), Buffer.from(token)]),
  });
  const seen = await look(["k"], { own: { paths: ["/home/someone"], user: "someone" } });
  assert.deepEqual(rulesOf(seen.problems), [["key.pem.txt", "secret.privateKey"], ["pointer.png", "file.lfsPointer", 1], ["token.sh", "secret.token", 3]]);
  assert.deepEqual(rulesOf(seen.remarks), [["config.json", "secret.assigned", 2], ["paths.md", "private.path", 1], ["paths.md", "private.user", 1], ["paths.md", "private.user", 3]]);
  assert.ok(!JSON.stringify(seen).includes(token.slice(4)) && !JSON.stringify(seen).includes("hunter2"));
  const words = { kind: "knowledge", description: "d" };
  await assertCodeAsync(publishFiles(requestOf(["k"], seen, { words })), "INVALID_SCHEMA", "secret.token");
  await assertCodeAsync(publishFiles(requestOf(["k"], seen, { words: { ...words, description: `use ${token}` }, without: ["key.pem.txt", "pointer.png", "token.sh"] })), "INVALID_SCHEMA", "secret.token");
  const { record } = await publishFiles(requestOf(["k"], seen, { words, without: ["key.pem.txt", "pointer.png", "token.sh"] }));
  assert.equal((await open(record)).tree.entries.length, 4);
});

test("ST-505: what Git ignores stays out until it is asked for, and a release names a commit only when that holds all of it", async (t) => {
  const { look, requestOf, open } = await setting(t, { "a/index.md": "a\n", "a/build/out.bin": "x", "a/log.txt": "l\n", "a/new.md": "n\n" });
  const commit = "c".repeat(40);
  const from = { commit, ignored: ["a/build", "a/log.txt"], uncommitted: ["a/build", "a/log.txt", "a/new.md"] };
  const seen = await look(["a"], { from });
  assert.deepEqual([rulesOf(seen.leftOut), seen.entries.map(({ path }) => path), seen.uncommitted], [[["build", "exclude.gitIgnored"], ["log.txt", "exclude.gitIgnored"]], ["index.md", "new.md"], ["new.md"]]);
  const more = await look(["a"], { from: { ...from, also: ["a/build"] } });
  assert.deepEqual([rulesOf(more.leftOut), more.uncommitted], [[["log.txt", "exclude.gitIgnored"]], ["build/out.bin", "new.md"]]);
  const words = { kind: "knowledge", description: "d" };
  const committed = await publishFiles(requestOf(["a"], seen, { from, words, without: ["new.md"] }));
  assert.equal((await open(committed.record)).manifest.provenance.sourceCommit, commit);
  const next = await look(["a"], { from });
  const other = await publishFiles(requestOf(["a"], next, { from, words }));
  assert.equal((await open(other.record)).manifest.provenance.sourceCommit, undefined);
  const result = { taskId: "task_1", attemptId: "attempt_1", digest: "sha256:1" };
  const kept = await look(["a/index.md"], { from: { commit, result } });
  const { record } = await publishFiles(requestOf(["a/index.md"], kept, { from: { commit, result }, words }));
  assert.deepEqual((await open(record)).manifest.extensions, { [ORIGIN]: result });
});

test("ST-505: a folder's own resource.yaml says who it is, where this Studio publishes to its library, and a broken one stands in the way", async (t) => {
  const { studioRoot, root, projectId, look, requestOf, open } = await setting(t);
  const own = { ...manifestOf("skill", { version: "0.3.0", permissionsRequested: ["project.read"], metadata: { name: "Its own", description: "own words", tags: ["x"] } }) };
  writeFiles(root, { "skills/painter/resource.yaml": JSON.stringify(own) });
  const paths = ["skills/painter"];
  const strange = await look(paths);
  assert.deepEqual([strange.target, strange.words.name, strange.words.version, strange.words.slug, strange.carried.permissionsRequested], [{ libraryId: null, resourceId: null }, "Its own", "0.3.0", "sample", ["project.read"]]);
  await approveSource({ studioRoot, sourceId: createId("source"), libraryId: own.identity.libraryId, allow: ["publish"] });
  const known = await look(paths);
  assert.deepEqual(known.target, { libraryId: own.identity.libraryId, resourceId: own.identity.resourceId });
  const { record } = await publishFiles(requestOf(paths, known));
  assert.deepEqual([record.resourceId, record.version, (await open(record)).manifest.metadata.tags], [own.identity.resourceId, "0.3.0", ["x"]]);
  assert.equal((await look(paths)).last.words.version, "0.3.0");
  writeFiles(root, { "skills/painter/resource.yaml": "kind: [\n" });
  assert.ok((await look(paths)).problems.every(({ path }) => path === "resource.yaml") && (await look(paths)).problems.length > 0);
  // Beside single files it says nothing about them.
  assert.equal((await look(["skills/painter/SKILL.md"])).words.name, "sprite-painter");
  assert.ok(projectId);
});

test("R04: only a person publishes, only where that is approved, and never into what this project may not see", async (t) => {
  const { studioRoot, root, look, requestOf, keep, place } = await setting(t);
  process.env.STUDIO_ATTEMPT = "attempt_x";
  t.after(() => { delete process.env.STUDIO_ATTEMPT; });
  await assertCodeAsync(keep(["docs"], { words: { kind: "knowledge", entry: "a.md", description: "d" } }), "PERMISSION_DENIED");
  await assertCodeAsync(publishDraft({ studioRoot, store: openDiskStore(studioRoot), sourceId: createId("source"), draft: root }), "PERMISSION_DENIED");
  delete process.env.STUDIO_ATTEMPT;
  assert.deepEqual(await readSources(studioRoot), []);

  // Of another project, private: neither found nor named.
  mkdirSync(join(place, "other"));
  const { project: { projectId: other } } = await createProject({ studioRoot, root: join(place, "other"), name: "other" });
  const [libraryId, sourceId] = [createId("library"), createId("source")];
  await approveSource({ studioRoot, sourceId, libraryId, projectId: other, allow: ["publish"] });
  const hidden = { libraryId, resourceId: createId("resource") };
  await assertCodeAsync(look(["docs"], { resource: hidden }), "NOT_FOUND_OR_DENIED");
  const seen = await look(["docs"]);
  assert.equal(seen.target.libraryId, null);
  const request = requestOf(["docs"], seen, { words: { kind: "knowledge", entry: "a.md", description: "d" } });
  await assertCodeAsync(publishFiles({ ...request, target: hidden }), "NOT_FOUND_OR_DENIED");

  const { record } = await publishFiles(request);
  // Revoked: it is no resource to go on from by itself. Withdrawn: the person closed the library, and no other is opened in its place.
  await changeLifecycle({ studioRoot, sourceId: record.sourceId, release: { libraryId: record.libraryId, resourceId: record.resourceId, version: record.version }, state: "revoked" });
  assert.equal((await look(["docs"])).last, null);
  await withdrawSource({ studioRoot, sourceId: record.sourceId });
  const later = await look(["skills/painter"]);
  assert.equal(later.target.libraryId, null);
  await assertCodeAsync(publishFiles(requestOf(["skills/painter"], later)), "PERMISSION_DENIED");
  assert.equal((await readSources(studioRoot)).length, 2);
});

test("ST-505: of several libraries the oldest shared one is the person's own, and two that begin at the same time make one", async (t) => {
  const { studioRoot, look, requestOf, all } = await setting(t);
  const [one, two] = await Promise.all([["docs/a.md"], ["docs/b.md"]].map(async (paths) => requestOf(paths, await look(paths), { words: { kind: "knowledge", description: "d" } })));
  const made = await Promise.all([one, two, one].map((request) => publishFiles(request)));
  assert.equal(new Set(made.map(({ record }) => record.libraryId)).size, 1);
  assert.deepEqual(made.map(({ status }) => status).filter((status) => status === "published").length, 2);
  assert.deepEqual([(await readSources(studioRoot)).length, (await all()).length], [1, 2]);
  await approveSource({ studioRoot, sourceId: createId("source"), libraryId: createId("library"), allow: ["publish"] });
  assert.equal((await look(["src"])).target.libraryId, made[0].record.libraryId);
});

test("ST-505: a look can be stopped in the middle of a file, and says of a large one that it is large", async (t) => {
  const { root, look } = await setting(t, { "big/index.md": "x\n" });
  writeFileSync(join(root, "big/film.bin"), Buffer.alloc(LARGE_FILE_BYTES + 1));
  assert.deepEqual(rulesOf((await look(["big"])).remarks), [["film.bin", "file.large"]]);
  const own = new AbortController();
  let reads = 0;
  const restore = faults(t, { open: async (real, path, ...rest) => {
    const handle = await real(path, ...rest);
    if (String(path).endsWith("film.bin")) { const { read } = handle; handle.read = (...args) => { reads += 1; own.abort(); return read.apply(handle, args); }; }
    return handle;
  } });
  await assertCodeAsync(look(["big"], { signal: own.signal }), "CANCELLED");
  restore();
  assert.equal(reads, 1);
});

test("ACTUAL ST-505: killed at any step, publishing has left all of it or nothing that anybody sees, and the same request brings it to its end", { timeout: 120_000 }, async (t) => {
  const paths = ["skills/painter"];
  const prepared = async () => {
    const s = await setting(t);
    return { ...s, request: { ...s.requestOf(paths, await s.look(paths)), store: undefined } };
  };
  const steps = [];
  const counted = await prepared();
  const restore = onDiskSteps(counted.studioRoot, (name) => { steps.push(name); });
  await publishFiles({ ...counted.request, store: counted.store });
  restore();
  assert.ok(steps.length > 20);
  const seen = new Set();
  // Spread over the whole of it, each in a Studio that is new.
  for (const stopAt of Array.from({ length: 8 }, (_, index) => Math.floor((index * (steps.length - 1)) / 7))) {
    const { studioRoot, request, releases, all, open } = await prepared();
    const worker = startWorker(t, "run", { studioRoot, stopAt, work: [["keep", request]] }, WORKER);
    await worker.next();
    worker.go();
    const { step } = await worker.next();
    assert.ok(step, `step ${stopAt}`);
    await worker.kill();
    const found = await all();
    seen.add(found.length);
    for (const resource of found) assert.equal(await textOf(await open(resource), "SKILL.md"), skill());
    await publishFiles({ ...request, store: openDiskStore(studioRoot) });
    const [resource, ...others] = await all();
    assert.deepEqual([others, resource.resourceId, (await releases(resource)).length, (await readSources(studioRoot)).length], [[], request.target.resourceId, 1, 1], step);
  }
  assert.deepEqual([...seen].sort(), [0, 1], "some were killed before it was there, and some after");
});

test("ST-606: files become a template, laid out as they will be in a project, and the entry file is Studio's", async (t) => {
  const { root, look, requestOf, keep, open } = await setting(t, { ...FILES, "starter/src/main.gd": ["main\n", 0o755], "starter/LICENSE": "MIT\n", "starter/art": null, "project.yaml.bak": "x" });
  const words = { kind: "template", entry: "template.yaml", description: "d" };
  const treeOf = async (record) => (await open(record)).tree.entries.map(({ path, executable }) => (executable ? `${path} x` : path));
  const before = stateOf(root);
  // A folder that was picked is the template; files that were picked stay in their folders.
  const seen = await look(["starter"]);
  assert.deepEqual([seen.base, seen.within, seen.words.kind, seen.words.licenseFile], ["starter", "", null, "LICENSE"]);
  const { record } = await publishFiles(requestOf(["starter"], seen, { words }));
  assert.deepEqual(await treeOf(record), ["files/LICENSE", "files/art", "files/src/main.gd x", "template.yaml"]);
  const opened = await open(record);
  assert.deepEqual([opened.manifest.kind, opened.manifest.entrypoints, opened.manifest.license, await textOf(opened, "template.yaml"), await textOf(opened, "files/src/main.gd")], ["template", { template: "template.yaml" }, { status: "declared", file: "files/LICENSE" }, "schemaVersion: 1\n", "main\n"]);
  assert.deepEqual(stateOf(root), before, "nothing of that is written into the project");
  const some = await look(["docs/a.md", "docs/b.md"]);
  assert.deepEqual([some.base, some.within], ["docs", "docs"]);
  assert.deepEqual(await treeOf((await publishFiles(requestOf(["docs/a.md", "docs/b.md"], some, { words, within: "docs" }))).record), ["files/docs/a.md", "files/docs/b.md", "template.yaml"]);
  await assertCodeAsync(publishFiles(requestOf(["starter"], await look(["starter"], { resource: null }), { words, within: "../x" })), "INVALID_SCHEMA");
  await assertCodeAsync(publishFiles(requestOf(["starter"], await look(["starter"], { resource: null }), { words, within: "docs" })), "INVALID_SCHEMA", "path.otherFolder");

  // What says how this project is put together is no other project's, and Studio's own state never comes along.
  const whole = await look(["project.yaml", "src"]);
  assert.deepEqual([whole.projectFiles, whole.base, whole.within], [["project.yaml"], "", ""]);
  await assertCodeAsync(keep(["project.yaml", "src"], { words }), "INVALID_SCHEMA", "template.projectFile");
  assert.deepEqual(await treeOf((await keep(["project.yaml", "src"], { words, without: ["project.yaml"] })).record), ["files/src/main.gd", "template.yaml"]);
});

test("ST-606, R01, P03: a new version of a template is compared by the paths of the project, and the rules about keys hold", async (t) => {
  const token = ["gh", "p_a1B2c3D4e5F6g7H8i9J0k1L2"].join("");
  const { studioRoot, store, root, look, requestOf, keep, open } = await setting(t, { "starter/main.gd": "1\n", "starter/old.gd": "1\n", "starter/LICENSE": "MIT\n", "lib/a.gd": "a\n", "lib/b.gd": "b\n" });
  const words = { kind: "template", entry: "template.yaml", description: "d" };
  const { record } = await keep(["starter"], { words });
  const same = await look(["starter"]);
  assert.deepEqual([same.last.isFound, same.last.isOtherwise, same.changes, same.gone, same.words.kind, same.words.licenseFile, same.last.words.licenseFile], [true, false, {}, [], "template", "LICENSE", "LICENSE"]);
  assert.deepEqual(await publishFiles(requestOf(["starter"], same)), { status: "unchanged", record });
  writeFiles(root, { "starter/main.gd": "2\n", "starter/new.gd": "n\n", "starter/.env": "K=1\n", "starter/net.gd": `var t = "${token}"\n` });
  rmSync(join(root, "starter/old.gd"));
  const next = await look(["starter"]);
  assert.deepEqual([next.changes, next.gone, next.words.version, rulesOf(next.problems)], [{ "main.gd": "changed", "new.gd": "added", "net.gd": "added" }, ["old.gd"], "1.1.0", [[".env", "secret.fileName"], ["net.gd", "secret.token", 1]]]);
  await assertCodeAsync(publishFiles(requestOf(["starter"], next)), "INVALID_SCHEMA", "secret.token");
  const { record: second } = await publishFiles(requestOf(["starter"], next, { without: ["net.gd"] }));
  assert.deepEqual((await open(second)).tree.entries.map(({ path }) => path), ["files/LICENSE", "files/main.gd", "files/new.gd", "template.yaml"]);

  // One whose files stand in a folder goes on like that.
  const { record: lib } = await publishFiles(requestOf(["lib/a.gd", "lib/b.gd"], await look(["lib/a.gd", "lib/b.gd"]), { words, within: "lib" }));
  writeFiles(root, { "lib/a.gd": "a2\n" });
  const later = await look(["lib/a.gd", "lib/b.gd"], { resource: { libraryId: lib.libraryId, resourceId: lib.resourceId } });
  assert.deepEqual([later.within, later.changes, later.gone], ["lib", { "a.gd": "changed" }, []]);
  const whole = await look(["lib"], { resource: { libraryId: lib.libraryId, resourceId: lib.resourceId } });
  assert.deepEqual([whole.within, whole.changes], ["lib", { "a.gd": "changed" }]);

  // Made on the command line with more in it: that a new one has less is something new.
  const manifest = { ...(await open(second)).manifest };
  delete manifest.treeDigest;
  delete manifest.provenance;
  await publishDraft({ studioRoot, store, sourceId: second.sourceId, draft: draftDirectory(t, { files: { "template.yaml": "parameters: []\n", "README.md": "r", "files/main.gd": "2\n", "files/new.gd": "n\n", "files/LICENSE": "MIT\n" }, source: JSON.stringify({ ...manifest, version: "1.2.0" }) }) });
  const after = await look(["starter"]);
  assert.deepEqual([after.last.words.version, after.last.isOtherwise, after.gone, after.changes], ["1.2.0", true, [], { "net.gd": "added" }]);
});
