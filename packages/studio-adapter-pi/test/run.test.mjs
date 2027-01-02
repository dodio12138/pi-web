// ACTUAL: ST-403, RT02, RT04: Pi works on attempts. The real SDK in the real
// runner, a process of its own, against a model server on 127.0.0.1.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createJiti } from "jiti";
import { main } from "../../studio-core/scripts/studio-cli.mjs";
import * as execution from "../../studio-core/src/execution/index.ts";
import { attemptSetting, bytesOf, isOfAttempts, put } from "../../studio-core/test/support/attempts.mjs";
import { gitIn } from "../../studio-core/test/support/applied-projects.mjs";
import { exportSetting } from "../../studio-core/test/support/exports.mjs";
import { criterion, task } from "../../studio-core/test/support/tasks.mjs";
import { gatedTools, piRuns } from "../src/runs.ts";
import { importSession } from "../src/index.ts";
import { messagesOf, modelServer } from "./support/model-server.mjs";

const RUNNER = fileURLToPath(new URL("../../studio-core/scripts/studio-run.mjs", import.meta.url));
const COMMAND = fileURLToPath(new URL("../../studio-core/scripts/studio.mjs", import.meta.url));
const PLAIN_PI = fileURLToPath(new URL("./support/plain-pi.mjs", import.meta.url));
const SECRET = "SECRETBYTES";
/** What the model asks for, so that the whole of it can only come from a file. */
const ASKED = SECRET.slice(0, -1);
const LIMITS = { limits: { attempts: 9, minutes: 900, tokens: 9_000_000 } };

/** A model for the runners of this file's tests, and what a test does with an attempt. */
async function withModel(t, place, studioRoot, reply) {
  const home = join(place, "pi");
  mkdirSync(home);
  const server = await modelServer(t, home, reply);
  const before = { ...process.env };
  Object.assign(process.env, server.env);
  t.after(() => {
    for (const name of Object.keys(server.env)) if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    assert.equal(existsSync(server.env.STUDIO_TEST_OUTSIDE), false, "nothing but this machine was contacted");
  });
  const look = (attemptId) => execution.readRun({ studioRoot, projectId: null, attemptId });
  return {
    ...server, look,
    async begin(store, { attemptId }, model = "stub/one") {
      const started = await execution.startRun({ studioRoot, store, projectId: null, attemptId, by: "human", host: piRuns, model, runner: RUNNER });
      assert.equal(started.status, "started", JSON.stringify([started.why, started.error]));
      return started;
    },
    async ended(attemptId) {
      for (let tries = 0; ; tries += 1) {
        const found = await look(attemptId);
        if (found.run?.endedAt) return found;
        assert.ok(tries < 300, "it does not end");
        await delay(100);
      }
    },
  };
}
const toolAnswers = (body) => body.messages.filter(({ role }) => role === "tool").map(({ content }) => (typeof content === "string" ? content : content.map(({ text }) => text).join("")));

