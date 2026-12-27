// ST-505: what is looked for in the files of a draft: found wherever a chunk ends, only what is one, and never repeated.
import assert from "node:assert/strict";
import test from "node:test";
import { textScan } from "../src/registry/text-scan.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { draftDirectory } from "./support/drafts.mjs";
import { DEFAULT_DRAFT_LIMITS, readDraftFiles } from "../src/registry/draft-files.ts";
import { validateDraft } from "../src/registry/index.ts";

const own = { paths: ["/home/someone", "/srv/spiel ä"], user: "someone" };
function marksOf(text, { size = Infinity, words = own } = {}) {
  const bytes = Buffer.from(text);
  const scan = textScan(words);
  for (let at = 0; at < bytes.length; at += size) scan.add(bytes.subarray(at, at + size));
  return scan.marks().map(({ rule, line }) => (line ? `${rule} ${line}` : rule));
}
// Put together here, so that this file holds none.
const TOKENS = [["sk-ant-", "api03-a1b2c3d4e5f6g7h8i9j0"], ["sk-", "proj-a1b2c3d4e5f6g7h8i9j0"], ["gh", "o_a1B2c3D4e5F6g7H8i9J0k1"], ["github_", "pat_11ABCDEFG0a1b2c3d4e5f6g7"], ["glp", "at-a1b2c3d4e5f6g7h8i9j0"], ["np", "m_a1b2c3d4e5f6g7h8i9j0a1b2c3d4e5f6g7h8"], ["xox", "b-1234567890-a1b2c3d4"], ["AK", "IA2B3C4D5E6F7G8H9I"], ["AI", "zaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p"], ["hf", "_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6"]].map((parts) => parts.join(""));
const KEY = ["-----BEGIN RSA PRIV", "ATE KEY-----"].join("");

test("ST-505: a token of every kind is found, also when it is cut anywhere, and an example of one is not", () => {
  for (const token of TOKENS) {
    assert.deepEqual(marksOf(`a\n\nkey ${token}\n`), ["secret.token 3"], token.slice(0, 4));
    for (const harmless of [token.replace(/\d/g, "x"), `${token.slice(0, 7)}${"x".repeat(40)}1`, `${token.slice(0, -7)}EXAMPLE`]) assert.ok(!marksOf(harmless).includes("secret.token 1"), harmless.slice(0, 8));
  }
  const text = `${"line\n".repeat(300)}${TOKENS[2]}\nat /home/someone/game by someone\n${"more\n".repeat(200)}${KEY}\n`;
  const whole = marksOf(text);
  assert.deepEqual(whole, ["secret.privateKey", "secret.token 301", "private.path 302", "private.user 302"]);
  for (const size of [1, 7, 512, 513, 1500, 1519, 1525]) assert.deepEqual(marksOf(text, { size }), whole, `in pieces of ${size}`);
});

test("ST-505: the person's name counts as a word, folders as they are, and five places are enough", () => {
  assert.deepEqual(marksOf("someone2 xsomeone some_someone äsomeone someoneä\n(someone)\n/srv/spiel ä/x\n"), ["private.path 3", "private.user 2"]);
  assert.deepEqual(marksOf("someone\n".repeat(20)), [1, 2, 3, 4, 5].map((line) => `private.user ${line}`));
  assert.deepEqual(marksOf("root and me at /", { words: { paths: ["/"], user: "root" } }), []);
  assert.deepEqual(marksOf("al, al", { words: { paths: [], user: "al" } }), []);
  assert.deepEqual(marksOf(`a.b*c`, { words: { paths: [], user: "a.b*c" } }), ["private.user 1"]);
  const given = [["passw", "ord = 'correct1horse2battery'"], ["https://me:", "pa55word@example.com/"]].map((parts) => parts.join(""));
  assert.deepEqual(given.map((text) => marksOf(text)), [["secret.assigned 1"], ["secret.assigned 1"]]);
  assert.deepEqual(marksOf("the password is asked for: type it\ntoken: string\nhttps://example.com:8080/a@b\n"), []);
});

test("ST-505: what is no text is searched for private keys only, and a pointer is one only as a whole file", () => {
  assert.deepEqual(marksOf(`\0${TOKENS[0]} someone ${KEY}`), ["secret.privateKey"]);
  assert.deepEqual(marksOf("# About\nversion https://git-lfs.github.com/spec/v1\n"), []);
  assert.deepEqual(marksOf("version https://git-lfs.github.com/spec/v1\noid sha256:0\n"), ["file.lfsPointer 1"]);
});

test("ST-505: a draft of the command line is refused for a token, too, and a release that was published before stays readable", async (t) => {
  const files = { "SKILL.md": `# Skill\n${TOKENS[0]}\n` };
  const report = await validateDraft(draftDirectory(t, { files }));
  assert.deepEqual([report.ok, report.problems], [false, [{ path: "SKILL.md", rule: "secret.token", line: 2 }]]);
  assert.ok(!JSON.stringify(report.error).includes(TOKENS[0].slice(7)));
  await assertCodeAsync(Promise.reject(report.error), "INVALID_SCHEMA", "secret.token");
  assert.deepEqual((await readDraftFiles(draftDirectory(t, { files, source: null }), DEFAULT_DRAFT_LIMITS, { isPublished: true })).problems, []);
});
