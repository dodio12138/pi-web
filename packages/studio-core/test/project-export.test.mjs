// ST-205: a project's releases go to another Studio, offline (M2-ADR-0033). Two Studios, and Git for the project's own files. All synthetic.
import assert from "node:assert/strict";
import { cpSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { main } from "../scripts/studio-cli.mjs";
import { createId } from "../src/index.ts";
import { adoptProject, exportProject, importProject, previewImport } from "../src/project/index.ts";
import { redistributionOf } from "../src/project/export-format.ts";
import { approveSource, changeLifecycle, createProject, grantRead, openRelease, publishDraft, readReleaseLog, readResource, readSources, readStudio, revokeGrant, withdrawSource } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { contentOf, gitIn, requires } from "./support/applied-projects.mjs";
import { studio } from "./support/cli.mjs";
import { startWorker, temporaryDirectory } from "./support/databases.mjs";
import { objectPath } from "./support/disk-stores.mjs";
import { draftDirectory, stateOf, writeFiles } from "./support/drafts.mjs";
import { documentIn, everythingIn, exportSetting, forge, nameOf, objectIn, reseal } from "./support/exports.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";
import { dieAt, stepsOf } from "./support/project-changes.mjs";
import { textOf } from "./support/projects.mjs";

const MIT = { status: "declared", expression: "MIT" };
const asset = (slug, more) => ({ slug, kind: "asset", files: { "img/a.png": `${slug} a`, "img/run": ["same", 0o755] }, entrypoints: { main: "img" }, ...more });
/** Of a command that says where a project is, which studio() takes for a leak. */
async function printed(args) {
  let text = "";
  const add = (more) => { text += more; };
  assert.equal(await main(args, { out: add, err: add }), 0, text);
  return text;
}
const releaseName = (release) => `${nameOf(release)}@${release.version}`;

/** Project A with a Skill, what that needs from A's own library, an asset and a template. */
async function game(t, names) {
  const setting = await exportSetting(t, names);
  const { add, lock } = setting;
  const notes = await add("a", { slug: "boss-notes", files: { "SKILL.md": "# 首领", "scripts/run.sh": ["same", 0o755] } });
  const guide = await add("shared", { slug: "boss-guide", dependencies: requires(notes) });
  const sprites = await add("shared", asset("sprites"));
  const starter = await add("shared", { slug: "starter", kind: "template", files: { "template.yaml": "x", "files/src/main.gd": "main" }, entrypoints: { template: "template.yaml" } });
  await lock("a", [[guide], [sprites, { mode: "managed-asset", path: "assets/pack" }], [starter, { mode: "seed" }]], [notes]);
  return { ...setting, releases: { notes, guide, sprites, starter } };
}

/** Project A with one small Skill, exported. */
async function small(t, manifest = {}, names = ["a"]) {
  const setting = await exportSetting(t, names);
  const release = await setting.add("shared", { slug: "small", ...manifest });
  await setting.lock("a", [[release]]);
  const target = join(setting.place, "export");
  await setting.export("a", target);
  const { studioRoot, other, otherStore } = setting;
  return {
    ...setting, release, target,
    take: (directory = target) => importProject({ studioRoot: other, store: otherStore, directory }),
    takeBack: (directory = target) => importProject({ studioRoot, store: setting.store, directory }),
  };
}

test("W03: a project goes to an empty Studio by Git and an export, on the command line, and is the same there to the byte", async (t) => {
  const { place, other, projects, sources, libraries, rootOf, run, there, set, releases, export: exported } = await game(t, ["a", "b"]);
  const { notes, guide, sprites } = releases;
  await set("shared", sprites, "yanked");
  await set("a", notes, "deprecated");
  const frozen = async (studioRun) => {
    const { plan: { digest } } = await studioRun(["resolve", projects.a, "--preview", "--mode", "frozen", "--json"]);
    await studioRun(["apply", projects.a, "--digest", digest, "--mode", "frozen"]);
  };
  await frozen(run);
  mkdirSync(join(place, "home"));
  const git = gitIn(rootOf("a"), join(place, "home"));
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "synthetic");

  const target = join(place, "to go");
  const before = stateOf(place);
  const shown = await run(["project", "export", projects.a, "--preview", "--to", target]);
  assert.deepEqual(stateOf(place), before, "a preview writes nothing");
  assert.match(shown, /^Goes in:\n(?: {2}\S+ 1\.0\.0(?: \((?:yanked|deprecated)\))? {2}License: MIT\n){4}Complete: all 4 releases of the lock\.\n\d+ objects, \d+ bytes\. [^\n]*travel by Git\.\nPreview only: nothing was written\.\n$/);
  assert.equal(await run(["project", "export", projects.a, "--to", target]), shown.replace("Preview only: nothing was written.", "Exported."));
  assert.deepEqual(readdirSync(target).sort(), ["blobs", "export.json", "manifests", "trees"]);
  assert.ok(!readdirSync(place).some((name) => name.includes(".tmp-")));
  const { objects, isComplete, releases: inside } = documentIn(target);
  assert.deepEqual([isComplete, inside.length, objects.length], [true, 4, new Set(objects.map(({ kind, digest }) => kind + digest)).size]);

  // To another machine: nothing of the first Studio is there.
  gitIn(place, join(place, "home"))("clone", "--quiet", rootOf("a"), join(place, "clone"));
  renameSync(join(place, "studio"), join(place, "gone"));
  const empty = stateOf(other);
  const planned = await there(["project", "import", target, "--preview"]);
  assert.deepEqual(stateOf(other), empty);
  assert.match(planned, /\n {2}sprites 1\.0\.0 \(yanked\) {2}License: MIT {2}new\n/);
  assert.ok(planned.includes(`\n  ${sources.a}  ${libraries.a}  private to ${projects.a}\n`) && planned.includes(`\n  ${sources.shared}  ${libraries.shared}  shared by all projects\n`), planned);
  assert.match(await there(["project", "import", target]), /\nImported\.\nTo open the project here:\n/);
  const taken = stateOf(other);
  assert.match(await there(["project", "import", target]), /boss-notes 1\.0\.0 \(deprecated\) {2}License: MIT {2}here already\n(?:[^]*\n)?Nothing changed\.\n/);
  assert.deepEqual(stateOf(other), taken, "the second time changes nothing");

  const clone = join(place, "clone");
  assert.match(await there(["project", "register", "--root", clone], 3), /belongs to another Studio/);
  const [old, line] = [readFileSync(join(clone, "project.yaml"), "utf8"), await there(["project", "register", "--root", clone, "--adopt"])];
  assert.match(line, /^project\.yaml:\n {2}- studioId: studio_\S+\n {2}\+ studioId: studio_\S+\nPreview only: nothing was written\. Add --apply to do it\.\n$/);
  assert.equal(readFileSync(join(clone, "project.yaml"), "utf8"), old);
  assert.match(await printed(["project", "register", "--root", clone, "--adopt", "--apply", "--studio", other]), /\nRegistered\.\n$/);
  assert.equal(gitIn(clone, join(place, "home"))("diff", "--numstat"), "1\t1\tproject.yaml\n");
  await frozen(there);
  const files = (root) => Object.fromEntries(Object.entries(contentOf(root)).filter(([name]) => !/^(project\.yaml|\.studio\/(projection|active-generation)\.json)$/.test(name)));
  assert.deepEqual(files(clone), files(rootOf("a")));
  assert.match(await there(["resolve", projects.a, "--preview", "--mode", "frozen"]), /\nThe project is as its lock says\.\n/);

  // The records are the same evidence there, so what is exported there is the same export.
  await there(["project", "export", projects.a, "--to", join(place, "again")]);
  assert.equal(everythingIn(join(place, "again")), everythingIn(target));

  // What was private stays so, and the library is not one to publish to, until somebody approves another source for it.
  mkdirSync(join(place, "c"));
  const { project: { projectId: c } } = await createProject({ studioRoot: other, root: join(place, "c"), name: "c" });
  await there(["registry", "show", releaseName(notes), "--project", c], 3);
  assert.match(await there(["registry", "show", releaseName(guide), "--project", c]), /^boss-guide 1\.0\.0 /);
  const draft = draftDirectory(t, { files: { "SKILL.md": "next" }, manifest: { identity: { libraryId: guide.libraryId, resourceId: guide.resourceId, slug: "boss-guide" }, version: "1.1.0" } });
  assert.match(await there(["resource", "publish", draft, "--source", sources.shared], 3), /may not publish/);
  const { source } = await there(["source", "approve", guide.libraryId, "--allow", "publish", "--json"]);
  await there(["resource", "publish", draft, "--source", source.sourceId]);
  await exported("a", join(place, "x"), [], 3);
});

