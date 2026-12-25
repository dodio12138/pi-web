// UI-3: which applied Skills an agent may be given, and why another is left out (UI-ADR-0037).
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { applyPlan, previewApply, readAppliedSkills, unbindResource } from "../src/project/index.ts";
import { generationFile } from "../src/project/records.ts";
import { grantRead, revokeGrant } from "../src/registry/index.ts";
import { appliedSetting, generationOf, requires } from "./support/applied-projects.mjs";
import { solver, solverTest } from "./support/solver.mjs";

/** Project `a` on the package itself, with short names for what is loaded and what is not. */
async function skillsSetting(t) {
  const setting = await appliedSetting(t, ["a", "b"]);
  const { studioRoot, store, projects, rootOf } = setting;
  const place = { studioRoot, store, projectId: projects.a };
  const short = (path) => basename(path).replace(/-[0-9a-f]{12}$/, "");
  return {
    ...setting, root: rootOf("a"), place,
    async apply(type = "install", at = rootOf("a")) {
      const options = { ...place, at, solver, mode: { type } };
      const { plan } = await previewApply(options);
      return applyPlan({ ...options, planDigest: plan.digest });
    },
    async skills(directory = rootOf("a"), more = {}) {
      const { directories, leftOut } = await readAppliedSkills({ ...place, directory, ...more });
      for (const path of directories) assert.ok(existsSync(join(path, "SKILL.md")) && path.startsWith("/"), path);
      return [directories.map(short).sort(), leftOut.map(({ name, reason }) => `${short(name)} ${reason}`).sort()];
    },
    directoryOf: (slug, at = rootOf("a")) => join(at, generationOf(at).resources.find(({ directory }) => basename(directory).startsWith(`${slug}-`)).directory),
  };
}

solverTest("bound Skills and those they need, no other kind, and only what is applied", async (t) => {
  const { root, skills, apply, skill, asset, add, setBindings } = await skillsSetting(t);
  assert.deepEqual(await skills(), [[], []], "nothing was applied yet");
  const helper = await skill("helper");
  const painter = await skill("painter", {}, { dependencies: requires(helper) });
  const notes = await add("shared", { slug: "notes", kind: "knowledge", files: { "SKILL.md": "no Skill" }, entrypoints: { index: "SKILL.md" } });
  const pack = await asset("pack", { "SKILL.md": "no Skill" });
  setBindings("a", [[painter], [notes], [pack]]);
  assert.deepEqual(await skills(), [[], []], "bound is not applied");
  await apply();
  assert.equal(generationOf(root).resources.length, 4);
  assert.deepEqual(await skills(), [["helper-1.0.0", "painter-1.0.0"], []]);
  await skill("painter", {}, { resourceId: painter.resourceId, version: "1.1.0", dependencies: requires(helper) });
  assert.deepEqual((await skills())[0], ["helper-1.0.0", "painter-1.0.0"], "a newer release changes nothing");
  await apply("updateAll");
  assert.deepEqual((await skills())[0], ["helper-1.0.0", "painter-1.1.0"]);

  const stop = new AbortController();
  stop.abort();
  await assert.rejects(skills(root, { signal: stop.signal }), { name: "AbortError" });
});

solverTest("a directory that is not what its release says is left out, and only that one", async (t) => {
  const { root, skills, apply, skill, setBindings, directoryOf } = await skillsSetting(t);
  setBindings("a", [[await skill("one", { "run.sh": "echo" })], [await skill("two")]]);
  await apply();
  const one = directoryOf("one");
  const left = (reason) => [["two-1.0.0"], [`one-1.0.0 ${reason}`]];
  const damages = {
    "a changed byte": () => { chmodSync(join(one, "SKILL.md"), 0o644); writeFileSync(join(one, "SKILL.md"), "# One"); },
    "a file too many": () => writeFileSync(join(one, "more.md"), "more"),
    "a file too few": () => rmSync(join(one, "run.sh")),
    "a file that became executable": () => chmodSync(join(one, "run.sh"), 0o755),
    "a link to the same content": () => { cpSync(one, join(root, "copy"), { recursive: true }); rmSync(one, { recursive: true }); symlinkSync(join(root, "copy"), one); },
  };
  for (const [name, damage] of Object.entries(damages)) {
    damage();
    assert.deepEqual(await skills(), left("damaged"), name);
    await apply();
    assert.deepEqual(await skills(), [["one-1.0.0", "two-1.0.0"], []], `applied again after ${name}`);
  }
  rmSync(one, { recursive: true });
  assert.deepEqual(await skills(), left("missing"));
  rmSync(join(root, ".studio/resources"), { recursive: true });
  symlinkSync(root, join(root, ".studio/resources"));
  assert.deepEqual(await skills(), [[], ["one-1.0.0 unreadable", "two-1.0.0 unreadable"]]);
});

