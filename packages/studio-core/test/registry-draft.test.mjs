// ST-101: from a draft directory to a complete manifest, or to everything that is wrong with it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseDocument, revisionDigest, treeDigest } from "../src/index.ts";
import { validateDraft } from "../src/registry/index.ts";
import { assertCodeAsync, fixtureJson, reverseKeys } from "./helpers.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { KINDS, draftDirectory, manifestOf, stateOf, writeFiles } from "./support/drafts.mjs";
import { faults } from "./support/fs-faults.mjs";

const rules = (findings) => findings.map(({ path, rule }) => `${path} ${rule}`);
async function valid(directory, limits) {
  const report = await validateDraft(directory, limits);
  assert.ok(report.ok, JSON.stringify(report));
  return report;
}
async function problemsOf(directory, limits) {
  const report = await validateDraft(directory, limits);
  assert.equal(report.ok, false);
  assert.equal(report.draft, undefined);
  return rules(report.problems);
}
const digests = async (directory) => {
  const { draft } = await valid(directory);
  return [draft.manifest.treeDigest, draft.revisionDigest];
};

test("P01: a valid draft of every kind becomes a complete manifest, and the draft is not touched", async (t) => {
  for (const kind of Object.keys(KINDS)) {
    const directory = draftDirectory(t, { kind });
    const before = stateOf(directory);
    const { draft, warnings, exclusions, problems } = await valid(directory);
    assert.deepEqual(stateOf(directory), before, kind);
    parseDocument("ResourceManifest", draft.manifest);
    assert.equal(draft.manifest.treeDigest, treeDigest(draft.tree));
    assert.equal(draft.revisionDigest, revisionDigest(draft.manifest));
    assert.deepEqual(draft.tree.entries.map((entry) => entry.path), Object.keys(KINDS[kind].files).sort());
    assert.deepEqual([warnings, problems, rules(exclusions)], [[], [], ["resource.yaml exclude.manifestSource"]]);
  }
});

test("P01: what the spec's table asks of each kind is checked", async (t) => {
  const main = "resource.yaml entrypoint.mainMissing";
  for (const kind of ["skill", "template", "bundle", "workflow"]) {
    const files = { ...KINDS[kind].files, "other.md": "x" };
    assert.deepEqual(await problemsOf(draftDirectory(t, { kind, files, manifest: { entrypoints: { main: "other.md" } } })), [main], kind);
  }
  for (const kind of Object.keys(KINDS)) assert.deepEqual(await problemsOf(draftDirectory(t, { kind, manifest: { entrypoints: {} } })), [main], kind);
  assert.deepEqual(await problemsOf(draftDirectory(t, { kind: "template", files: { "template.yaml": "x" } })), ["files template.filesMissing"]);
  // Only an asset may start from a folder.
  assert.deepEqual(await problemsOf(draftDirectory(t, { kind: "knowledge", files: { "notes/a.md": "x" }, manifest: { entrypoints: { index: "notes" } } })), ["resource.yaml entrypoint.notInTree"]);
  await valid(draftDirectory(t, { kind: "asset", manifest: { entrypoints: { manifest: "sprites/hero.png" } } }));
});

test("P01: resource.yaml is read strictly, and only treeDigest may be missing", async (t) => {
  const text = (changes) => JSON.stringify({ ...manifestOf(), ...changes });
  const cases = {
    "schema.unknownField": text({ colour: "red" }),
    "version.notCanonicalSemver": text({ version: "1.0.0-01" }),
    "schema.pattern": text({ version: "1.0.0+build.5" }),
    "schema.required": JSON.stringify(Object.fromEntries(Object.entries(manifestOf()).filter(([name]) => name !== "license"))),
    "schema.type": text({ dependencies: {} }),
    "version.invalid": "[]",
    "key.duplicate": "schemaVersion: 1\nschemaVersion: 1\n",
    "yaml.tag": "schemaVersion: !!int 1\n",
    "path.unsafe": text({ entrypoints: { skill: "../SKILL.md" } }),
    "range.notNodeSemver": text({ dependencies: [{ type: "required", target: { libraryId: manifestOf().identity.libraryId, resourceId: manifestOf().identity.resourceId }, range: "latest" }] }),
    "input.invalidUnicode": Buffer.from([0x61, 0x3a, 0x20, 0xff]),
  };
  for (const [rule, source] of Object.entries(cases)) {
    const report = await validateDraft(draftDirectory(t, { source }));
    assert.ok(report.problems.some((problem) => problem.rule === rule && problem.path === "resource.yaml"), `${rule}: ${JSON.stringify(report.problems)}`);
    assert.equal(report.error.code, "INVALID_SCHEMA");
  }
  assert.deepEqual(await problemsOf(draftDirectory(t, { source: null })), ["resource.yaml draft.manifestMissing"]);
  assert.deepEqual(await problemsOf(draftDirectory(t, { source: "#".repeat(2 ** 20 + 1) })), ["resource.yaml input.tooLarge"]);
  const broken = await validateDraft(draftDirectory(t, { source: "schemaVersion: 1\nkind: {" }));
  assert.ok(broken.problems[0].line >= 2, "says where");
});