test("W03: what a license says about passing on, or does not", () => {
  const table = [
    ["allowed", { status: "declared", redistribution: "allowed" }], ["allowed", { status: "unknown", redistribution: "allowed" }], ["allowed", MIT], ["allowed", { status: "declared", file: "LICENSE" }],
    ["unclear", { status: "declared" }], ["unclear", { status: "unknown" }], ["unclear", { status: "unknown", expression: "MIT" }], ["unclear", { ...MIT, redistribution: "unknown" }],
    ["restricted", { ...MIT, redistribution: "restricted" }], ["restricted", { status: "unknown", redistribution: "restricted" }],
  ];
  for (const [says, license] of table) assert.equal(redistributionOf(license), says, JSON.stringify(license));
});

test("W03, R04: what may not be passed on stays out and is listed, and a person's word counts only where the license leaves it open", async (t) => {
  const setting = await exportSetting(t, ["a"]);
  const { place, add, lock, there, run, projects, other } = setting;
  const licenses = { free: MIT, paid: { ...MIT, redistribution: "restricted" }, found: { status: "unknown" }, vague: { status: "declared" } };
  const releases = {};
  for (const [slug, license] of Object.entries(licenses)) releases[slug] = await add("shared", { slug, license, files: { "SKILL.md": `content of ${slug}` } });
  await lock("a", Object.values(releases).map((release) => [release]));

  const target = join(place, "one");
  const text = await run(["project", "export", projects.a, "--to", target]);
  assert.match(text, /^Goes in:\n {2}free [^\n]*\nStays out:\n/);
  assert.match(text, /\n {2}paid 1\.0\.0 {2}License: MIT \(redistribution restricted\)\n/);
  assert.ok(text.includes(`nobody has said that it may be passed on. If it may: --include ${nameOf(releases.found)}\n`), text);
  assert.match(text, /\nINCOMPLETE: 3 releases of the lock are missing\. [^]*\nExported\.\n$/);
  const { isComplete, leftOut } = documentIn(target);
  assert.deepEqual([isComplete, leftOut.map(({ slug, reason }) => `${slug} ${reason}`).sort()], [false, ["found unclear", "paid restricted", "vague unclear"]]);
  const all = everythingIn(target);
  assert.deepEqual(Object.keys(licenses).filter((slug) => all.includes(`content of ${slug}`)), ["free"]);

  const include = (...slugs) => slugs.flatMap((slug) => ["--include", nameOf(releases[slug] ?? { libraryId: createId("library"), resourceId: createId("resource") })]);
  for (const [slugs, rule] of [[["paid"], "restricted"], [["free"], "notNeeded"], [["found", "none"], "notInLock"]]) {
    for (const more of [[], ["--preview"]]) assert.match(await run(["project", "export", projects.a, "--to", join(place, "two"), ...include(...slugs), ...more], 1), new RegExp(`^PLAN_INVALID: .*\\n {2}/include/\\d include\\.${rule}\\n$`));
  }
  assert.ok(!existsSync(join(place, "two")));
  const { decisions } = await setting.export("a", join(place, "two"), include("found", "vague"));
  assert.deepEqual(decisions.map(({ slug, includedBy }) => `${slug} ${includedBy}`).sort(), ["found person", "free license", "paid null", "vague person"]);
  assert.deepEqual(documentIn(join(place, "two")).leftOut.map(({ slug }) => slug), ["paid"]);

  const shown = await there(["project", "import", join(place, "two")]);
  assert.match(shown, /\n {2}found 1\.0\.0 {2}License: unknown[^\n]*, passed on by the word of whoever exported it {2}new\n/);
  assert.ok(shown.includes(`\nINCOMPLETE: 1 release of the lock is not in the export:\n  paid 1.0.0  ${nameOf(releases.paid)}  its license forbids passing it on\n`), shown);
  cpSync(join(place, "a"), join(place, "copy"), { recursive: true });
  await adoptProject({ studioRoot: other, root: join(place, "copy"), apply: true });
  assert.match(await there(["resolve", projects.a, "--preview", "--mode", "frozen"], 3), /is not in the catalog any more/, "and nothing else is chosen instead");
});

