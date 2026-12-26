// ST-403, RT04: the gate between an agent and the files, with real folders and without a host.
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { REFUSALS, ruleAgainst } from "../src/execution/gate-rules.ts";
import { Refusal, openGate } from "../src/execution/gate.ts";
import { globMatcher, lineMatcher } from "../src/execution/search.ts";
import { bytesOf, put } from "./support/attempts.mjs";
import { gitIn } from "./support/applied-projects.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { faults } from "./support/fs-faults.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

const SECRET = "SECRETBYTES";
/** A project in a repository, and beside it what nobody may see. */
async function setting(t, { allowedChanges = ["src/", "notes.md"], readable = [], signal = new AbortController().signal } = {}) {
  const place = temporaryDirectory(t);
  const folder = join(place, "tree");
  put(place, { "outside/secret.txt": SECRET, "tree-beside/x.txt": SECRET });
  put(folder, {
    "src/a.txt": "one\ntwo\nthree\n", "src/deep/b.ts": "const two = 2;\n", "docs/read.md": "two here\n", ".env": SECRET, "src/.env.local": SECRET, ".env.example": "KEY=\n", "src/id_rsa": SECRET, ".gitignore": "built/\n", "built/x.txt": "two\n",
    ".studio/store.json": SECRET, ".studio/resources/skill/SKILL.md": "# skill\n",
  });
  const git = gitIn(folder, place);
  git("init", "--quiet");
  for (const [link, to] of Object.entries({ "src/out": "../../outside", "src/out.txt": "../../outside/secret.txt", "src/in.txt": "a.txt", "src/up": "..", "src/none.txt": "../../outside/new.txt", "src/env": "../.env", "src/git": "../.git", "docs/src": "../src", "src/loop": "loop", "src/docs": "../docs" })) symlinkSync(to, join(folder, link));
  linkSync(join(place, "outside/secret.txt"), join(folder, "src/hard.txt"));
  const refused = [];
  const gate = await openGate({ folder, allowedChanges, readable, signal, onRefusal: (one) => refused.push(one) });
  return { place, folder, gate, refused, hands: (action, tool = action) => gate.enter({ callId: "c", tool, action }) };
}
const ruleOf = (work) => work.then(() => null, (error) => (error instanceof Refusal ? error.rule : error.code ?? error.name));