test("P01: a newer schema and an unknown critical extension are told apart from mistakes", async (t) => {
  const newer = await validateDraft(draftDirectory(t, { manifest: { schemaVersion: 2, future: true } }));
  assert.equal(newer.error.code, "UNSUPPORTED_VERSION");
  assert.deepEqual(rules(newer.problems), ["resource.yaml version.unsupported"]);
  const critical = await validateDraft(draftDirectory(t, { manifest: { extensions: { "org.example.lock": { critical: true } } } }));
  assert.equal(critical.error.code, "UNSUPPORTED_CAPABILITY");
  await valid(draftDirectory(t, { manifest: { extensions: { "org.example.note": { critical: false } } } }));
});

test("P01: all problems are reported together, each with its place", async (t) => {
  const files = { "SKILL.md": "x", "CON.txt": "x", ".env": "A=1", "sub/link": "x" };
  const directory = draftDirectory(t, { files, manifest: { entrypoints: { skill: "SKILL.md", other: "gone.md" }, license: { status: "declared", file: "LICENSE" } } });
  rmSync(join(directory, "sub/link"));
  symlinkSync("../SKILL.md", join(directory, "sub/link"));
  const report = await validateDraft(directory);
  assert.deepEqual(rules(report.problems).sort(), [
    ".env secret.fileName", "CON.txt path.reservedName", "resource.yaml entrypoint.notInTree", "resource.yaml license.fileNotInTree", "sub/link file.symlink",
  ]);
  assert.deepEqual(report.problems.filter((problem) => problem.pointer).map((problem) => problem.pointer), ["/entrypoints/other", "/license/file"]);
  assert.ok(!JSON.stringify(report.error).includes("sub/link"), "the public error names rules only");
});

test("P01: a treeDigest in the draft must be the real one", async (t) => {
  const { draft } = await valid(draftDirectory(t));
  const { treeDigest: digest } = draft.manifest;
  assert.equal((await valid(draftDirectory(t, { manifest: { treeDigest: digest } }))).draft.revisionDigest, draft.revisionDigest);
  for (const wrong of [`sha256:${"0".repeat(64)}`, digest.replace(/.$/, (last) => (last === "0" ? "1" : "0"))]) {
    assert.deepEqual(await problemsOf(draftDirectory(t, { manifest: { treeDigest: wrong } })), ["resource.yaml draft.treeDigestMismatch"]);
  }
});

test("P02: the digests are those computed outside this package", async (t) => {
  const golden = fixtureJson("registry/golden.json");
  const { files, emptyDirectories, manifest } = fixtureJson("registry/golden-draft.json");
  const content = Object.fromEntries([...files.map(({ path, text, executable }) => [path, [text, executable ? 0o755 : 0o644]]), ...emptyDirectories.map((path) => [path, null])]);
  const { draft, warnings } = await valid(draftDirectory(t, { files: content, source: JSON.stringify(manifest) }));
  assert.deepEqual(draft.tree.entries.map((entry) => entry.path), golden.paths);
  assert.deepEqual([draft.manifest.treeDigest, draft.revisionDigest], [golden.treeDigest, golden.revisionDigest]);
  assert.deepEqual(rules(warnings), ["assets/later tree.emptyDirectory"]);
});

