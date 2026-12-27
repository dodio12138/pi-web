// ST-602, M03, M04: what Studio has put into a project, looked at by the whole: what is gone or damaged is told and put back by what stands there, a person's own changes are only noted, and a change that is just being made is no damage.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { solverTest } from "./support/solver.mjs";
import { appliedSetting, contentOf } from "./support/applied-projects.mjs";
import { startWorker } from "./support/databases.mjs";
import { brief, examine, follow, savepoint } from "./support/doctors.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";

const DAMAGES = {
  "the lock": { do: ({ root }) => writeFileSync(join(root, "project.lock.yaml"), "schemaVersion: 1\ninstances: {"), finds: "project.lock a" },
  "a resource for agents": { do: ({ skill }) => { open(skill); rmSync(skill, { recursive: true }); }, finds: "project.resources a" },
  "a byte of one": { do: ({ skill }) => { chmodSync(join(skill, "SKILL.md"), 0o644); writeFileSync(join(skill, "SKILL.md"), "# hand"); }, finds: "project.resources a", onlyVerified: true },
  "a file among the project's own": { do: ({ root }) => rmSync(join(root, "assets/hero/hero.png")), finds: "project.files a" },
  "what Studio remembers of them": { do: ({ root }) => writeFileSync(join(root, ".studio/projection.json"), "{}"), finds: "project.records a" },
  "what an interrupted change left": { do: ({ root }) => { const place = join(root, ".studio/staging/op_11111111-1111-4111-8111-111111111111"); mkdirSync(place, { recursive: true }); writeFileSync(join(place, "journal.json"), "{"); }, finds: "project.leftBehind a" },
};
/** As somebody else's project can bring them: a lock that holds something, or an empty one with a journal beside it. */
const STRANGE = { "a lock that is a database": { "": "SQLite format 3\0" }, "a journal beside the lock": { "": "", "-journal": "x" }, "only what lies beside it": { "-wal": "x", "-shm": "x" } };
const open = (folder) => { for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) if (entry.isDirectory()) chmodSync(join(entry.parentPath, entry.name), 0o755); chmodSync(folder, 0o755); };

solverTest("ST-602, M03: each damage in a project's folder is found and put right by what stands there", { timeout: 120_000 }, async (t) => {
  const s = await appliedSetting(t, ["a"]);
  const { studioRoot, place, projects, rootOf } = s;
  const root = rootOf("a");
  s.setBindings("a", [[await s.skill("light")], [await s.asset("hero", { "hero.png": "png" }), { mode: "managed-asset", path: "assets/hero" }]]);
  await s.install("a");
  const skill = join(root, ".studio/resources", readdirSync(join(root, ".studio/resources"))[0]);
  const sound = contentOf(root);
  assert.deepEqual((await examine(studioRoot, { verify: true })).findings, []);
  const plain = savepoint(place);
  t.after(plain.remove);
  for (const [name, damage] of Object.entries(DAMAGES)) await t.test(name, async () => {
    plain.restore();
    damage.do({ root, skill });
    const damaged = contentOf(root);
    if (damage.onlyVerified) assert.deepEqual(brief(await examine(studioRoot)), []);
    const { findings } = await examine(studioRoot, { verify: true });
    assert.deepEqual(brief({ findings }), [damage.finds]);
    assert.deepEqual(contentOf(root), damaged);
    await follow(findings[0]);
    assert.deepEqual((await examine(studioRoot, { verify: true })).findings, []);
    const now = contentOf(root);
    for (const path of Object.keys(sound)) if (!path.startsWith(".studio") || path.startsWith(".studio/resources")) assert.equal(now[path], sound[path], path);
  });

  // Of the project, and of the Studio itself. Nothing is applied until these are away, and none of them is lost.
  for (const [folder, name] of [[root, "a"], [studioRoot, "studio"]]) for (const [what, files] of Object.entries(STRANGE)) await t.test(`${what}, in ${name}`, async () => {
    plain.restore();
    const lock = join(folder, ".studio/write-lock.sqlite");
    rmSync(lock, { force: true });
    for (const [suffix, text] of Object.entries(files)) writeFileSync(`${lock}${suffix}`, text);
    const { findings } = await examine(studioRoot);
    assert.deepEqual(brief({ findings }), [`lock.strange ${name}`]);
    if (folder === root) assert.equal((await s.run(["project", "recover", projects.a, "--json"], 3)).error.code, "INTEGRITY_FAILED");
    await follow(findings[0]);
    assert.deepEqual((await examine(studioRoot, { verify: true })).findings, []);
    assert.deepEqual(Object.fromEntries(readdirSync(`${folder}-lock`).map((file) => [file.replace("write-lock.sqlite", ""), readFileSync(join(`${folder}-lock`, file), "utf8")])), files);
    if (folder === root) await s.run(["project", "recover", projects.a]);
  });

  plain.restore();
  writeFileSync(join(root, "assets/hero/hero.png"), "my own");
  assert.deepEqual((await examine(studioRoot)).findings, []);
  assert.deepEqual((await examine(studioRoot, { verify: true })).findings.map(({ rule, severity, count }) => [rule, severity, count]), [["project.changed", "note", 1]]);
  assert.equal(readFileSync(join(root, "assets/hero/hero.png"), "utf8"), "my own");

  // Stopped in the middle of a change, first while it holds the project, and then for good.
  plain.restore();
  const worker = startWorker(t, "run", { studioRoot: root, stopAt: 24, work: [["change", { list: ["one", "two", "three"].map((name) => [`${name}.txt`, null, name]) }]] }, REGISTRY_WORKER);
  await worker.next();
  worker.go();
  const { step } = await worker.next();
  assert.ok(step, "it stands still");
  assert.ok(readdirSync(join(root, ".studio/staging")).some((name) => name.startsWith("op_")), step);
  assert.deepEqual((await examine(studioRoot, { verify: true })).findings, [], "it is only not finished yet");
  await worker.kill();
  const { findings } = await examine(studioRoot, { verify: true });
  assert.deepEqual(brief({ findings }), ["project.interrupted a"], step);
  await follow(findings[0]);
  assert.deepEqual((await examine(studioRoot, { verify: true })).findings, []);
  assert.ok(projects.a);
});
