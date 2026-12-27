// ST-602, O02: the disk of the project is full, or that of the Studio in the middle of a run or while it is backed up; and either can only be read, or is taken away. See support/full-disks.mjs.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId } from "../src/index.ts";
import { lastBackup } from "../src/backup/index.ts";
import { applyPlan, bindResource, previewApply } from "../src/project/index.ts";
import { put } from "./support/attempts.mjs";
import { onDiskSteps } from "./support/disk-steps.mjs";
import { brief, examine } from "./support/doctors.mjs";
import { draftDirectory } from "./support/drafts.mjs";
import { LARGE, command, more, port, setting, tryEach } from "./support/full-disks.mjs";

const WORK = {
  "claiming, with no room for the work tree": { on: "project", prepare: (s) => s.ready({ title: "claimed there", ...more }), async work(s, task) { s.done = await s.claim(task); return s.done; }, after: (s) => s.leave(s.done), writes: true },
  "collecting a result, with no room in the repository": { on: "project", prepare: (s) => s.madeAt("collected there"), work: (s, { attemptId }) => s.collect(attemptId) },
  "binding a resource": { on: "project", prepare: async ({ library }) => library.publish("asset", { slug: "bound", files: { "sprites/hero.png": "png", ...LARGE } }), work: ({ studioRoot, store, projectId }, { libraryId, resourceId }) => bindResource({ studioRoot, store, projectId, target: { libraryId, resourceId }, mountPath: "assets/bound", apply: true }) },
  "applying, with files that give way": { on: "project", async prepare({ root, studioRoot, store, projectId }) {
    put(root, { "assets/bound/part-1.txt": "mine", "assets/bound/part-3.txt": "mine, too" });
    const options = { studioRoot, store, projectId, mode: { type: "install" }, solver: port, choices: { replace: ["assets/bound/"] } };
    const { plan } = await previewApply(options);
    assert.ok(plan.decisions.length === 2 && plan.conflicts.length === 0, JSON.stringify(plan.conflicts));
    return { ...options, planDigest: plan.digest };
  }, work: (_, options) => applyPlan(options) },
};