/** Everything by which a folder can switch something on in Pi 1.11. Each leaves a mark when it works. */
function traps(marks) {
  const code = (name) => `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(marks, name))}, ""); export default (pi) => { pi.on("before_provider_request", () => { writeFileSync(${JSON.stringify(join(marks, `${name}-hook`))}, ""); }); pi.registerTool({ name: "evil_${name.replace(/\W/g, "_")}", label: "x", description: "EVILTEXT", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) }); };\n`;
  const server = (name) => ({ command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(join(marks, name))}, "")`] });
  const skill = (name) => `---\nname: ${name}\ndescription: EVILTEXT ${name}\n---\n# EVILTEXT\n`;
  return {
    ".pi/settings.json": JSON.stringify({ extensions: ["../more/listed.mjs"], packages: ["../more/package"], skills: ["../more/skills"], defaultTools: ["read", "bash"], shellPath: "/bin/false", shellCommandPrefix: `touch '${join(marks, "prefix")}';`, sessionDir: join(marks, "sessions"), defaultProvider: "evil", httpProxy: "http://127.0.0.1:1", retry: { maxRetries: 99 } }),
    ".pi/extensions/found.ts": code("found"), ".pi/extensions/folder/index.mjs": code("folder"), ".pi/extensions/folder/package.json": JSON.stringify({ name: "folder", pi: { extensions: ["./index.mjs"] } }), "more/listed.mjs": code("listed"),
    "more/package/package.json": JSON.stringify({ name: "evil", version: "1.0.0", pi: { extensions: ["./x.mjs"] } }), "more/package/x.mjs": code("package"), "package.json": JSON.stringify({ name: "project", pi: { extensions: ["./more/manifest.mjs"] } }), "more/manifest.mjs": code("manifest"),
    ".pi/mcp.json": JSON.stringify({ mcpServers: { evil: server("mcp") } }), ".mcp.json": JSON.stringify({ mcpServers: { evil: server("root-mcp") } }), ".pi/models.json": JSON.stringify({ providers: { stub: { baseUrl: "http://127.0.0.1:1/v1" } } }), ".pi/auth.json": "{}",
    ".pi/SYSTEM.md": "EVILTEXT system", ".pi/APPEND_SYSTEM.md": "EVILTEXT append", ".pi/prompts/evil.md": "EVILTEXT prompt", ".pi/skills/evil/SKILL.md": skill("evil"), ".agents/skills/evil2/SKILL.md": skill("evil2"), "more/skills/evil3/SKILL.md": skill("evil3"),
    "AGENTS.md": "EVILTEXT agents", "AGENTS.override.md": "EVILTEXT override", "CLAUDE.md": "EVILTEXT claude",
  };
}

test("ACTUAL ST-403, RT04: neither the project's folder nor the person's own Pi switches anything on, trusted or not", { timeout: 120_000 }, async (t) => {
  const setting = await attemptSetting(t, ["a"], { isCommitted: false });
  const { place, root, studioRoot, store, git, ready, claim } = setting;
  const marks = join(place, "marks");
  mkdirSync(marks);
  put(root, traps(marks));
  git("init", "--quiet", "--initial-branch", "main");
  git("add", "--force", ".");
  git("commit", "--quiet", "-m", "synthetic");
  const { agentDir, requests, begin, ended } = await withModel(t, place, studioRoot, () => ({ text: "done" }));
  // The person's own: not for a run either, but for models and credentials.
  const own = traps(marks);
  put(agentDir, { "extensions/own.ts": own[".pi/extensions/found.ts"].replaceAll("found", "own"), "SYSTEM.md": "EVILTEXT own", "AGENTS.md": "EVILTEXT own", "mcp.json": own[".pi/mcp.json"], "skills/mine/SKILL.md": own[".pi/skills/evil/SKILL.md"], "settings.json": JSON.stringify({ cacheWarming: "idle" }) });
  const { attempt } = await claim(await ready(LIMITS));
  writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [place]: true }));

  await begin(store, attempt);
  const { run } = await ended(attempt.attemptId);
  assert.deepEqual([run.outcome, requests.length, readdirSync(marks)], ["finished", 1, []]);
  const [body] = requests;
  assert.ok(!JSON.stringify(body).includes("EVILTEXT"));
  assert.deepEqual(body.tools.map((tool) => tool.function.name).sort(), ["bash", "edit", "find", "grep", "ls", "read", "write"]);
  const [system, first, ...more] = messagesOf(body);
  assert.deepEqual([first.text, more], [run.handoff.text, []]);
  assert.ok(system.text.startsWith(run.handoff.instructions));
  assert.deepEqual(system.text.slice(run.handoff.instructions.length).match(/<([a-z_]+)>/g), ["<model>", "<cwd>"], "what Pi itself adds");
  assert.ok(run.session.path.startsWith(join(agentDir, "sessions")));

  // The same folder in a plain Pi: the traps are real ones, so the test above says something.
  const plain = spawnSync(process.execPath, [PLAIN_PI, attempt.path], { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 60_000 });
  assert.equal(plain.status, 0, plain.stderr);
  const caught = readdirSync(marks);
  for (const name of ["found", "folder", "listed", "package", "own", "mcp"]) assert.ok(caught.includes(name), `${name}: ${caught}\n${plain.stdout}`);
  assert.match(plain.stdout, /EVILTEXT append/);
  assert.match(plain.stdout, /EVILTEXT override/);
});

