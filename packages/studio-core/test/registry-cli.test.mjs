// ST-101: the command line. Exit codes and output are what scripts rely on.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../scripts/studio-cli.mjs";
import { createId } from "../src/index.ts";
import { approveSource, changeLifecycle, createProject, initStudio, publishDraft, readReleaseLog, readResource, readStudio } from "../src/registry/index.ts";
import { temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { objectPath } from "./support/disk-stores.mjs";
import { KEY, KINDS, LIBRARY, SOURCE, approvedStudio, draftDirectory, newKey, stateOf, writeFiles } from "./support/drafts.mjs";
import { faults, systemError } from "./support/fs-faults.mjs";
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
/** The command line works in a Studio only, so every root has its studio.yaml. */
async function studioDirectory(t) {
  const root = temporaryDirectory(t);
  await initStudio({ path: root, name: "Test" });
  return root;
}
async function approvedDirectory(t) {
  const root = await approvedStudio(t);
  await initStudio({ path: root, name: "Test" });
  return root;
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
  const root = await studioDirectory(t);
  const empty = stateOf(root);
  const draft = draftDirectory(t);
  const preview = (directory, ...rest) => studio("resource", "publish", directory, "--preview", "--studio", root, ...rest);
  const first = await preview(draft);
  assert.deepEqual([first.status, stateOf(root)], [0, empty]);
  assert.match(first.stdout, /Publishing would add this version\.\nPreview only: nothing was written\.\n$/);

  await approveSource({ studioRoot: root, ...SOURCE, allow: ["publish"] });
  await publishDraft({ draft, studioRoot: root, sourceId: SOURCE.sourceId, store: memoryStore() });
  const before = stateOf(root);
  const same = await preview(draft, "--json");
  assert.deepEqual([same.status, JSON.parse(same.stdout).outcome.status], [0, "identical"]);
  writeFileSync(join(draft, "SKILL.md"), "changed");
  const other = await preview(draft, "--json");
  assert.deepEqual([other.status, JSON.parse(other.stdout).ok, JSON.parse(other.stdout).outcome.reason], [1, false, "content"]);
  assert.match((await preview(draft)).stdout, /Conflict: this version is already published with other content/);
  assert.deepEqual(stateOf(root), before);
});

