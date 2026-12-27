// ST-601, O01, C08: the drill. A Studio with something of everything is backed up while a run is at work, its folder is lost, and what comes back is the same and can be worked in.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readBackupList } from "../src/backup/list.ts";
import { backupStudio, findBackups, lastBackup, lookAtBackup, restoreStudio } from "../src/backup/index.ts";
import { answerApproval, listApprovals, listWorkflows, readAttempt, reconcileAttempts } from "../src/execution/index.ts";
import { openDiskStore, registerProject } from "../src/registry/index.ts";
import { bindResource } from "../src/project/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { everythingIn, filesIn, fullStudio } from "./support/backups.mjs";

test("ST-601, O01: back up, lose the folder, put it back, compare all that can be read, and go on", { timeout: 120_000 }, async (t) => {
  const s = await fullStudio(t);
  const { studioRoot, to, place, projects, releases, tasks } = s;
  const before = await everythingIn(studioRoot, { settled: true });
  const progress = [];
  const made = await backupStudio({ studioRoot, to, onProgress: (done, total) => progress.push(done / total) });
  assert.deepEqual([made.problems, made.leftOut], [[], []]);
  assert.deepEqual(made.counts, { resources: 8, releases: 9, projects: 2, chats: 2, tasks: 8 });
  assert.match(made.name, /^Test \d{4}-\d\d-\d\d \d\d-\d\d-\d\d$/);
  assert.deepEqual(readdirSync(made.folder).sort(), ["backup-2.jsonl", "backup.jsonl", "content-0001.bin"]);
  assert.ok(progress.every((part, index) => part <= 1 && part >= (progress[index - 1] ?? 0)) && progress.at(-1) === 1, "it only goes forward");
  assert.deepEqual(await lastBackup(studioRoot), { folder: made.folder, startedAt: made.startedAt, sizeBytes: made.sizeBytes, seal: (await readBackupList(made.folder)).seal });
  assert.deepEqual(await everythingIn(studioRoot, { settled: true }), before, "and nothing of it has changed");
  // What was deleted is in no byte of it.
  const bytes = readFileSync(join(made.folder, "content-0001.bin"));
  assert.ok(bytes.includes("KEPTNOTE"));
  for (const gone of ["GONENOTE", "GONETASK"]) assert.ok(!bytes.includes(gone), gone);

  renameSync(studioRoot, join(place, "lost"));
  assert.deepEqual((await findBackups(to)).map(({ folder, studioName }) => [folder, studioName]), [[made.folder, "Test"]]);
  const look = await lookAtBackup({ backup: made.folder, beside: studioRoot });
  assert.deepEqual([look.losses, look.knowsSince, look.counts, look.sizeBytes], [[], false, made.counts, made.sizeBytes]);
  const restored = await restoreStudio({ backup: made.folder, to: studioRoot });
  assert.deepEqual([restored.studioRoot, restored.losses, restored.untold], [studioRoot, [], []]);
  assert.deepEqual(readdirSync(place).filter((name) => name.includes(".tmp-")), [], "nothing is left beside it");
  assert.deepEqual(await everythingIn(studioRoot, { settled: true }), before);
  assert.equal((await lastBackup(studioRoot)).folder, made.folder);

  // Byte for byte, but for what can be made again and what was laid to rest.
  const same = (root) => Object.fromEntries(Object.entries(filesIn(root)).filter(([name]) => !/^\.studio(\/(db|write-lock.*|local\/backups|store\/(incoming|quarantine))(\/|$)|$)/.test(name)));
  assert.deepEqual(same(studioRoot), same(join(place, "lost")));
  assert.equal(statSync(join(studioRoot, ".studio/store/blobs")).isDirectory(), true);

  // Nothing of that time runs: no question can be answered, no yes used, and nobody drives.
  assert.deepEqual(await listApprovals({ studioRoot, projectId: null }), []);
  await assertCodeAsync(answerApproval({ studioRoot, projectId: null, operationId: s.asked, digest: `sha256:${"0".repeat(64)}`, answer: "once", by: "human", apply: true }), "DIRTY_CONFLICT");
  assert.deepEqual(s.sql("SELECT state FROM operations ORDER BY state"), [{ state: "dropped" }, { state: "dropped" }]);
  assert.deepEqual((await listWorkflows({ studioRoot, projectId: null })).map(({ driver }) => driver), [null]);
  // The attempt is for reconciling, which sees that its process is still there.
  const { attempts } = await reconcileAttempts({ studioRoot, store: openDiskStore(studioRoot), apply: true });
  assert.deepEqual(attempts.filter(({ attempt }) => attempt.attemptId === s.attempt.attemptId).map(({ action }) => action), ["none"]);
  assert.equal((await readAttempt({ studioRoot, projectId: null, attemptId: s.attempt.attemptId })).standing, "running");

  // The projects find it, also where one has moved to, and the work goes on.
  renameSync(join(place, "b"), join(place, "moved"));
  assert.equal((await registerProject({ studioRoot, root: join(place, "moved") })).status, "changed");
  const next = await s.shared.publish("skill", { resourceId: releases.skill.resourceId, version: "1.2.0" });
  await bindResource({ studioRoot, store: openDiskStore(studioRoot), projectId: projects.a, target: { libraryId: next.libraryId, resourceId: next.resourceId }, apply: true });
  assert.equal((await s.read(await s.create({ title: "after" }, "b"), "b")).title, "after");
  s.restarted(s.attempt.attemptId);
  await reconcileAttempts({ studioRoot, store: openDiskStore(studioRoot), apply: true });
  const { attempt } = await s.claim(tasks.ready);
  assert.equal(attempt.standing, "waiting");
  // A second backup stands beside the first, which is as it was.
  const again = await backupStudio({ studioRoot, to });
  assert.notEqual(again.folder, made.folder);
  assert.deepEqual((await findBackups(to)).map(({ folder }) => folder), [again.folder, made.folder]);
  assert.deepEqual(readFileSync(join(made.folder, "content-0001.bin")), bytes);
});