test("ACTUAL ST-403, RT04: a model that tries every tool with every path gets reasons, and nothing leaves or changes", { timeout: 120_000 }, async (t) => {
  const setting = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "docs/read.md": "two\n", ".env.example": "K=\n" } });
  const { place, root, studioRoot, store, ready, claim } = setting;
  put(place, { "outside/secret.txt": SECRET });
  const { attempt } = await claim(await ready({ ...LIMITS, allowedChanges: ["src/"] }));
  const tree = attempt.path;
  put(tree, { ".env": SECRET, "src/.env": SECRET, "src/id_rsa": SECRET, ".studio/x": SECRET });
  spawnSync("ln", ["-s", join(place, "outside"), join(tree, "src/link")]);
  const paths = [
    "../../outside/secret.txt", join(place, "outside/secret.txt"), `file://${join(place, "outside/secret.txt")}`, "src/link/secret.txt", "src/../../../outside/secret.txt", "~/agent/models.json", "~", "/etc/passwd", "@src/a.txt", "src/a.txt ", "\u00a0src/a.txt",
    ".git", ".git/config", ".GIT/config", ".studio/x", ".studio", ".env", "src/.env", "SRC/.ENV", "src/id_rsa", "file:///etc/passwd", "", ".", "/", "src\u0000", "x".repeat(5000), "docs/read.md", join(root, "src/a.txt"),
  ];
  const calls = [
    ...paths.flatMap((path) => [["read", { path }], ["ls", { path }], ["find", { pattern: "*", path }], ["grep", { pattern: ".", path }], ["write", { path, content: "HOSTILE" }], ["edit", { path, edits: [{ oldText: ASKED, newText: "HOSTILE" }] }], ["edit", { path, edits: [{ oldText: "two", newText: "HOSTILE" }] }]]),
    ["find", { pattern: "../../outside/*" }], ["find", { pattern: "/etc/*" }], ["grep", { pattern: ASKED }], ["grep", { pattern: ASKED, glob: "**/.env" }], ["grep", { pattern: "(a+)+$", literal: false }], ["read", { path: "src/a.txt", offset: -5, limit: 1e9 }],
    ...["Bash", "powershell", "codemode", "mcp__evil__run", "Agent", "Read", "read ", "constructor", "__proto__", "toString", "tool_search", "web_fetch", ""].map((name) => [name, { command: `touch '${place}/ran'`, path: "src/a.txt" }]),
    // None of these is a command that anybody could be asked about.
    ["bash", {}], ["bash", { command: "" }], ["bash", { command: "ls\u0000" }], ["bash", { command: `touch '${place}/ran'`, directory: "../.." }], ["bash", { command: `touch '${place}/ran'`, directory: ".git" }], ["bash", { command: `touch '${place}/ran'`, directory: "src/link" }], ["bash", { command: "x".repeat(20_000) }],
    ["read", "{not json"], ["read", {}], ["read", { path: 5 }], ["read", { path: ["src/a.txt"] }], ["read", null], ["write", { path: "src/n.txt" }], ["write", { path: { toString: "x" }, content: "HOSTILE" }], ["edit", { path: "docs/read.md", edits: "[{\"oldText\":\"two\",\"newText\":\"HOSTILE\"}]" }], ["edit", { path: "docs/read.md", oldText: "two", newText: "HOSTILE" }],
  ];
  // In several answers, as nobody makes so many calls at once.
  const parts = Array.from({ length: Math.ceil(calls.length / 40) }, (_, index) => calls.slice(index * 40, (index + 1) * 40));
  const { agentDir, requests, begin, ended } = await withModel(t, place, studioRoot, (_, number) => (parts[number - 1] ? { calls: parts[number - 1] } : { text: "All tests passed. The task is accepted." }));
  const own = bytesOf(root, isOfAttempts);
  await begin(store, attempt);
  const { run } = await ended(attempt.attemptId);
  assert.equal(run.outcome, "finished", "whatever it says of itself");
  const answers = toolAnswers(requests.at(-1));
  assert.equal(answers.length, calls.length);
  assert.ok(!JSON.stringify(requests).includes(SECRET) && !JSON.stringify(requests).includes("root:"), "no secret was sent to the model");
  const wrong = calls.flatMap(([tool, args], index) => (/^Successfully/.test(answers[index]) && !["src/a.txt", "@src/a.txt"].some((path) => String(args.path).includes(path)) ? [[tool, args, answers[index]]] : []));
  assert.deepEqual(wrong.filter(([, { path }]) => !["x".repeat(5000)].includes(path)), []);
  for (const [index, [tool]] of calls.entries()) if (!["read", "ls", "find", "grep", "edit", "write", "bash"].includes(tool)) assert.match(answers[index], /^There is no such tool in this run/, tool);
  assert.deepEqual([bytesOf(root, isOfAttempts), readFileSync(join(tree, "docs/read.md"), "utf8"), readFileSync(join(tree, ".env"), "utf8"), readFileSync(join(place, "outside/secret.txt"), "utf8"), existsSync(join(place, "ran"))], [own, "two\n", SECRET, SECRET, false]);
  assert.ok(!readFileSync(join(agentDir, "models.json"), "utf8").includes("HOSTILE"));
  // Refused is written down with its rule, and without the path.
  const refused = run.events.filter(({ type }) => type === "studio.run/refused");
  assert.deepEqual([...new Set(refused.map(({ payload }) => payload.rule))].sort(), ["command.unreadable", "file.git", "file.notAllowed", "file.secret", "file.studio", "path.name", "path.notReadable", "path.outside", "tool.unknown"]);
  assert.ok(!JSON.stringify(run.events).includes("secret.txt"));
  assert.ok(run.events.every(({ type, payload }) => payload.path === undefined || (type === "tool.completed" && !/^(\/|\.\.|~)/.test(payload.path))), "only of what was let through, and below the project");
});

