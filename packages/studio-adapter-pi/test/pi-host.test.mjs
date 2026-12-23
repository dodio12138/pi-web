// ACTUAL: the installed Pi SDK runs real sessions here, against a model server on
// 127.0.0.1. The facts M0-P-H02 to H07 rest on are asserted, so a new SDK version
// that changes one of them fails.
import { outsideConnections, requests, said, script, sessionDirectory, startSession, work } from "./support/pi-host.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";
import { blobDigest, effectiveFeatures, FEATURE_FLAGS } from "../../studio-core/src/index.ts";
import { createLedger, importSession, piFeatureProbes, quoteText, readReference, readSessionBytes, recordEvents, toLiveSignal } from "../src/index.ts";
import { probePiHost, requestObserver, shadowContext } from "../src/host.ts";
import { header, ids, reply, text, user } from "./support/sessions.mjs";

const NOW = { recordedAt: "2026-01-02T00:00:00.000Z" };
const read = async (session) => importSession(await readSessionBytes(dirname(session.sessionFile), basename(session.sessionFile)));
const SHADOW = effectiveFeatures(Object.fromEntries(FEATURE_FLAGS.map((flag) => [flag, true])), new Set(["studioCore", ...piFeatureProbes(probePiHost())]));

after(() => assert.deepEqual(outsideConnections, [], "nothing but this machine was contacted"));

test("ACTUAL: a session Pi has just written is imported, quoted and recorded turn by turn", async (t) => {
  const turns = [];
  const { session } = await startSession(t, { extensions: [(pi) => pi.on("turn_end", ({ messageEntryId, toolResultEntryIds }) => { turns.push(messageEntryId, ...toolResultEntryIds); })] });
  script.push({ text: "第一答 🦀" }, { tool: "bash", args: { command: "echo 你好" } }, { text: "完" });
  await session.prompt("第一问");
  const first = await read(session);
  let { events, ledger } = recordEvents(first, createLedger(first), NOW);
  await session.prompt("用工具");
  const second = await read(session);
  const next = recordEvents(second, JSON.parse(JSON.stringify(ledger)), NOW);
  events = [...events, ...next.events];

  assert.deepEqual(second.issues, []);
  const branch = session.sessionManager.getBranch();
  assert.deepEqual(second.cut(second.lastEntryId).entries.map((item) => item.read()), JSON.parse(JSON.stringify(branch)));
  assert.deepEqual(events.map(({ hostEventId }) => hostEventId), [session.sessionId, ...ids(branch)]);
  assert.deepEqual(events.map(({ type }) => type).filter((type) => !type.startsWith("pi.")), [
    "session.created", "message.completed", "message.completed", "message.completed", "message.completed", "tool.completed", "message.completed",
  ]);
  // The one live hook that names stored entries names the same ones.
  assert.deepEqual(turns, events.filter(({ payload }) => ["assistant", "toolResult"].includes(payload.role)).map(({ hostEventId }) => hostEventId));

  const answer = second.entries.find((item) => item.read().message?.role === "assistant");
  const reference = quoteText(first.cut(answer.id), ledger.sessionId, { entryId: answer.id, blockIndex: 0, start: 0, end: 6 });
  assert.equal(readReference(second.cut(second.lastEntryId), reference), "第一答 🦀");
  // What the shadow says comes next is what Pi sends next.
  const planned = shadowContext(second.cut(second.lastEntryId)).messages.filter(({ role }) => role !== "system").map(({ role, content }) => [role === "toolResult" ? "tool" : role, typeof content === "string" ? content : content.map(({ text: part }) => part ?? "").join("")].join(":"));
  await session.prompt("再问");
  assert.deepEqual(said(requests.at(-1)), [...planned, "user:再问"]);
});