test("ST-403: whatever a path is called, it is judged by where it leads", async (t) => {
  const { place, folder, refused, hands } = await setting(t);
  const isCaseBlind = existsSync(join(folder, "SRC"));
  const [read, change, list, search] = [await hands("read"), await hands("change"), await hands("list"), await hands("search")];
  /** What reading and what writing is refused for; null when it is not. */
  const cases = {
    "src/a.txt": [null, null], "./src//deep/../a.txt": [null, null], [join(folder, "src/a.txt")]: [null, null], "src/in.txt": [null, null], "docs/src/a.txt": [null, null],
    "docs/read.md": [null, "file.notAllowed"], "src/docs/read.md": [null, "file.notAllowed"], ".env.example": [null, "file.notAllowed"], "notes.md": ["ENOENT", null], "src/new/deep/c.txt": ["ENOENT", null], "notes.md/x": ["path.notReadable", "path.notReadable"],
    "../outside/secret.txt": ["path.outside", "path.outside"], [join(place, "outside/secret.txt")]: ["path.outside", "path.outside"], "src/../../outside/new.txt": ["path.outside", "path.outside"], "../tree-beside/x.txt": ["path.outside", "path.outside"], "/etc/passwd": ["path.outside", "path.outside"],
    "src/out/secret.txt": ["path.outside", "path.outside"], "src/out/new.txt": ["path.outside", "path.outside"], "src/out.txt": ["path.outside", "path.outside"], "src/none.txt": ["path.dangling", "path.dangling"], "src/loop": ["path.notReadable", "path.notReadable"], "src/loop/x": ["path.notReadable", "path.notReadable"],
    "src/up/docs/read.md": [null, "file.notAllowed"], "src/up/../outside/secret.txt": ["ENOENT", null],
    ".git/config": ["file.git", "file.git"], ".git": ["file.git", "file.git"], "src/git/config": ["file.git", "file.git"], ".GIT/hooks/x": ["file.git", "file.git"], "src/sub/.git": ["file.git", "file.git"], ".g\u200bit/x": ["file.git", "file.git"], "src/.git./x": ["file.git", "file.git"], "．git/config": ["file.git", "file.git"],
    ".studio/store.json": ["file.studio", "file.studio"], ".Studio/x": ["file.studio", "file.studio"], ".ſtudio/x": ["file.studio", "file.studio"], ".studio/resources/skill/SKILL.md": ["file.studio", "file.studio"],
    ".env": ["file.secret", "file.secret"], "src/.env.local": ["file.secret", "file.secret"], "src/env": ["file.secret", "file.secret"], "src/.ENV": ["file.secret", "file.secret"], "src/id_rsa": ["file.secret", "file.secret"], "src/auth.json": ["file.secret", "file.secret"], "src/key.p12": ["file.secret", "file.secret"], "src/.ssh/config": ["file.secret", "file.secret"],
    "src/.DS_Store": ["file.system", "file.system"], "src/hard.txt": ["file.hardLink", null], "src/a\0.txt": ["path.notReadable", "path.notReadable"], "src/CON.txt": ["ENOENT", "path.name"], "src/a?.txt": ["ENOENT", "path.name"], "src/end. ": ["ENOENT", "path.name"], "": ["EISDIR", "file.notAllowed"], "src": ["EISDIR", "file.notAllowed"], "src/deep": ["EISDIR", "file.special"],
    ...(isCaseBlind ? { "SRC/A.TXT": [null, null], "DOCS/read.md": [null, "file.notAllowed"] } : { "SRC/A.TXT": ["ENOENT", "file.notAllowed"] }),
  };
  const outside = bytesOf(join(place, "outside"));
  const kept = [".env", ".git/config", ".studio/store.json", "docs/read.md", "src/.env.local", "src/id_rsa"].map((name) => [name, readFileSync(join(folder, name), "utf8")]);
  for (const [path, expected] of Object.entries(cases)) {
    const got = [await ruleOf(read.read(path)), await ruleOf(change.write(path, "new\n"))];
    assert.deepEqual(got, expected, JSON.stringify(path));
  }
  assert.deepEqual(bytesOf(join(place, "outside")), outside, "not even through the second name of a file");
  for (const [name, text] of kept) assert.equal(readFileSync(join(folder, name), "utf8"), text, name);
  assert.deepEqual([readFileSync(join(folder, "src/a.txt"), "utf8"), lstatSync(join(folder, "src/in.txt")).isSymbolicLink(), statSync(join(folder, "src/new/deep/c.txt")).mode & 0o777], ["new\n", true, 0o644]);
  // Lists and searches name nothing of it, and lead nowhere.
  const [names, found, matches] = [await list.list(""), await search.glob("**/*", "", 1000), await search.grep({ path: "", pattern: `${SECRET}|bare`, limit: 1000 })];
  assert.deepEqual(names.sort(), [".env.example", ".gitignore", "built", "docs", "notes.md", "src"]);
  assert.deepEqual(matches, { lines: [], isCut: false });
  for (const path of found) assert.ok(path.startsWith(`${folder}/`) && !/\/\.(env$|env\.local|git\/|studio)|id_rsa|built/.test(path), path);
  for (const path of ["src/out", "..", ".git", "/"]) for (const rule of await Promise.all([list.list(path), search.glob("*", path, 9), search.grep({ path, pattern: ".", limit: 9 })].map(ruleOf))) assert.match(rule, /^(path\.outside|file\.git)$/, path);
  assert.ok(refused.length > 80 && refused.every(({ rule }) => rule in REFUSALS));
  assert.ok(Object.values(REFUSALS).every((reason) => reason.length > 20 && reason.length <= 500 && !reason.includes(folder)));
});