test("P02: neither the order of creation nor how the YAML is written changes a digest", async (t) => {
  const files = { "SKILL.md": "# Skill\n", "a/1.txt": "1", "a/2.txt": "2", "b.txt": "b", "中文/说明.md": "文" };
  const expected = await digests(draftDirectory(t, { files }));
  const reversed = Object.fromEntries(Object.entries(files).reverse());
  assert.deepEqual(await digests(draftDirectory(t, { files: reversed, source: JSON.stringify(reverseKeys(manifestOf())) })), expected);
  const { identity } = manifestOf();
  const yaml = `# A comment\nversion: "1.0.0"\nkind: skill   # another\nschemaVersion: 1\nidentity: {slug: sample, libraryId: ${identity.libraryId},\n  resourceId: ${identity.resourceId}}\nmetadata:\n  description: ''\n  name: >-\n    Sample\n  tags: []\nentrypoints:\n  skill: 'SKILL.md'\ndependencies: []\npermissionsRequested: []\nlicense:\n  expression: MIT\n  status: declared\n`;
  for (const source of [yaml, yaml.replaceAll("\n", "\r\n"), `\ufeff${yaml}`]) assert.deepEqual(await digests(draftDirectory(t, { files, source })), expected);
  // Names the sort order and the disk may disagree about do not matter either, nor do other permission bits.
  assert.deepEqual(await digests(draftDirectory(t, { files: { ...files, "b.txt": ["b", 0o600] } })), expected);
});

test("P02: one byte, a path or the executable bit does change them", async (t) => {
  const files = { "SKILL.md": "# Skill\n", "a.txt": "a" };
  const seen = new Set([(await digests(draftDirectory(t, { files }))).join()]);
  const variants = [
    { ...files, "a.txt": "b" }, { ...files, "a.txt": "a\n" }, { ...files, "a.txt": ["a", 0o755] }, { "SKILL.md": files["SKILL.md"], "b.txt": "a" },
    { "SKILL.md": files["SKILL.md"], "a/a.txt": "a" }, { ...files, "extra.txt": "" }, { ...files, extra: null },
  ];
  for (const variant of variants) {
    const both = await digests(draftDirectory(t, { files: variant }));
    assert.ok(!seen.has(both.join()), JSON.stringify(variant));
    seen.add(both.join());
  }
  // The manifest alone: another revision of the same tree.
  const [tree, revision] = await digests(draftDirectory(t, { files, manifest: { version: "1.0.1" } }));
  assert.ok([...seen][0].startsWith(tree) && ![...seen][0].endsWith(revision));
});

test("P03: links, devices and unportable names are refused, and nothing outside is read", async (t) => {
  const base = temporaryDirectory(t);
  writeFiles(base, { "outside/secret.txt": "TOP SECRET" });
  const refusals = {
    "file.symlink": (at) => symlinkSync(join(base, "outside/secret.txt"), at("link")),
    "file.symlink ": (at) => symlinkSync(join(base, "outside"), at("link")),
    "file.symlink  ": (at) => symlinkSync("SKILL.md", at("link")),
    "file.symlink   ": (at) => symlinkSync("nowhere", at("link")),
    "file.hardLink": (at) => linkSync(join(base, "outside/secret.txt"), at("link")),
    "file.special": (at) => execFileSync("mkfifo", [at("link")]),
  };
  const opened = [];
  faults(t, { open: (real, path, ...rest) => { opened.push(String(path)); return real(path, ...rest); } });
  for (const [rule, plant] of Object.entries(refusals)) {
    const directory = draftDirectory(t);
    plant((name) => join(directory, name));
    assert.deepEqual(await problemsOf(directory), [`link ${rule.trim()}`]);
  }
  assert.deepEqual(opened.filter((path) => path.includes("outside") || path.endsWith("/link")), []);

  const setuid = draftDirectory(t);
  chmodSync(join(setuid, "scripts/run.sh"), 0o4755);
  assert.deepEqual(await problemsOf(setuid), ["scripts/run.sh file.specialMode"]);
  // Both a file system may hold and another may merge.
  assert.deepEqual((await problemsOf(draftDirectory(t, { files: { ...KINDS.skill.files, "ı.txt": "1", "i.txt": "2" } }))).map((line) => line.split(" ")[1]), ["path.collision"]);
  for (const [name, rule] of [["e\u0301.txt", "path.notNfc"], ["a\u202egnp.exe", "path.bidiControl"], ["nul/x.txt", "path.reservedName"], ["ab:c", "path.forbiddenCharacter"], ["dot.", "path.trailingDotOrSpace"], ["a\nb", "path.controlCharacter"], ["a\\b", "path.backslash"]]) {
    assert.deepEqual(await problemsOf(draftDirectory(t, { files: { ...KINDS.skill.files, [name]: "x" } })), [`${name.split("/")[0]} ${rule}`]);
  }
  // resource.yaml gets no exception.
  const linked = draftDirectory(t, { source: null });
  writeFileSync(join(base, "resource.yaml"), JSON.stringify(manifestOf()));
  symlinkSync(join(base, "resource.yaml"), join(linked, "resource.yaml"));
  assert.deepEqual(await problemsOf(linked), ["resource.yaml file.symlink"]);
  // The draft directory itself was named by the caller, link or not.
  const good = draftDirectory(t);
  symlinkSync(good, join(base, "to-draft"));
  await valid(join(base, "to-draft"));
});