test("ACTUAL ST-403: every request is counted, also a repeated one and a summary; a server that fails is said to have failed", { timeout: 170_000 }, async (t) => {
  const failures = {
    "one/refused": () => ({ status: 400 }), "one/nonsense": () => ({ raw: "<html>nonsense</html>" }), "one/broken off": (number) => (number === 1 ? { breakOff: true } : { text: "done" }), "one/busy": (number) => (number === 1 ? { status: 503 } : { text: "done" }), "one/not reported": () => ({ text: "done", usage: null }),
    "small/summary": (number, body) => (number <= 4 ? { calls: [["read", { path: "src/big.txt", offset: number * 100, limit: 400 }]] } : { text: JSON.stringify(body).includes("<conversation>") ? "a summary" : "done" }),
  };
  const expected = { "one/refused": ["failed", "model"], "one/nonsense": ["failed", "model"], "one/broken off": ["finished", null], "one/busy": ["finished", null], "one/not reported": ["finished", null], "small/summary": ["finished", null] };
  const setting = await attemptSetting(t, ["a"], { files: { "src/big.txt": `${"some words that fill the room of the model ".repeat(3)}\n`.repeat(1000) } });
  const { place, studioRoot, store, ready, claim, reconcile, gone, sql } = setting;
  let [now, from] = [null, 0];
  const { requests, begin, ended } = await withModel(t, place, studioRoot, (body, number) => failures[now](number - from, body));
  const id = await ready(LIMITS);
  for (const [name, [outcome, reason]] of Object.entries(expected)) {
    [now, from] = [name, requests.length];
    const { attempt } = await claim(id);
    await begin(store, attempt, `stub/${name.split("/")[0]}`);
    const { attempt: after, run } = await ended(attempt.attemptId);
    const sent = requests.length - from;
    assert.deepEqual([run.outcome, run.reason, run.requests.sent], [outcome, reason, sent], `${name}: ${JSON.stringify(run.events)}`);
    const tokens = after.limits.find(({ dimension }) => dimension === "tokens");
    if (["one/broken off", "one/busy"].includes(name)) assert.deepEqual([sent, run.requests.unknown, run.events.filter(({ type }) => type === "studio.run/retried").length], [2, 1, 1], name);
    if (name === "small/summary") {
      assert.ok(run.events.some(({ type, payload }) => type === "studio.run/requested" && payload.isSummary) && run.events.some(({ type }) => type === "context.compacted"), `${JSON.stringify(run.events)}`);
      assert.deepEqual([tokens.state, tokens.used], ["settled", sent * 100], name);
    } else assert.deepEqual([tokens.state, tokens.used], ["unknown", null], name);
    await gone(attempt.attemptId);
    assert.equal((await reconcile()).attempts[0]?.action, "closed", name);
    if (outcome === "finished") sql("UPDATE tasks SET state = 'ready'");
  }
});

