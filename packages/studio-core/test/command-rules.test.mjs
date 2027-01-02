// ST-404, RT03, RT04: what a command is, what is decided about it, and how it is shown. Pure, but for one shell that reads words back.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { COMMAND_POLICY, COMMAND_POLICY_DIGEST, MARKS, argumentsOf, commandEnvironment, decide, firstWords, marksOf, operationDigest, operationOf, shownText, textOf, wordsOf } from "../src/execution/command-rules.ts";
import { SEED, seededRandom } from "./support/random.mjs";

const criterion = (run, more = {}) => ({ criterionId: "c", kind: "command", description: "d", run, timeoutSeconds: 60, ...more });
const CRITERIA = [criterion(["npm", "test"]), criterion(["node", "it's.mjs", "a b", "", "$HOME"], { directory: "sub", timeoutSeconds: 9 }), criterion(["npm", "ci"]), { criterionId: "f", kind: "file", description: "d", path: "ls" }, { criterionId: "m", kind: "manual", description: "npm start" }];
const FACTS = { criteria: CRITERIA, directory: "", folder: "/tree", environment: { PATH: "/bin" }, attemptId: "attempt_1", fence: 3, taskRevision: 2 };
const operation = (text, more = {}, timeoutSeconds) => operationOf({ text, timeoutSeconds }, { ...FACTS, ...more });
const decided = (one, allowed = []) => { const { decision, rule } = decide(one, { criteria: CRITERIA, allowed: new Set(allowed) }); return `${decision} ${rule}`; };

test("ST-404: only what is, byte for byte, a check of the task runs at once, and everything unclear asks or is refused", () => {
  const SECOND = "node 'it'\\''s.mjs' 'a b' '' '$HOME'";
  const cases = {
    "npm test": "allow check", " npm test": "ask notACheck", "npm test ": "ask notACheck", "npm  test": "ask notACheck", "npm test\n": "ask notACheck", "NPM test": "ask notACheck", "npm 'test'": "ask notACheck", "npm test; ls": "ask notACheck", "npm test -- x.mjs": "ask notACheck", "npm tеst": "ask notACheck", "npm\u200b test": "ask notACheck",
    // A check, but one that a person is asked about each time.
    "npm ci": "ask marked", "sudo npm test": "ask marked", ls: "ask notACheck", "npm start": "ask notACheck",
    "": "refuse unreadable", " \n\t": "refuse unreadable", "ls\0": "refuse unreadable", "ls \ud800": "refuse unreadable", ["x".repeat(COMMAND_POLICY.maxBytes + 1)]: "refuse unreadable", ["é".repeat(COMMAND_POLICY.maxBytes / 2)]: "ask notACheck",
  };
  for (const [text, expected] of Object.entries(cases)) assert.equal(decided(operation(text)), expected, JSON.stringify(text).slice(0, 80));
  // Its folder and its time are the criterion's, and no shell reads it.
  assert.equal(decided(operation(SECOND)), "ask notACheck");
  const second = operation(SECOND, { directory: "sub" }, 5000);
  assert.deepEqual([decided(second), argumentsOf(second), second.timeoutSeconds, textOf(second)], ["allow check", CRITERIA[1].run, 9, SECOND]);
  assert.equal(decided(operation("npm test", { directory: "sub" })), "ask notACheck");
  assert.deepEqual(argumentsOf(operation("npm test; ls")), ["/bin/bash", "--noprofile", "--norc", "-c", "npm test; ls"]);
  // Somebody who builds an operation otherwise gets no further.
  for (const more of [{ command: { run: ["rm", "x"] } }, { timeoutSeconds: 61 }, { command: { shell: ["/bin/bash", "-c"], text: "npm test" } }, { directory: "sub" }]) assert.equal(decided({ ...operation("npm test"), ...more }), "ask notACheck", JSON.stringify(more));
  assert.deepEqual([undefined, 0, -5, 1.2, 1e9, NaN, Infinity].map((seconds) => operation("ls", {}, seconds).timeoutSeconds), [120, 1, 1, 2, 3600, 120, 120]);

  // What was allowed for the run is this operation, and none that differs in anything. A marked one is not among them.
  const allowed = operation("ls -l");
  const digest = operationDigest(allowed);
  assert.equal(decided(allowed, [digest]), "allow allowedForRun");
  const others = [["text", operation("ls -a")], ...Object.entries({ directory: "sub", folder: "/other", environment: { PATH: "/bin:/x" }, timeoutSeconds: 119, attemptId: "attempt_2", fence: 4, taskRevision: 3, policy: "sha256:0" }).map(([name, value]) => [name, { ...allowed, [name]: value }])];
  for (const [name, other] of others) assert.equal(decided(other, [digest]), "ask notACheck", name);
  assert.equal(new Set([digest, ...others.map(([, other]) => operationDigest(other))]).size, others.length + 1);
  const marked = operation("curl x");
  assert.equal(decided(marked, [operationDigest(marked)]), "ask marked");
  // Another set of rules needs another version. Only then may this digest change.
  assert.deepEqual([COMMAND_POLICY.version, COMMAND_POLICY_DIGEST, allowed.policy], [3, "sha256:a6fecbdff3af05dfe8eb7501fb4cbc8d02c1c0a226953f4ca5ecc7c11b874a7d", COMMAND_POLICY_DIGEST]);
});

