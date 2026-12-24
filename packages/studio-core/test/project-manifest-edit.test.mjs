// ST-202: changing the bindings in a project.yaml that a person also writes, without losing a byte of theirs (M2-ADR-0029).
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createId, parseYamlDocument } from "../src/index.ts";
import { unbindResource, withProjectLock } from "../src/project/index.ts";
import { bindingsYaml, withBindings } from "../src/project/manifest-edit.ts";
import { createProject, initStudio } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { onDiskSteps, withoutFlushes } from "./support/disk-steps.mjs";
import { stateOf } from "./support/drafts.mjs";
import { systemError } from "./support/fs-faults.mjs";
import { assertSurvivesInterruption } from "./support/logs.mjs";
import { seededRandom, SEED } from "./support/random.mjs";

const IDS = { projectId: createId("project"), studioId: createId("studio") };
const bindingOf = (changes = {}) => ({
  bindingId: createId("binding"), target: { libraryId: createId("library"), resourceId: createId("resource") }, range: "^1.0.0", features: [], updateMode: "manual", mount: { mode: "agent-only" }, ...changes,
});
/** A file with this text for its bindings, and what a person may write around it. */
const textWith = (bindings, { before = "", after = "" } = {}) =>
  `# 我的游戏\nschemaVersion: 1\nprojectId: ${IDS.projectId}\nstudioId: ${IDS.studioId}  # do not change\nname: "a # b"\n${before}${bindings}${after}\nenvironment: {godot: "4.4.1"}\npolicyRef: default-project\nruntimeProfileRef: pi-local\n`;
const fileOf = (text) => ({ bytes: Buffer.from(text), manifest: parseYamlDocument("ProjectManifest", text) });
const edited = (text, bindings) => {
  const bytes = withBindings(fileOf(text), bindings);
  return bytes && Buffer.from(bytes).toString();
};
const yaml = (bindings) => bindingsYaml(bindings).trimEnd();

test("ST-202: only the text of the bindings is exchanged, with the file's own line breaks", () => {
  const [one, two] = [bindingOf(), bindingOf({ range: ">=1.0.0 <2.0.0 || ^3.0.0", features: ["no", "a"], mount: { mode: "managed-asset", path: "assets/骨 1" } })];
  const around = { before: "\n# what it uses\n", after: "\n  # and nothing else\n\n" };
  for (const [old, next] of [[[], [one]], [[one], [one, two]], [[one, two], [two]], [[two], []]]) {
    assert.equal(edited(textWith(yaml(old), around), next), textWith(yaml(next), around));
    const windows = (text) => text.replaceAll("\n", "\r\n");
    assert.equal(edited(windows(textWith(yaml(old), around)), next), windows(textWith(yaml(next), around)));
  }
  // First, last without a line break, and behind a line that only looks like it.
  const lines = textWith("").split("\n").filter(Boolean);
  for (const lineBreak of ["\n", "\r\n"]) {
    const [head, tail] = [lines.join(lineBreak), yaml([two]).replaceAll("\n", lineBreak)];
    assert.equal(edited(`${head}${lineBreak}bindings: []`, [two]), `${head}${lineBreak}${tail}`);
    assert.equal(edited(`bindings: []${lineBreak}${head}`, [two]), `${tail}${lineBreak}${head}`);
  }
  const lookalike = (bindings) => textWith(yaml(bindings)).replace("\"a # b\"", "|\n  bindings: []\n  - x");
  assert.equal(edited(lookalike([]), [one]), lookalike([one]));
  // The order of a binding's fields is a person's, too.
  const { bindingId, ...rest } = one;
  const reordered = { ...rest, bindingId };
  assert.equal(edited(textWith(yaml([reordered])), [reordered, two]), textWith(yaml([reordered, two])));
});