test("W03: an export says nothing about the machine, its other projects, grants or reasons", async (t) => {
  const { place, studioRoot, projects, sources, add, lock, run } = await exportSetting(t, ["a", "b", "c"]);
  const theirs = await add("b", { slug: "theirs", provenance: { sourceProjectId: projects.a } });
  const mine = await add("a", { slug: "mine" });
  const stranger = await add("shared", { slug: "stranger", provenance: { sourceProjectId: projects.c } });
  await add("c", { slug: "unrelated", files: { "SKILL.md": "unrelated" } });
  const { grant } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  await changeLifecycle({ studioRoot, sourceId: sources.b, release: theirs, state: "deprecated", reason: "a private reason" });
  await lock("a", [[theirs], [mine]]);
  await run(["project", "export", projects.a, "--to", join(place, "export")]);
  const all = everythingIn(join(place, "export"));
  const { studioId } = await readStudio(studioRoot);
  for (const secret of [place, "studio-storage", projects.b, projects.c, grant.grantId, studioId, "private reason", "unrelated", "grant_", "scope_", "act_"]) assert.ok(!all.includes(secret), secret);
  assert.deepEqual(documentIn(join(place, "export")).libraries.map(({ isPrivate }) => isPrivate), [true, true], "but that a library was private is said");

  // A manifest cannot be changed, so what it names is shown before it goes.
  await lock("a", [[stranger]]);
  assert.ok((await run(["project", "export", projects.a, "--preview"])).includes(`Name another project as their origin, which cannot be taken out:\n  stranger 1.0.0  ${projects.c}\n`));
  await lock("a", [[theirs]]);
  await revokeGrant({ studioRoot, grantId: grant.grantId });
  assert.doesNotMatch(await run(["project", "export", projects.a, "--to", join(place, "late")], 3), /theirs/);
  assert.ok(!existsSync(join(place, "late")));
});