solverTest("a Skill that was revoked, or that the project may not read any more, is left out at once", async (t) => {
  const { studioRoot, projects, skills, apply, skill, add, set, setBindings } = await skillsSetting(t);
  const [mine, open, old] = [await add("a", { slug: "mine", files: { "SKILL.md": "x" } }), await skill("open"), await skill("old")];
  const lent = await add("b", { slug: "lent", files: { "SKILL.md": "x" } });
  const { grant } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  setBindings("a", [[mine], [open], [old], [lent]]);
  await apply();
  await set("shared", old, "yanked");
  assert.deepEqual(await skills(), [["lent-1.0.0", "mine-1.0.0", "old-1.0.0", "open-1.0.0"], []], "a yanked one stays in use");
  await revokeGrant({ studioRoot, grantId: grant.grantId });
  assert.deepEqual(await skills(), [["mine-1.0.0", "old-1.0.0", "open-1.0.0"], ["lent-1.0.0 notAllowed"]]);
  await set("shared", open, "revoked");
  assert.deepEqual(await skills(), [["mine-1.0.0", "old-1.0.0"], ["lent-1.0.0 notAllowed", "open-1.0.0 notAllowed"]]);
});

solverTest("the record names directories, but the lock says which release each has to be", async (t) => {
  const { root, place, skills, apply, skill, setBindings, rootOf, directoryOf } = await skillsSetting(t);
  const [one, two] = [await skill("one"), await skill("two")];
  setBindings("a", [[one], [two]]);
  await apply();
  const lock = readFileSync(join(root, "project.lock.yaml"));
  const first = join(rootOf("a"), "../first");
  cpSync(root, first, { recursive: true });
  await skill("one", {}, { resourceId: one.resourceId, version: "1.1.0" });
  await apply("updateAll");

  // Another branch brings the lock of before, and nobody has applied it.
  writeFileSync(join(root, "project.lock.yaml"), lock);
  assert.deepEqual(await skills(), [["two-1.0.0"], ["one-1.1.0 notLocked"]]);
  await apply("frozen");
  assert.deepEqual(await skills(), [["one-1.0.0", "two-1.0.0"], []]);

  // Another directory of the project has a record of its own.
  assert.deepEqual(await skills(first), [["one-1.0.0", "two-1.0.0"], []]);
  rmSync(join(first, ".studio"), { recursive: true });
  assert.deepEqual(await skills(first), [[], []]);

  // What is bound no more stays until that is applied.
  await unbindResource({ ...place, target: { libraryId: two.libraryId, resourceId: two.resourceId }, apply: true });
  assert.deepEqual((await skills())[0], ["one-1.0.0", "two-1.0.0"]);
  await apply();
  assert.deepEqual(await skills(), [["one-1.0.0"], []]);

  // Not even a perfect copy at another place: nobody would look after it.
  const { content } = await generationFile.read(root);
  cpSync(directoryOf("one"), join(root, "copy"), { recursive: true });
  writeFileSync(join(root, generationFile.path), generationFile.bytesOf({ ...content, resources: [{ ...content.resources[0], directory: "copy" }] }));
  assert.deepEqual((await readAppliedSkills({ ...place, directory: root })), { directories: [], leftOut: [{ name: "copy", reason: "notLocked" }] });

  mkdirSync(join(root, "sub"));
  await assert.rejects(skills(join(root, "sub")), { code: "NOT_FOUND_OR_DENIED" });
  writeFileSync(join(root, ".studio/active-generation.json"), "{}");
  await assert.rejects(skills(), { code: "INTEGRITY_FAILED" }, "a damaged record is an error");
});