test("ST-403: the gate says no when it is closed, asked for something else, or fails itself", async (t) => {
  const stopping = new AbortController();
  const { folder, gate, refused, hands } = await setting(t, { signal: stopping.signal });
  for (const action of [undefined, null, "run", "constructor", "__proto__", ["read"]]) assert.equal(await ruleOf(gate.enter({ callId: "c", tool: "x", action })), "tool.unknown", String(action));
  assert.equal(gate.refuse("bash"), REFUSALS["tool.unknown"]);
  // Hands for one action do nothing else.
  const [read, change, list, search] = [await hands("read"), await hands("change"), await hands("list"), await hands("search")];
  for (const rule of await Promise.all([read.write("src/a.txt", "x"), list.write("src/a.txt", "x"), search.write("src/a.txt", "x"), list.read("src/a.txt"), search.read("src/a.txt"), read.list("src"), change.list("src"), read.grep({ path: "", pattern: "x", limit: 1 }), change.glob("*", "", 1)].map(ruleOf))) assert.equal(rule, "gate.closed");
  const restore = faults(t, { realpath: async () => { throw new TypeError("a fault of its own"); } });
  assert.deepEqual([await ruleOf(read.read("src/a.txt")), await ruleOf(change.write("src/a.txt", "x"))], ["path.notReadable", "path.notReadable"]);
  restore();
  faults(t, { lstat: async (real, path, ...rest) => { if (String(path).endsWith("a.txt")) throw new TypeError("a fault of its own"); return real(path, ...rest); } });
  assert.equal(await ruleOf(read.read("src/a.txt")), "path.notReadable");
  assert.equal(refused.at(-1).tool, "read");
  stopping.abort();
  for (const rule of await Promise.all([gate.enter({ callId: "c", tool: "read", action: "read" }), read.read("docs/read.md"), change.write("src/a.txt", "x"), list.list("src")].map(ruleOf))) assert.equal(rule, "gate.closed");
  assert.equal(readFileSync(join(folder, "src/a.txt"), "utf8"), "one\ntwo\nthree\n");
});

test("ST-403: a folder that is swapped for a link between two steps does not lead out", async (t) => {
  const { place, folder, hands } = await setting(t);
  const [read, change] = [await hands("read"), await hands("change")];
  const outside = bytesOf(join(place, "outside"));
  const [deep, aside] = [join(folder, "src/deep"), join(folder, "src/aside")];
  put(place, { "outside/b.ts": SECRET });
  const swap = () => { renameSync(deep, aside); symlinkSync(join(place, "outside"), deep); };
  const back = () => { rmSync(deep); renameSync(aside, deep); };
  // Just before it is opened, and just after.
  for (const isAfter of [false, true]) {
    const restore = faults(t, { open: async (real, path, ...rest) => {
      if (path !== join(deep, "b.ts")) return real(path, ...rest);
      if (isAfter) { const handle = await real(path, ...rest); swap(); return handle; }
      swap();
      return real(path, ...rest);
    } });
    assert.match(await ruleOf(read.read("src/deep/b.ts")), /^path\.(outside|moved)$/);
    restore();
    back();
  }
  // Swapped, and put back as soon as it is open.
  const restoreBoth = faults(t, { open: async (real, path, ...rest) => {
    if (path !== join(deep, "b.ts")) return real(path, ...rest);
    swap();
    try { return await real(path, ...rest); } finally { back(); }
  } });
  assert.equal(await ruleOf(read.read("src/deep/b.ts")), "path.moved");
  restoreBoth();
  // While the new content is written beside the file, and after the last look.
  for (const step of ["open", "rename"]) {
    const restore = faults(t, { [step]: async (real, path, ...rest) => {
      const isIt = String(path).includes("/.b.ts.tmp-");
      if (step === "rename" && isIt) swap();
      const done = await real(path, ...rest);
      if (step === "open" && isIt) swap();
      return done;
    } });
    assert.notEqual(await ruleOf(change.write("src/deep/b.ts", "x")), null, step);
    restore();
    back();
    assert.equal(readFileSync(join(deep, "b.ts"), "utf8"), "const two = 2;\n", step);
  }
  assert.deepEqual(Object.keys(bytesOf(join(place, "outside"))), [...Object.keys(outside), "b.ts"].sort(), "nothing was put there");
  assert.equal(readFileSync(join(place, "outside/b.ts"), "utf8"), SECRET);
});