test("W03, O02: nothing is exported from a lock that does not hold, a revoked release, lost content, or over something that is there", async (t) => {
  const { place, studioRoot, store, rootOf, export: exported, set, release, projects, target } = await small(t);
  const next = join(place, "next");
  const refused = async (code, name, path = next, args = []) => {
    const before = readdirSync(place).sort();
    const { error, result } = await exported("a", path, args, code);
    assert.equal((error ?? result.error).code, name);
    assert.deepEqual(readdirSync(place).sort(), before);
  };
  const own = stateOf(target);
  await refused(1, "DIRTY_CONFLICT", target);
  await refused(1, "DIRTY_CONFLICT", target, ["--preview"]);
  mkdirSync(join(place, "empty"));
  symlinkSync("nowhere", join(place, "link"));
  for (const name of ["empty", "link", "."]) await refused(1, "DIRTY_CONFLICT", join(place, name));
  await refused(3, "NOT_FOUND_OR_DENIED", join(place, "no/where"));
  assert.deepEqual(stateOf(target), own);

  const withFile = async (name, change, check) => {
    const path = join(rootOf("a"), name);
    const text = readFileSync(path, "utf8");
    change(path, text);
    await check();
    writeFileSync(path, text);
  };
  await withFile("project.yaml", (path, text) => writeFileSync(path, text.replace("range: ^1.0.0", "range: ^1.0.0 || ^2.0.0")), () => refused(1, "PLAN_STALE"));
  await withFile("project.lock.yaml", (path) => rmSync(path), () => refused(1, "PLAN_INVALID"));

  // Taken back while it is being written: at the last step before it gets its name.
  let isDone = false;
  const options = { studioRoot, store, projectId: projects.a, target: next };
  const steps = await stepsOf(place, () => exportProject(options));
  assert.match(steps.filter((step) => !step.startsWith("sync")).at(-1), /^rename \.next\.tmp-\S+ next$/);
  rmSync(next, { recursive: true });
  // An empty directory that appears meanwhile is not replaced, either.
  const at = steps.length - 3;
  await assertCodeAsync(stepsOf(place, () => exportProject(options), (_, index) => { if (index === at) mkdirSync(next); }), "DIRTY_CONFLICT");
  assert.deepEqual(readdirSync(next), []);
  rmSync(next, { recursive: true });
  await assertCodeAsync(stepsOf(place, () => exportProject(options), async (_, index) => {
    if (index !== at || isDone) return;
    isDone = true;
    await set("shared", release, "revoked");
  }), "PERMISSION_DENIED");
  assert.ok(isDone && !readdirSync(place).some((name) => name.includes("next")));
  await refused(1, "PERMISSION_DENIED");

  const second = await small(t);
  const { tree: { entries: [{ blobDigest }] } } = await second.open("a", second.release);
  rmSync(objectPath(second.studioRoot, { kind: "blob", digest: blobDigest }));
  assert.equal((await second.export("a", join(second.place, "next"), [], 3)).error.code, "SOURCE_UNAVAILABLE");
  assert.deepEqual(readdirSync(second.place).filter((name) => name.includes("next")), []);
});