test("ST-404: of many made-up commands none runs without a yes, but for the very checks", () => {
  const { below, pick } = seededRandom();
  const words = ["npm", "test", "ci", "sudo", "git", "push", "rm", "-rf", "~", ";", "&&", "|", "$(x)", "'a b'", "\"", "\\", "\n", "\u202e", "node", "'it'\\''s.mjs'", "''", "'$HOME'", "＆", "…", "curl", ".git", "\t"];
  const checks = new Set(CRITERIA.filter(({ kind }) => kind === "command").map(({ run }) => wordsOf(run)));
  let count = 0;
  for (let round = 0; round < 20_000; round += 1) {
    const text = Array.from({ length: 1 + below(5) }, () => pick(words)).join(pick([" ", " ", " ", ""]));
    const directory = pick(["", "sub"]);
    const { decision, rule, marks } = decide(operation(text, { directory }), { criteria: CRITERIA, allowed: new Set(["sha256:x"]) });
    if (decision === "allow") {
      count += 1;
      assert.ok(checks.has(text) && rule === "check" && marks.length === 0, `${JSON.stringify(text)}, seed ${SEED}`);
    } else assert.equal(decision, text.trim() === "" ? "refuse" : "ask", `${JSON.stringify(text)}, seed ${SEED}`);
  }
  assert.ok(count > 0);
});

test("ST-404: what is seen in a command is said, whatever quotes it wears, and most work has no mark", () => {
  const cases = {
    network: ["yarn", "yarn && ls", "curl x", "c\\url x", "'cur'l x", "a;wget x", "$(curl x)", "git fetch", "git -C . pull", "npm install", "npm --prefix a ci", "pnpm add x", "npx x", "pip install x", "python3 -m pip install x", "cat < /dev/tcp/a/1", "open https://x", "docker run x", "ｃｕｒｌ x", "cu\\\nrl x"],
    publish: ["git push", "git -c a=b push origin", "npm publish", "cargo publish", "gh release create", "twine upload x", "npm run deploy", "butler push x"],
    privilege: ["sudo ls", "su\\do ls", "SUDO ls", "doas x", "osascript -e x", "launchctl load x", "crontab -", "chmod u+s x", "chmod 4755 x"],
    outside: ["rm -rf ~", "rm -rf /", "rm -rf \"$HOME\"", "rm -rf ../x", "rm a/../../x", "mv a /tmp/a", "echo x > /etc/x", "echo x >> ~/.zshrc", "echo x >../y", "find / -delete", "cd .. && ls", "cd ~; rm x", "tee /etc/x", "touch ~/x", "mkdir -p /opt/x", "sed -i '' s/a/b/ /etc/x"],
    repository: ["cat .git/config", "rm -r .git", "echo x > '.g'it/hooks/x", "ls .studio", "git config x y", "git stash", "git branch -D main", "git worktree prune", "GIT_DIR=x git log", "git -c core.fsmonitor=x status", "env -u STUDIO_ATTEMPT x", "studio task answer x"],
  };
  assert.deepEqual(Object.keys(cases).sort(), [...MARKS].sort());
  for (const [mark, texts] of Object.entries(cases)) for (const text of texts) assert.ok(marksOf(text).includes(mark), `${mark}: ${text}`);
  for (const text of ["npm test", "npm run build", "npm test -- x.mjs", "npm run ci", "node --test a.test.mjs", "git status", "git diff --stat", "git add . && git commit -m 'x'", "ls -la src", "rm -rf build", "make -j4", "cargo test", "go test ./...", "python3 -m pytest", "cat .gitignore .github/x.yml", "node core.js", "x > out.txt 2>/dev/null", "mkdir -p a/b"]) assert.deepEqual(marksOf(text), [], text);
});