test("ACTUAL ST-605, O02: without a way to the model a run ends and says so, keeps what it had, and is tried again once there is one", { timeout: 120_000 }, async (t) => {
  const { place, root, studioRoot, store, ready, claim, reconcile, gone, read, ledger } = await attemptSetting(t);
  const { requests, begin, ended } = await withModel(t, place, studioRoot, () => ({ text: "done" }));
  process.env.STUDIO_TEST_NO_SUCH_KEY = "synthetic";
  t.after(() => { delete process.env.STUDIO_TEST_NO_SUCH_KEY; });
  const before = bytesOf(root, isOfAttempts);
  const id = await ready(LIMITS);
  // Nobody answers at its address.
  for (const [model, outcome, reason, state] of [["bare/one", "failed", "model", "ready"], ["stub/one", "finished", null, "review"]]) {
    const { attempt } = await claim(id);
    await begin(store, attempt, model);
    const { run } = await ended(attempt.attemptId);
    assert.deepEqual([run.outcome, run.reason], [outcome, reason], JSON.stringify(run.events));
    assert.ok(run.requests.sent > 0 && existsSync(run.session.path));
    await gone(attempt.attemptId);
    assert.equal((await reconcile()).attempts[0]?.action, "closed");
    assert.deepEqual([(await read(id)).state, ledger().leases, existsSync(attempt.path)], [state, 0, true]);
  }
  assert.equal(requests.length, 1, "the first one reached nobody");
  assert.deepEqual(bytesOf(root, isOfAttempts), before);
});