test("W03, P03: whatever is damaged or forged in an export is refused before anything is written", async (t) => {
  const { place, other, otherStore, release, target } = await small(t, { files: { "SKILL.md": "# skill", "docs/a.md": "text", LICENSE: "terms" }, license: { status: "declared", file: "LICENSE" } });
  const outside = join(place, "outside");
  writeFileSync(outside, "# skill");
  const blobs = documentIn(target).objects.filter(({ kind }) => kind === "blob");
  const manifestObject = documentIn(target).objects.find(({ kind }) => kind === "manifest");
  const own = (directory, object = blobs[0]) => objectIn(directory, object);
  const forged = (change) => (directory) => reseal(directory, change);
  const first = (change) => forged(({ releases: [entry] }) => change(entry));
  const file = (path, more) => ({ type: "file", path, blobDigest: blobs[0].digest, sizeBytes: blobs[0].sizeBytes, executable: false, ...more });
  const withPath = (path) => (directory) => forge(directory, "small", { tree: ({ entries }) => { entries.push(file(path)); entries.sort((a, b) => (a.path < b.path ? -1 : 1)); } });
  const S = "INVALID_SCHEMA";
  const I = "INTEGRITY_FAILED";
  const cases = {
    "wrong bytes": [(at) => writeFileSync(own(at), "~".repeat(blobs[0].sizeBytes)), I],
    "cut short": [(at) => truncateSync(own(at), 1), I],
    "too long": [(at) => writeFileSync(own(at), "x".repeat(200_000)), S],
    "a wrong manifest": [(at) => writeFileSync(own(at, manifestObject), "{}"), I],
    "a missing file": [(at) => rmSync(own(at)), S, "export.missing"],
    "a file more": [(at) => writeFileSync(join(at, "blobs/more"), "x"), S, "export.unexpected"],
    "an empty directory more": [(at) => mkdirSync(join(at, "more")), S, "export.unexpected"],
    "a file that publishing leaves out": [(at) => writeFiles(at, { ".git/config": "x" }), S, "exclude.versionControl"],
    "a draft's manifest": [(at) => writeFileSync(join(at, "resource.yaml"), "x"), S],
    "a link to the right bytes": [(at) => { rmSync(own(at)); symlinkSync(outside, own(at)); }, S, "file.symlink"],
    "a link for a directory": [(at) => { renameSync(join(at, "blobs"), join(place, "moved")); symlinkSync(join(place, "moved"), join(at, "blobs")); }, S, "file.symlink"],
    "a second name elsewhere": [(at) => linkSync(own(at), join(place, "second")), S, "file.hardLink"],
    "a link for export.json": [(at) => { renameSync(join(at, "export.json"), join(place, "moved.json")); symlinkSync(join(place, "moved.json"), join(at, "export.json")); }, "PERMISSION_DENIED"],
    "very many files": [(at) => { for (let index = 0; index < 2100; index += 1) writeFileSync(join(at, `${index}`), ""); }, S, "draft.tooManyEntries"],
    "no export.json": [(at) => rmSync(join(at, "export.json")), "NOT_FOUND_OR_DENIED"],
    "a change without its digest": [(at) => writeFileSync(join(at, "export.json"), readFileSync(join(at, "export.json"), "utf8").replace('"published"', '"yanked"')), I],
    "a newer version": [forged((body) => { body.schemaVersion = 2; }), "UNSUPPORTED_VERSION"],
    "an unknown field": [forged((body) => { body.script = "x"; }), I],
    "a revoked release": [first((entry) => { entry.lifecycle = "revoked"; }), I],
    "a huge number of objects": [forged((body) => { body.objects = Array.from({ length: 100_001 }, () => blobs[0]); }), I],
    "a huge size": [forged((body) => { body.objects[0].sizeBytes = 2 ** 36; body.objects[1].sizeBytes = 1; }), "BUDGET_EXCEEDED"],
    "a digest that is a path": [forged((body) => { body.objects[0].digest = "sha256:../../../../outside"; }), I],
    "said to be complete": [forged((body) => { body.leftOut = [{ ...release, resourceId: createId("resource"), revisionDigest: blobs[0].digest, slug: "x", reason: "restricted" }]; }), S, "export.completeness"],
    "a release twice": [forged((body) => body.releases.push({ ...body.releases[0], record: { ...body.releases[0].record, releaseId: createId("release"), version: "1.0.1" } })), S, "export.duplicate"],
    "an object twice": [forged((body) => body.objects.push(body.objects[0])), S, "export.duplicate"],
    "a library that is not listed": [forged((body) => { body.libraries = []; }), S, "export.unknownLibrary"],
    "a library without a release": [forged((body) => body.libraries.push({ libraryId: createId("library"), isPrivate: false })), S, "export.unusedLibrary"],
    "an object that nothing needs": [(at) => { const more = { kind: "blob", digest: `sha256:${"0".repeat(64)}`, sizeBytes: 0 }; writeFiles(at, { [`blobs/sha256/00/${"0".repeat(64)}`]: "" }); reseal(at, (body) => body.objects.push(more)); }, I],
    "a sound object that nothing needs": [(at) => {
      const digest = "sha256:2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881"; // of "x"
      writeFiles(at, { [`blobs/sha256/2d/${digest.slice(7)}`]: "x" });
      reseal(at, (body) => body.objects.push({ kind: "blob", digest, sizeBytes: 1 }));
    }, S, "export.unusedObject"],
    "an object that is not listed": [(at) => { rmSync(dirname(own(at)), { recursive: true }); reseal(at, (body) => { body.objects = body.objects.filter(({ digest }) => digest !== blobs[0].digest); }); }, S, "export.missingObject"],
    "another library's name": [forged((body) => { const libraryId = createId("library"); body.libraries[0].libraryId = libraryId; body.releases[0].record.libraryId = libraryId; }), I],
    "another resource's name": [first(({ record }) => { record.resourceId = createId("resource"); }), I],
    "another version": [first(({ record }) => { record.version = "1.0.1"; }), I],
    "another slug": [first((entry) => { entry.slug = "other"; }), I],
    "another kind": [first((entry) => { entry.kind = "knowledge"; }), I],
    "another license than the release has": [first((entry) => { entry.license = MIT; }), S, "export.otherLicense"],
    "a restricted release put back in": [(at) => forge(at, "small", { manifest: (manifest) => { manifest.license.redistribution = "restricted"; } }), S, "export.notPermitted"],
    "a restricted release on somebody's word": [(at) => forge(at, "small", { manifest: (manifest) => { manifest.license.redistribution = "restricted"; }, entry: (entry) => { entry.includedBy = "person"; } }), S, "export.notPermitted"],
    "a restricted release that is called free": [(at) => forge(at, "small", { manifest: (manifest) => { manifest.license.redistribution = "restricted"; }, entry: (entry) => { entry.license = MIT; } }), S, "export.otherLicense"],
    "an unclear license without anybody's word": [(at) => forge(at, "small", { manifest: (manifest) => { manifest.license = { status: "unknown" }; } }), S, "export.notPermitted"],
    "a path that leaves": [withPath("../outside"), S],
    "an absolute path": [withPath("/outside"), S],
    "two names that are one": [withPath("docs/A.md"), S, "tree.conflictingPaths"],
    "Git's directory": [withPath("docs/.git/hooks/post-checkout"), S, "exclude.versionControl"],
    "a secret's name": [withPath(".env"), S, "secret.fileName"],
    "a resource.yaml": [withPath("resource.yaml"), S, "exclude.manifestSource"],
    "an entry that is not there": [(at) => forge(at, "small", { manifest: (manifest) => { manifest.entrypoints.more = "none.md"; } }), S, "entrypoint.notInTree"],
    "a tree with another size": [(at) => forge(at, "small", { tree: ({ entries }) => { entries[0].sizeBytes += 1; } }), S, "export.missingObject"],
    "a tree in another order": [(at) => forge(at, "small", { tree: ({ entries }) => { entries.reverse(); } }), I],
    "a tree in other bytes": [(at) => forge(at, "small", { tree: () => {}, treeBytes: (tree) => JSON.stringify(tree, null, 1) }), I],
  };
  const before = stateOf(other);
  for (const [name, [damage, code, rule]] of Object.entries(cases)) {
    const directory = join(place, "damaged");
    cpSync(target, directory, { recursive: true });
    damage(directory);
    for (const attempt of [() => previewImport({ studioRoot: other, directory }), () => importProject({ studioRoot: other, store: otherStore, directory })]) {
      const error = await attempt().then(() => assert.fail(`${name}: it was taken`), (reason) => reason);
      assert.equal(error.code, code, `${name}: ${error.stack}`);
      if (rule) assert.ok(error.details.issues.some((issue) => issue.rule === rule), `${name}: ${JSON.stringify(error.details)}`);
      assert.ok(!JSON.stringify(error).includes(place), name);
    }
    assert.deepEqual(stateOf(other), before, name);
    for (const left of ["damaged", "moved", "moved.json", "second"]) rmSync(join(place, left), { recursive: true, force: true });
  }
  writeFileSync(join(target, "blobs/.DS_Store"), "Finder looked at it");
  assert.equal((await importProject({ studioRoot: other, store: otherStore, directory: target })).status, "imported");
});

