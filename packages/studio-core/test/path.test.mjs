import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertRelativePath, assertSupportedPlatform, foldPath, pathBelow, pathSetIssues, readFileInsideRoot, relativePathProblem, resolveInsideRoot } from "../src/index.ts";
import { assertCode, assertCodeAsync } from "./helpers.mjs";
import { patchFs } from "./support/fs-faults.mjs";

test("M0-P04: ordinary paths pass", () => {
  for (const path of [
    "a", "SKILL.md", "assets/studio/pixel", ".gitignore", "a/.hidden", "..a", "a..b", "...x", "中文/说明 1.md", "emoji-🎮/👨‍👩‍👧.png", "é.txt", "می\u200cخواهم.txt", "שלום/مرحبا.md", "console", "com10", "COM", "nul1",
    "auxiliary/con-fig", " leading", "a b", "~", "-rf", "%2e%2e/x", "a".repeat(255), "a'b", "a&b;c", "$HOME",
  ]) assert.equal(relativePathProblem(path), null, path);
});

test("a path is named below its folder, and nothing is when it is not below", () => {
  for (const [given, name] of [["a/b.txt", "a/b.txt"], ["./a/../c", "c"], ["/work/game/src/x.gd", "src/x.gd"], ["..a/b", "..a/b"]]) assert.equal(pathBelow("/work/game", given), name, given);
  for (const given of ["", ".", "/work/game", "..", "../other/x", "/work/game-2/x", "/etc/hosts", "a/../../x"]) assert.equal(pathBelow("/work/game", given), null, given);
});

