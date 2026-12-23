// ST-006 item 5: Studio events come from stored entries only, once each.
import assert from "node:assert/strict";
import test from "node:test";
import { createId, parseDocument } from "../../studio-core/src/index.ts";
import { assertCode } from "../../studio-core/test/helpers.mjs";
import { createLedger, importSession, recordEvents, toLiveSignal } from "../src/index.ts";
import { BRANCHY, bytes, entry, header, reply, text, user } from "./support/sessions.mjs";

const NOW = { recordedAt: "2026-01-02T00:00:00.000Z" };
const record = (entries, ledger, options = NOW) => {
  const snapshot = importSession(bytes(entries));
  return recordEvents(snapshot, ledger ?? createLedger(snapshot), options);
};
/** What a caller gets back from its database. */
const stored = (ledger) => JSON.parse(JSON.stringify(ledger));

test("ST-006: every entry gives one event that keeps Pi's ID, its branch and its cause", () => {
  const { events, ledger } = record(BRANCHY);
  assert.deepEqual(events.map(({ type, hostEventId, seq }) => [type, hostEventId, seq]), [
    ["session.created", header().id, 0], ["message.completed", "u1", 2], ["message.completed", "a1", 3], ["message.completed", "u2a", 4], ["message.completed", "a2a", 5],
    ["message.completed", "u2b", 6], ["message.completed", "a2b", 7], ["context.compacted", "c1", 8], ["message.completed", "u3b", 9],
  ]);
  const byHost = new Map(events.map((event) => [event.hostEventId, event]));
  for (const event of events) {
    assert.deepEqual(parseDocument("RuntimeEvent", event), event);
    assert.equal(event.sessionId, ledger.sessionId);
    assert.ok(!("runId" in event) && !("projectId" in event), "nothing invented");
  }
  for (const item of BRANCHY.slice(2)) assert.equal(byHost.get(item.id).parentEventId, byHost.get(item.parentId).eventId);
  const branchOf = (id) => byHost.get(id).branchId;
  assert.deepEqual([branchOf("a1"), branchOf("a2a")], [branchOf("u1"), branchOf("u1")]);
  assert.deepEqual([branchOf("a2b"), branchOf("u3b")], [branchOf("u2b"), branchOf("u2b")]);
  assert.notEqual(branchOf("u1"), branchOf("u2b"));
  const projectId = createId("project");
  assert.ok(record(BRANCHY, undefined, { ...NOW, projectId }).events.every((event) => event.projectId === projectId));
});

test("ST-006: reading again records nothing, and an append records only what is new", () => {
  const first = record(BRANCHY);
  const again = record(BRANCHY, stored(first.ledger));
  assert.deepEqual([again.events, again.ledger], [[], first.ledger]);
  const appended = record([...BRANCHY, reply("x", "a2a"), user("y", "a1")], stored(first.ledger));
  assert.deepEqual(appended.events.map(({ hostEventId }) => hostEventId), ["x", "y"]);
  const old = new Map(first.events.map((event) => [event.hostEventId, event]));
  assert.equal(appended.events[0].branchId, old.get("a2a").branchId);
  assert.equal(appended.events[1].parentEventId, old.get("a1").eventId);
  assert.ok(![old.get("u1").branchId, old.get("u2b").branchId].includes(appended.events[1].branchId));
});

test("ST-006: however a growing file is read, the same events come out once", () => {
  const whole = bytes(BRANCHY);
  const complete = record(BRANCHY).events.map(({ hostEventId, type, seq, payloadRef }) => [hostEventId, type, seq, payloadRef]);
  for (const step of [1, 7, 97, 400]) {
    let ledger;
    const seen = [];
    for (let length = whole.indexOf(10) + 1; ; length = Math.min(length + step, whole.length)) {
      const snapshot = importSession(whole.subarray(0, length));
      const result = recordEvents(snapshot, ledger ?? createLedger(snapshot), NOW);
      ledger = stored(result.ledger);
      seen.push(...result.events);
      if (length === whole.length) break;
    }
    assert.deepEqual(seen.map(({ hostEventId, type, seq, payloadRef }) => [hostEventId, type, seq, payloadRef]), complete);
    assert.equal(new Set(seen.map(({ eventId }) => eventId)).size, seen.length);
  }
});

test("ST-006: a rewritten file or another session is refused, and the ledger stays usable", () => {
  const { ledger } = record(BRANCHY);
  const before = stored(ledger);
  for (const changed of [text(BRANCHY).replace("乙答", "改答"), text(BRANCHY.slice(0, -1))]) {
    assert.equal(assertCode(() => record(changed, ledger), "INTEGRITY_FAILED").details.reason, "sourceRevisionMismatch");
  }
  assertCode(() => record([header({ id: "other" }), ...BRANCHY.slice(1)], ledger), "IDENTITY_CONFLICT");
  assert.deepEqual(stored(ledger), before);
});

