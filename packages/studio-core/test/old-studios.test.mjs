// ST-603, P01, O01: the Studios that the accepted stages really made (fixtures/old) are opened with today's program, are complete, and are worked in.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { backupStudio, restoreStudio } from "../src/backup/index.ts";
import { endAttempt, startAttempt } from "../src/execution/index.ts";
import { reply, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { contentOf } from "./support/applied-projects.mjs";
import { bytesOf, put, runner } from "./support/attempts.mjs";
import { gistOf } from "./support/backups.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { brief, examine, follow } from "./support/doctors.mjs";
import { STAGES, assertStillSo, done, oldStudio } from "./support/old-studios.mjs";

for (const stage of Object.keys(STAGES).filter((name) => name.startsWith("m"))) test(`ST-603, P01, O01: a Studio of ${stage} is sound today, all that it said then is still so, and what is in it goes on`, { timeout: 120_000 }, async (t) => {
  withoutFlushes(t);
  const old = oldStudio(t, stage);
  const { place, studioRoot, projects, releases, chats, notes, tasks, attempts, workflows } = old;
  const broken = attempts.broken ? ["attempt.over Task broken (1)"] : [];
  const before = bytesOf(place);
  const { findings } = await examine(studioRoot, { verify: true });
  assert.deepEqual(brief({ findings }), broken, "nothing has to be upgraded");
  assert.deepEqual(bytesOf(place), before, "looking at it changes nothing");
  await assertStillSo(old);
  for (const finding of findings) await follow(finding);

  const to = join(place, "stick");
  mkdirSync(to);
  const { folder, problems, leftOut } = await backupStudio({ studioRoot, to });
  assert.deepEqual([problems, leftOut], [[], []]);
  const restored = join(place, "restored");
  await restoreStudio({ backup: folder, to: restored, beside: studioRoot });
  assert.deepEqual(await gistOf(restored), await gistOf(studioRoot));
  // Its places of backups are of this machine, and the index is made again.
  const files = (root) => bytesOf(root, (name) => /^\.studio\/(db|local\/backups|write-lock|store\/incoming)/.test(name) || name === ".studio");
  assert.deepEqual(files(restored), files(studioRoot));

  // What was put into a project then stays as it is, with the lock of then; so does what the person changed.
  if (existsSync(join(place, "bone/project.lock.yaml"))) for (const name of ["bone", "farm"]) {
    const root = join(place, name);
    const files = contentOf(root);
    const { plan } = await done(studioRoot, "resolve", projects[name], "--mode", "frozen", "--preview");
    assert.equal((await done(studioRoot, "apply", projects[name], "--mode", "frozen", "--digest", plan.digest)).status, "unchanged");
    assert.deepEqual(contentOf(root), files);
  }
  assert.equal((await done(studioRoot, "registry", "show", releases["light 1.0.0"])).lifecycle, "published");

  // A chat goes on: what was said since is recorded, and the note of then is still at its place.
  if (chats.noted) {
    appendFileSync(join(place, "chats/noted.jsonl"), `${[user("u4", "a3", "And now?"), reply("a4", "u4", "It goes on")].map((line) => JSON.stringify(line)).join("\n")}\n`);
    await done(studioRoot, "session", "record", chats.noted, "--apply");
    assert.ok((await done(studioRoot, "session", "show", chats.noted)).session.events.some(({ hostEventId }) => hostEventId === "a4"));
    await done(studioRoot, "session", "note", chats.noted, "--entry", "a4", "--quote", "goes on", "--text", "of now", "--apply");
    assert.deepEqual((await done(studioRoot, "session", "notes", chats.noted)).notes.map(({ noteId, source }) => [noteId === notes.kept, source]), [[true, "current"], [false, "current"]]);
  }

  assert.deepEqual((await examine(studioRoot, { verify: true })).findings, []);

  // A task of then is worked on to its end.
  if (!tasks.given) return;
  const { claim: { attempt: { attemptId, fence, number, path } } } = await done(studioRoot, "task", "claim", tasks.given, "--revision", "1", "--apply");
  assert.equal(number, 2);
  // Whoever works on it is a process that is gone afterwards.
  const { pid, stop } = await runner(t);
  await startAttempt({ studioRoot, attemptId, fence, pid });
  put(path, { "src/now.txt": "now\n" });
  await endAttempt({ studioRoot, attemptId, fence, outcome: "finished", used: { minutes: 1, tokens: 10 } });
  await stop();
  await done(studioRoot, "task", "reconcile", "--apply");
  const decide = async (id) => {
    const { collecting: { result: { digest } } } = await done(studioRoot, "task", "collect", id, "--apply");
    await done(studioRoot, "task", "check", id, "--digest", digest, "--apply");
    await done(studioRoot, "task", "judge", id, "--digest", digest, "--criterion", "look", "--passed", "--apply");
    await done(studioRoot, "task", "accept", id, "--revision", "1", "--digest", digest, "--apply");
  };
  await decide(attemptId);
  assert.equal((await done(studioRoot, "task", "show", tasks.given)).task.state, "accepted");

  // So does a workflow: what waited for the person is accepted, and nothing holds up the next one.
  const { workflow: { steps } } = await done(studioRoot, "workflow", "show", workflows.open);
  const review = steps.find(({ kind, taskId }) => kind === "humanReview" && taskId === tasks.first);
  assert.equal(review.state, "waiting");
  await decide(review.attemptId);
  assert.deepEqual((await done(studioRoot, "task", "show", tasks.second)).task.waitsFor, []);
});
