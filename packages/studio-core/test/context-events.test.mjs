// ST-301: recording a session and reading it back, from the first time to a rewritten file.
import assert from "node:assert/strict";
import { appendFileSync, chmodSync, rmSync, truncateSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { entry, reply, text, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { createId, createSourceSpan, textBlockBytes } from "../src/index.ts";
import { listSessions, readEntryText, readSpanText } from "../src/context/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { BODY, LINES, PLACE, assertNothingLeaked, contextSetting, entryIds, head } from "./support/contexts.mjs";
import { stateOf } from "./support/drafts.mjs";

const stateIn = async ({ at }) => (await listSessions({ ...at, projectId: null })).map(({ state }) => state);

test("ST-301, RT02: everything once, then only what is new, and the session file stays as it was", async (t) => {
  const setting = await contextSetting(t);
  const { files, projects, database, file, assign, record, read } = setting;
  const path = file();
  const { sessionId } = await assign(path, "a");
  assert.deepEqual(await stateIn(setting), ["notRecorded"]);
  const untouched = stateOf(files);
  assert.deepEqual(await record(sessionId), { status: "recorded", isWritten: true, added: 7, events: 7, incompleteTail: false, damage: [], noLongerReadable: [] });
  const first = await read(sessionId, "a");
  assert.deepEqual(first.events.map(({ seq, type, hostEventId }) => [seq, type, hostEventId]), [
    [0, "session.created", head().id], [2, "message.completed", "u1"], [3, "message.completed", "a1"], [4, "message.completed", "u2"], [5, "message.completed", "a2"], [6, "message.completed", "u3"], [7, "message.completed", "a3"],
  ]);
  assert.ok(first.events.every((event) => event.sessionId === sessionId && event.projectId === projects.a));
  assert.equal((await record(sessionId)).status, "unchanged");
  assert.deepEqual(await read(sessionId, "a"), first);
  assert.deepEqual(await stateIn(setting), ["current"]);
  await readEntryText({ ...setting.at, projectId: projects.a, sessionId, entryId: "a2" });
  assert.deepEqual(stateOf(files), untouched);

  appendFileSync(path, text([reply("a4", "a2"), user("u5", "a1")]));
  assert.deepEqual(await stateIn(setting), ["grown"]);
  assert.deepEqual(await record(sessionId).then(({ added, events }) => [added, events]), [2, 9]);
  const second = await read(sessionId, "a");
  assert.deepEqual(second.events.slice(0, 7), first.events);
  assert.deepEqual(second.branches.map(({ firstEntryId, events }) => [firstEntryId, events]), [["u1", 5], ["u3", 2], ["u5", 1]]);
  assertNothingLeaked(t, database);
  const longer = stateOf(files);
  await assign(path, "b");
  await assign(path, "a");
  assert.deepEqual(stateOf(files), longer);
});

test("ST-301: a branch sees its own history up to each fork, and no sibling", async (t) => {
  const { file, assign, record, read } = await contextSetting(t);
  // u1 a1 | u2 a2 , u3 a3 | u4 , u5 ; and a second root.
  const path = file([...LINES, user("u4", "a3"), user("u5", "u3"), reply("a5", "u5"), user("r2", null), reply("late", "a2")]);
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const { branches, events } = await read(sessionId, "a");
  const seen = Object.fromEntries(await Promise.all(branches.map(async ({ branchId, firstEntryId }) => [firstEntryId, entryIds(await read(sessionId, "a", branchId))])));
  assert.deepEqual(seen, { u1: ["u1", "a1", "u2", "a2", "late"], u3: ["u1", "a1", "u3", "a3", "u4"], u5: ["u1", "a1", "u3", "u5", "a5"], r2: ["r2"] });
  const [root, third, fifth] = branches;
  const eventId = (id) => events.find(({ hostEventId }) => hostEventId === id).eventId;
  assert.deepEqual([root.parent, third.parent, fifth.parent], [null, { branchId: root.branchId, cutoffEventId: eventId("a1") }, { branchId: third.branchId, cutoffEventId: eventId("u3") }]);
  await assertCodeAsync(read(sessionId, "a", createId("branch")), "NOT_FOUND_OR_DENIED");
});

test("ST-301: a rewritten beginning records nothing and loses nothing; going on is a new record", async (t) => {
  const setting = await contextSetting(t);
  const { at, projects, file, assign, record, read } = setting;
  const path = file();
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const before = await read(sessionId, "a");
  const changed = [...LINES.slice(0, 2), reply("a1", "u1", "rewritten"), ...LINES.slice(3), user("u9", "a3")];
  for (const lines of [changed, LINES.slice(0, -1), "", "hello\n", [head({ version: 9 })]]) {
    file(lines);
    assert.deepEqual(await stateIn(setting), ["stale"]);
    assert.deepEqual(await record(sessionId).then(({ status, isWritten, added, events }) => [status, isWritten, added, events]), ["stale", false, 0, 7]);
    assert.equal((await assertCodeAsync(readEntryText({ ...at, projectId: projects.a, sessionId, entryId: "u1" }), "INTEGRITY_FAILED")).details.reason, "sourceRevisionMismatch");
    assert.deepEqual(await read(sessionId, "a"), before);
  }
  file(changed);
  assert.equal((await assign(path, "a")).status, "conflict");
  assert.deepEqual(await assign(path, "a", { restart: true, apply: false }).then(({ status, closes }) => [status, closes.sessionId]), ["new", sessionId]);
  const next = await assign(path, "a", { restart: true });
  assert.equal((await record(next.sessionId)).added, 8);
  assert.deepEqual(await read(sessionId), before, "the old record is as it was, for the owner");
  await assertCodeAsync(read(sessionId, "a"), "NOT_FOUND_OR_DENIED");
  // The old content is back, from a backup say: so is its record.
  file();
  assert.equal((await assign(path, "a")).status, "conflict");
  assert.deepEqual(await assign(path, "a", { restart: true }).then(({ status, sessionId: id }) => [status, id]), ["resumed", sessionId]);
  assert.deepEqual(await read(sessionId, "a"), before);
  // Also when a record that never got anything was closed after it: that one fits every file.
  file([head(), user("z1", null)]);
  await assign(path, "a", { restart: true });
  await assign(path, "b");
  file();
  assert.deepEqual(await assign(path, "a").then(({ status, sessionId: id }) => [status, id]), ["resumed", sessionId]);
});

test("ST-301: a file of another session in the same place is not recorded into this one", async (t) => {
  const { file, assign, record, read } = await contextSetting(t);
  const { sessionId } = await assign(file(), "a");
  file([head({ id: "other" }), ...LINES.slice(1)]);
  await assertCodeAsync(record(sessionId), "IDENTITY_CONFLICT");
  assert.equal((await read(sessionId, "a")).events.length, 0);
});

test("ST-301: a cut-off last line, damaged lines, and an entry that an append made unreadable", async (t) => {
  const setting = await contextSetting(t);
  const { at, projects, file, assign, record, read } = setting;
  const whole = text(LINES);
  const path = file(whole.slice(0, -20));
  const { sessionId } = await assign(path, "a");
  assert.deepEqual(await record(sessionId).then(({ added, incompleteTail, damage }) => [added, incompleteTail, damage]), [6, true, []]);
  file(whole);
  assert.deepEqual(await record(sessionId).then(({ added, incompleteTail }) => [added, incompleteTail]), [1, false]);

  // A damaged line in the middle: its descendants are left out, the others are recorded.
  appendFileSync(path, `{"broken\n${text([reply("lost", "gone"), reply("child", "lost"), user("u6", "a2")])}`);
  const damaged = await record(sessionId);
  assert.deepEqual([damaged.added, damaged.damage], [1, [{ line: 8, rule: "line.syntax" }, { line: 9, rule: "entry.missingParent" }]]);
  appendFileSync(path, text([user("a2", "u2", "again")]));
  const reused = await record(sessionId);
  assert.deepEqual([reused.added, reused.noLongerReadable], [0, ["a2", "u6"]]);
  assert.deepEqual(entryIds(await read(sessionId, "a")), ["u1", "a1", "u2", "a2", "u3", "a3", "u6"], "events stay");
  const read1 = (entryId) => readEntryText({ ...at, projectId: projects.a, sessionId, entryId });
  assert.equal((await assertCodeAsync(read1("a2"), "INTEGRITY_FAILED")).details.reason, "corruptRecord");
  assert.equal((await read1("a3")).blocks[0].text, `${BODY} 乙答`);
  assert.deepEqual([(await record(sessionId)).status, await stateIn(setting)], ["unchanged", ["current"]]);
});

test("ST-301, C01: text and spans come from the file, checked, and never from the database", async (t) => {
  const { at, projects, database, file, assign, record } = await contextSetting(t);
  const content = [{ type: "thinking", thinking: BODY }, { type: "text", text: "e\u0301 \"引\" 🦀\n" }];
  const lines = [...LINES, reply("m", "a3", "", { content }), entry("compaction", "c", "m", { summary: BODY, firstKeptEntryId: "a3", tokensBefore: 1 })];
  const path = file(lines);
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const options = { ...at, projectId: projects.a };
  assert.deepEqual((await readEntryText({ ...options, sessionId, entryId: "m" })).blocks, [{ blockIndex: 1, text: content[1].text }]);
  assert.deepEqual((await readEntryText({ ...options, sessionId, entryId: "c" })).blocks, []);
  const span = createSourceSpan(textBlockBytes(content[1].text), { target: { kind: "sessionText", sessionId, entryId: "m", blockIndex: 1 }, startByte: 4, endByte: 9 });
  assert.equal(await readSpanText({ ...options, span }), "\"引\"");
  assert.equal((await assertCodeAsync(readSpanText({ ...options, span: { ...span, quoteHash: `sha256:${"0".repeat(64)}` } }), "INTEGRITY_FAILED")).details.reason, "quoteHashMismatch");
  await assertCodeAsync(readSpanText({ ...options, span: { ...span, target: { ...span.target, blockIndex: 0 } } }), "INVALID_SCHEMA", "span.notText");
  await assertCodeAsync(readSpanText({ ...options, projectId: projects.b, span }), "NOT_FOUND_OR_DENIED");

  // Not recorded yet: not there.
  appendFileSync(path, text([user("u7", "c")]));
  await assertCodeAsync(readEntryText({ ...options, sessionId, entryId: "u7" }), "NOT_FOUND_OR_DENIED");
  assert.equal(await readSpanText({ ...options, span }), "\"引\"", "a longer file proves as much");
  // The database's own record of the entry does not fit the file.
  const db = new DatabaseSync(database);
  db.exec(`UPDATE source_events SET payload_ref = 'sha256:${"0".repeat(64)}' WHERE host_event_id = 'm'`);
  assert.equal((await assertCodeAsync(readSpanText({ ...options, span }), "INTEGRITY_FAILED")).details.reason, "digestMismatch");
  db.close();

  if (process.getuid?.() !== 0) {
    chmodSync(path, 0);
    const error = await assertCodeAsync(readSpanText({ ...options, span }), "SOURCE_UNAVAILABLE");
    assert.equal(error.retryable, undefined);
    chmodSync(path, 0o644);
  }
  truncateSync(path, 10);
  assert.equal((await assertCodeAsync(readSpanText({ ...options, span }), "INTEGRITY_FAILED")).details.reason, "sourceRevisionMismatch");
  rmSync(path);
  assert.ok(!JSON.stringify(await assertCodeAsync(readSpanText({ ...options, span }), "SOURCE_UNAVAILABLE")).includes(PLACE));
});

test("ST-301: odd IDs and values survive storage, and no entry can keep a session out", async (t) => {
  const { database, file, assign, record, read } = await contextSetting(t);
  const lines = [head(), user("__proto__", null), user("constructor", "__proto__"), user(head().id, "constructor"), reply("nul", head().id, "x", { provider: "a\0b", model: "\ud800" }), entry("custom", "c", "nul", { customType: "字".repeat(300) }), entry("odd\ud800", "t", "c")];
  const { sessionId } = await assign(file(lines), "a");
  assert.equal((await record(sessionId)).added, 7);
  assert.equal((await record(sessionId)).status, "unchanged");
  const { events } = await read(sessionId, "a");
  assert.deepEqual(entryIds({ events }), ["__proto__", "constructor", head().id, "nul", "c", "t"]);
  assert.deepEqual([events[4].payload.provider, "model" in events[4].payload, "customType" in events[5].payload], ["a\0b", false, false]);
  assertNothingLeaked(t, database);
});