test("ST-200: create writes a draft's resource.yaml, reports on the draft, and names every option that is missing", async (t) => {
  withoutFlushes(t);
  const place = temporaryDirectory(t);
  const make = (name, files) => { writeFiles(join(place, name), files); return join(place, name); };
  const create = (directory, ...rest) => studio("resource", "create", directory, "--library", LIBRARY, ...rest);
  const reminder = /\nLook at the version, license, permissions and dependencies in resource\.yaml yourself\.\n$/;

  const good = make("combat", { "SKILL.md": "---\nname: Combat\ndescription: Fights.\n---\n" });
  const made = await create(good);
  assert.equal(made.status, 0);
  assert.match(made.stdout, /^Made resource\.yaml\.\nThe draft is valid\.\n {2}skill combat 1\.0\.0\n/);
  assert.match(made.stdout, reminder);
  const before = stateOf(good);
  const again = await create(good);
  assert.deepEqual([again.status, again.stdout, again.stderr], [1, "", "DIRTY_CONFLICT: There is a resource.yaml here already. Nothing was changed.\n  file.exists\n"]);
  const { ok, error } = JSON.parse((await create(good, "--json")).stdout);
  assert.deepEqual([ok, error.code, stateOf(good)], [false, "DIRTY_CONFLICT", before]);

  const poor = make("战斗", { "SKILL.md": "---\nname: 战斗\nupdated: 2026-01-01\n---\n", "bundle.yaml": "x" });
  const asked = await create(poor);
  assert.deepEqual([asked.status, asked.stderr, asked.stdout.split("\n").map((line) => /^ {2}(?:--[a-z]+|SKILL.*)/.exec(line)?.[0] ?? line)], [1, "", [
    "Nothing was written. The directory does not say everything. Add:", "  --kind", "  --slug", "  --description", "Fields of SKILL.md were not used, because of:", "  SKILL.md:3:10 /updated  yaml.ambiguousScalar", "",
  ]]);
  const problem = { path: "SKILL.md", pointer: "/updated", rule: "yaml.ambiguousScalar", line: 3, column: 10 };
  assert.deepEqual(JSON.parse((await create(poor, "--json", "--kind", "asset", "--slug", "x")).stdout), { ok: false, created: false, missing: ["entry", "description"], problems: [problem] });
  assert.deepEqual(readdirSync(poor).sort(), ["SKILL.md", "bundle.yaml"]);

  // The file is made even if the draft is not valid yet, and the output says both.
  const options = ["--kind", "asset", "--slug", "x", "--description", "a\u202eb", "--entry", "none.png"];
  const invalid = await create(poor, ...options);
  assert.equal(invalid.status, 1);
  assert.match(invalid.stdout, /^Made resource\.yaml\.\nFields of SKILL\.md were not used, because of:\n.*\nThe draft is not valid\.\nProblems:\n {2}resource\.yaml \/entrypoints\/asset {2}entrypoint\.notInTree\n/);
  assert.match(invalid.stdout, reminder);
  const json = await create(make("sprites", { "a.png": "x" }), ...options, "--name", "精灵", "--json");
  const { created, manifest, problems, report, ...rest } = JSON.parse(json.stdout);
  assert.deepEqual([json.status, rest, created, problems, report.ok, manifest.metadata], [1, { ok: false }, true, [], false, { name: "精灵", description: "a\u202eb", tags: [] }]);
  assert.ok(!json.stdout.includes("\u202e"));

  // Whatever stops the report, the file is there.
  const stopped = [make("one", { "SKILL.md": "---\ndescription: x\n---\n" }), make("two", { "SKILL.md": "---\ndescription: x\n---\n" })];
  const restore = faults(t, { opendir: async () => { throw systemError("EIO"); } });
  const text = await create(stopped[0]);
  const other = JSON.parse((await create(stopped[1], "--json")).stdout);
  restore();
  assert.deepEqual([text.status, text.stdout.split("\n").slice(0, 2)], [3, ["Made resource.yaml.", "SOURCE_UNAVAILABLE: The source or its content is not available."]]);
  assert.deepEqual([other.ok, other.created, other.manifest.metadata.name, other.error.code], [false, true, "two", "SOURCE_UNAVAILABLE"]);
  for (const directory of stopped) assert.equal((await studio("resource", "validate", directory)).status, 0);

  assert.deepEqual([(await create(join(place, "none"))).status, (await create(make("three", { "a.md": "x" }), "--kind", "knowledge", "--entry", "../a.md", "--description", "x")).status], [3, 3]);
  assert.deepEqual(readdirSync(join(place, "three")), ["a.md"]);
});

test("ST-200: from a directory to a found resource, with no ID that was not printed", async (t) => {
  withoutFlushes(t);
  const root = join(temporaryDirectory(t), "studio");
  const draft = join(temporaryDirectory(t), "combat-design");
  writeFiles(draft, { "SKILL.md": "---\nname: 战斗设计\ndescription: 设计回合制战斗。\nlicense: MIT\n---\n# 战斗\n" });
  const printed = async (...args) => { const { status, stdout, stderr } = await studio(...args); assert.deepEqual([status, stderr], [0, ""], args.slice(0, 2).join(" ")); return stdout; };
  await printed("init", "--name", "Test", "--path", root);
  const at = ["--studio", root];
  const [source, library] = /^(src_\S+) {2}(lib_\S+) {2}publish\n$/.exec(await printed("source", "approve", "new", "--allow", "publish", ...at)).slice(1);
  const [, resource] = new RegExp(`\\n {2}resource ${library}/(res_\\S+)\\n`).exec(await printed("resource", "create", draft, "--library", library));
  await printed("resource", "publish", draft, "--source", source, ...at);
  assert.equal(await printed("registry", "search", "回合", ...at), `combat-design 1.0.0  skill  战斗设计\n  设计回合制战斗。\n  ${library}/${resource}\n`);
  assert.match(await printed("registry", "show", `${library}/${resource}@1.0.0`, ...at), /\nLicense: MIT\n/);

  const { project: { projectId } } = await createProject({ studioRoot: root, root: temporaryDirectory(t), name: "x" });
  const second = JSON.parse(await printed("source", "approve", "new", "--allow", "publish", "--project", projectId, "--json", ...at)).source;
  assert.deepEqual([second.libraryId === library, second.projectId], [false, projectId], "each time another library");
  assert.equal((await studio("source", "approve", library, "--allow", "publish,lifecycle", "--source", source, ...at)).status, 0, "a library that is there keeps its ID");
});