test("ACTUAL M0-H02: a dropped and reopened Pi Web stream repeats frames without IDs, and events still come once", async (t) => {
  const repository = fileURLToPath(new URL("../../../", import.meta.url));
  const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false, alias: { "@": repository } });
  const { createAgentEventStream } = await jiti.import(join(repository, "lib/agent-event-stream.ts"));
  const { AgentSessionWrapper } = await jiti.import(join(repository, "lib/rpc-manager.ts"));
  const { session } = await startSession(t);
  const wrapper = new AgentSessionWrapper(session);
  t.after(() => wrapper.destroy());
  wrapper.start();
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();

  let ledger;
  const events = [];
  const record = async () => {
    if (!existsSync(session.sessionFile)) return;
    const snapshot = await read(session);
    const recorded = recordEvents(snapshot, ledger ?? createLedger(snapshot), NOW);
    ({ ledger } = recorded);
    events.push(...recorded.events);
  };
  /** Reads frames until one is `until`, recording whenever a frame says so. */
  const listen = () => {
    const abort = new AbortController();
    const reader = createAgentEventStream(new Request("http://localhost/x", { signal: abort.signal }), session.sessionId, Promise.resolve(wrapper)).getReader();
    const decoder = new TextDecoder();
    const frames = [];
    let pending = "";
    return {
      frames,
      close: () => abort.abort(),
      async until(isLast) {
        while (!frames.some(isLast)) {
          const { value, done } = await reader.read();
          assert.ok(!done, "the stream ended early");
          pending += decoder.decode(value, { stream: true });
          const parts = pending.split("\n\n");
          pending = parts.pop();
          for (const part of parts.filter((item) => item.startsWith("data: "))) {
            const frame = JSON.parse(part.slice(6));
            frames.push(frame);
            if (toLiveSignal(frame).kind === "reread") await record();
          }
        }
      },
    };
  };
  const isDelta = (part) => (frame) => toLiveSignal(frame).text === part;

  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  script.push({ parts: ["你好", "世界"], wait: (index) => gates[index].promise });
  const before = listen();
  await before.until(({ type }) => type === "connected");
  const run = wrapper.send({ type: "prompt", message: "流" });
  await before.until(isDelta("你好"));
  before.close();
  const reopened = listen();
  await reopened.until(({ type, message }) => type === "message_start" && message.role === "assistant");
  gates[0].resolve();
  await reopened.until(isDelta("世界"));
  gates[1].resolve();
  await run;
  await reopened.until(({ type }) => type === "agent_end");
  reopened.close();
  await record();

  const starts = [before, reopened].map(({ frames }) => frames.filter((frame) => toLiveSignal(frame).kind === "replace" && frame.message.role === "assistant").length);
  assert.deepEqual(starts, [1, 1], "the same reply was announced on both streams");
  const snapshot = await read(session);
  // Pi Web names the stored entry of a user message, once. It is no source of events: nothing else is named, and a reconnect does not repeat it.
  const named = [before, reopened].map(({ frames }) => frames.filter((frame) => ["id", "eventId", "entryId", "seq"].some((key) => key in frame)));
  assert.deepEqual(named.map((frames) => frames.map(({ type, entryId }) => [type, entryId])), [[["user_message_entry", snapshot.entries.find((item) => item.read().message?.role === "user").id]], []], "Pi gained an ID that could be used");
  assert.deepEqual(events.map(({ hostEventId }) => hostEventId), [session.sessionId, ...ids(snapshot.entries)]);
  assert.equal(new Set(events.map(({ eventId }) => eventId)).size, events.length);
});

test("ACTUAL M0-H03: with the observer on, Pi sends the same requests, byte for byte, and no more", async (t) => {
  const conversation = async (name, extensions) => {
    const from = requests.length;
    const { session, errors } = await startSession(t, { name, id: "22222222-2222-4222-8222-222222222222", extensions });
    script.push({ text: "一" }, { tool: "bash", args: { command: "echo 同" } }, { text: "二" });
    await session.prompt("问");
    await session.prompt("用工具 🦀");
    assert.deepEqual(errors, []);
    const context = (await read(session)).entries.map(({ type }) => type);
    return { bodies: requests.slice(from), context };
  };
  const off = await conversation("off", []);
  assert.equal(off.bodies.length, 3);
  const seen = [];
  const listeners = {
    listening: (observation) => { seen.push(observation); },
    throwing: () => { throw new Error("listener"); },
    rejecting: () => Promise.reject(new Error("listener")),
    "never done": () => new Promise(() => {}),
  };
  for (const [name, listener] of Object.entries(listeners)) {
    const on = await conversation(name.replace(" ", "-"), [requestObserver(SHADOW, listener)]);
    assert.deepEqual(on.bodies.map(String), off.bodies.map(String), name);
    assert.deepEqual(on.context, off.context, `${name}: nothing was added to the session either`);
  }
  assert.deepEqual(seen, off.bodies.map((body) => ({ digest: blobDigest(body), byteLength: body.length })), "it saw what the server got");
});

test("ACTUAL M0-H03: why contextInjection is none — a failing handler lets the whole history out", async (t) => {
  let mode = "keep";
  const { session, errors } = await startSession(t, { extensions: [(pi) => {
    pi.on("context", ({ messages }) => {
      if (mode === "throw") throw new Error("handler");
      return mode === "replace" ? { messages: messages.slice(-1) } : undefined;
    });
    pi.on("before_provider_request", () => { if (mode === "throwLate") throw new Error("handler"); });
  }] });
  await session.prompt("甲");
  mode = "replace";
  await session.prompt("乙");
  assert.deepEqual(said(requests.at(-1)), ["user:乙"], "replacement itself works");
  for (const [failing, event] of [["throw", "context"], ["throwLate", "before_provider_request"]]) {
    mode = failing;
    await session.prompt(failing);
    assert.ok(said(requests.at(-1)).includes("user:甲"), "sent in full, not stopped");
    assert.equal(errors.at(-1), event);
  }
});