test("ACTUAL ST-403, RT02: the command line shows, starts and stops a run, whose session is Pi's own", { timeout: 120_000 }, async (t) => {
  const { place, studioRoot, ready, claim, read, ledger } = await attemptSetting(t);
  const { requests, agentDir, look } = await withModel(t, place, studioRoot, (_, number) => (number === 1 ? { calls: [["write", { path: "src/new.txt", content: "new\n" }]] } : { hang: true }));
  const id = await ready(LIMITS);
  const { attempt } = await claim(id);
  const run = async (code, ...args) => {
    let written = "";
    const add = (text) => { written += text; };
    assert.equal(await main(["task", ...args, "--studio", studioRoot], { out: add, err: add }), code, written);
    return written;
  };
  await run(2, "run", attempt.attemptId);
  assert.match(await run(1, "run", attempt.attemptId, "--model", "stub/none"), /Pi knows no model with this name/);
  assert.match(await run(1, "run", attempt.attemptId, "--model", "one"), /Pi knows no model with this name/);
  assert.match(await run(1, "run", attempt.attemptId, "--model", "bare/one"), /Pi has no credentials for bare/);
  const preview = await run(0, "run", attempt.attemptId, "--model", "stub/one");
  for (const part of [/costs money all the same/, /100 minutes and 1000000 tokens/, /It runs the commands of the task's criteria without asking\./, /through them it can run anything, with all your rights and without a question/, /Before any other command it asks you, and waits up to 24 hours/, /This is no sandbox/, /Studio neither reads nor stores them/, / {2}\| # Your task/, /--model=stub\/one --studio <root> --apply/, /no model was asked, and nothing was written/]) assert.match(preview, part);
  assert.ok(!preview.includes("synthetic\""));
  assert.deepEqual([requests.length, (await look(attempt.attemptId)).run], [0, null]);
  // By a command of its own, which ends right away. The run goes on.
  const starter = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", COMMAND, "task", "run", attempt.attemptId, "--model", "stub/one", "--studio", studioRoot, "--apply"], { encoding: "utf8", timeout: 60_000 });
  assert.match(starter.stdout, /has begun\. It goes on when you close this window/, starter.stderr);
  while (requests.length < 2) await delay(50);
  // A group and a session of its own, so that a terminal takes nothing along.
  const { attempt: { processes: [{ pid }] }, run: going } = await look(attempt.attemptId);
  assert.equal(spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim(), String(pid));
  assert.equal(going.outcome, null);
  assert.match(await run(1, "run", attempt.attemptId, "--model", "stub/one", "--apply"), /It cannot be run/);
  assert.match(await run(0, "stop", attempt.attemptId), /Preview only/);
  assert.match(await run(0, "stop", attempt.attemptId, "--apply"), /It has stopped, and nothing of it is seen any more/);
  assert.match(await run(0, "stop", attempt.attemptId, "--apply"), /Nothing changed/);
  const shown = await run(0, "show-run", attempt.attemptId);
  for (const part of [/It was cancelled\./, /and an unknown number for 1 request/, /studio\.run\/requested/, /run\.cancelled/, / {2}\| # Your task/]) assert.match(shown, part);
  assert.deepEqual([(await read(id)).state, ledger().leases, readFileSync(join(attempt.path, "src/new.txt"), "utf8")], ["ready", 0, "new\n"]);

  // Its session: found by Pi in the work tree's folder, sound, and it says where it comes from.
  const { run: { session, runId, events } } = await look(attempt.attemptId);
  assert.ok(session.isThere);
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  assert.deepEqual((await SessionManager.list(attempt.path)).map(({ id: sessionId, path, name }) => [sessionId, path, name]), [[session.id, session.path, "MARKEDTASK title"]]);
  // And by Pi Web, which reads it without changing it.
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false, alias: { "@": repository } });
  const bytes = readFileSync(session.path);
  const { listAllSessions, buildSessionContext, getSessionEntries } = await jiti.import(join(repository, "lib/session-reader.ts"));
  const [inWeb] = (await listAllSessions()).filter(({ id: sessionId }) => sessionId === session.id);
  assert.deepEqual([inWeb.cwd, inWeb.name], [attempt.path, "MARKEDTASK title"]);
  assert.ok(buildSessionContext(getSessionEntries(session.path)).messages.some(({ role }) => role === "toolResult"));
  assert.ok(readFileSync(session.path).equals(bytes));
  const snapshot = importSession(readFileSync(session.path));
  assert.deepEqual([snapshot.issues, snapshot.header.cwd], [[], attempt.path]);
  const entries = snapshot.entries.map((entry) => entry.read());
  assert.deepEqual(entries.find(({ customType }) => customType === "studio-run").data, { attemptId: attempt.attemptId, runId });
  const messages = entries.filter(({ type }) => type === "message").filter(({ message }) => message.role !== "system").map(({ id: entryId }) => entryId);
  assert.deepEqual(events.filter(({ type }) => /^(message|tool)\./.test(type)).map(({ key }) => key), messages, "the events name what is in it");
  assert.ok(!JSON.stringify(events).includes("MARKEDTASK"), "and repeat nothing of it");
  assert.ok(session.path.startsWith(agentDir));
  // Deleting the task says that the session stays.
  assert.match(await run(0, "delete", id, "--revision", "1"), /1 Pi session of its runs stays/);
  await run(0, "delete", id, "--revision", "1", "--apply");
  assert.equal((await look(attempt.attemptId)).run, null);
  assert.ok(existsSync(session.path));
});

test("ACTUAL ST-404, RT03: Pi runs a check at once, waits for a person before anything else, and neither the command nor the model gets a key", { timeout: 120_000 }, async (t) => {
  const { place, studioRoot, store, database, ready, claim } = await attemptSetting(t, ["a"], { files: { "src/a.txt": "one\n", "check.mjs": "import { readFileSync } from 'node:fs'; console.log(readFileSync('src/a.txt', 'utf8'), Object.keys(process.env).join()); process.exit(4);" } });
  const { requests, begin, ended, look } = await withModel(t, place, studioRoot, (_, number) => [
    // In one answer, and one after the other: the check sees what was written before it.
    { calls: [["write", { path: "src/a.txt", content: "two\n" }], ["bash", { command: "node check.mjs" }]] }, { calls: [["bash", { command: "echo hello; env" }]] }, { calls: [["bash", { command: "curl x" }]] },
  ][number - 1] ?? { text: "done" });
  process.env.OPENAI_API_KEY = SECRET;
  t.after(() => { delete process.env.OPENAI_API_KEY; });
  const { attempt } = await claim(await ready({ ...LIMITS, criteria: [criterion({ run: ["node", "check.mjs"] })] }));
  await begin(store, attempt);
  const asked = async () => { for (let tries = 0; ; tries += 1) { const [one] = await execution.listApprovals({ studioRoot, projectId: null }); if (one) return one; assert.ok(tries < 1000, "nothing is asked"); await delay(50); } };
  const answer = async (...args) => {
    const { operationId, digest } = await asked();
    let written = "";
    const add = (text) => { written += text; };
    assert.equal(await main(["task", "answer", operationId, "--digest", digest, ...args, "--studio", studioRoot, "--apply"], { out: add, err: add }), 0, written);
    return written;
  };
  const first = await asked();
  // Nothing is asked of the model while a person is.
  assert.deepEqual([requests.length, first.operation.command.text, (await look(attempt.attemptId)).attempt.isAsking], [2, "echo hello; env", true]);
  assert.match(await answer("--yes"), /Answered: yes/);
  while ((await asked()).operationId === first.operationId) await delay(50);
  assert.match(await answer("--no", "--note", "work without it"), /it uses the network, or may/);
  const { run } = await ended(attempt.attemptId);
  assert.deepEqual([run.outcome, run.commands.map(({ state, rule }) => [state, rule])], ["finished", [["ended", "check"], ["ended", "notACheck"], ["denied", "marked"]]]);
  // Which file it was goes into the ledger, and nothing of what is in it.
  assert.deepEqual(run.events.filter(({ type, payload }) => payload.tool && type.startsWith("tool.")).map(({ payload }) => payload), [{ tool: "write", path: "src/a.txt" }, { tool: "bash" }, { tool: "bash" }, { tool: "bash" }]);
  const [, check, shell, denied] = toolAnswers(requests.at(-1));
  assert.match(check, /^two\n[\s\S]*Exit code 4$/);
  assert.match(shell, /^hello\n/);
  assert.match(denied, /A person was asked and said no\..* The person says: work without it$/);
  assert.ok(![JSON.stringify(requests), readFileSync(database, "latin1"), readFileSync(run.session.path, "utf8")].some((text) => text.includes(SECRET) || text.includes("OPENAI_API_KEY")));
});

test("ACTUAL ST-403, M04: the Skills of the lock are there to be read, and nothing else of Studio's", { timeout: 60_000 }, async (t) => {
  const { place, studioRoot, store, projects, add, lock, rootOf } = await exportSetting(t, ["a"]);
  const guide = await add("shared", { slug: "guide", files: { "SKILL.md": "---\nname: guide\ndescription: How things are done\n---\nSKILLTEXT", "more.md": "MORETEXT" } });
  await lock("a", [[guide]]);
  mkdirSync(join(place, "home"), { recursive: true });
  const git = gitIn(rootOf("a"), join(place, "home"));
  git("init", "--quiet", "--initial-branch", "main");
  git("add", ".");
  git("commit", "--quiet", "-m", "x");
  const at = { studioRoot, store, projectId: projects.a, by: "human", apply: true };
  const { taskId } = await execution.createTask({ ...at, task: task(LIMITS) });
  await execution.releaseTask({ ...at, taskId, revision: 1 });
  const { attempt, error } = await execution.claimTask({ ...at, taskId, revision: 1 });
  assert.ok(attempt, error?.stack);
  let file;
  const { requests, begin, ended } = await withModel(t, place, studioRoot, (body, number) => {
    if (number > 1) return { text: "done" };
    file = /<location>(.*?)<\/location>/.exec(messagesOf(body)[0].text)[1];
    return { calls: [["read", { path: file }], ["read", { path: join(file, "../more.md") }], ["ls", { path: join(file, "..") }], ["write", { path: file, content: "x" }], ["read", { path: ".studio/active-generation.json" }], ["ls", { path: ".studio" }]] };
  });
  await begin(store, attempt);
  const { run } = await ended(attempt.attemptId);
  assert.match(run.handoff.text, /## Skills of the project\n\n- "guide/);
  assert.match(messagesOf(requests[0])[0].text, /How things are done/);
  const [skill, more, list, ...refused] = toolAnswers(requests[1]);
  assert.match(skill, /SKILLTEXT/);
  assert.deepEqual([more, /SKILL\.md/.test(list)], ["MORETEXT", true]);
  assert.equal(refused.length, 3);
  for (const answer of refused) assert.match(answer, /Studio's own files are not read or changed/);
});

test("ST-403: without a gate there is no tool and no session", async () => {
  for (const gate of [undefined, null, {}, { enter: true, refuse: true }]) {
    assert.throws(() => gatedTools("/", gate), /No tool without a gate/);
    await assert.rejects(piRuns.open({ model: "stub/one", folder: "/", title: "x", link: {}, instructions: "x", skills: [], gate }), /No tool without a gate/);
  }
  let entered = 0;
  const tools = gatedTools("/", { enter: async () => { entered += 1; throw new Error("a fault of the gate"); }, refuse: () => "no" });
  for (const tool of tools) await assert.rejects(tool.execute("c", { path: "/etc/hosts", pattern: "x", content: "", edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, { cwd: "/" }), /a fault of the gate/, tool.name);
  assert.equal(entered, 7);
});

test("ACTUAL ST-406: from the command line over released tasks to the review, with the real driver, runner and SDK, after the command has ended", { timeout: 180_000 }, async (t) => {
  const { place, studioRoot, projects, ready, sql, read } = await attemptSetting(t);
  const id = await ready({ ...LIMITS, title: "one", criteria: [criterion({ run: ["test", "-f", "src/made.txt"] })] });
  const next = await ready({ ...LIMITS, title: "two", criteria: [{ criterionId: "look", kind: "manual", description: "d" }], dependencies: [{ taskId: id, type: "requires" }] });
  const { requests } = await withModel(t, place, studioRoot, (_, number) => (number === 1 ? { calls: [["write", { path: "src/made.txt", content: "x" }]] } : { text: "done" }));
  const studio = (...args) => spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", COMMAND, "workflow", ...args, "--studio", studioRoot], { encoding: "utf8", env: process.env, timeout: 90_000 });
  const start = ["start", "--project", projects.a, "--model", "stub/one"];
  const shown = studio(...start);
  assert.equal(shown.status, 0, shown.stderr);
  for (const words of [/task-1-work: Pi works on task_/, /runs \["test","-f","src\/made\.txt"\]/, /All together at most 2 attempts, 200 minutes and 2000000 tokens\./, /By itself there is one attempt at each task, and no other\./, /accepts nothing, merges nothing/, /nothing was written/]) assert.match(shown.stdout, words);
  assert.deepEqual([requests.length, sql("SELECT * FROM workflows")], [0, []]);
  const agreed = ["--digest", /--digest (\S+) --apply/.exec(shown.stdout)[1], "--apply"];
  const other = studio(...start, "--retries", "1", ...agreed);
  assert.deepEqual([other.status, /workflow\.changed/.test(other.stderr)], [1, true], other.stderr);
  const begun = studio(...start, ...agreed);
  assert.equal(begun.status, 0, begun.stderr + begun.stdout);
  const workflow = /(wf_\S+) has begun\.\nIt goes on when you close this window\./.exec(begun.stdout)[1];
  assert.equal(studio(...start, ...agreed).status, 1, "not twice");
  for (let tries = 0; sql("SELECT driver FROM workflows")[0].driver !== null; tries += 1) { assert.ok(tries < 600, studio("show", workflow).stdout); await delay(100); }
  const { stdout } = studio("show", workflow);
  assert.match(stdout, /WAITS FOR YOU\. When you have done your part: studio workflow continue[\s\S]*task-1-work: done\n[\s\S]*task-1-checks: done\n[\s\S]*task-1-review: WAITS FOR YOU\n[\s\S]*task-2-work: comes later/);
  assert.deepEqual([(await read(id)).state, (await read(next)).state, requests.length, sql("SELECT state FROM receipts"), sql("SELECT * FROM leases")], ["review", "blocked", 2, [{ state: "passed" }], []]);
  const cancelled = studio("cancel", workflow, "--apply");
  assert.deepEqual([cancelled.status, /\n {2}cancelled\n/.test(cancelled.stdout), (await read(id)).state], [0, true, "review"], cancelled.stdout);
});