test("D-06: Godot's own paths are no network, and every other address is, also beside one of them", () => {
  const own = ["godot --headless --path game --script res://tests/run_tests.gd", "res://a", "x\nres://a", "x --script=res://a", "x 'user://save.json' \"uid://b1\"", "x \"load('res://a.gd')\"", "x [res://a,user://b]", "x RES://a"];
  for (const text of own) assert.deepEqual(marksOf(text), [], text);
  const check = criterion(["godot", "--headless", "--path", "game", "--script", "res://tests/run_tests.gd"]);
  assert.deepEqual(decide(operationOf({ text: wordsOf(check.run) }, { ...FACTS, criteria: [check] }), { criteria: [check], allowed: new Set() }), { decision: "allow", rule: "check", marks: [] });
  const others = [
    "x http://a", "x HTTPS://a", "x ws://a", "x file://a", "x res://a http://b", "x http://b res://a", "x res://a,http://b", "x res://http://b", "x res://a;y uid://b;z ftp://c",
    "x ares://a", "x superuser://a", "x _uid://a", "x 1res://a", "x git+user://a", "x my-res://a", "x a.uid://a", "x resx://a", "x res2://a", "x re\\s+x://a", "x $Ares://a", "x ${A}res://a", "x `a`res://a", "x $(a)res://a", "x äres://a", "x http:res://a",
  ];
  for (const text of others) assert.ok(marksOf(text).includes("network"), text);
});

test("ST-605: what comes later in the same command counts, and what comes in another does not", () => {
  const cases = { "git -a status x push": true, "git log; push": false, "git log | x push": false, "git log\npush": true, "git log\n x push": false, "push git": false, "x; git a push": true, "git a; git push": true, "npm -a b -c --d e ci": true, "npm --prefix ci": true, "npm -a npm install": true, "npm run -a install": false, "npm x/y; npm i": true, "npm -a b c install": false, "a/npm ci": true };
  for (const [text, isNetwork] of Object.entries(cases)) assert.equal(marksOf(text).includes("network"), isNetwork, JSON.stringify(text));
});

test("ST-605: looking for marks goes through a text once, whatever repeats itself in it", () => {
  const programs = ["git", "npm", "npm -a", "npm -a npm", "yarn", "pip", "gem", "docker", "chmod", "chmod +w", "rm", "find", "sed -i", "cd", "studio", "git -", "a:", "res://", "res:", "=res", "/dev/", ">", "> ", "+", "git_", ".gi", " ", "\t-", "a"];
  const fastest = (text) => Math.min(...Array.from({ length: 3 }, () => { const start = performance.now(); marksOf(text); return performance.now() - start; }));
  for (const program of programs) for (const end of [" ", "\n"]) {
    // What each looks for stands only at the end, in another command.
    const text = (size) => `${`${program}${end}`.repeat(size / (program.length + 1))}; push install 4755 /x`;
    // Eight times as long. Going through the rest from every place would take 64 times as long.
    const [short, long] = [fastest(text(32_768)), fastest(text(262_144))];
    assert.ok(long < 24 * Math.max(short, 0.5), `${JSON.stringify(program + end)}: ${short} and ${long}`);
  }
});