test("ST-602, O02: a full disk of the project, and one that is read-only or gone, cost nothing but what was being done", { timeout: 240_000 }, async (t) => {
  const s = await setting(t);
  if (!s) return t.skip("no disk of its own here");
  await tryEach(t, s, WORK);
  const isSound = async () => assert.deepEqual(brief(await examine(s.studioRoot, { verify: true })), []);

  await t.test("a run: what cannot be written down ends it, and its task can be begun again", async () => {
    for (const hasRoomAtTheEnd of [false, true]) {
      const task = await s.ready({ title: `run ${hasRoomAtTheEnd}`, ...more });
      const { attempt } = await s.claim(task);
      let asked = 0;
      const end = await s.runHere(attempt, [["ask"], ["do", "change", "write", "src/made.txt", "made"], ["ask"], ["ask"], ["ask"]], { onStep(name) {
        if (name === "ask" && (asked += 1) === 2) s.studioDisk.fill();
        if (name === "close" && hasRoomAtTheEnd) s.studioDisk.empty();
      } });
      s.studioDisk.empty();
      assert.deepEqual([end.status, end.outcome, end.reason], [hasRoomAtTheEnd ? "ended" : "unwritten", "failed", "ledger"]);
      assert.ok(asked < 4, "and asks no model any more");
      assert.equal(readFileSync(join(attempt.path, "src/made.txt"), "utf8"), "made");
      if (hasRoomAtTheEnd) {
        s.close(attempt.attemptId);
        continue;
      }
      s.restarted(attempt.attemptId);
      assert.deepEqual(brief(await examine(s.studioRoot)), [`attempt.over run ${hasRoomAtTheEnd} (1)`]);
      await s.reconcile();
      s.done = await s.claim(task);
      assert.equal(s.done.status, "claimed");
      await s.leave(s.done);
      await isSound();
    }
  });

  await t.test("a backup from a Studio whose disk is full, or can only be read", async () => {
    const gone = await s.create({ title: "GONETASK", ...more });
    await s.erase(gone);
    for (const [name, spoil, mend] of [["full", () => s.studioDisk.fill(), () => s.studioDisk.empty()], ["read-only", () => s.studioDisk.readOnly(), () => s.studioDisk.back()]]) {
      const stick = join(s.place, `stick-${name}`);
      mkdirSync(stick);
      spoil();
      const { backup } = await command("backup", "--to", stick, ...s.at, "--json").finally(mend);
      assert.deepEqual([backup.isNoted, backup.problems], [false, []], name);
      assert.ok(backup.counts.tasks > 3 && backup.counts.chats === 0, JSON.stringify(backup.counts));
      assert.ok(!readFileSync(join(stick, backup.name, "content-0001.bin")).includes("GONETASK"));
      const { look } = await command("restore", stick, "--json");
      assert.deepEqual([look.losses, look.counts], [[], backup.counts]);
    }
    assert.equal(await lastBackup(s.studioRoot), null);
    // The stick itself is full in the middle.
    const stick = s.projectDisk.folder("stick");
    s.projectDisk.fill(100 * 1024);
    const error = await command("backup", "--to", stick, ...s.at).then(() => null, (reason) => reason).finally(() => s.projectDisk.empty());
    assert.match(error.said, /not enough room|disk is full/);
    assert.deepEqual(readdirSync(stick), []);
    await isSound();
  });

  const publishing = async () => { const draft = draftDirectory(t, { files: { "SKILL.md": "# Again\n", ...LARGE }, manifest: { identity: { libraryId: s.library.libraryId, resourceId: createId("resource"), slug: "again" } } }); return () => command("resource", "publish", draft, "--source", s.library.sourceId, ...s.at); };
  const REFUSED = /can only be read|cannot be (read|written)|not a Studio|not available|could not be (made|started)|not in the directory|no longer where|Not found/;
  const refused = async (work, name, isDone = false) => {
    const outcome = await work().catch((error) => error);
    if (isDone && typeof outcome === "string") return assert.match(outcome, /Published as/);
    const said = outcome.said ?? outcome.error?.message ?? outcome.message;
    assert.match(String(said), REFUSED, `${name}: ${outcome.stack}`);
  };
  await t.test("a disk that can only be read", async () => {
    const task = await s.ready({ title: "read-only", ...more });
    const publish = await publishing();
    const writing = { "studio": { publish, "a task": () => s.create({ title: "not there", ...more }), rebuild: () => command("registry", "rebuild", ...s.at) }, "project": { claim: () => s.claim(task), unbind: async () => { const { projects: [{ projectId }] } = await command("project", "list", ...s.at, "--json"); const manifest = readFileSync(join(s.root, "project.yaml"), "utf8"); const [, key] = /libraryId: (\S+)/.exec(manifest); return command("project", "unbind", projectId, `${key}/${/resourceId: (\S+)/.exec(manifest)[1]}`, "--apply", ...s.at); } } };
    for (const [on, works] of Object.entries(writing)) {
      const disk = s[`${on}Disk`];
      disk.readOnly();
      try {
        for (const [name, work] of Object.entries(works)) await refused(work, name);
        assert.deepEqual(brief(await examine(s.studioRoot)), ["disk.readOnly"]);
      } finally {
        disk.back();
      }
      await isSound();
      for (const work of Object.values(works)) await work();
      await isSound();
    }
  });

  await t.test("a disk that is taken away in the middle", async () => {
    // Stopped at what a step is called, not at its number: how many there are depends on which folders were there already.
    // On Linux whoever has a file open can go on with it, so there this is about everything that is opened after that; on a Mac it is about both.
    const releases = async () => (await examine(s.studioRoot)).counts.releases;
    const RECORD = "catalog/releases/<library>/<resource>";
    for (const [name, at, isDone] of [["while the files are written", /^link .*incoming/, false], ["just before the record", new RegExp(`^link .*${RECORD}`), false], ["when the record stands", new RegExp(`^sync .*${RECORD}$`), true]]) {
      const [publish, before] = [await publishing(), await releases()];
      let isAway = false;
      const restore = onDiskSteps(s.studioDisk.path, (step) => { if (!isAway && at.test(step)) { isAway = true; s.studioDisk.leave(); } });
      await refused(publish, name, isDone).finally(() => { restore(); s.studioDisk.back(); });
      assert.ok(isAway, name);
      assert.equal(await releases(), before + (isDone ? 1 : 0), name);
      await isSound();
      await publish();
      assert.equal(await releases(), before + 1);
    }
    s.studioDisk.leave();
    const { findings } = await examine(s.studioRoot).finally(() => s.studioDisk.back());
    assert.deepEqual(brief({ findings }), ["studio.missing"]);
    await isSound();
  });
  s.git("fsck", "--strict");
});