test("W03: a file that changes after it was checked is refused, and no release appears", async (t) => {
  const { target, take, other, release, place } = await small(t);
  const blob = objectIn(target, documentIn(target).objects.find(({ kind }) => kind === "blob"));
  let isDone = false;
  await assertCodeAsync(stepsOf(place, () => take(), (step) => {
    if (isDone || !step.startsWith("mkdir")) return;
    isDone = true;
    writeFileSync(blob, "~".repeat(lstatSync(blob).size));
  }), "INTEGRITY_FAILED");
  assert.deepEqual([isDone, (await readReleaseLog(other, release)).entries, await readSources(other)], [true, [], []]);
});

test("W03, R04: an import never replaces what is here, never widens who can read it, and adds nothing in the name of a source that publishes here", async (t) => {
  const { place, other, otherStore, release, target, take, takeBack, sources, libraries, studioRoot, set, add, lock, export: exported } = await small(t);
  const refused = async (code, name = target) => {
    const before = stateOf(other);
    const error = await assertCodeAsync(take(name), code);
    assert.deepEqual(stateOf(other), before);
    return error;
  };
  const at = { studioRoot: other, sourceId: createId("source"), libraryId: libraries.shared };
  const publish = async (manifest, files) => publishDraft({ studioRoot: other, store: otherStore, sourceId: at.sourceId, draft: draftDirectory(t, { files, manifest: { identity: { ...at, studioRoot: undefined, sourceId: undefined, resourceId: release.resourceId, slug: "small" }, ...manifest } }) });

  // Back where it is from there is nothing to do, whatever became of it since.
  await set("shared", release, "yanked");
  const home = stateOf(studioRoot);
  const back = await takeBack();
  assert.deepEqual([back.status, back.releases[0].lifecycle, back.releases[0].lifecycleHere, back.approvals], ["unchanged", "published", "yanked", []]);
  assert.deepEqual(stateOf(studioRoot), home);

  // A source of this Studio's own cannot be made to say something it did not.
  const next = join(place, "next");
  cpSync(target, next, { recursive: true });
  forge(next, "small", { manifest: (manifest) => { manifest.version = "9.0.0"; }, entry: ({ record }) => { record.version = "9.0.0"; record.releaseId = createId("release"); } });
  assert.match((await assertCodeAsync(takeBack(next), "PERMISSION_DENIED")).message, /publishes here/);
  assert.deepEqual(stateOf(studioRoot), home);

  await approveSource({ ...at, sourceId: sources.shared, libraryId: createId("library"), allow: ["publish"] });
  await refused("IDENTITY_CONFLICT");
  rmSync(join(other, ".studio"), { recursive: true });
  await approveSource({ ...at, allow: ["publish", "lifecycle"] });
  // The content of a version that is there decides, then its kind, and at last its ID.
  await publish({}, { "SKILL.md": "other" });
  assert.match((await refused("IDENTITY_CONFLICT")).message, /^small 1\.0\.0 is published here with other content\.$/);
  const shown = await studio(["project", "import", target, "--preview", "--studio", other], 1);
  assert.match(shown, /conflict: small 1\.0\.0 is published here with other content\.\n/);
  assert.equal((await previewImport({ studioRoot: other, directory: next })).alsoPublishedHere[0], libraries.shared, "a new version may be added, and it is said that this Studio publishes there, too");
  const { entries: [{ record: { releaseId } }] } = await readReleaseLog(other, release);
  reseal(next, ({ releases: [{ record }] }) => { record.releaseId = releaseId; });
  assert.match((await refused("IDENTITY_CONFLICT", next)).message, /has the ID of another release here/);
  rmSync(join(other, ".studio"), { recursive: true });
  await approveSource({ ...at, allow: ["publish"] });
  await publish({ kind: "knowledge", version: "0.1.0", entrypoints: { index: "index.md" } }, { "index.md": "x" });
  assert.match((await refused("IDENTITY_CONFLICT")).message, /is of another kind here/);

  // Private there and shared here, or private to somebody else here.
  const own = await add("a", { slug: "own" });
  await lock("a", [[own]]);
  const mine = join(place, "mine");
  await exported("a", mine);
  rmSync(join(other, ".studio"), { recursive: true });
  await approveSource({ ...at, libraryId: libraries.a, allow: ["publish"] });
  assert.match((await refused("IDENTITY_CONFLICT", mine)).message, /shared here, but was private/);
  rmSync(join(other, ".studio"), { recursive: true });
  mkdirSync(join(place, "c"));
  const { project: { projectId } } = await createProject({ studioRoot: other, root: join(place, "c"), name: "c" });
  for (const [libraryId, directory] of [[libraries.a, mine], [libraries.shared, target]]) {
    await approveSource({ ...at, sourceId: createId("source"), libraryId, projectId, allow: ["publish"] });
    assert.match((await refused("IDENTITY_CONFLICT", directory)).message, /private to another project here/);
  }

  // Its releases are here, but nothing says any more whose they are.
  rmSync(join(other, ".studio"), { recursive: true });
  await take(mine);
  rmSync(join(other, ".studio/local"), { recursive: true });
  reseal(mine, (body) => { body.libraries[0].isPrivate = false; });
  assert.match((await refused("PERMISSION_DENIED", mine)).message, /nobody can tell whose it is/);

  // Taken, and then taken back: nothing more comes from that source, but what is here stays and nothing changes its state.
  rmSync(join(other, ".studio"), { recursive: true });
  await take();
  assert.deepEqual((await readSources(other)).map(({ sourceId, allow, type }) => [sourceId, allow, type]), [[sources.shared, ["lifecycle"], "local"]]);
  await changeLifecycle({ studioRoot: other, sourceId: sources.shared, release, state: "deprecated" });
  reseal(next, ({ releases: [{ record }] }) => { record.releaseId = createId("release"); });
  await withdrawSource({ studioRoot: other, sourceId: sources.shared });
  await refused("PERMISSION_DENIED", next);
  assert.equal((await take()).status, "unchanged");
  assert.deepEqual([(await readResource(other, release)).releases[0].lifecycle, (await readSources(other))[0].status], ["deprecated", "withdrawn"]);
});