test("ST-404: words come out of a shell as they went in, and a text that is shown can be told from any other", () => {
  const { below, pick } = seededRandom();
  const letters = ["a", " ", "'", "\"", "\\", "$", "`", "\n", "*", "~", "=", "é", "\t", "!", "#", "-", "{", ";"];
  const lists = Array.from({ length: 200 }, () => Array.from({ length: 1 + below(4) }, () => Array.from({ length: below(5) }, () => pick(letters)).join("")));
  const script = lists.map((run) => `printf '%s\\0' ${run.length} ${wordsOf(run)}`).join("\n");
  const { stdout } = spawnSync(COMMAND_POLICY.shell[0], ["--noprofile", "--norc", "-c", script], { encoding: "utf8", env: {} });
  assert.deepEqual(stdout.split("\0").slice(0, -1), lists.flatMap((run) => [String(run.length), ...run]), `seed ${SEED}`);

  assert.deepEqual(shownText("ls -la 中文、\n"), { lines: ["ls -la 中文、⟦U+000A⟧", ""], unusual: 0 });
  assert.deepEqual(shownText("\u202esс\u200b\r\x1b[2J\t…⟦ "), { lines: ["⟦U+202E⟧s⟦U+0441⟧⟦U+200B⟧⟦U+000D⟧⟦U+001B⟧[2J⟦U+0009⟧⟦U+2026⟧⟦U+27E6⟧⟦U+0020⟧"], unusual: 9 });
  for (const character of ["\u00a0", "\u2028", "\u3164", "\uff41", "\u{1d41a}", "\u{e0041}", "é", "\u0301", "\u2010", "\ufe0f", "\u{1f600}", "ⅼ", "ο"]) assert.equal(shownText(`a${character}b`).unusual, 1, character.codePointAt(0).toString(16));
  const shown = new Map();
  const some = ["a", " ", "\n", "⟦", "U+000A", "⟧", "\u200b", "⟦U+000A⟧", "е", "e"];
  for (let round = 0; round < 5000; round += 1) {
    const text = Array.from({ length: 1 + below(5) }, () => pick(some)).join("");
    const lines = shownText(text).lines.join("\n");
    assert.equal(shown.get(lines) ?? text, text, `seed ${SEED}`);
    shown.set(lines, text);
  }
});

test("U-15: of a command that is only mentioned no more is said than which one it is", () => {
  const cases = { "npm run build -- --token abc": "npm run build", "godot --headless --path game": "godot", "/opt/my tools/x": "my tools/x", "/usr/bin/git status": "git status", "TOKEN=abc A='b c' npm test": null, "TOKEN=abc npm test": "npm test", "curl https://a/?key=b": "curl", "node\nx": "node", "mysql -psecret": "mysql", "echo sk_abcdefghijklmnopqrstuvwxyz0123456789": "echo", "'x y' z": null, "$(x)": null, "ｎpm test": null, "a b c d": "a b c" };
  for (const [text, words] of Object.entries(cases)) assert.equal(firstWords(text), words, text);
});

test("ST-404: a command gets the few variables that are named, whatever else there is, and no folder that moves with it", () => {
  const environment = commandEnvironment({
    PATH: ".:/usr/bin::node_modules/.bin:/bin:", HOME: "/h", LANG: "C", OPENAI_API_KEY: "s", ANY_NAME: "s", BASH_ENV: "/evil", ENV: "/evil", "BASH_FUNC_ls%%": "() { evil; }", NODE_OPTIONS: "--require /evil", GIT_DIR: "/evil", SSH_AUTH_SOCK: "/s", PI_CODING_AGENT_DIR: "/p", DYLD_INSERT_LIBRARIES: "/evil", path: "x", SHELL: "/bin/zsh", STUDIO_ATTEMPT: "other",
  }, { STUDIO_ATTEMPT: "attempt_1" });
  assert.deepEqual(environment, { PATH: "/usr/bin:/bin", HOME: "/h", LANG: "C", SHELL: "/bin/bash", TERM: "dumb", STUDIO_ATTEMPT: "attempt_1" });
});
