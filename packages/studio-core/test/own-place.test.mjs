// M6-ADR-0081: a database says where the work tree of an attempt is, and it can come from anybody. What is not where Studio itself would have put it is told as damage, and nothing there is run, written, moved or removed.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ownPlace } from "../src/execution/own-place.ts";
import { createId } from "../src/index.ts";
import { registerProject } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { attemptSetting, bytesOf } from "./support/attempts.mjs";
import { examine } from "./support/doctors.mjs";

const placeIn = ({ sql }, attemptId) => { const [{ attempt_id, project_id: projectId, repository, path, prefix, branch }] = sql("SELECT * FROM workspaces WHERE attempt_id = ?", attemptId); return { attemptId: attempt_id, projectId, repository, path, prefix, branch }; };

test("a place that Studio would not have chosen is damage, for every step and every look, and stays as it is", { timeout: 120_000 }, async (t) => {
  const s = await attemptSetting(t);
  const { studioRoot, projects, sql, place } = s;
  const { attempt } = await s.claim(await s.ready());
  const real = placeIn(s, attempt.attemptId);
  assert.deepEqual(await ownPlace(studioRoot, real), real);
  const kept = join(place, "Documents");
  mkdirSync(kept);
  writeFileSync(join(kept, "thesis.txt"), "years");
  const [named, linked] = [join(kept, attempt.attemptId), join(place, "linked-worktrees")];
  mkdirSync(named);
  symlinkSync(join(place, "a-worktrees"), linked);
  const wrong = {
    "another folder": { path: kept }, "with its name": { path: named }, "by a link": { path: join(linked, attempt.attemptId) }, "above it": { path: join(place, "a-worktrees") },
    "another repository": { repository: join(kept, ".git") }, "another branch": { branch: "main" }, "out of it": { prefix: "../../Documents/" }, "a folder of it": { prefix: "src/" }, "no attempt": { attemptId: "../x", branch: "studio/../x" }, "no project": { projectId: createId("project") },
  };
  for (const [name, more] of Object.entries(wrong)) await assert.rejects(ownPlace(studioRoot, { ...real, ...more }), { code: "INTEGRITY_FAILED" }, name);

  // One step of each kind that somebody wrote into it, and one that a person asks for.
  const before = bytesOf(place, (name) => name.startsWith("studio/.studio"));
  for (const [index, topic] of ["tree.discard", "tree.remove", "refs.drop", "tree.make"].entries()) {
    const id = createId("attempt");
    mkdirSync(join(kept, `${index}`));
    sql("INSERT INTO workspaces VALUES (?, ?, ?, ?, '', ?, ?)", id, projects.a, join(place, "a/.git"), join(kept, `${index}`), `studio/${id}`, topic === "tree.make" ? "making" : "removing");
    sql("INSERT INTO outbox (event_id, topic, attempt_id, created_at) VALUES (?, ?, ?, 'x')", createId("event"), topic, id);
    if (topic === "tree.remove") sql("INSERT INTO leases (attempt_id, project_id) VALUES (?, ?)", id, projects.a);
  }
  const { steps } = await s.reconcile();
  assert.deepEqual(steps.map(({ topic, status, error }) => [topic, status, error?.code]), [["tree.discard", "waiting", "INTEGRITY_FAILED"], ["tree.remove", "waiting", "INTEGRITY_FAILED"], ["refs.drop", "waiting", "INTEGRITY_FAILED"], ["tree.make", "done", undefined]]);
  assert.equal((await examine(studioRoot)).findings.filter(({ rule, commands }) => rule === "attempt.elsewhere" && commands.length === 0).length, 3);
  sql("UPDATE workspaces SET path = ? WHERE attempt_id = ?", kept, attempt.attemptId);
  sql("DELETE FROM leases WHERE attempt_id = ?", attempt.attemptId);
  await assertCodeAsync(s.removeTree(attempt.attemptId, { discard: true }), "INTEGRITY_FAILED");
  for (const index of [0, 1, 2, 3]) assert.ok(existsSync(join(kept, `${index}`)));
  assert.equal(readFileSync(join(kept, "thesis.txt"), "utf8"), "years");
  const after = bytesOf(place, (name) => name.startsWith("studio/.studio"));
  assert.deepEqual(Object.keys(before).filter((name) => before[name] !== after[name]), []);
});

test("a name for Git from the database is one, or the database is damaged", async (t) => {
  const s = await attemptSetting(t);
  const { attempt } = await s.claim(await s.ready());
  s.sql("UPDATE attempts SET basis = json_set(basis, '$.commit', '--upload-pack=x')");
  await assertCodeAsync(s.attempt(attempt.attemptId), "INTEGRITY_FAILED");
});

test("a project that has moved since keeps the work trees of before", { timeout: 60_000 }, async (t) => {
  const s = await attemptSetting(t);
  const { studioRoot, place, root } = s;
  const { attempt } = await s.claim(await s.ready());
  const real = placeIn(s, attempt.attemptId);
  await s.giveUp(attempt.attemptId);
  renameSync(root, join(place, "moved"));
  assert.deepEqual(await ownPlace(studioRoot, real), real, "not said yet");
  await registerProject({ studioRoot, root: join(place, "moved") });
  assert.deepEqual(await ownPlace(studioRoot, real), real);
  // Where a link stands now, somebody else decides what is there.
  renameSync(join(place, "a-worktrees"), join(place, "real"));
  symlinkSync(join(place, "real"), join(place, "a-worktrees"));
  await assertCodeAsync(ownPlace(studioRoot, real), "INTEGRITY_FAILED");
});