test("ST-006: damage records what is certain, and says what an append made uncertain", () => {
  const partial = record([header(), user("a", null), "{", user("c", "gone"), reply("b", "a")]);
  assert.deepEqual(partial.events.map(({ hostEventId }) => hostEventId), [header().id, "a", "b"]);
  const reused = record([header(), user("a", null), "{", user("c", "gone"), reply("b", "a"), user("b", "a"), user("d", "b")], partial.ledger);
  assert.deepEqual([reused.events, reused.noLongerReadable], [[], ["b"]]);
});

test("ST-006: an entry keeps its branch when an append makes its older sibling unreadable", () => {
  const lines = [header(), user("a", null), reply("b", "a"), reply("c", "a")];
  const branchKeys = (entries) => new Map(importSession(bytes(entries)).entries.map(({ id, branchKey }) => [id, branchKey]));
  assert.equal(branchKeys(lines).get("c"), "c");
  assert.deepEqual([...branchKeys([...lines, reply("b", "c")])], [["a", "a"], ["c", "c"]]);
  assert.deepEqual([...branchKeys([header(), user("a", null), { ...reply("b", "a"), timestamp: 0 }, reply("c", "a")])], [["a", "a"], ["c", "c"]]);
});

test("ST-006: types and payloads for every entry type; unknown ones drive nothing", () => {
  const tool = (id, isError) => entry("message", id, null, { message: { role: "toolResult", toolCallId: `call-${id}`, toolName: "bash", content: [{ type: "text", text: "SECRET-TEXT" }], isError } });
  const lines = [
    [tool("t1", false), "tool.completed"], [tool("t2", true), "tool.failed"], [reply("r", null, "SECRET-TEXT", { stopReason: "aborted" }), "message.completed"],
    [entry("message", "b", null, { message: { role: "bashExecution", command: "SECRET-TEXT", output: "" } }), "pi.message/bashExecution"],
    [entry("message", "m", null, { message: { role: "角色" } }), "pi.message/other"],
    [entry("custom", "c", null, { customType: "x" }), "pi.session/custom"], [entry("hologram", "h", null), "pi.unrecognized/hologram"],
    [entry("a/b", "s", null), "pi.unrecognized/other"], [entry("label", "l", null, { targetId: 5 }), "pi.unrecognized/label"],
    [entry("session_info", "n", null, { name: "SECRET-TEXT" }), "pi.session/session_info"],
    [entry("usage", "u", null, { kind: "cache_warm", provider: "p", model: "m", usage: reply("a", null).message.usage }), "usage.reported"],
    [user("__proto__", null), "message.completed"], [user("constructor", "__proto__"), "message.completed"],
  ];
  const first = record([header({ parentSession: "/tmp/SECRET-TEXT.jsonl" }), ...lines.map(([line]) => line)]);
  assert.deepEqual(first.events.slice(1).map(({ type }) => type), lines.map(([, type]) => type));
  assert.ok(!JSON.stringify(first.events).includes("SECRET-TEXT"), "content and paths stay in the file");
  assert.equal(first.events[0].payload.isFork, true);
  assert.deepEqual([first.events[1].payload.toolCallId, first.events[2].payload.isError, first.events[3].payload.stopReason], ["call-t1", true, "aborted"]);
  assert.deepEqual(record([header({ parentSession: "/tmp/SECRET-TEXT.jsonl" }), ...lines.map(([line]) => line)], stored(first.ledger)).events, [], "IDs such as __proto__ survive storage");
});

test("ST-006: live frames never become events", () => {
  const update = (assistantMessageEvent) => ({ type: "message_update", assistantMessageEvent });
  const cases = [
    [update({ type: "text_delta", contentIndex: 1, delta: "你" }), { kind: "delta", block: "text", contentIndex: 1, text: "你" }],
    [update({ type: "toolcall_delta", contentIndex: 0, delta: "{" }), { kind: "delta", block: "toolCall", contentIndex: 0, text: "{" }],
    [{ type: "message_start", message: { role: "assistant" } }, { kind: "replace", role: "assistant" }],
    ...["connected", "message_end", "turn_end", "agent_end", "entry_appended"].map((type) => [{ type, entry: { id: "x" } }, { kind: "reread" }]),
    ...[null, 1, "x", [], {}, { type: 1 }, { type: "message_start" }, { type: "constructor" }, update(null), update({ type: "text_delta" }), update({ type: "constructor", contentIndex: 0, delta: "x" })].map((frame) => [frame, { kind: "other" }]),
  ];
  for (const [frame, signal] of cases) assert.deepEqual(toLiveSignal(frame), signal);
});
