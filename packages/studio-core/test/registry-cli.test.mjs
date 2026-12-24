// ST-101: the command line. Exit codes and output are what scripts rely on.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { main } from "../scripts/studio-cli.mjs";
import { approveSource, changeLifecycle, publishDraft, readReleaseLog, readResource } from "../src/registry/index.ts";
import { temporaryDirectory } from "./support/databases.mjs";
import { KEY, KINDS, LIBRARY, SOURCE, approvedStudio, draftDirectory, stateOf } from "./support/drafts.mjs";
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

const published = ({ stdout }) => /Published as (rel_[0-9a-f-]+)\.\n$/.exec(stdout)?.[1];

test("ST-103: from an approval to a revoked release, on the command line alone", async (t) => {
  const root = temporaryDirectory(t);
  const draft = draftDirectory(t);
  const at = ["--studio", root];
  assert.equal((await studio("source", "list", ...at)).stdout, "No source is approved.\n");
  assert.deepEqual(readdirSync(root), [], "looking writes nothing");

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
  const root = await approvedStudio(t);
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
  const root = await approvedStudio(t);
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
  for (const args of [[], ["resource", "remove", draft], ["resource", "validate", draft, "--yes"], ["resource", "publish", draft, "--preview"], ["resource", "validate", draft, "--preview"],
    ["resource", "publish", draft], ["resource", "publish", draft, "--studio", root], ["resource", "publish", draft, "--source", id], ["resource", "publish", draft, "--studio", root, "--source", "src_1"], ["resource", "publish", draft, "--studio", root, "--source", ""],
    ["resource", "publish", draft, "--studio", root, "--source", id, "--irreversible"],
    ["resource", "lifecycle", release, "yanked", "--studio", root], ["resource", "lifecycle", release, "gone", ...as], ["resource", "lifecycle", release, "yanked", ...as, "--irreversible"], ["resource", "lifecycle", release, "revoked", ...as],
    ["resource", "lifecycle", `${KEY.libraryId}/${KEY.resourceId}`, "revoked", ...as, "--irreversible"], ["resource", "lifecycle", "x@1.0.0", "yanked", ...as],
    ["source", "approve", LIBRARY, "--studio", root], ["source", "approve", LIBRARY, "--allow", "all", "--studio", root], ["source", "approve", LIBRARY, "--allow", "publish,publish", "--studio", root], ["source", "approve", id, "--allow", "publish", "--studio", root],
    ["source", "list"], ["source", "list", "x", "--studio", root], ["source", "withdraw", "--studio", root], ["source", "withdraw", LIBRARY, "--studio", root], ["constructor", "name"]]) {
    const { status, stderr } = await studio(...args);
    assert.equal(status, 2, args.map((arg) => basename(arg)).join(" "));
    assert.match(stderr, /^Usage:/);
  }
  assert.deepEqual(readdirSync(root), []);
  assert.equal((await studio("resource", "validate", join(draft, "none"))).status, 3);
  assert.equal((await studio("resource", "publish", draft, "--preview", "--studio", join(draft, "none"))).status, 3);
});