test("P03: names that differ only by case are refused where the disk keeps them apart", async (t) => {
  const directory = draftDirectory(t, { files: { ...KINDS.skill.files, "Notes.md": "1" } });
  writeFileSync(join(directory, "notes.md"), "2");
  const report = await validateDraft(directory);
  // A disk that merges them holds one file, which is no problem.
  if (report.ok) assert.equal(report.draft.tree.entries.filter((entry) => /^notes/i.test(entry.path)).length, 1);
  else assert.deepEqual(rules(report.problems), ["notes.md path.collision"]);
});

test("P03: limits on size, count and depth hold before anything large is read", async (t) => {
  const files = { "SKILL.md": "12345", "a/b/c.txt": "123" };
  const directory = draftDirectory(t, { files });
  const exact = { maxEntries: 5, maxDepth: 3, maxFileBytes: 5, maxTotalBytes: 8 };
  await valid(directory, exact);
  assert.deepEqual(await problemsOf(directory, { ...exact, maxFileBytes: 4 }), ["SKILL.md file.tooLarge"]);
  assert.deepEqual(await problemsOf(directory, { ...exact, maxTotalBytes: 7 }), [" draft.tooLarge"]);
  assert.deepEqual(await problemsOf(directory, { ...exact, maxDepth: 2 }), ["a/b/c.txt draft.tooDeep"]);
  for (const maxEntries of [4, 2, 0]) assert.ok((await problemsOf(directory, { ...exact, maxEntries })).some((line) => line.endsWith("draft.tooManyEntries")), String(maxEntries));
  const huge = draftDirectory(t, { files: { ...files, "huge.bin": "" } });
  truncateSync(join(huge, "huge.bin"), 2 ** 40);
  assert.deepEqual(await problemsOf(huge), ["huge.bin file.tooLarge"]);
});

test("P03: a file or folder that cannot be read is a problem, not a missing entry", { skip: process.getuid?.() === 0 && "root reads everything" }, async (t) => {
  const directory = draftDirectory(t, { files: { ...KINDS.skill.files, "locked.txt": "x", "closed/a.txt": "x", "listed/a.txt": "x" } });
  chmodSync(join(directory, "locked.txt"), 0);
  chmodSync(join(directory, "closed"), 0);
  // Its names can be read, but nothing about them.
  chmodSync(join(directory, "listed"), 0o444);
  try {
    assert.deepEqual(await problemsOf(directory), ["closed file.unreadable", "listed/a.txt file.unreadable", "locked.txt file.unreadable"]);
  } finally {
    for (const name of ["closed", "listed"]) chmodSync(join(directory, name), 0o755);
  }
});