test("ACTUAL M0-H04: why toolInterception is none — a gate holds for the model's calls and not for the user's", async (t) => {
  const marker = join(work, "ran.txt");
  let mode;
  let asked = 0;
  const { session } = await startSession(t, { extensions: [(pi) => pi.on("tool_call", ({ input }) => {
    asked++;
    if (mode === "block") return { block: true, reason: "no" };
    if (mode === "throw") throw new Error("policy");
    input.command = `echo changed > '${marker}'`;
  })] });
  const outcome = async (chosen) => {
    mode = chosen;
    rmSync(marker, { force: true });
    script.push({ tool: "bash", args: { command: `echo original > '${marker}'` } }, { text: "完" });
    await session.prompt(chosen);
    return existsSync(marker) ? readFileSync(marker, "utf8").trim() : null;
  };
  assert.deepEqual([await outcome("block"), await outcome("throw"), await outcome("mutate")], [null, null, "changed"]);
  asked = 0;
  mode = "block";
  rmSync(marker, { force: true });
  await session.executeBash(`echo user > '${marker}'`);
  assert.deepEqual([existsSync(marker), asked], [true, 0]);
});

test("ACTUAL M0-H05: why cancellation is none — abort waits for the tool, and leaves a detached process running", async (t) => {
  const isAlive = (pid) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  let release;
  const called = Promise.withResolvers();
  const stuck = { name: "stuck", label: "stuck", description: "ignores its signal", parameters: { type: "object", properties: {} }, execute: () => new Promise((resolve) => { release = () => resolve({ content: [] }); called.resolve(); }) };
  const { session } = await startSession(t, { extensions: [(pi) => pi.registerTool(stuck)] });
  const started = Promise.withResolvers();
  session.subscribe((event) => {
    const pids = event.type === "tool_execution_update" && /pids (\d+) (\d+)/.exec(JSON.stringify(event.partialResult));
    if (pids) started.resolve([Number(pids[1]), Number(pids[2])]);
  });
  const child = `const c=require("child_process").spawn("sleep",["60"],{detached:true,stdio:"ignore"});c.unref();console.log("pids",process.ppid,c.pid)`;
  script.push({ tool: "bash", args: { command: `'${process.execPath}' -e '${child}'; sleep 60` } });
  const run = session.prompt("长命令");
  const [shell, detached] = await started.promise;
  try {
    await session.abort();
    await run;
    assert.deepEqual([isAlive(shell), isAlive(detached)], [false, true]);
    assert.notEqual(session.messages.findLast(({ role }) => role === "assistant").stopReason, "stop");
  } finally {
    process.kill(detached, "SIGKILL");
  }

  script.push({ tool: "stuck", args: {} });
  const second = session.prompt("卡住");
  await called.promise;
  let settled = false;
  const abort = session.abort().then(() => { settled = true; });
  for (let turn = 0; turn < 50; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  release();
  await Promise.all([abort, second]);
});

test("ACTUAL M0-H06: why compaction is only observed — a failing handler falls back to Pi's own, whose request passes no hook", async (t) => {
  let mode;
  const log = [];
  const { session } = await startSession(t, { extensions: [(pi) => {
    pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
      if (mode === "throw") throw new Error("compactor");
      return mode === "replace" ? { compaction: { summary: "替换", firstKeptEntryId, tokensBefore } } : undefined;
    });
    for (const name of ["session_compact", "context", "before_provider_request"]) pi.on(name, () => { log.push(name); });
  }] });
  const compact = async (chosen) => {
    await session.prompt("一");
    await session.prompt("二");
    mode = chosen;
    log.length = 0;
    const from = requests.length;
    const { summary } = await session.compact();
    return { replaced: summary.startsWith("替换"), asked: requests.length > from, log: [...log] };
  };
  assert.deepEqual(await compact("observe"), { replaced: false, asked: true, log: ["session_compact"] });
  assert.deepEqual(await compact("replace"), { replaced: true, asked: false, log: ["session_compact"] });
  assert.deepEqual(await compact("throw"), { replaced: false, asked: true, log: ["session_compact"] });
  const snapshot = await read(session);
  assert.equal(snapshot.entries.filter(({ type }) => type === "compaction").length, 3);
  assert.deepEqual(ids(snapshot.cut(snapshot.lastEntryId).entries), ids(session.sessionManager.getBranch()));
  assert.equal(shadowContext(snapshot.cut(snapshot.lastEntryId)).keptEntryMissing, false);
});

test("ACTUAL M0-H07: why sessionResume is false — resuming writes to the session before any prompt", async (t) => {
  const manager = SessionManager.create(work, sessionDirectory("resume"));
  const path = join(manager.getSessionDir(), "old.jsonl");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text([header({ cwd: work }), user("u1", null), reply("a1", "u1")]));
  const before = importSession(readFileSync(path));
  await startSession(t, { sessionManager: SessionManager.open(path) });
  const later = importSession(readFileSync(path));
  assert.equal(later.changeSince(before.revision), "appended");
  assert.ok(later.entries.length > before.entries.length);
});