const published = ({ stdout }) => /Published as (rel_[0-9a-f-]+)\.\n$/.exec(stdout)?.[1];

test("ST-103: from an approval to a revoked release, on the command line alone", async (t) => {
  const root = await studioDirectory(t);
  const empty = stateOf(root);
  const draft = draftDirectory(t);
  const at = ["--studio", root];
  assert.equal((await studio("source", "list", ...at)).stdout, "No source is approved.\n");
  assert.deepEqual(stateOf(root), empty, "looking writes nothing");

  const approved = await studio("source", "approve", LIBRARY, "--allow", "publish", ...at, "--json");
  const { sourceId, allow, libraryId, status } = JSON.parse(approved.stdout).source;
  assert.deepEqual([approved.status, allow, libraryId, status], [0, ["publish"], LIBRARY, "approved"]);
  const as = [...at, "--source", sourceId];
  const preview = JSON.parse((await studio("resource", "publish", draft, "--preview", ...as, "--json")).stdout);
  assert.deepEqual([preview.outcome, preview.report.warnings.map((warning) => warning.rule)], [{ status: "new" }, ["catalog.missing"]], "the source was checked");

  const done = await studio("resource", "publish", draft, ...as);
  assert.equal(done.status, 0);
  const [{ record }] = (await readReleaseLog(root, KEY)).entries;
  assert.deepEqual([published(done), record.sourceId], [record.releaseId, sourceId]);
  const again = JSON.parse((await studio("resource", "publish", draft, ...as, "--json")).stdout);
  assert.deepEqual([again.ok, again.status, again.lifecycle, again.record], [true, "identical", "published", record]);

  const release = `${KEY.libraryId}/${KEY.resourceId}@1.0.0`;
  const denied = await studio("resource", "lifecycle", release, "yanked", ...as);
  assert.deepEqual([denied.status, denied.stdout, denied.stderr], [3, "", "PERMISSION_DENIED: This source may not change the lifecycle of a release.\n"]);
  assert.equal((await studio("source", "approve", LIBRARY, "--allow", "publish,lifecycle", ...as)).stdout, `${sourceId}  ${LIBRARY}  lifecycle,publish\n`);
  assert.equal((await studio("resource", "lifecycle", release, "yanked", ...as, "--reason", "a\u202eb")).stdout, `${release} was published and is now yanked.\n`);
  assert.equal((await studio("resource", "lifecycle", release, "yanked", ...as)).stdout, `${release} is yanked already. Nothing changed.\n`);

  const before = stateOf(root);
  const refused = await studio("resource", "lifecycle", release, "revoked", ...as);
  assert.deepEqual([refused.status, stateOf(root)], [2, before], "not without saying that it is final");
  assert.match(refused.stderr, /final and needs --irreversible/);
  const revoked = await studio("resource", "lifecycle", release, "revoked", ...as, "--irreversible", "--reason", "x\u202ey", "--json");
  assert.ok(!revoked.stdout.includes("\u202e"));
  assert.deepEqual([revoked.status, JSON.parse(revoked.stdout).previous, JSON.parse(revoked.stdout).event.reason], [0, "yanked", "x\u202ey"]);
  assert.deepEqual((await readResource(root, KEY)).releases[0].lifecycle, "revoked");
  const back = await studio("resource", "lifecycle", release, "published", ...as);
  assert.deepEqual([back.status, back.stderr], [1, "IDENTITY_CONFLICT: This release is revoked, which is final.\n"]);
  assert.match((await studio("resource", "publish", draft, ...as)).stdout, /Nothing changed\. It is revoked\.\n$/);
  assert.match((await studio("resource", "publish", draft, "--preview", ...as)).stdout, /would change nothing\. It is revoked\.\n/);

  assert.equal((await studio("source", "withdraw", sourceId, ...at)).stdout, `${sourceId}  ${LIBRARY}  withdrawn\n`);
  assert.equal((await studio("source", "withdraw", sourceId, ...at)).stdout, `${sourceId}  ${LIBRARY}  withdrawn\nNothing changed.\n`);
  assert.equal((await studio("source", "list", ...at)).stdout, `${sourceId}  ${LIBRARY}  withdrawn\n`);
  for (const more of [[], ["--preview"]]) assert.equal((await studio("resource", "publish", draft, ...as, ...more)).status, 3);
});