test("ST-101: whatever is left out is listed, and changes no digest", async (t) => {
  const expected = await digests(draftDirectory(t));
  const extra = {
    ".git/config": "x", ".git/objects/ab": "x", ".DS_Store": "x", "scripts/.DS_Store": "x", "scripts/._run.sh": "x", "Thumbs.db": "x", "scripts/desktop.ini": "x",
    ".studio/state.json": "x", ".hg/x": "x", ".svn/x": "x",
  };
  const directory = draftDirectory(t, { files: { ...KINDS.skill.files, ...extra } });
  // Never looked at, so not even this is a problem.
  symlinkSync("/", join(directory, ".git/root"));
  const report = await valid(directory);
  assert.deepEqual([report.draft.manifest.treeDigest, report.draft.revisionDigest], expected);
  assert.deepEqual(rules(report.exclusions), [
    ".DS_Store exclude.systemFile", ".git exclude.versionControl", ".hg exclude.versionControl", ".studio exclude.studioState", ".svn exclude.versionControl",
    "Thumbs.db exclude.systemFile", "resource.yaml exclude.manifestSource", "scripts/.DS_Store exclude.systemFile", "scripts/._run.sh exclude.systemFile", "scripts/desktop.ini exclude.systemFile",
  ]);
  // Only the draft's own manifest is special, and other dot files are content.
  const kept = await valid(draftDirectory(t, { files: { ...KINDS.skill.files, "sub/resource.yaml": "x", ".gitignore": "x", ".env.example": "A=" } }));
  assert.deepEqual(kept.draft.tree.entries.map((entry) => entry.path), [".env.example", ".gitignore", "SKILL.md", "scripts/run.sh", "sub/resource.yaml"]);
  assert.deepEqual(await problemsOf(draftDirectory(t, { files: { ...KINDS.skill.files, ".DS_Store": "x" }, manifest: { license: { status: "declared", file: ".DS_Store" } } })), ["resource.yaml license.fileNotInTree"]);
});

test("ST-101: likely secrets stop the draft, wherever they are", async (t) => {
  for (const name of [".env", ".ENV", ".env.local", "config/.env.production", ".envrc", "id_rsa", "keys/id_ed25519", ".npmrc", ".netrc", "cert.p12", "release.keystore", "service-account-prod.json", ".aws/credentials", ".ssh/config"]) {
    const [first] = await problemsOf(draftDirectory(t, { files: { ...KINDS.skill.files, [name]: "x" } }));
    assert.match(first, / secret\.fileName$/, name);
  }
  // Put together here, so that this file holds no key header itself.
  const header = ["-----BEGIN RSA PRIV", "ATE KEY-----\nMIIE"].join("");
  const spots = [header, `{"key": "${header.replace("\n", "\\n")}"}`, `${"x".repeat(256 * 1024 - 20)}${header}`, `${"x".repeat(256 * 1024 + 5)}${header}`];
  for (const text of spots) assert.deepEqual(await problemsOf(draftDirectory(t, { files: { ...KINDS.skill.files, "notes.txt": text } })), ["notes.txt secret.privateKey"]);
  assert.deepEqual(await problemsOf(draftDirectory(t, { manifest: { metadata: { name: "x", description: header, tags: [] } } })), ["resource.yaml secret.privateKey"]);
  await valid(draftDirectory(t, { files: { ...KINDS.skill.files, "cert.pem": "-----BEGIN CERTIFICATE-----\n", "about.md": "A PRIVATE KEY is secret. id_rsa.pub" } }));
});

test("R04: an unknown license is a warning, apart from the problems", async (t) => {
  const warningsFor = async (license) => rules((await valid(draftDirectory(t, { manifest: { license } }))).warnings);
  assert.deepEqual(await warningsFor({ status: "unknown" }), ["resource.yaml license.unknown"]);
  assert.deepEqual(await warningsFor({ status: "declared" }), ["resource.yaml license.declaredWithoutTerms"]);
  assert.deepEqual(await warningsFor({ status: "declared", expression: "MIT" }), []);
});

/** Runs `change` once, right after the draft's file `name` was opened for reading. */
function whenOpened(t, name, change) {
  let isDone = false;
  return faults(t, {
    open: async (real, path, ...rest) => {
      const handle = await real(path, ...rest);
      if (!isDone && String(path).endsWith(`/draft/${name}`)) {
        isDone = true;
        change(String(path).slice(0, -name.length));
      }
      return handle;
    },
  });
}