test("ST-202: bindings that are written in any other way are left alone, and so is every file that would not read back as wanted", () => {
  const one = bindingOf();
  const written = yaml([one]);
  const refused = {
    "a comment behind the empty list": "bindings: [] # none yet", "a space more": "bindings:  []", "a quoted key": "\"bindings\": []", "a complex key": "? bindings\n: []",
    "a comment inside": written.replace("    range:", "    # why\n    range:"), "a comment behind a value": written.replace("^1.0.0", "^1.0.0  # why"), "a comment behind the last line": `${written} # why`,
    "a quoted value": written.replace("^1.0.0", "\"^1.0.0\""), "another indentation": written.replaceAll("\n  ", "\n"), "a flow mapping": `bindings:\n  - ${JSON.stringify(one)}`, "an empty line inside": written.replace("    range:", "\n    range:"),
    "trailing space": `${written} `,
  };
  for (const [name, text] of Object.entries(refused)) for (const next of [[], [one, bindingOf()]]) {
    assert.equal(edited(textWith(text), next), null, name);
    assert.equal(edited(textWith(text).replaceAll("\n", "\r\n"), next), null, `${name}, CRLF`);
  }
  // The text is there, but a block does not fit into a file in flow style.
  const flow = `{schemaVersion: 1, projectId: ${IDS.projectId}, studioId: ${IDS.studioId}, name: x, environment: {}, policyRef: default-project, runtimeProfileRef: pi-local,\nbindings: []\n}`;
  assert.equal(edited(flow, [one]), null);
  // Whatever the reason, a file that says anything else than what is wanted is not written.
  const { bytes, manifest } = fileOf(textWith("bindings: []"));
  assert.equal(withBindings({ bytes, manifest: { ...manifest, name: "other" } }, [one]), null);
});

test("ST-202: whatever stands around the bindings, every other byte stays, and the way back gives the first bytes", () => {
  const random = seededRandom();
  const chance = (percent) => random.below(100) < percent;
  const styles = {
    schemaVersion: ["schemaVersion: 1", "\"schemaVersion\" : 1 # one"], projectId: [`projectId: ${IDS.projectId}`, `projectId:\n    '${IDS.projectId}'`], studioId: [`studioId: ${IDS.studioId}`],
    name: ["name: x", "name: 'bindings: []'", "name: |+\n  bindings:\n    - a\n  bindings: []\n\n", "name: >-\n  two\n  lines # not a comment", "name: \"\\u2028 骨\""],
    environment: ["environment: {}", "environment: {godot: \"4.4.1\", # why\n  platform: linux}", "environment:\n    # why\n    godot: \"4.4.1\""], policyRef: ["policyRef: default-project"], runtimeProfileRef: ["runtimeProfileRef: \"pi-local\""],
  };
  const fillers = ["", "# bindings: []", "  # 缩进 \u2029", "#", "   "];
  const ranges = ["^1.0.0", "*", "1", ">=1.0.0-rc.1 <2.0.0 || >=3.0.0 <4.0.0 || >=5.0.0 <6.0.0 || >=7.0.0 <8.0.0 || 9.x", "~1.2"];
  const mounts = [{ mode: "agent-only" }, { mode: "seed" }, { mode: "managed-asset", path: "a b/骨 'x' # 1" }, { mode: "seed", path: "no" }, { mode: "seed", path: "2026-01-01" }];
  const anyBinding = () => bindingOf({ range: random.pick(ranges), mount: random.pick(mounts), features: random.pick([[], ["a"], ["yes", "on"]]), updateMode: random.pick(["manual", "pinned"]) });
  for (let round = 0; round < 400; round += 1) {
    const filler = () => Array.from({ length: random.below(3) }, () => `${random.pick(fillers)}\n`).join("");
    const parts = Object.values(styles).map((texts) => random.pick(texts)).sort(() => random.next() - 0.5);
    const [first, last] = [parts.splice(0, random.below(parts.length + 1)), parts];
    const lineBreak = random.pick(["\n", "\r\n"]);
    const breaks = (text) => text.replaceAll("\n", lineBreak);
    const head = breaks(filler() + first.map((part) => `${part}\n${filler()}`).join(""));
    const tail = breaks(last.length > 0 || chance(50) ? `\n${filler()}${last.map((part) => `${part}\n${filler()}`).join("")}` : "").slice(0, chance(20) && last.length > 0 ? -lineBreak.length : undefined);
    const start = Array.from({ length: random.below(3) }, anyBinding);
    const original = head + breaks(yaml(start)) + tail;
    const message = `seed ${SEED}, round ${round}:\n${original}`;
    const more = [...start, anyBinding()];
    const bound = edited(original, more);
    assert.equal(bound, head + breaks(yaml(more)) + tail, message);
    assert.deepEqual(parseYamlDocument("ProjectManifest", bound), { ...parseYamlDocument("ProjectManifest", original), bindings: more }, message);
    assert.equal(edited(bound, start), original, message);
  }
});