test("ST-103: publishing for real reports a draft's problems and conflicts with 1, and changes nothing", async (t) => {
  const root = await approvedDirectory(t);
  const as = ["--studio", root, "--source", SOURCE.sourceId];
  const bad = await studio("resource", "publish", draftDirectory(t, { files: { ...KINDS.skill.files, ".env": "x" } }), ...as);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^The draft is not valid\.\nProblems:\n {2}\.env {2}secret\.fileName\n/);
  assert.equal((await studio("resource", "publish", draftDirectory(t, { manifest: { schemaVersion: 2 } }), ...as)).status, 1);
  await studio("resource", "publish", draftDirectory(t), ...as);
  const before = stateOf(root);
  const conflict = await studio("resource", "publish", draftDirectory(t, { files: { "SKILL.md": "other" } }), ...as, "--json");
  assert.deepEqual([conflict.status, JSON.parse(conflict.stdout).error.code], [1, "IDENTITY_CONFLICT"]);
  const missing = await studio("resource", "lifecycle", `${KEY.libraryId}/${KEY.resourceId}@9.0.0`, "yanked", ...as);
  assert.deepEqual([missing.status, missing.stderr], [3, "NOT_FOUND_OR_DENIED: This version is not published.\n"]);
  const long = await studio("resource", "lifecycle", `${KEY.libraryId}/${KEY.resourceId}@1.0.0`, "yanked", ...as, "--reason", "x".repeat(501));
  assert.deepEqual([long.status, long.stderr.split("\n")[1]], [3, "  /reason reason.tooLong"]);
  assert.deepEqual(stateOf(root), before);
});

test("ST-103: the command line shows damage and another process's work", async (t) => {
  const root = await approvedDirectory(t);
  const draft = draftDirectory(t);
  const as = ["--studio", root, "--source", SOURCE.sourceId];
  const release = `${KEY.libraryId}/${KEY.resourceId}@1.0.0`;
  assert.equal(studioProcess("resource", "publish", draft, ...as).status, 0);
  assert.equal(studioProcess("resource", "lifecycle", release, "revoked", ...as, "--irreversible").status, 0);
  const { status, event } = await changeLifecycle({ studioRoot: root, sourceId: SOURCE.sourceId, release: { ...KEY, version: "1.0.0" }, state: "revoked" });
  assert.deepEqual([status, event.state], ["unchanged", "revoked"]);
  writeFileSync(join(root, ".studio/local/sources/00000001.json"), "{}");
  for (const args of [["source", "list", "--studio", root], ["resource", "publish", draft, ...as], ["resource", "publish", draft, "--preview", ...as], ["resource", "lifecycle", release, "yanked", ...as]]) {
    const found = await studio(...args);
    assert.deepEqual([found.status, found.stderr], [3, "INTEGRITY_FAILED: A record of the approved sources is damaged.\n"]);
  }
});

