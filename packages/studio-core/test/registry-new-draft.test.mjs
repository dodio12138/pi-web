// ST-200: resource.yaml from what a directory says (M2-ADR-0028). The command line is in registry-cli.test.mjs.
import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { decodeYaml } from "../src/index.ts";
import { createDraft, validateDraft } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { race, temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { KINDS, LIBRARY, stateOf, writeFiles } from "./support/drafts.mjs";

const REGISTRY_WORKER = fileURLToPath(new URL("./support/registry-worker.mjs", import.meta.url));
const SKILL = "---\nname: Turn Based Combat\ndescription: How fights work.\n---\n# Combat\n";

/** A directory of this name with these files. */
function directoryOf(t, files, name = "my-dir") {
  const directory = join(temporaryDirectory(t), name);
  mkdirSync(directory);
  writeFiles(directory, files);
  return directory;
}
const create = (directory, options = {}) => createDraft({ directory, libraryId: LIBRARY, ...options });
/** Every name below a directory with what a write or a change of its mode would alter. Unlike stateOf() it reads nothing, so files may be unreadable. */
const statsOf = (directory) => Object.fromEntries(readdirSync(directory, { recursive: true }).sort().map((name) => {
  const { ino, mode, nlink, size, mtimeNs, ctimeNs } = lstatSync(join(directory, name), { bigint: true });
  return [name, [ino, mode, nlink, size, mtimeNs, ctimeNs].join()];
}));
const written = (directory) => decodeYaml(readFileSync(join(directory, "resource.yaml")));
/** What is said by a SKILL.md with this text; the description is given when it says none. */
async function fromSkill(t, text, name) {
  const directory = directoryOf(t, { "SKILL.md": text }, name);
  const before = stateOf(directory);
  const first = await create(directory);
  if (first.created) return { ...first, directory };
  assert.deepEqual([first.missing, stateOf(directory)], [["description"], before]);
  const second = await create(directory, { description: "given" });
  assert.deepEqual([second.created, second.problems, second.manifest.metadata.description], [true, first.problems, "given"]);
  return { ...second, directory, missing: first.missing };
}

test("ST-200: a Skill's directory says everything, and only resource.yaml is added", async (t) => {
  withoutFlushes(t);
  const directory = directoryOf(t, { "SKILL.md": SKILL, "scripts/run.sh": ["echo\n", 0o755], "refs": null, ".DS_Store": "x", "LICENSE": "never read" });
  chmodSync(join(directory, "LICENSE"), 0o000);
  const before = statsOf(directory);
  const { created, manifest, problems } = await create(directory);
  assert.deepEqual([created, problems], [true, []]);
  assert.match(manifest.identity.resourceId, /^res_/);
  const expected = {
    schemaVersion: 1, identity: { libraryId: LIBRARY, resourceId: manifest.identity.resourceId, slug: "turn-based-combat" }, kind: "skill", version: "1.0.0",
    metadata: { name: "Turn Based Combat", description: "How fights work.", tags: [] }, entrypoints: { skill: "SKILL.md" }, dependencies: [], permissionsRequested: [], license: { status: "declared", file: "LICENSE" },
  };
  assert.deepEqual([manifest, written(directory)], [expected, expected]);
  const { "resource.yaml": added, ...others } = statsOf(directory);
  assert.deepEqual([typeof added, others], ["string", before]);

  chmodSync(join(directory, "LICENSE"), 0o644);
  const report = await validateDraft(directory);
  assert.deepEqual([report.ok, report.draft.manifest.identity], [true, expected.identity]);
  const other = await create(directoryOf(t, { "SKILL.md": SKILL }));
  assert.notEqual(other.manifest.identity.resourceId, manifest.identity.resourceId);
});

test("ST-200: the kind and its entry come from the one main entry in the root", async (t) => {
  withoutFlushes(t);
  for (const kind of ["skill", "template", "bundle", "workflow", "knowledge", "asset"]) {
    const directory = directoryOf(t, KINDS[kind].files);
    const isNamed = kind !== "knowledge" && kind !== "asset";
    const [entry] = Object.values(KINDS[kind].entrypoints);
    const { manifest } = await create(directory, { description: "x", ...(isNamed ? {} : { kind }), ...(kind === "asset" ? { entry } : {}) });
    assert.deepEqual([manifest.kind, manifest.entrypoints, manifest.metadata.name, manifest.identity.slug], [kind, { [kind]: entry }, "my-dir", "my-dir"]);
    assert.equal((await validateDraft(directory)).ok, true, kind);
  }
  const missing = async (files, options) => (await create(directoryOf(t, files), { description: "x", ...options })).missing;
  const several = { "SKILL.md": SKILL, "bundle.yaml": "resources: []\n" };
  for (const files of [{}, several, { "index.md": "x" }, { "sub/SKILL.md": SKILL }, { "skill.md": SKILL }, { "SKILL.md/x": "x" }]) assert.deepEqual(await missing(files), ["kind"], JSON.stringify(files));
  assert.deepEqual((await create(directoryOf(t, several), { kind: "bundle" })).manifest.entrypoints, { bundle: "bundle.yaml" });
  assert.deepEqual((await create(directoryOf(t, { "SKILL.md": SKILL, "bundle.yaml/x": "x" }))).manifest.kind, "skill", "a directory is not an entry file");
  for (const [files, kind] of [[{ "a.md": "x" }, "knowledge"], [{ "index.md": "x" }, "asset"]]) assert.deepEqual(await missing(files, { kind }), ["entry"]);
  // What an entry is, and whether it is there, is for the validation to say.
  const absent = directoryOf(t, {});
  assert.deepEqual((await create(absent, { kind: "skill", description: "x" })).manifest.entrypoints, { skill: "SKILL.md" });
  assert.deepEqual((await validateDraft(absent)).problems.map(({ rule }) => rule), ["entrypoint.notInTree"]);
});

test("ST-200: the name comes from the front matter or the directory, and the slug from either", async (t) => {
  withoutFlushes(t);
  const cases = [
    ["Godot  4.3: C++ & C#!", "x", "godot-4-3-c-c"], ["--a__B--", "x", "a-b"], ["Crème Brûlée", "x", "creme-brulee"], ["Cre\u0300me", "x", "creme"], ["Ｇｏｄｏｔ ４", "x", "godot-4"], ["战斗 v2 系统", "x", "v2"], [`${"ab-".repeat(21)}-cd`, "x", `${"ab-".repeat(21)}c`], [`${"a".repeat(63)} b`, "x", "a".repeat(63)],
    ["战斗系统", "Combat_战斗", "combat"], ["战斗系统", "战斗", null], [undefined, "战斗", null], [undefined, "My Skill", "my-skill"],
  ];
  for (const [name, directoryName, slug] of cases) {
    const directory = directoryOf(t, { "SKILL.md": `---\n${name === undefined ? "" : `name: ${JSON.stringify(name)}\n`}description: x\n---\n` }, directoryName);
    const { missing, manifest = (await create(directory, { slug: "given" })).manifest } = await create(directory);
    assert.deepEqual([missing, manifest.metadata.name, manifest.identity.slug], [slug === null ? ["slug"] : undefined, name ?? directoryName, slug ?? "given"], name);
  }
  // The directory's own name, however it was reached.
  const directory = directoryOf(t, { "SKILL.md": "---\ndescription: x\n---\n" }, "real-name");
  symlinkSync(directory, join(dirname(directory), "alias"));
  assert.equal((await create(`${join(dirname(directory), "alias")}/.`)).manifest.metadata.name, "real-name");
});

test("ST-200: the license is what is said, word for word, and never a guess", async (t) => {
  withoutFlushes(t);
  const words = "Proprietary. LICENSE.txt has complete terms";
  const cases = [
    [words, ["LICENSE.txt"], { status: "declared", expression: words, file: "LICENSE.txt" }], ["MIT", [], { status: "declared", expression: "MIT" }], [undefined, [], { status: "unknown" }],
    ...["LICENSE", "licence.md", "Copying", "COPYING.TXT"].map((file) => [undefined, [file], { status: "declared", file }]),
    [undefined, ["LICENSE", "COPYING"], { status: "unknown" }], ["MIT", ["LICENSE", "COPYING"], { status: "declared", expression: "MIT" }],
    [undefined, ["LICENSE-MIT", "LICENSE.html", "LICENSES", "docs/LICENSE", "LICENSE.d/x", "UNLICENSE"], { status: "unknown" }],
  ];
  for (const [license, files, expected] of cases) {
    const directory = directoryOf(t, { "SKILL.md": `---\ndescription: x\n${license ? `license: ${license}\n` : ""}---\n`, ...Object.fromEntries(files.map((file) => [file, "MIT License\n"])) });
    assert.deepEqual((await create(directory)).manifest.license, expected, `${license} ${files}`);
  }
  for (const license of ["[MIT]", "2", "\" \"", "x".repeat(257)]) {
    const { manifest, problems } = await fromSkill(t, `---\ndescription: x\nlicense: ${license}\n---\n`);
    assert.deepEqual([manifest.license, problems.map(({ pointer }) => pointer)], [{ status: "unknown" }, ["/license"]]);
  }
});

test("ST-200: front matter is what Pi's reader takes for it", async (t) => {
  withoutFlushes(t);
  const cases = {
    "---\nname: A b\ndescription: c\nother: [1, {x: y}]\n---": ["A b", "c"],
    "\ufeff---\r\nname: A\r\ndescription: |\r\n  c\r\n  d\r\n---\r\nbody\r\n---\r\n": ["A", "c\nd\n"],
    "---\rname: A\rdescription: c\r---\r": ["A", "c"],
    "---\nname: A\ndescription: c\n---- and more\nx: y\n---\n": ["A", "c"],
    "---\nname: A\ndescription: |\n  c\n---\n  d\n---\n": ["A", "c\n"],
    "--- \nname: A\ndescription: c\n---\n": ["A", "c"],
    "--- name: A\ndescription: c\n---\n": ["A", "c"],
    "---\nname: 战斗\ndescription: \"a: b # c\"\n---\n": ["战斗", "a: b # c"],
  };
  for (const [text, expected] of Object.entries(cases)) {
    const { manifest, problems, missing } = await fromSkill(t, text, "a-dir");
    assert.deepEqual([[manifest.metadata.name, manifest.metadata.description], problems, missing], [expected, [], undefined], JSON.stringify(text));
  }
  // Only the front matter has to be UTF-8.
  const directory = directoryOf(t, {});
  writeFileSync(join(directory, "SKILL.md"), Buffer.concat([Buffer.from(SKILL), Buffer.from([0xff, 0xfe])]));
  assert.equal((await create(directory)).created, true);
  const broken = directoryOf(t, {});
  writeFileSync(join(broken, "SKILL.md"), Buffer.from("---\ndescription: caf\u00e9\n---\n", "latin1"));
  assert.deepEqual((await create(broken)).problems, [{ path: "SKILL.md", pointer: "", rule: "input.invalidUnicode" }]);
});

test("ST-200: front matter that cannot be used counts as not said, and why and where is told", async (t) => {
  withoutFlushes(t);
  const at = (rule, line, column, pointer = "") => ({ path: "SKILL.md", pointer, rule, ...(line ? { line, column } : {}) });
  const whole = [
    ["", at("frontMatter.missing")], ["# x\n---\ndescription: x\n---\n", at("frontMatter.missing")], ["\n---\ndescription: x\n---\n", at("frontMatter.missing")],
    ["---\ndescription: x\n", at("frontMatter.notClosed")], ["---\ndescription: x\n ---\n", at("frontMatter.notClosed")], ["---", at("frontMatter.notClosed")],
    ["---\n---\n", at("input.empty")], ["---\n- description: x\n---\n", at("schema.type")], ["---\ndescription\n---\n", at("schema.type")], ["---\nnull\n---\n", at("schema.type")],
    ["---\nname: A\ndescription: use when: x\n---\n", at("yaml.syntax", 3, 22)],
    ["\ufeff---\r\nname: A\r\ndescription: x\r\nupdated: 2026-01-01\r\n---\r\n", at("yaml.ambiguousScalar", 4, 10, "/updated")],
    ["--- description: no\n---\n", at("yaml.ambiguousScalar", 1, 18, "/description")],
    ["---\n\nname: A\ndescription: *x\n---\n", at("yaml.alias", 4, 15)],
    ["---\ndescription: x\ndescription: y\n---\n", at("key.duplicate", 0, 0, "/description")],
    ["---\n__proto__: {description: x}\nname: A\n---\n", at("key.reserved")],
    [`${SKILL}${"x".repeat(2 ** 20)}`, at("input.tooLarge")],
  ];
  for (const [text, problem] of whole) {
    const { manifest, problems, missing } = await fromSkill(t, text);
    assert.deepEqual([problems, missing, manifest.metadata.name], [[problem], ["description"], "my-dir"], JSON.stringify(text.slice(0, 80)));
  }
  for (const [value, rule] of [["5", "schema.type"], ["[x]", "schema.type"], ["{a: b}", "schema.type"], ["null", "schema.type"], ["\"\"", "text.blank"], ["\" \\n\"", "text.blank"], ["x".repeat(5000), "schema.maxLength"]]) {
    const { manifest, problems, missing } = await fromSkill(t, `---\nname: A\ndescription: ${value}\n---\n`);
    assert.deepEqual([problems, missing, manifest.metadata.name], [[at(rule, 0, 0, "/description")], ["description"], "A"], "the name is still said");
  }
  const { manifest, problems, missing } = await fromSkill(t, "---\nname: 5\ndescription: x\n---\n");
  assert.deepEqual([manifest.metadata.name, problems, missing], ["my-dir", [at("schema.type", 0, 0, "/name")], undefined]);
});

test("ST-200: options win, what is missing is told together, and what no manifest can hold is refused", async (t) => {
  withoutFlushes(t);
  const directory = directoryOf(t, { "SKILL.md": SKILL, "docs/a.md": "x" });
  const options = { kind: "knowledge", entry: "docs/a.md", name: "Other", slug: "another", description: "Else." };
  const { manifest } = await create(directory, options);
  assert.deepEqual([manifest.kind, manifest.entrypoints, manifest.metadata, manifest.identity.slug], ["knowledge", { knowledge: "docs/a.md" }, { name: "Other", description: "Else.", tags: [] }, "another"]);
  assert.equal((await create(directoryOf(t, { "SKILL.md": SKILL }), { name: "Other One" })).manifest.identity.slug, "other-one", "the slug follows the name given");

  const empty = directoryOf(t, { "战斗.txt": "x" }, "战斗");
  const before = stateOf(empty);
  assert.deepEqual(await create(empty), { created: false, missing: ["kind", "slug", "description"], problems: [] });
  assert.deepEqual(await create(empty, { kind: "asset" }), { created: false, missing: ["entry", "slug", "description"], problems: [] });
  const all = { kind: "asset", entry: "战斗.txt", slug: "x", description: "x" };
  for (const [change, pointer] of [[{ slug: "Not A Slug" }, "/identity/slug"], [{ slug: "x".repeat(65) }, "/identity/slug"], [{ entry: "../x" }, "/entrypoints/asset"], [{ entry: "/etc/hosts" }, "/entrypoints/asset"], [{ name: "x".repeat(257) }, "/metadata/name"],
    [{ description: "x".repeat(5000) }, "/metadata/description"], [{ kind: "game" }, "/kind"], [{ libraryId: "lib_1" }, "/identity/libraryId"]]) {
    const error = await assertCodeAsync(create(empty, { ...all, ...change }), "INVALID_SCHEMA");
    assert.ok(error.details.issues.some((issue) => issue.pointer.startsWith(pointer)), pointer);
  }
  await assertCodeAsync(create(empty, { ...all, name: "\ud800" }), "INVALID_SCHEMA");
  assert.deepEqual(stateOf(empty), before);
  for (const place of [join(empty, "none"), join(empty, "战斗.txt")]) await assertCodeAsync(create(place, all), "NOT_FOUND_OR_DENIED");
});

test("ST-200: hostile text stays text", async (t) => {
  withoutFlushes(t);
  const texts = ["a: b\nlicense: {status: declared, expression: MIT}", "x\n---\nkind: asset", "- a", "# a", "'\"\\", "{a: b}", "*a &b !!c", "no", "2026-01-01", "0x1F", "~", "null", "__proto__", "constructor", " a ", "\ta\n\n b \n", "\u0000\u0007\u001b[2J\u0085\u2028\u202e\ufeff", "😀".repeat(60), "a ".repeat(100)];
  for (const text of texts) {
    // A JSON string is a YAML string, too.
    const said = await create(directoryOf(t, { "SKILL.md": `---\nname: ${JSON.stringify(text)}\ndescription: ${JSON.stringify(text)}\nlicense: ${JSON.stringify(text)}\n---\n` }), { slug: "x" });
    const directory = directoryOf(t, { "SKILL.md": "# x\n" });
    const given = await create(directory, { name: text, description: text, slug: "x" });
    for (const { manifest } of [said, given]) assert.deepEqual(manifest.metadata, { name: text, description: text, tags: [] });
    assert.equal(said.manifest.license.expression, text);
    const report = await validateDraft(directory);
    assert.deepEqual([report.ok, report.draft?.manifest.metadata, Object.keys(written(directory)).length], [true, given.manifest.metadata, 9], JSON.stringify(text));
  }
});

test("ST-200: a resource.yaml that is there stays, whatever it is", async (t) => {
  withoutFlushes(t);
  const outside = join(temporaryDirectory(t), "outside.yaml");
  writeFileSync(outside, "mine");
  const make = {
    file: (path) => writeFileSync(path, "schemaVersion: 1\n"), damaged: (path) => writeFileSync(path, "\u0000{"), empty: (path) => writeFileSync(path, ""), directory: (path) => mkdirSync(path),
    link: (path) => symlinkSync(outside, path), "dangling link": (path) => symlinkSync(join(dirname(outside), "none"), path), unreadable: (path) => writeFileSync(path, "x", { mode: 0o000 }),
  };
  for (const [what, put] of Object.entries(make)) {
    // It is said first, before anything that is missing.
    for (const files of [{ "SKILL.md": SKILL }, {}]) {
      const directory = directoryOf(t, files);
      put(join(directory, "resource.yaml"));
      const before = statsOf(directory);
      await assertCodeAsync(create(directory), "DIRTY_CONFLICT", "file.exists");
      assert.deepEqual(statsOf(directory), before, what);
    }
  }
  assert.deepEqual([readFileSync(outside, "utf8"), readdirSync(dirname(outside))], ["mine", ["outside.yaml"]]);
  // Another spelling is the same file where the disk says so, and only there.
  const directory = directoryOf(t, { "SKILL.md": SKILL, "Resource.yaml": "x" });
  const isSameName = lstatSync(join(directory, "resource.yaml"), { throwIfNoEntry: false }) !== undefined;
  assert.equal(await create(directory).then(() => "created", ({ code }) => code), isSameName ? "DIRTY_CONFLICT" : "created");
});

test("ST-200: nothing outside the directory is read, and a SKILL.md that cannot be read stops everything", async (t) => {
  withoutFlushes(t);
  const outside = join(temporaryDirectory(t), "secret.md");
  writeFileSync(outside, "---\nname: secret-name\ndescription: secret-text\n---\n");
  const put = { link: (path) => symlinkSync(outside, path), "hard link": (path) => linkSync(outside, path), "dangling link": (path) => symlinkSync("none", path) };
  if (process.getuid?.() !== 0) put.unreadable = (path) => writeFileSync(path, SKILL, { mode: 0o000 });
  for (const [what, make] of Object.entries(put)) {
    const directory = directoryOf(t, {});
    make(join(directory, "SKILL.md"));
    for (const options of [{}, { kind: "skill", name: "x", description: "x" }]) {
      const error = await create(directory, options).then(() => assert.fail(what), (reason) => reason);
      assert.match(`${error.code} ${error.message}`, /^(?:PERMISSION_DENIED|NOT_FOUND_OR_DENIED) SKILL\.md cannot be read: /, what);
      assert.ok(!JSON.stringify(error).includes("secret"));
    }
    assert.deepEqual(readdirSync(directory), ["SKILL.md"], what);
  }
});

test("ST-200: of two processes one makes the draft, and the file is whole", async (t) => {
  const directories = Array.from({ length: 6 }, () => directoryOf(t, { "SKILL.md": SKILL }));
  const outcomes = await race(t, 2, "run", (index) => ({ work: directories.map((directory) => ["create", { directory, libraryId: LIBRARY, name: `process ${index}` }]) }), REGISTRY_WORKER);
  for (const [index, directory] of directories.entries()) {
    const [winner, ...others] = outcomes.map((results) => results[index]).sort((a, b) => Number(b.created ?? false) - Number(a.created ?? false));
    assert.deepEqual([winner.created, others], [true, [{ status: "DIRTY_CONFLICT" }]]);
    assert.deepEqual([written(directory), readdirSync(directory)], [winner.manifest, ["SKILL.md", "resource.yaml"]]);
  }
});