test("M0-P04: unsafe or unportable paths are refused with a reason", () => {
  const cases = {
    "path.empty": [""],
    "path.dotComponent": ["..", ".", "../x", "a/../b", "a/..", "./a", "a/./b"],
    "path.absolute": ["/", "/etc/passwd", "//server/share"],
    "path.drive": ["C:", "C:/x", "c:x"],
    "path.backslash": ["\\\\server\\share", "a\\b", "..\\x", "C:\\x", "\\x"],
    "path.controlCharacter": ["a\0b", "\0", "a\nb", "a\u001f", "a\u007f", "a\u0085b"],
    "path.emptyComponent": ["a//b", "a/"],
    "path.reservedName": [
      "CON", "con", "a/NUL", "nul.txt", "Aux.tar.gz", "PRN", "COM1", "com9.log", "LPT1", "COM¹", "lpt³.x", "CONIN$", "conout$.txt", "con/x", "CON .txt", "COM0",
    ],
    "path.trailingDotOrSpace": ["a.", "a ", "a./b", "a /b", "...", "con."],
    "path.notNfc": ["e\u0301.txt", "\u212b", "a/\u1100\u1161"],
    "path.forbiddenCharacter": ["ab:c", "file.txt:stream", "a?", "a*", "a<b", "a>b", 'a"b', "a|b", "dir/C:"],
    "path.tooLong": ["a".repeat(256), "é".repeat(128), "a/".repeat(512) + "a"],
    "path.bidiControl": ["\u061c", "\u200e", "\u200f", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069"].flatMap((mark) => [`${mark}evil`, `dir/a${mark}gpj.exe`]),
    "path.loneSurrogate": ["a\ud800"],
    "path.notString": [null, undefined, 5, ["a"]],
  };
  for (const [rule, paths] of Object.entries(cases)) for (const path of paths) assert.equal(relativePathProblem(path), rule, JSON.stringify(path));
  assertCode(() => assertRelativePath("../x"), "INVALID_SCHEMA", "path.dotComponent");
});

test("M0-P04: names a file system may merge collide", () => {
  const rules = (...paths) => pathSetIssues(paths.map((path) => ({ path, type: "file" }))).map((issue) => issue.rule);
  assert.deepEqual(rules("a", "b", "a.txt", "dir/a", "dir/b", "ab/c", "ab.c"), []);
  for (const [one, two] of [["a", "A"], ["é", "É"], ["straße", "STRASSE"], ["ﬁle", "file"], ["K", "\u212a".normalize("NFC")], ["ς", "Σ"], ["σ", "ς"], ["ſ", "s"], ["x/a", "X/b"], ["d/e/f", "d/E/g"]]) {
    assert.ok(["path.collision", "path.duplicate"].includes(rules(one, two)[0]), `${one} ${two}`);
    assert.equal(rules(one, two).length, 1);
  }
  assert.equal(foldPath("e\u0301"), foldPath("É"));
  assert.deepEqual(rules("é.txt", "e\u0301.txt"), ["path.notNfc"], "the decomposed form never gets as far as colliding");
  assert.deepEqual(rules("a", "a/b"), ["path.fileDirectoryConflict"]);
  assert.deepEqual(rules("a/b/c", "a/b"), ["path.fileDirectoryConflict"]);
  assert.deepEqual(rules("A", "a/b"), ["path.collision"]);
});

/** A project folder next to a folder that must stay out of reach. */
function scratch(t) {
  const base = mkdtempSync(join(tmpdir(), "studio-core-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "root");
  const outside = join(base, "outside");
  mkdirSync(join(root, "dir"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "secret");
  writeFileSync(join(root, "dir", "文件.txt"), "内容");
  return { base, root, outside };
}
const MAX = 1000;

test("M0-P04: real files inside the root resolve and read", async (t) => {
  const { base, root } = scratch(t);
  const resolved = await resolveInsideRoot(root, "dir/文件.txt");
  assert.equal(resolved.type, "file");
  assert.equal(Buffer.from(await readFileInsideRoot(root, "dir/文件.txt", MAX)).toString(), "内容");
  assert.equal((await resolveInsideRoot(root, "dir")).type, "directory");
  assert.equal((await resolveInsideRoot(root, "new/deep/file")).type, "missing");
  assert.ok((await resolveInsideRoot(root, "new/deep/file")).absolutePath.endsWith("/root/new/deep/file"));
  symlinkSync(root, join(base, "link-to-root"));
  assert.equal((await resolveInsideRoot(join(base, "link-to-root"), "dir")).absolutePath, (await resolveInsideRoot(root, "dir")).absolutePath);
});

test("M0-P04: symlinks below the root are refused, wherever they are and lead", async (t) => {
  const { base, root, outside } = scratch(t);
  symlinkSync(outside, join(root, "out"));
  symlinkSync(join(outside, "secret.txt"), join(root, "secret.txt"));
  symlinkSync("../../outside", join(root, "dir", "up"));
  symlinkSync("dir", join(root, "inner"));
  symlinkSync(join(base, "nowhere"), join(root, "dangling"));
  symlinkSync("loop", join(root, "loop"));
  for (const path of ["out", "out/secret.txt", "secret.txt", "dir/up/secret.txt", "inner/文件.txt", "dangling", "dangling/new", "loop", "out/new-file"]) {
    const error = await assertCodeAsync(resolveInsideRoot(root, path), "PERMISSION_DENIED");
    assert.equal(error.details.reason, "pathEscape");
    assert.ok(!JSON.stringify(error).includes(base), "the host path stays private");
    await assertCodeAsync(readFileInsideRoot(root, path, MAX), "PERMISSION_DENIED");
  }
  for (const path of ["../outside/secret.txt", join(outside, "secret.txt"), "dir/../../outside/secret.txt"]) {
    await assertCodeAsync(readFileInsideRoot(root, path, MAX), "INVALID_SCHEMA");
  }
});

test("M0-P04: hard links are read by default and refused on request", async (t) => {
  const { root, outside } = scratch(t);
  linkSync(join(outside, "secret.txt"), join(root, "linked.txt"));
  linkSync(join(root, "dir", "文件.txt"), join(root, "twin.txt"));
  for (const path of ["linked.txt", "twin.txt", "dir/文件.txt"]) {
    assert.ok((await readFileInsideRoot(root, path, MAX)).length > 0);
    assert.ok((await readFileInsideRoot(root, path, MAX, { refuseHardLinks: false })).length > 0);
    const error = await assertCodeAsync(readFileInsideRoot(root, path, MAX, { refuseHardLinks: true }), "PERMISSION_DENIED");
    assert.equal(error.details.reason, "hardLink");
    assert.ok(!JSON.stringify(error).includes(root));
  }
  writeFileSync(join(root, "single.txt"), "one name");
  assert.equal(Buffer.from(await readFileInsideRoot(root, "single.txt", MAX, { refuseHardLinks: true })).toString(), "one name");
});

test("M0-P04: other names for an existing file are refused on this file system", async (t) => {
  const { root } = scratch(t);
  writeFileSync(join(root, "Case.txt"), "x");
  writeFileSync(join(root, "e\u0301.txt"), "x");
  for (const [path, actual] of [["case.txt", "Case.txt"], ["DIR/new.txt", "dir"], ["é.txt", "e\u0301.txt"]]) {
    // Where the disk keeps the names apart, the other name is simply free.
    const outcome = await resolveInsideRoot(root, path).then((found) => found.type, (error) => error.details.issues[0].rule);
    assert.ok(["path.collision", "missing"].includes(outcome), `${path}: ${outcome}`);
    if (process.platform === "darwin") assert.equal(outcome, "path.collision", actual);
  }
});

test("M0-P04: what is not a file or directory is refused, and size is bounded", async (t) => {
  const { root } = scratch(t);
  execFileSync("mkfifo", [join(root, "pipe")]);
  await assertCodeAsync(resolveInsideRoot(root, "pipe"), "PERMISSION_DENIED");
  await assertCodeAsync(readFileInsideRoot(root, "pipe", MAX), "PERMISSION_DENIED");
  await assertCodeAsync(resolveInsideRoot(root, "dir/文件.txt/x"), "INVALID_SCHEMA", "path.fileDirectoryConflict");
  await assertCodeAsync(readFileInsideRoot(root, "dir", MAX), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(readFileInsideRoot(root, "none", MAX), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(resolveInsideRoot(join(root, "none"), "x"), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(resolveInsideRoot(join(root, "dir", "文件.txt"), "x"), "NOT_FOUND_OR_DENIED");
  assert.equal((await readFileInsideRoot(root, "dir/文件.txt", 6)).length, 6);
  await assertCodeAsync(readFileInsideRoot(root, "dir/文件.txt", 5), "INVALID_SCHEMA", "input.tooLarge");
  assert.deepEqual(readdirSync(root).sort(), ["dir", "pipe"], "checking creates nothing");
});

test("ST-301: a file that is replaced while it is opened is worth another try; what is no ordinary file is not", async (t) => {
  const { root, outside } = scratch(t);
  const path = join(root, "dir", "文件.txt");
  const other = join(root, "new.txt");
  const cases = {
    "another file, by rename": [() => { writeFileSync(other, "新内容"); renameSync(other, path); }, "SOURCE_UNAVAILABLE", true, "新内容"],
    "another file, made anew": [() => { renameSync(path, other); writeFileSync(path, "新内容"); }, "SOURCE_UNAVAILABLE", true, "新内容"],
    "a link": [() => { rmSync(path); symlinkSync(join(outside, "secret.txt"), path); }, "PERMISSION_DENIED"],
    "a pipe": [() => { rmSync(path); execFileSync("mkfifo", [path]); }, "PERMISSION_DENIED"],
    "a directory": [() => { rmSync(path); mkdirSync(path); }, "NOT_FOUND_OR_DENIED"],
    nothing: [() => rmSync(path), "NOT_FOUND_OR_DENIED"],
    "a link above it": [() => { renameSync(join(root, "dir"), join(root, "old")); symlinkSync(join(root, "old"), join(root, "dir")); }, "PERMISSION_DENIED"],
  };
  for (const [name, [replace, expected, isRetryable, next]] of Object.entries(cases)) {
    rmSync(join(root, "dir"), { recursive: true, force: true });
    mkdirSync(join(root, "dir"));
    writeFileSync(path, "内容");
    const restore = patchFs({ open: async (real, ...args) => { const handle = await real(...args); replace(); return handle; } });
    const error = await readFileInsideRoot(root, "dir/文件.txt", MAX).then(() => assert.fail(name), (reason) => reason).finally(restore);
    assert.deepEqual([error.code, error.retryable], [expected, isRetryable], name);
    assert.ok(!JSON.stringify(error).includes(root));
    const again = await readFileInsideRoot(root, "dir/文件.txt", MAX).then((bytes) => Buffer.from(bytes).toString(), (reason) => reason.code);
    assert.equal(again, next ?? expected, `${name}, the second time`);
  }
});

test("M0-P04: a platform without a tested basis fails closed", () => {
  for (const platform of ["win32", "freebsd", "something-new", "__proto__"]) assertCode(() => assertSupportedPlatform(platform), "UNSUPPORTED_CAPABILITY");
  for (const platform of ["darwin", "linux"]) assertSupportedPlatform(platform);
});