test("ST-403: random names never get past the rules by another spelling", () => {
  const { below, pick } = seededRandom();
  const scope = { allowedChanges: ["./"], readable: [".studio/resources/skill"] };
  const hide = (name) => [...name].map((letter) => pick([letter, letter, letter.toUpperCase(), `${letter}\u200d`, `\u2060${letter}`, letter === "." ? "．" : letter, /[a-z]/.test(letter) ? String.fromCodePoint(letter.codePointAt(0) + 0xfee0) : letter])).join("") + pick(["", "", ".", " ", ". ."]);
  for (let round = 0; round < 3000; round += 1) {
    const [name, rule] = pick([[".git", "file.git"], [".studio", "file.studio"], [".env", "file.secret"], [".netrc", "file.secret"], ["auth.json", "file.secret"], [".ssh", "file.secret"]]);
    const path = [...Array.from({ length: below(3) }, () => "a"), hide(name), ...Array.from({ length: below(3) }, () => "b")].join("/");
    for (const action of ["read", "list", "search", "change"]) assert.equal(ruleAgainst(action, path, scope), rule, `${JSON.stringify(path)}, seed ${SEED}`);
  }
  // The Skills can be read, and nothing beside them. Nobody writes there.
  for (const [path, expected] of Object.entries({ ".studio/resources/skill": null, ".studio/resources/skill/a/b.md": null, ".studio/resources/skill-2/x": "file.studio", ".studio/resources": "file.studio" })) assert.equal(ruleAgainst("read", path, scope), expected, path);
  assert.equal(ruleAgainst("change", ".studio/resources/skill/SKILL.md", scope), "file.studio");
  // One file is one file, and a folder is not what only begins like it.
  const some = { allowedChanges: ["src/", "a.txt", "é.md"], readable: [] };
  for (const [path, isAllowed] of Object.entries({ "src/x": true, src: false, "src2/x": false, "a.txt": true, "a.txt/b": false, "A.txt": false, "b/a.txt": false, "e\u0301.md": true })) assert.equal(ruleAgainst("change", path, some), isAllowed ? null : "file.notAllowed", path);
});

test("ST-403: a search is by lines and by names, keeps to what Git does not ignore, and no pattern holds it up", async (t) => {
  const { folder, hands } = await setting(t, { readable: [".studio/resources/skill"] });
  const search = await hands("search");
  const shown = ({ lines, isCut }) => [...lines.map(({ path, line, text, isMatch }) => `${path}:${line}${isMatch ? ":" : "-"}${text}`), ...(isCut ? ["cut"] : [])];
  assert.deepEqual(shown(await search.grep({ path: "", pattern: "two", limit: 10 })), ["docs/read.md:1:two here", "src/a.txt:2:two", "src/deep/b.ts:1:const two = 2;"]);
  assert.deepEqual(shown(await search.grep({ path: "", pattern: "TWO", ignoreCase: true, limit: 2 })), ["docs/read.md:1:two here", "src/a.txt:2:two", "cut"]);
  assert.deepEqual(shown(await search.grep({ path: "src", pattern: "t(wo|hree)", glob: "*.txt", context: 1, limit: 10 })), ["a.txt:1-one", "a.txt:2:two", "a.txt:3:three", "a.txt:4-"]);
  assert.deepEqual(shown(await search.grep({ path: "src/deep/b.ts", pattern: "= 2;", isLiteral: true, limit: 10 })), ["b.ts:1:const two = 2;"]);
  assert.deepEqual(shown(await search.grep({ path: "", pattern: "t.o", isLiteral: true, limit: 10 })), []);
  assert.deepEqual((await search.glob("src/**/*.ts", "", 10)), [join(folder, "src/deep/b.ts")]);
  await assert.rejects(search.grep({ path: "", pattern: "(", limit: 1 }), { name: "SyntaxError", message: /^This pattern is not valid/ });
  const start = performance.now();
  assert.throws(() => lineMatcher("(a+)+$", { isLiteral: false, ignoreCase: false })([`${"a".repeat(40)}!`]), /takes too long/);
  assert.ok(performance.now() - start < 10_000);
  const paths = ["a.ts", "b/a.ts", "b/c/a.ts", "b/a.js", "b/[x].ts", ".hid/a.ts", "a.ts/x"];
  for (const [glob, expected] of Object.entries({
    "*.ts": [0, 1, 2, 4, 5], "b/*.ts": [1, 4], "b/**/*.ts": [1, 2, 4], "**/a.ts": [0, 1, 2, 5], "**/a.{ts,js}": [0, 1, 2, 3, 5], "b/?.ts": [1], "[ab].ts": [0, 1, 2, 5], "[!a].ts": [], "b/\\[x\\].ts": [4], "b/**": [1, 2, 3, 4], "a.ts": [0, 1, 2, 5], "./b/a.js": [3], "{": [], "b/{c/a,a}.ts": [1, 2],
  })) assert.deepEqual(globMatcher(glob)(paths), expected.map((at) => paths[at]), glob);
});