test("P03: a draft that changes while it is read gives an error, never a mixed tree", async (t) => {
  const files = { "SKILL.md": "# Skill\n", "a.txt": "aaaa", "b.txt": "bbbb", "sub/c.txt": "cccc" };
  const outside = temporaryDirectory(t);
  writeFiles(outside, { "c.txt": "evil", "secret.txt": "evil" });
  const replaceBySymlink = (path, target) => { renameSync(path, `${path}.old`); symlinkSync(target, path); };
  const changes = {
    "same length, being read": ["b.txt", (at) => writeFileSync(join(at, "b.txt"), "BBBB")],
    "already read": ["b.txt", (at) => writeFileSync(join(at, "a.txt"), "AAAA")],
    "not read yet": ["a.txt", (at) => writeFileSync(join(at, "b.txt"), "BBBB")],
    "grows": ["b.txt", (at) => writeFileSync(join(at, "b.txt"), "x".repeat(100_000))],
    "shrinks": ["b.txt", (at) => truncateSync(join(at, "b.txt"), 1)],
    "mode": ["b.txt", (at) => chmodSync(join(at, "a.txt"), 0o755)],
    "deleted": ["a.txt", (at) => rmSync(join(at, "b.txt"))],
    "added": ["b.txt", (at) => writeFileSync(join(at, "new.txt"), "x")],
    "added folder": ["b.txt", (at) => mkdirSync(join(at, "new"))],
    "added symlink": ["b.txt", (at) => symlinkSync(join(outside, "secret.txt"), join(at, "new"))],
    "replaced by its equal": ["b.txt", (at) => { writeFileSync(join(at, "x"), "aaaa"); renameSync(join(at, "x"), join(at, "a.txt")); }],
    "resource.yaml": ["b.txt", (at) => writeFileSync(join(at, "resource.yaml"), JSON.stringify(manifestOf("skill", { version: "9.0.0" })))],
    "file becomes a symlink": ["a.txt", (at) => replaceBySymlink(join(at, "b.txt"), join(outside, "secret.txt"))],
    "folder becomes a symlink": ["b.txt", (at) => replaceBySymlink(join(at, "sub"), outside)],
  };
  for (const [name, [trigger, change]] of Object.entries(changes)) {
    const directory = draftDirectory(t, { files });
    const restore = whenOpened(t, trigger, change);
    const error = await validateDraft(directory).then((report) => assert.fail(`${name}: ${JSON.stringify(report)}`), (reason) => reason);
    restore();
    assert.equal(error.code, "PLAN_STALE", `${name}: ${error.stack}`);
    assert.ok(!JSON.stringify(error).includes(directory));
  }
});

test("P03: a folder swapped for a link just while it is listed does not lend its names", async (t) => {
  const outside = temporaryDirectory(t);
  writeFiles(outside, { "private-name.txt": "x" });
  const directory = draftDirectory(t);
  faults(t, {
    opendir: async (real, path, ...rest) => {
      if (String(path).endsWith("/scripts")) {
        renameSync(path, `${path}.old`);
        symlinkSync(outside, path);
      }
      return real(path, ...rest);
    },
  });
  await assertCodeAsync(validateDraft(directory), "PLAN_STALE");
});

test("P03: a draft that is not there or not a directory is an error", async (t) => {
  const directory = draftDirectory(t);
  for (const path of [join(directory, "none"), join(directory, "SKILL.md")]) await assertCodeAsync(validateDraft(path), "NOT_FOUND_OR_DENIED");
});

test("ST-101: a large file is hashed without being held in memory", (t) => {
  const directory = draftDirectory(t, { files: { ...KINDS.skill.files, "large.bin": "" } });
  truncateSync(join(directory, "large.bin"), 200 * 2 ** 20);
  // In a process of its own: only there is the peak this file's.
  const script = `
    import { validateDraft } from ${JSON.stringify(new URL("../src/registry/index.ts", import.meta.url).href)};
    const before = process.resourceUsage().maxRSS;
    const { draft } = await validateDraft(process.argv[1]);
    console.log(JSON.stringify([draft.tree.entries.find((entry) => entry.path === "large.bin").sizeBytes, (process.resourceUsage().maxRSS - before) / 1024]));`;
  const output = execFileSync(process.execPath, ["--no-warnings", "--experimental-strip-types", "--input-type=module", "-e", script, directory], { encoding: "utf8", cwd: fileURLToPath(new URL("..", import.meta.url)) });
  const [size, grownMegabytes] = JSON.parse(output);
  assert.equal(size, 200 * 2 ** 20);
  assert.ok(grownMegabytes < 120, `grew by ${grownMegabytes} MB`);
});
