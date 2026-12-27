// ST-505 over the route, with the real process beside the server: from an empty Studio to a release that a second project
// sees, a new version, something of an accepted result, and what nobody gets.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { createProject, initStudio, readSources } from "../../../packages/studio-core/src/registry/index.ts";
import { attemptSetting, put as writeAll } from "../../../packages/studio-core/test/support/attempts.mjs";
import { allowFolders, base, get, jiti, post, put, send } from "./__fixtures__/studio-routes.mjs";

const { endStudioTasks } = await jiti.import(join(process.cwd(), "lib/studio-tasks.ts"));
const SKILL = "---\nname: painter\ndescription: Paints ships.\n---\n\nFirst the hull.\n";
const newResource = () => `res_${randomUUID()}`;
const ruleOf = ({ error }) => error.details.issues?.[0].rule ?? error.details.reason ?? error.code;
const orderOf = (paths, look, more = {}) => ({ paths, also: [], resource: look.target.resource ?? newResource(), library: look.target.library, isNew: look.last === null, words: look.words, entries: look.entries, basis: look.basis, ...more });

async function setting(t) {
  t.after(() => endStudioTasks());
  const place = mkdtempSync(join(base, "place-"));
  const [studioRoot, root, other] = ["studio", "game", "other"].map((name) => join(place, name));
  await initStudio({ path: studioRoot, name: "Test" });
  for (const folder of [root, other]) {
    mkdirSync(folder);
    await createProject({ studioRoot, root: folder, name: "game" });
  }
  writeAll(root, { "skills/p/SKILL.md": SKILL, "skills/p/a.md": "one\n" });
  await put({ studioRoot, enabled: true });
  allowFolders(root, other);
  return { place, studioRoot, root, other, ask: (action, more, status, cwd = root) => post("library", { cwd, action, ...more }, status) };
}

test("ACTUAL ST-505: a folder of one project is there for the other, and a request that is sent again does nothing more", async (t) => {
  const { studioRoot, root, other, ask } = await setting(t);
  assert.deepEqual((await ask("folder", { folder: "skills" })).entries.map(({ name, kind }) => [name, kind]), [["p", "folder"]]);
  const paths = ["skills/p"];
  const look = await ask("look", { paths, also: [] });
  assert.deepEqual([look.words.name, look.entries.length, look.last, look.target], ["painter", 2, null, { library: null, resource: null }]);
  assert.deepEqual([await ask("file", { path: "skills/p/a.md" }), (await readSources(studioRoot)).length], [{ text: "one\n", patch: null, missing: null }, 0]);
  const order = orderOf(paths, look);
  const done = await ask("publish", order);
  assert.equal(done.status, "published");
  assert.deepEqual(await ask("publish", order), { ...done, status: "unchanged" });
  assert.deepEqual((await get("resources", { cwd: other })).resources.map(({ name, version }) => [name, version]), [["painter", "1.0.0"]]);
  assert.ok(!existsSync(join(studioRoot, ".studio/db/execution.sqlite")), "no database of tasks is made for it");

  // What was looked at is not what stands there any more.
  const next = await ask("look", { paths, also: [] });
  assert.deepEqual([next.last.resource, next.last.isFound, next.words.version], [done.resource, true, "1.0.1"]);
  writeFileSync(join(root, "skills/p/a.md"), "two\n");
  const words = { ...next.words, description: "Better" };
  assert.equal((await ask("publish", orderOf(paths, next, { words }), 409)).error.code, "PLAN_STALE");
  const now = await ask("look", { paths, also: [] });
  assert.deepEqual(now.changes, { "a.md": "changed" });
  const file = await ask("file", { path: "skills/p/a.md", last: { resource: done.resource, version: "1.0.0", path: "a.md" } });
  assert.match(file.patch, /^@@ [^]*-one\n\+two\n$/);
  assert.equal((await ask("publish", orderOf(paths, now, { words }))).version, "1.0.1");
  assert.equal(ruleOf(await ask("publish", orderOf(paths, now, { words: { ...words, name: "Other" } }), 409)), "releaseDigest");
  assert.equal(readFileSync(join(root, "skills/p/SKILL.md"), "utf8"), SKILL);
});

test("ST-505, P03: what is not a page, not allowed or not in the project gets nothing, and no answer names a place", async (t) => {
  const { place, studioRoot, root, ask } = await setting(t);
  writeFileSync(join(place, "secret.txt"), "outside\n");
  writeFileSync(join(root, "note.md"), `kept in ${root}\n`);
  const query = { cwd: root, action: "look", paths: ["note.md"], also: [] };
  for (const headers of [{ origin: "http://evil.example" }, { "sec-fetch-site": "cross-site" }]) assert.equal((await send("library", { method: "POST", body: query, headers })).status, 403);
  // `send` looks for a place of this machine in each of these.
  const look = await ask("look", { paths: ["note.md"], also: [] });
  assert.deepEqual(look.remarks, [{ path: "note.md", rule: "private.path", line: 1 }]);
  for (const path of ["../secret.txt", "/etc/hosts"]) for (const [action, more] of [["look", { paths: [path], also: [] }], ["file", { path }], ["folder", { folder: path }], ["look", { paths: ["note.md"], also: [path] }]]) await ask(action, more, 422);
  await ask("look", { paths: ["note.md"], also: [] }, 403, place);
  await ask("look", { paths: [], also: [] }, 400);
  await ask("publish", { ...orderOf(["note.md"], look), extra: 1 }, 400);
  await ask("publish", orderOf(["note.md"], look), 400, undefined);
  for (const attempt of [createId("attempt"), "x"]) for (const [action, more] of [["folder", { folder: "" }], ["look", { paths: ["a"], also: [] }], ["file", { path: "a" }]]) assert.ok([404, 422].includes((await send("library", { method: "POST", body: { cwd: root, action, attempt, ...more } })).status));
  assert.deepEqual(await readSources(studioRoot), []);
});

test("ACTUAL ST-505, T05: of an accepted result the files are kept as they were accepted", async (t) => {
  t.after(() => endStudioTasks());
  const s = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n" } });
  const id = await s.ready({ criteria: [{ criterionId: "c", kind: "manual", description: "d" }], allowedChanges: ["./"] });
  const { attemptId } = await s.worked(id, { "skills/p/SKILL.md": SKILL });
  const { result } = await s.collect(attemptId);
  await put({ studioRoot: s.studioRoot, enabled: true });
  allowFolders(s.root);
  const ask = (action, more, status) => post("library", { cwd: s.root, action, attempt: attemptId, ...more }, status);
  assert.equal(ruleOf(await ask("folder", { folder: "" }, 409)), "result.notAccepted");
  await s.judge(attemptId, result.digest, "c");
  await s.accept(attemptId, result.digest);
  assert.deepEqual((await ask("folder", { folder: "" })).changed, ["skills/p/SKILL.md"]);
  const look = await ask("look", { paths: ["skills/p"], also: [] });
  assert.deepEqual([look.commit, look.uncommitted], [result.commit, []]);
  const { resource, version } = await ask("publish", orderOf(["skills/p"], look));
  const [library, name] = resource.split("/");
  const { manifest } = await get("release", { cwd: s.root }, 200, { library, resource: name, version });
  assert.equal(manifest.provenance.sourceCommit, result.commit);
  assert.ok(!existsSync(join(s.root, "skills")), "the person has not merged it, and still has not");
});