test("ST-101: a wrong command line exits 2, and a question without an answer 3", async (t) => {
  const draft = draftDirectory(t);
  const root = temporaryDirectory(t);
  const id = SOURCE.sourceId;
  const as = ["--studio", root, "--source", id];
  const release = `${KEY.libraryId}/${KEY.resourceId}@1.0.0`;
  const [a, b] = [createId("project"), createId("project")];
  const [name, resolve] = [`${KEY.libraryId}/${KEY.resourceId}`, ["resolve", a, "--preview", "--studio", root]];
  const digest = `sha256:${"0".repeat(64)}`;
  const apply = ["apply", a, "--digest", digest, "--studio", root];
  for (const args of [[], ["resource", "create", draft], ["resource", "create", "--library", LIBRARY], ["resource", "create", draft, "--library", "lib_1"], ["resource", "create", draft, "--library", LIBRARY, "--kind", "game"], ["resource", "create", draft, "--library", LIBRARY, "--description", ""],
    ["resource", "create", draft, "--library", LIBRARY, "--studio", root], ["resource", "validate", draft, "--kind", "skill"], ["source", "approve", "new", "--studio", root], ["source", "approve", "new", "--allow", "publish", ...as], ["source", "withdraw", "new", "--studio", root],
    ["resource", "remove", draft], ["resource", "validate", draft, "--yes"], ["resource", "publish", draft, "--preview"], ["resource", "validate", draft, "--preview"],
    ["resource", "publish", draft], ["resource", "publish", draft, "--studio", root], ["resource", "publish", draft, "--source", id], ["resource", "publish", draft, "--studio", root, "--source", "src_1"], ["resource", "publish", draft, "--studio", root, "--source", ""],
    ["resource", "publish", draft, "--studio", root, "--source", id, "--irreversible"],
    ["resource", "lifecycle", release, "yanked", "--studio", root], ["resource", "lifecycle", release, "gone", ...as], ["resource", "lifecycle", release, "yanked", ...as, "--irreversible"], ["resource", "lifecycle", release, "revoked", ...as],
    ["resource", "lifecycle", `${KEY.libraryId}/${KEY.resourceId}`, "revoked", ...as, "--irreversible"], ["resource", "lifecycle", "x@1.0.0", "yanked", ...as],
    ["source", "approve", LIBRARY, "--studio", root], ["source", "approve", LIBRARY, "--allow", "all", "--studio", root], ["source", "approve", LIBRARY, "--allow", "publish,publish", "--studio", root], ["source", "approve", id, "--allow", "publish", "--studio", root],
    ["init", "--path", root], ["init", "--name", "", "--path", root], ["init", "x", "--name", "x", "--path", root], ["init", "--name", "x", "--path", root, "--studio", root],
    ["registry", "rebuild"], ["registry", "rebuild", "x", "--studio", root], ["registry", "search", "x"], ["registry", "search", "x", "y", "--studio", root], ["registry", "search", "", "--studio", root],
    ["registry", "search", "--studio", root, "--kind", "game"], ["registry", "search", "--studio", root, "--library", "lib_1"], ["registry", "search", "--studio", root, "--verify"],
    ["project", "create", "--root", draft, "--studio", root], ["project", "create", "--name", "x", "--studio", root], ["project", "register", "--studio", root], ["project", "list", "x", "--studio", root],
    ["project", "grant", a, "--studio", root], ["project", "grant", "--reads", a, "--studio", root], ["project", "grant", a, "--reads", "b", "--studio", root], ["project", "grant", "a", "--reads", b, "--studio", root],
    ["project", "grant", a, "--reads", b, "--expires", "2999-01-01", "--studio", root], ["project", "revoke", a, "--studio", root],
    ["project", "bind", a, name], ["project", "bind", a, "--studio", root], ["project", "bind", a, release, "--studio", root], ["project", "bind", LIBRARY, name, "--studio", root], ["project", "bind", a, name, "--pin", "--no-pin", "--studio", root],
    ["project", "bind", a, name, "--range", "", "--studio", root], ["project", "bind", a, name, "--feature", "x", "--feature", "", "--studio", root], ["project", "bind", a, name, "--preview", "--studio", root], ["project", "unbind", a, "--studio", root],
    ["project", "unbind", a, name, "--range", "1.x", "--studio", root], ["resolve", a, "--studio", root], ["resolve", "--preview", "--studio", root], ["resolve", "x", "--preview", "--studio", root], ["resolve", a, "--preview"], [...resolve, "--apply"],
    [...resolve, "--mode", "remove"], [...resolve, "--mode", "updateAll"], [...resolve, "--mode", "update"], [...resolve, "--target", name], [...resolve, "--mode", "frozen", "--target", name], [...resolve, "--mode", "update", "--target", release],
    [...resolve, "--mode", "update", "--target", name, "--target", "x"],
    ["project", "recover", "--studio", root], ["project", "recover", "x", "--studio", root], ["project", "recover", a], ["project", "recover", a, name, "--studio", root], ["apply", a, "--studio", root], ["apply", a, "--digest", "x", "--studio", root], ["apply", a, "--digest", digest],
    ["apply", "x", "--digest", digest, "--studio", root], [...apply, "--preview"], [...apply, "--mode", "update"], [...apply, "--mode", "remove"], [...apply, "--mode", "frozen", "--target", name], [...resolve, "--digest", digest],
    [...resolve, "--keep"], [...resolve, "--keep", ""], [...resolve, "--replace", "-x"], [...resolve, "--merge", "x"], [...apply, "--beside", ""], ["project", "recover", a, "--keep", "x", "--studio", root],
    ["project", "register", "--root", draft, "--apply", "--studio", root], ["project", "create", "--root", draft, "--name", "x", "--adopt", "--studio", root], ["project", "export", a, "--studio", root], ["project", "export", "--to", draft, "--studio", root], ["project", "export", a, "--to", draft],
    ["project", "export", "x", "--to", draft, "--studio", root], ["project", "export", a, "--to", draft, "--include", "x", "--studio", root], ["project", "export", a, "--to", draft, "--apply", "--studio", root], ["project", "import", "--studio", root], ["project", "import", draft],
    [...resolve, "--at", ""], [...resolve, "--at"], ["project", "list", "--at", draft, "--studio", root], ["project", "register", "--root", draft, "--at", draft, "--studio", root], ["project", "import", draft, "--at", draft, "--studio", root],
    ["project", "import", draft, "--include", name, "--studio", root], ["project", "import", draft, draft, "--studio", root],
    ["registry", "show", "--studio", root], ["registry", "show", release], ["registry", "show", release, "--project", "a", "--studio", root], ["registry", "show", `sha256:${"0".repeat(64)}`, "--studio", root], ["registry", "show", release.split("@")[0], "--studio", root],
    ["registry", "search", "--project", LIBRARY, "--studio", root], ["source", "approve", LIBRARY, "--allow", "publish", "--project", "a", "--studio", root], ["source", "list", "--project", a, "--studio", root],
    ["source", "list"], ["source", "list", "x", "--studio", root], ["source", "withdraw", "--studio", root], ["source", "withdraw", LIBRARY, "--studio", root], ["constructor", "name"]]) {
    const { status, stderr } = await studio(...args);
    assert.equal(status, 2, args.map((arg) => basename(arg)).join(" "));
    assert.match(stderr, /^Usage:/);
  }
  assert.deepEqual(readdirSync(root), []);
  assert.equal((await studio("resource", "validate", join(draft, "none"))).status, 3);
  assert.equal((await studio("resource", "publish", draft, "--preview", "--studio", join(draft, "none"))).status, 3);
});

