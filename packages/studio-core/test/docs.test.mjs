// M0-REG, ST-004B: the documents hold together and hold nothing private.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { brokenLinks, filesBelow, privateContent } from "./support/document-checks.mjs";
import { temporaryDirectory } from "./support/databases.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const documents = filesBelow(join(ROOT, "docs/architecture"));
const solver = ["src", "tests", "README.md", "Cargo.toml", "Cargo.lock"].map((name) => join(ROOT, "packages/studio-solver", name));
const sources = [...["studio-core", "studio-adapter-pi"].flatMap((name) => filesBelow(join(ROOT, "packages", name))), ...solver.flatMap((path) => (statSync(path).isDirectory() ? filesBelow(path) : [path]))];

test("M0-REG: every relative link in the Studio documents leads somewhere", () => {
  const markdown = [...documents, ...sources].filter((path) => path.endsWith(".md"));
  assert.ok(markdown.length > 15);
  for (const path of markdown) assert.deepEqual(brokenLinks(ROOT, path), [], relative(ROOT, path));
});

test("M0-REG: Studio files hold no home path, scratch path or credential", () => {
  assert.ok(documents.length > 15 && sources.length > 50);
  for (const path of [...documents, ...sources]) assert.deepEqual(privateContent(readFileSync(path, "utf8")), [], relative(ROOT, path));
});

test("M0-REG: the link check finds planted mistakes and nothing else", (t) => {
  const root = temporaryDirectory(t);
  mkdirSync(join(root, "docs/sub"), { recursive: true });
  writeFileSync(join(root, "docs/Other File.md"), "# 标题 One\n\n## `code` & more\n\n## 标题 One\n");
  writeFileSync(join(root, "docs/sub/a(1).md"), "x");
  const page = join(root, "docs/page.md");
  const good = [
    "[a](<Other File.md>)", "[a](Other%20File.md)", "[a](Other%20File.md#标题-one \"title\")", "[a](Other%20File.md#标题-one-1)", "[a](Other%20File.md#code--more)",
    "[a](sub/a(1).md)", "[a](sub)", "[a](./sub/)", "[a](/docs/page.md)", "[a](#here)", "![i](sub/a(1).md)", "[a](https://example.com/none)", "[a](mailto:a@example.com)",
    "`[a](none.md)`", "```\n[a](none.md)\n```", "[r]: sub/a(1).md", "## Here",
  ];
  writeFileSync(page, good.join("\n\n"));
  assert.deepEqual(brokenLinks(root, page), []);
  const bad = {
    "[a](none.md)": "none.md", "[a](<No File.md>)": "No File.md", "[a](other%20file.md)": "other%20file.md", "[a](Other%20File.md#none)": "Other%20File.md#none",
    "[a](../../outside.md)": "../../outside.md", "![i](none.png)": "none.png", "[r]: none.md": "none.md", "[a](#none)": "#none", "[a](%zz.md)": "%zz.md",
    "[a](/none.md 'title')": "/none.md", '<a href="none.html">a</a>': "none.html", "```\ncode\n```\n[a](none.md)": "none.md",
  };
  for (const [text, target] of Object.entries(bad)) {
    writeFileSync(page, text);
    assert.deepEqual(brokenLinks(root, page), [target], text);
  }
});

test("M0-REG: the private content check finds planted samples and nothing else", () => {
  // Put together here, so that this file passes its own check.
  const planted = {
    homePath: [["/Us", "ers/levy/x"], ["/ho", "me/levy/x"], ["C:\\Us", "ers\\Levy"], ["C:\\\\Us", "ers\\\\Levy"], ["file:///Us", "ers/张三/x"], ["%2FUs", "ers%2Flevy"], ["/ro", "ot/.ssh"]],
    temporaryPath: [["/private/t", "mp/claude-1/x"], ["/var/fold", "ers/ab/cd"]],
    privateKey: [["-----BEGIN RSA PRIV", "ATE KEY-----"], ["-----BEGIN PRIV", "ATE KEY-----"]],
    token: [["sk-ant-", "api03-abcdefghijklmnopqrstuv"], ["gh", "p_abcdefghijklmnopqrstuvwxyz0123456789"], ["AK", "IAABCDEFGHIJKLMNOP"], ["xox", "b-1234567890-abc"], ["eyJ", "hbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abcdefghijkl"]],
    authorization: [["Authorization: Bea", "rer abcdefghijklmnopqrstuvwxyz"]],
    urlPassword: [["https://user:", "hunter2@example.com/"]],
    assignedSecret: [["passw", "ord: correct1horse2battery"], ["\"api_", "key\": \"abcdef0123456789\""], ["TOK", "EN=abcdef0123456789"]],
  };
  for (const [kind, samples] of Object.entries(planted)) {
    for (const sample of samples) assert.deepEqual(privateContent(`one\ntwo ${sample.join("")}\n`), [`${kind} on line 2`]);
  }
  for (const harmless of [
    "~/.pi/agent/sessions", "the token estimate: unknown", "password handling", "/usr/local/bin", "/etc/passwd", "sha256:0123456789abcdef0123456789abcdef", "tokenBudget: 200000", "app/home/route.ts", "https://example.com:8080/a@b",
  ]) assert.deepEqual(privateContent(harmless), [], harmless);
});