test("ST-403: a file keeps its mode, and what is too large, not text or no file is refused", async (t) => {
  const { folder, hands } = await setting(t);
  const [read, change] = [await hands("read"), await hands("change")];
  put(folder, { "src/run.sh": "x", "src/image.png": Buffer.from([1, 0, 2]), "src/large.txt": Buffer.alloc(21 * 1024 * 1024, "a") });
  chmodSync(join(folder, "src/run.sh"), 0o755);
  await change.write("src/run.sh", "#!/bin/sh\n");
  assert.equal(statSync(join(folder, "src/run.sh")).mode & 0o777, 0o755);
  mkdirSync(join(folder, "src/sub"));
  assert.equal(spawnSync("mkfifo", [join(folder, "src/pipe")]).status, 0);
  assert.deepEqual([await ruleOf(read.read("src/image.png")), await ruleOf(read.read("src/large.txt")), await ruleOf(read.read("src/pipe")), await ruleOf(change.write("src/pipe", "x"))], ["file.notText", "file.tooLarge", "file.special", "file.special"]);
  writeFileSync(join(folder, "src/file"), "");
  assert.notEqual(await ruleOf(change.write("src/file/below.txt", "x")), null, "below a file");
});

test("ST-403: a private key is not read, whatever its file is called, and a folder made to look like a repository changes no search", async (t) => {
  const { place, folder, hands } = await setting(t);
  const key = (kind) => `-----BEGIN ${kind}PRIVATE KEY-----\n${SECRET}\n-----END ${kind}PRIVATE KEY-----\n`;
  put(folder, { "src/server.pem": key(""), "src/server.key": key("RSA "), "src/notes.txt": `${"a line\n".repeat(50_000)}${key("OPENSSH ")}`, "src/about.md": "How a PRIVATE KEY is made.\n" });
  const [read, change, search] = [await hands("read"), await hands("change"), await hands("search")];
  for (const name of ["src/server.pem", "src/server.key", "src/notes.txt"]) assert.deepEqual([await ruleOf(read.read(name)), await ruleOf(change.read(name))], ["file.privateKey", "file.privateKey"], name);
  assert.equal(await ruleOf(read.read("src/about.md")), null);
  assert.deepEqual((await search.grep({ path: "", pattern: `${SECRET}|PRIVATE KEY`, limit: 100 })).lines.map(({ path }) => path), ["src/about.md"]);

  // What Git takes for a repository without a work tree of its own, with settings that the agent wrote.
  const before = await search.glob("**", "src", 1000);
  const mine = { "src/x/HEAD": "ref: refs/heads/main\n", "src/x/objects/k": "", "src/x/refs/k": "", "src/x/config": `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ${place}\n`, "src/x/f.txt": "needle\n" };
  for (const [path, text] of Object.entries(mine)) await change.write(path, text);
  assert.equal(spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: join(folder, "src/x"), encoding: "utf8" }).stdout.trim(), join(folder, "src/x"), "Git itself falls for it");
  assert.deepEqual((await search.grep({ path: "src/x", pattern: "needle", limit: 9 })).lines, [{ path: "f.txt", line: 1, text: "needle", isMatch: true }]);
  assert.deepEqual(await search.glob("**", "src", 1000), [...before, ...Object.keys(mine).map((path) => join(folder, path))].sort());
});