test("ST-104: init makes a Studio, and no other command takes a directory that is none", async (t) => {
  const root = join(temporaryDirectory(t), "studio");
  const made = await studio("init", "--name", "工作室\u202e", "--path", root);
  const { studioId, name } = await readStudio(root);
  assert.deepEqual([made.status, made.stdout, name], [0, `${studioId}  工作室\\u202e\n`, "工作室\u202e"]);
  const before = stateOf(root);
  const again = await studio("init", "--name", "x", "--path", root);
  assert.deepEqual([again.status, again.stderr, stateOf(root)], [1, "DIRTY_CONFLICT: There is a studio.yaml here already. Nothing was changed.\n  file.exists\n", before]);
  assert.equal((await studio("source", "list", "--studio", root)).status, 0);

  const other = temporaryDirectory(t);
  const draft = draftDirectory(t);
  const at = ["--studio", other];
  const commands = [["resource", "publish", draft, "--preview", ...at], ["resource", "publish", draft, ...at, "--source", SOURCE.sourceId], ["resource", "lifecycle", `${LIBRARY}/${KEY.resourceId}@1.0.0`, "yanked", ...at, "--source", SOURCE.sourceId],
    ["source", "approve", LIBRARY, "--allow", "publish", ...at], ["source", "list", ...at], ["source", "withdraw", SOURCE.sourceId, ...at], ["registry", "rebuild", ...at], ["registry", "search", ...at],
    ["registry", "show", `${LIBRARY}/${KEY.resourceId}@1.0.0`, ...at], ["project", "create", "--root", draft, "--name", "x", ...at], ["project", "register", "--root", draft, ...at], ["project", "list", ...at],
    ["project", "grant", createId("project"), "--reads", createId("project"), ...at], ["project", "revoke", createId("grant"), ...at],
    ["project", "bind", createId("project"), `${LIBRARY}/${KEY.resourceId}`, ...at], ["project", "unbind", createId("project"), `${LIBRARY}/${KEY.resourceId}`, ...at], ["resolve", createId("project"), "--preview", ...at],
    ["project", "export", createId("project"), "--to", join(other, "x"), ...at], ["project", "import", draft, ...at], ["project", "register", "--root", draft, "--adopt", "--apply", ...at],
    ["project", "recover", createId("project"), ...at], ["apply", createId("project"), "--digest", `sha256:${"0".repeat(64)}`, ...at]];
  for (const args of commands) {
    const refused = await studio(...args);
    assert.deepEqual([refused.status, refused.stderr], [3, "NOT_FOUND_OR_DENIED: This is not a Studio: there is no readable studio.yaml.\n"], args.slice(0, 2).join(" "));
  }
  assert.deepEqual(readdirSync(other), []);
  writeFileSync(join(other, "studio.yaml"), readFileSync(join(root, "studio.yaml"), "utf8").replace("schemaVersion: 1", "schemaVersion: 2"));
  for (const args of commands) assert.match((await studio(...args)).stderr, /^UNSUPPORTED_VERSION: /);
  assert.deepEqual(readdirSync(other), ["studio.yaml"]);
});