/** A Studio with a project inside it whose only binding is of `target`. The project has its .studio/ already (ST-203). */
async function boundProject(t, { target, text = (manifest) => `# mine\n${JSON.stringify(manifest)}` } = {}) {
  const studioRoot = temporaryDirectory(t);
  await initStudio({ path: studioRoot, name: "Test" });
  const root = join(studioRoot, "projects/game");
  mkdirSync(root, { recursive: true });
  await withProjectLock(root, async () => {});
  const { manifest } = await createProject({ studioRoot, root, name: "x" });
  const file = join(root, "project.yaml");
  const binding = bindingOf(target ? { target } : {});
  writeFileSync(file, text(readFileSync(file, "utf8").replace("bindings: []", yaml([binding]))));
  return { studioRoot, root, file, projectId: manifest.projectId, target: binding.target, bytes: readFileSync(file, "utf8") };
}
const asWritten = (text) => `# mine\r\n${text.replaceAll("\n", "\r\n")}# end`;

test("ST-202: the file is replaced in one step with its mode, and nothing else in the directory changes", async (t) => {
  withoutFlushes(t);
  const { studioRoot, root, file, projectId, target, bytes } = await boundProject(t, { text: asWritten });
  writeFileSync(join(root, "project.godot"), "config_version=5\n");
  for (const mode of [0o600, 0o664, 0o755]) {
    writeFileSync(file, bytes);
    chmodSync(file, mode);
    const before = stateOf(studioRoot);
    const preview = await unbindResource({ studioRoot, projectId, target });
    assert.deepEqual([preview.status, preview.isWritten, stateOf(studioRoot)], ["changed", false, before]);
    const done = await unbindResource({ studioRoot, projectId, target, apply: true });
    assert.deepEqual([done.status, done.isWritten, lstatSync(file).mode & 0o7777], ["changed", true, mode]);
    assert.match(readFileSync(file, "utf8"), /^# mine\r\nschemaVersion: 1\r\n[^]*\r\nbindings: \[\]\r\n[^]*\r\n# end$/);
    const changed = Object.entries(stateOf(studioRoot)).filter(([name, state]) => state !== before[name]).map(([name]) => name);
    assert.deepEqual(changed, ["projects/game", "projects/game/project.yaml"]);
    const after = stateOf(studioRoot);
    assert.deepEqual([(await unbindResource({ studioRoot, projectId, target, apply: true })).status, stateOf(studioRoot)], ["unchanged", after]);
  }
  // Whether the new file outlives a power failure is then not known, and that is said.
  writeFileSync(file, bytes);
  let isReplaced = false;
  const restore = onDiskSteps(studioRoot, (step) => {
    isReplaced ||= step.startsWith("rename ");
    if (isReplaced && step === "sync projects/game") throw systemError("EIO");
  });
  const { message } = await assertCodeAsync(unbindResource({ studioRoot, projectId, target, apply: true }), "UNKNOWN").finally(restore);
  assert.deepEqual([message, readFileSync(file, "utf8").includes("bindings: []")], ["project.yaml: The file was replaced, but it is not certain that the new one is on the disk.", true]);
});

test("ST-202: a project.yaml that somebody changes after it was read is left as they made it", async (t) => {
  withoutFlushes(t);
  const { studioRoot, root, file, projectId, target, bytes } = await boundProject(t, { text: asWritten });
  const elsewhere = join(root, "elsewhere");
  writeFileSync(elsewhere, bytes);
  const others = {
    "one more byte": () => writeFileSync(file, `${bytes} `), "one other byte": () => writeFileSync(file, bytes.replace("mine", "Mine")), "nothing": () => writeFileSync(file, ""),
    "gone": () => rmSync(file), "a link to the same bytes": () => { rmSync(file); symlinkSync(elsewhere, file); }, "a directory": () => { rmSync(file); mkdirSync(file); },
  };
  // At the first and at the last step before the new file takes its place.
  for (const [name, change] of Object.entries(others)) for (const at of ["create ", "sync "]) {
    rmSync(file, { recursive: true, force: true });
    writeFileSync(file, bytes);
    let after = null;
    const restore = onDiskSteps(studioRoot, (step) => { if (!after && step.startsWith(at)) { change(); after = Object.entries(stateOf(root)).filter(([entry]) => !entry.includes(".tmp-")); } });
    const error = await assertCodeAsync(unbindResource({ studioRoot, projectId, target, apply: true }), "PLAN_STALE").finally(restore);
    assert.deepEqual([error.details, Object.entries(stateOf(root))], [{ changed: ["manifest"] }, after], `${name}, ${at}`);
  }
  // The same bytes again are no change.
  rmSync(file, { recursive: true, force: true });
  writeFileSync(file, bytes);
  const restore = onDiskSteps(studioRoot, (step) => { if (step.startsWith("sync ") && step.includes("tmp")) writeFileSync(file, bytes); });
  assert.equal((await unbindResource({ studioRoot, projectId, target, apply: true }).finally(restore)).isWritten, true);
});

test("ST-202: a write that fails or is killed at any step leaves the old project.yaml or the new one", async (t) => {
  withoutFlushes(t);
  const target = { libraryId: createId("library"), resourceId: createId("resource") };
  // The IDs differ from one Studio to the next.
  const same = (text) => text.replace(/(studio|prj|bind)_[-0-9a-f]+/g, "$1");
  const projects = new Map();
  const prepare = async () => {
    const made = await boundProject(t, { target, text: asWritten });
    writeFileSync(join(made.root, "project.godot"), "config_version=5\n");
    projects.set(made.studioRoot, made);
    return made.studioRoot;
  };
  const work = (studioRoot) => unbindResource({ studioRoot, projectId: projects.get(studioRoot).projectId, target, apply: true });
  const read = (studioRoot) => same(readFileSync(projects.get(studioRoot).file, "utf8"));
  const sample = await prepare();
  const old = read(sample);
  await work(sample);
  const next = read(sample);
  assert.notEqual(old, next);
  const steps = await assertSurvivesInterruption(t, {
    prepare, work, read, old, next, job: (studioRoot) => ["unbind", { projectId: projects.get(studioRoot).projectId, target, apply: true }],
    verify: (studioRoot, message) => {
      const { root } = projects.get(studioRoot);
      const names = readdirSync(root).filter((name) => ![".studio", "project.godot", "project.yaml"].includes(name));
      // Only a process that was killed leaves its temporary file.
      assert.ok(names.length === 0 || (names.length === 1 && message.startsWith("killed") && /^\.project\.yaml\.tmp-/.test(names[0])), message);
      assert.equal(readFileSync(join(root, "project.godot"), "utf8"), "config_version=5\n", message);
    },
  });
  const [file, temporary] = ["projects/game/project.yaml", "projects/game/.project.yaml.tmp"];
  // The first is of the lock.
  assert.deepEqual(steps, ["sync projects/game", `create ${temporary}`, `write ${temporary}`, `write the rest ${temporary}`, `chmod ${temporary}`, `sync ${temporary}`, `rename ${temporary} ${file}`, "sync projects/game"]);
});