/** What the person who owns the Studio can see of an import: each release that is listed must be whole and in its state. */
async function assertWhole(studioRoot, store, releases, message) {
  let count = 0;
  for (const { release, state } of releases) {
    const { entries } = await readReleaseLog(studioRoot, release);
    if (entries.length === 0) continue;
    count += 1;
    const opened = await openRelease({ studioRoot, store, projectId: null, release });
    assert.equal(opened.lifecycle, state, message);
    for (const { type, path } of opened.tree.entries) if (type === "file") await textOf(opened, path);
  }
  return count;
}

test("W03: stopped at any step, an import shows no release that is not whole, and the same command does the rest", async (t) => {
  const { other, otherStore, target, take, add, lock, set, export: exported, release } = await small(t);
  const old = await add("a", { slug: "old", files: { "SKILL.md": "old" } });
  await set("a", old, "yanked");
  await lock("a", [[release], [old]]);
  rmSync(target, { recursive: true });
  await exported("a", target);
  const releases = [{ release, state: "published" }, { release: old, state: "yanked" }];
  const clear = () => rmSync(join(other, ".studio"), { recursive: true, force: true });
  const steps = await stepsOf(other, () => take());
  // What can stop the store has tests of its own, so a few of its steps are enough.
  const isOfStore = (step) => /incoming|sha256/.test(step);
  const seen = new Set();
  for (const [index, step] of steps.entries()) {
    if (step.startsWith("sync") || (isOfStore(step) && index % 20)) continue;
    clear();
    assert.ok(await dieAt(other, index, () => take()), step);
    seen.add(await assertWhole(other, otherStore, releases, step));
    await take();
    assert.equal(await assertWhole(other, otherStore, releases, step), 2, step);
    assert.equal((await readSources(other)).length, 2);
  }
  assert.deepEqual([...seen].sort(), [0, 1, 2]);

  const kill = async (root, command, stopAt) => {
    const worker = startWorker(t, "run", { studioRoot: root, stopAt, work: [["command", { args: command }]] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    const { step } = await worker.next();
    assert.equal((await worker.kill()).signal, "SIGKILL");
    return step;
  };
  const links = [...steps.entries()].filter(([, step]) => step.startsWith("link")).map(([index]) => index);
  for (const index of [links[0], links.at(-2), links.at(-1)]) {
    clear();
    const step = await kill(other, ["project", "import", target, "--studio", other], index);
    assert.match(step, /^link /);
    await assertWhole(other, otherStore, releases, step);
    await take();
    assert.equal(await assertWhole(other, otherStore, releases, step), 2);
  }
});

test("W03: stopped at any step, an export has no name yet, and the same command makes it", async (t) => {
  const { place, studioRoot, store, projects, target } = await small(t);
  const wanted = everythingIn(target);
  const parent = join(place, "exports");
  mkdirSync(parent);
  const next = join(parent, "next");
  const make = () => exportProject({ studioRoot, store, projectId: projects.a, target: next });
  const steps = await stepsOf(parent, make);
  const last = steps.findIndex((step) => step.startsWith("rename"));
  for (const [index, step] of steps.entries()) {
    if (index > last || /^(sync|chmod)/.test(step) || (index % 3 && index < last - 3)) continue;
    rmSync(next, { recursive: true, force: true });
    assert.ok(await dieAt(parent, index, make), step);
    assert.ok(!existsSync(next), step);
    await make();
    assert.equal(everythingIn(next), wanted, step);
  }
  rmSync(next, { recursive: true });
  const worker = startWorker(t, "run", { studioRoot: parent, stopAt: last, work: [["command", { args: ["project", "export", projects.a, "--to", next, "--studio", studioRoot] }]] }, REGISTRY_WORKER);
  await worker.next();
  worker.go();
  assert.match((await worker.next()).step, /^rename /);
  await worker.kill();
  assert.ok(!existsSync(next));
  await make();
  assert.equal(everythingIn(next), wanted);
});

test("W03: adopting changes the one line that names the Studio, or nothing", async (t) => {
  const { place, other, rootOf } = await exportSetting(t, ["a"]);
  const { studioId } = await readStudio(other);
  const plain = readFileSync(join(rootOf("a"), "project.yaml"), "utf8");
  const [line, old] = /studioId: (studio_\S+)/.exec(plain);
  const good = {
    comments: `# studioId: ${old}\n${plain.replace(line, `studioId:   ${old} # ours`)}# end`, crlf: plain.replaceAll("\n", "\r\n"), quoted: plain.replace(line, `studioId: "${old}"`), first: `\ufeff${line}\n${plain.replace(`${line}\n`, "")}`,
    "the same words elsewhere": plain.replace("name: a", `name: 'studioId: ${old}'`),
  };
  const root = join(place, "copy");
  mkdirSync(root);
  const file = join(root, "project.yaml");
  for (const [name, text] of Object.entries(good)) {
    writeFileSync(file, text);
    const { status, previousRoot } = await adoptProject({ studioRoot: other, root });
    assert.deepEqual([status, readFileSync(file, "utf8"), previousRoot], ["changed", text, name === "comments" ? null : root], name);
    const done = await adoptProject({ studioRoot: other, root, apply: true });
    const at = text.search(new RegExp(`(?<=^\\ufeff?studioId: *"?)${old}`, "m"));
    assert.equal(readFileSync(file, "utf8"), text.slice(0, at) + studioId + text.slice(at + old.length), name);
    assert.equal(done.registration.project.root, root);
  }
  assert.equal((await adoptProject({ studioRoot: other, root, apply: true })).status, "unchanged");

  const refused = {
    json: JSON.stringify({ schemaVersion: 1, studioId: old, projectId: /prj_\S+/.exec(plain)[0], name: "a", bindings: [], environment: {}, policyRef: "x", runtimeProfileRef: "y" }),
    folded: plain.replace(line, `studioId: >-\n  ${old}`),
    // A line that looks like it, in the middle of a name.
    "in a name": `{schemaVersion: 1, "studioId": ${old}, projectId: ${/prj_\S+/.exec(plain)[0]}, bindings: [], environment: {}, policyRef: x, runtimeProfileRef: y, name: "a\nstudioId: ${old}"}\n`,
  };
  for (const [name, text] of Object.entries(refused)) {
    writeFileSync(file, text);
    const { status, error } = await adoptProject({ studioRoot: other, root, apply: true });
    assert.deepEqual([status, error.code, readFileSync(file, "utf8")], ["refused", "DIRTY_CONFLICT", text], name);
  }
  writeFileSync(file, JSON.stringify({}));
  await assertCodeAsync(adoptProject({ studioRoot: other, root, apply: true }), "INVALID_SCHEMA");

  // Another directory with the ID of a project that is here: that is said before.
  const second = temporaryDirectory(t);
  writeFileSync(join(second, "project.yaml"), plain);
  assert.match(await printed(["project", "register", "--root", second, "--adopt", "--studio", other]), /\n\S+ is registered here already, at \S+\. With --apply this directory becomes that project, with all that it may read\.\n/);
});