test("ST-104: search and rebuild print what is there, and exit 3 when something is missing", async (t) => {
  withoutFlushes(t);
  const root = await approvedDirectory(t);
  const at = ["--studio", root];
  const publish = (manifest) => studio("resource", "publish", draftDirectory(t, { manifest, files: { "SKILL.md": manifest.version ?? "x" } }), ...at, "--source", SOURCE.sourceId, "--json").then(({ stdout }) => JSON.parse(stdout).report.draft);
  const metadata = { name: "战斗\u202e系统\n二", description: `状态机\n${"很".repeat(300)}`, tags: [] };
  assert.deepEqual(await studio("registry", "search", ...at), { status: 0, stdout: "No resource was found.\n", stderr: "" });
  await publish({ metadata });
  await publish({ metadata, version: "1.1.0" });
  const { tree, revisionDigest } = await publish({ metadata, version: "1.2.0" });
  const other = newKey();
  await publish({ identity: { ...other, slug: "other" } });
  await studio("resource", "lifecycle", `${LIBRARY}/${KEY.resourceId}@1.1.0`, "deprecated", ...at, "--source", SOURCE.sourceId);
  await studio("resource", "lifecycle", `${LIBRARY}/${KEY.resourceId}@1.2.0`, "yanked", ...at, "--source", SOURCE.sourceId);

  const one = (rest) => `sample ${rest}  skill  战斗\\u202e系统\\n二\n  状态机 ${"很".repeat(156)}…\n  ${LIBRARY}/${KEY.resourceId}  and `;
  assert.deepEqual(await studio("registry", "search", "状态", ...at), { status: 0, stdout: `${one("1.1.0 (deprecated)")}1 other version\n`, stderr: "" });
  assert.equal((await studio("registry", "search", "状态", "--all", ...at)).stdout, `${one("1.2.0 (yanked)")}2 other versions\n`);
  assert.equal((await studio("registry", "search", ...at)).stdout.split("\n")[0], `other 1.0.0  skill  Sample`);
  assert.equal((await studio("registry", "search", "--kind", "asset", ...at)).stdout, "No resource was found.\n");
  assert.equal((await studio("registry", "search", "--library", newKey().resourceId.replace("res", "lib"), ...at)).stdout, "No resource was found.\n");
  const json = await studio("registry", "search", "other", "--json", "--library", LIBRARY, ...at);
  assert.deepEqual([json.status, JSON.parse(json.stdout)], [0, { ok: true, resources: [{ ...other, version: "1.0.0", lifecycle: "published", kind: "skill", slug: "other", name: "Sample", description: "", otherVersions: 0 }], problems: [] }]);

  assert.equal((await studio("registry", "rebuild", ...at)).stdout, "The index holds 4 releases of 2 resources.\n");
  assert.equal((await studio("registry", "rebuild", "--verify", ...at)).stdout, "The index holds 4 releases of 2 resources.\nAll content of these releases is there and sound.\n");
  const [{ blobDigest }] = tree.entries;
  rmSync(objectPath(root, { kind: "blob", digest: blobDigest }));
  assert.equal((await studio("registry", "rebuild", ...at)).status, 0);
  const place = `  ${LIBRARY}/${KEY.resourceId}@1.2.0  `;
  const damaged = await studio("registry", "rebuild", "--verify", ...at);
  assert.deepEqual([damaged.status, damaged.stdout], [3, `The index holds 4 releases of 2 resources.\nMissing or damaged:\n${place}blob ${blobDigest}  SOURCE_UNAVAILABLE: The source or its content is not available.\n`]);

  writeFileSync(join(root, ".studio/db/registry-index.sqlite"), "garbage ".repeat(1000));
  rmSync(objectPath(root, { kind: "manifest", digest: revisionDigest }));
  const rebuilt = studioProcess("registry", "rebuild", ...at);
  assert.deepEqual([rebuilt.status, rebuilt.stderr], [3, ""]);
  assert.match(rebuilt.stdout, /^The index holds 3 releases of 2 resources\.\nThe old index was damaged\. It is now \.studio\/db\/registry-index\.sqlite\.damaged-[0-9a-f-]+\.\nMissing or damaged:\n/);
  const missing = `${place}SOURCE_UNAVAILABLE: The source or its content is not available.\n`;
  const partial = await studio("registry", "search", "none", ...at);
  assert.deepEqual([partial.status, partial.stdout], [3, `No resource was found.\nNot everything could be read, so there may be more:\n${missing}`]);
  const found = JSON.parse((await studio("registry", "search", "--all", ...at, "--json")).stdout);
  assert.deepEqual([found.ok, found.resources.length, found.problems.length], [false, 2, 1]);
});
