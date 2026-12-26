// ST-303, C01, C03, C08: what a person says about a session: on exact words, never by anybody else, and gone when it is deleted.
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { reply, text, user } from "../../studio-adapter-pi/test/support/sessions.mjs";
import { createId, createSourceSpan, textBlockBytes } from "../src/index.ts";
import { addNote, contextDatabase, deleteNote, deleteSession, listSessions, readGraph, readNotes, readRecorded, reviseNote, searchSessions, upgradeContext } from "../src/context/index.ts";
import { defineDatabase, migrateDatabase } from "../src/storage/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { copiesSetting, head } from "./support/contexts.mjs";
import { startWorker } from "./support/databases.mjs";
import { stateOf } from "./support/drafts.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";
import { SEED, seededRandom } from "./support/random.mjs";

const TEXT = "有几个方向：\n1. Rust 🦀\n2. ECS\n3. Vulkan";

/** A session with one answer that names directions, and a branch beside it. */
async function notesSetting(t, names) {
  const setting = await copiesSetting(t, names);
  const { at, projects, file, assign, record } = setting;
  const path = file([head(), user("u1", null, "怎么做？"), reply("a1", "u1", TEXT), user("u2", "a1", "先看 Rust"), reply("a2", "u2", "好"), user("u3", "a1", "另一条")]);
  const { sessionId } = await assign(path, "a");
  await record(sessionId);
  const mine = { ...at, projectId: projects.a, sessionId };
  const { branches } = await readRecorded(mine);
  const { nodes } = await readGraph({ ...mine, branchId: branches[0].branchId });
  const span = (quote, entryId = "a1", all = TEXT) => {
    const startByte = Buffer.byteLength(all.slice(0, all.indexOf(quote)));
    return createSourceSpan(textBlockBytes(all), { target: { kind: "sessionText", sessionId, entryId, blockIndex: 0 }, startByte, endByte: startByte + Buffer.byteLength(quote) });
  };
  return {
    ...setting, path, sessionId, mine, branches, nodes, span,
    /** Writes a note on the node with this title, or on a span, and gives its ID. */
    put: async (on, change = {}) => (await addNote({ ...mine, by: "human", on: typeof on === "string" ? { nodeId: nodes.find(({ title, shape }) => title === on && shape === "item").nodeId } : { span: on }, change, apply: true })).noteId,
    say: (noteId, change, options) => reviseNote({ ...mine, noteId, by: "human", change, apply: true, ...options }),
    all: async (options) => Object.fromEntries((await readNotes({ ...mine, ...options })).map((note) => [note.noteId, note])),
  };
}

function holding(studioRoot, mark) {
  const root = join(studioRoot, ".studio");
  return readdirSync(root, { recursive: true }).filter((name) => statSync(join(root, name)).isFile() && readFileSync(join(root, name)).includes(mark));
}

test("ST-303, C01: a note stands on exact words, and says so when they cannot be checked any more", async (t) => {
  const { mine, path, file, files, nodes, branches, span, put, say, all } = await notesSetting(t);
  const untouched = stateOf(files);
  const node = nodes.find(({ title }) => title === "2. ECS");
  const preview = await addNote({ ...mine, by: "human", on: { nodeId: node.nodeId }, change: { text: "以后问" } });
  assert.deepEqual([preview.status, preview.isWritten, preview.noteId, preview.span], ["changed", false, null, node.span]);
  assert.deepEqual(await all(), {});
  const [onNode, onQuote] = [await put("2. ECS", { text: "以后问", followUp: true }), await put({ ...span("Rust 🦀"), locator: "/work/private" }, { kind: "decision", state: "confirmed" })];
  const late = await put(span("另一条", "u3", "另一条"));
  const notes = await all();
  assert.deepEqual(Object.keys(notes), [...[onNode, onQuote].sort(), late], "in the order of the entries");
  assert.deepEqual([notes[onNode].quote, notes[onNode].nodeId, notes[onNode].source, notes[onNode].state], ["2. ECS", node.nodeId, "current", "proposed"]);
  assert.deepEqual([notes[onQuote].quote, notes[onQuote].nodeId, notes[onQuote].span, notes[onQuote].state], ["Rust 🦀", null, span("Rust 🦀"), "confirmed"], "and no hint that might be a path");
  assert.deepEqual(notes[onNode].now, { revision: 1, recordedAt: notes[onNode].now.recordedAt, author: "human", text: "以后问", kind: null, state: "proposed", followUp: true, supersedes: [], derivedFrom: [], contradicts: [] });
  // C02: on one branch only what stands there.
  assert.deepEqual(Object.keys(await all({ branchId: branches[0].branchId })).sort(), [onNode, onQuote].sort());
  assert.deepEqual(Object.keys(await all({ branchId: branches[1].branchId })).sort(), [onNode, onQuote, late].sort());
  await assertCodeAsync(all({ branchId: createId("branch") }), "NOT_FOUND_OR_DENIED");

  // Each change is a new revision, and saying the same again is none.
  assert.equal((await say(onNode, { state: "confirmed", followUp: false })).content.text, "以后问");
  assert.deepEqual(await say(onNode, { state: "confirmed" }).then(({ status, isWritten }) => [status, isWritten]), ["unchanged", false]);
  assert.equal((await say(onNode, { text: "x" }, { apply: false })).isWritten, false);
  assert.deepEqual((await all())[onNode].revisions.map(({ revision, state, followUp }) => [revision, state, followUp]), [[1, "proposed", true], [2, "confirmed", false]]);
  assert.deepEqual(stateOf(files), untouched);

  const good = readFileSync(path, "utf8");
  appendFileSync(path, text([reply("a3", "u3")]));
  assert.equal((await all())[onNode].source, "current", "grown");
  for (const [content, source] of [[good.replace("Vulkan", "Metal!"), "changed"], [good.slice(0, -5), "changed"], [good, "current"]]) {
    file(content);
    const found = await all();
    assert.deepEqual([onNode, onQuote].map((id) => [found[id].source, found[id].quote]), source === "current" ? [["current", "2. ECS"], ["current", "Rust 🦀"]] : [[source, null], [source, null]]);
    assert.deepEqual([found[onNode].span, found[onNode].now.text], [node.span, "以后问"], "the note itself stays");
  }
  file(good + text([user("u3", "a2")]));
  const twice = await all();
  assert.deepEqual([twice[onNode].source, twice[late].source], ["current", "changed"], "an ID that is used twice proves nothing");
  rmSync(path);
  assert.equal((await all())[onNode].source, "unavailable");
  assert.equal((await say(onNode, { text: "still possible" })).isWritten, true);
});

test("ST-303, C01, C03: nobody but a person writes, and no span or value that is not right gets in", async (t) => {
  const { studioRoot, mine, nodes, span, put, say, all, session, assign, record } = await notesSetting(t);
  const node = nodes.find(({ shape }) => shape === "item");
  const add = (on, change = {}, more = {}) => addNote({ ...mine, by: "human", on, change, apply: true, ...more });
  const kept = await put("2. ECS");
  for (const by of [undefined, null, "agent", "tool", "import", "Human", ["human"]]) {
    await assertCodeAsync(add({ nodeId: node.nodeId }, { state: "confirmed" }, { by }), "PERMISSION_DENIED");
    await assertCodeAsync(say(kept, { state: "confirmed" }, { by }), "PERMISSION_DENIED");
    await assertCodeAsync(deleteNote({ studioRoot, noteId: kept, by, apply: true }), "PERMISSION_DENIED");
  }
  const good = span("Rust");
  const refused = [
    [{ span: { ...good, startByte: good.startByte + 1 } }, "INTEGRITY_FAILED"], [{ span: { ...good, sourceRevision: good.quoteHash } }, "INTEGRITY_FAILED"], [{ span: { ...good, endByte: 9999 } }, "INVALID_SCHEMA"], [{ span: { ...good, endByte: good.startByte } }, "INVALID_SCHEMA"],
    [{ span: { ...good, target: { ...good.target, blockIndex: 1 } } }, "INVALID_SCHEMA"], [{ span: { ...good, target: { ...good.target, entryId: "u1" } } }, "INTEGRITY_FAILED"], [{ span: { ...good, target: { ...good.target, entryId: "none" } } }, "NOT_FOUND_OR_DENIED"], [{ span: { ...good, target: { kind: "blob" } } }, "UNSUPPORTED_CAPABILITY"],
    [{ nodeId: node.nodeId.replace(/:\d+-/, ":0-") }, "NOT_FOUND_OR_DENIED"], [{ nodeId: node.nodeId.replace("node1", "node2") }, "NOT_FOUND_OR_DENIED"], [{ nodeId: "x" }, "NOT_FOUND_OR_DENIED"], [{ nodeId: node.nodeId.replace(":a1:", ":none:") }, "NOT_FOUND_OR_DENIED"],
  ];
  for (const [on, code] of refused) await assertCodeAsync(add(on), code);
  // Another record's node and note, also for the owner.
  const other = (await assign(session("other"), "a")).sessionId;
  await record(other);
  const foreign = await readGraph({ ...mine, sessionId: other, branchId: (await readRecorded({ ...mine, sessionId: other })).branches[0].branchId });
  await assertCodeAsync(add({ nodeId: foreign.nodes[0].nodeId }), "NOT_FOUND_OR_DENIED");
  const elsewhere = (await add({ nodeId: foreign.nodes[0].nodeId }, {}, { sessionId: other })).noteId;
  for (const type of ["supersedes", "derivedFrom", "contradicts"]) for (const id of [elsewhere, createId("note")]) await assertCodeAsync(say(kept, { [type]: [id] }), "NOT_FOUND_OR_DENIED");

  const SECRET = "MARKEDSECRET";
  for (const change of [{ text: `${SECRET}\ud800` }, { text: SECRET.repeat(6000) }, { text: `${SECRET}\0` }, { text: 7 }, { kind: SECRET }, { kind: "summary" }, { state: SECRET }, { state: null }, { followUp: "yes" }, { supersedes: [SECRET] }, { supersedes: kept }, { contradicts: [kept, kept] }, { author: "agent" }, null, [], "x"]) {
    for (const work of [() => add({ nodeId: node.nodeId }, change), () => say(kept, change)]) {
      const error = await assertCodeAsync(work(), "INVALID_SCHEMA");
      assert.doesNotMatch(`${error.stack}${JSON.stringify(error)}${error.cause?.stack}`, /MARKED/);
    }
  }
  assert.deepEqual(Object.values(await all()).map(({ revisions }) => revisions.length), [1]);
  // Its text may be anything else.
  for (const body of ["'); DROP TABLE notes; --", "a\r\nb\u2028", "🦀".repeat(16_000), "\u202e", "{}"]) {
    await say(kept, { text: body });
    assert.equal((await all())[kept].now.text, body);
  }
});

test("ST-303, C03: what is superseded says by what, and what contradicts stays side by side", async (t) => {
  const { branches, span, put, say, all } = await notesSetting(t);
  const old = await put("3. Vulkan", { kind: "decision", state: "confirmed" });
  const next = await put("1. Rust 🦀", { kind: "decision", supersedes: [old] });
  const view = async (options) => Object.fromEntries(Object.entries(await all(options)).map(([id, { state, supersededBy, conflictsWith }]) => [id, [state, supersededBy, conflictsWith]]));
  assert.deepEqual(await view(), { [old]: ["confirmed", [], []], [next]: ["proposed", [], []] }, "a proposal takes nobody's place");
  await say(next, { state: "confirmed" });
  assert.deepEqual((await view())[old], ["superseded", [next], []]);
  assert.deepEqual([(await all())[old].now.state, (await all())[old].quote], ["confirmed", "3. Vulkan"], "still readable, and what the person said of it");
  // What took its place is superseded itself: that does not bring the first one back.
  const last = await put("2. ECS", { state: "confirmed", supersedes: [next] });
  assert.deepEqual([(await view())[old], (await view())[next]], [["superseded", [next], []], ["superseded", [last], []]]);
  await say(last, { supersedes: [] });
  await say(next, { state: "superseded" });
  assert.deepEqual((await view())[old][0], "superseded");
  await say(next, { state: "invalid" });
  assert.deepEqual((await view())[old], ["confirmed", [], []]);

  await say(last, { contradicts: [old] });
  assert.deepEqual([(await view())[old], (await view())[last]], [["confirmed", [], [last]], ["confirmed", [], [old]]], "both, in either direction");
  await say(old, { contradicts: [last] });
  assert.deepEqual([(await view())[old][2], (await view())[last][2]], [[last], [old]], "said twice is one conflict");
  await say(old, { state: "disputed" });
  assert.deepEqual([(await view())[old], (await view())[last]], [["disputed", [], []], ["confirmed", [], []]]);

  // C02: what was decided on another branch counts there only.
  await say(old, { state: "confirmed", contradicts: [] });
  await say(last, { contradicts: [] });
  const there = await put(span("另一条", "u3", "另一条"), { state: "confirmed", supersedes: [old], contradicts: [last] });
  assert.deepEqual((await view({ branchId: branches[1].branchId }))[old], ["superseded", [there], []]);
  assert.deepEqual((await view({ branchId: branches[1].branchId }))[last][2], [there]);
  // Also when a note that is seen here names it.
  await say(last, { contradicts: [there], derivedFrom: [there] });
  const here = await all({ branchId: branches[0].branchId });
  assert.deepEqual([here[old].state, here[last].conflictsWith], ["confirmed", []]);
  assert.ok(!JSON.stringify(here).includes(there));
});

test("ST-303: links that lead back make no cycle, whoever adds them", { timeout: 60_000 }, async (t) => {
  const { studioRoot, put, say, all } = await notesSetting(t);
  const { below, pick } = seededRandom();
  const ids = [];
  for (let index = 0; index < 7; index += 1) ids.push(await put("2. ECS"));
  await assertCodeAsync(say(ids[0], { contradicts: [ids[0]] }), "INVALID_SCHEMA", "note.cycle");
  const links = new Map(ids.map((id) => [id, { supersedes: [], derivedFrom: [] }]));
  /** Whether one can walk from here back to here. */
  const isCircle = (from) => {
    const reached = new Set();
    const walk = (id) => { for (const next of Object.values(links.get(id)).flat()) if (!reached.has(next)) { reached.add(next); walk(next); } };
    walk(from);
    return reached.has(from);
  };
  let refusals = 0;
  for (let step = 0; step < 40; step += 1) {
    const [id, type] = [pick(ids), pick(["supersedes", "derivedFrom"])];
    const before = links.get(id);
    const targets = [...new Set(Array.from({ length: below(3) }, () => pick(ids)))].sort();
    links.set(id, { ...before, [type]: targets });
    if (isCircle(id)) {
      links.set(id, before);
      refusals += 1;
      await assertCodeAsync(say(id, { [type]: targets }), "INVALID_SCHEMA", "note.cycle");
    } else await say(id, { [type]: targets });
    const { now } = (await all())[id];
    assert.deepEqual({ supersedes: now.supersedes, derivedFrom: now.derivedFrom }, links.get(id), `step ${step}, seed ${SEED}`);
  }
  assert.ok(refusals > 3);

  // Two processes at once: each link alone is fine, both are a cycle.
  for (const id of ids) await say(id, { supersedes: [], derivedFrom: [] });
  const link = (from, to, option) => ["command", { args: ["session", "note", from, option, to, "--studio", studioRoot, "--apply", "--json"] }];
  const pairs = Array.from({ length: 6 }, (_, index) => [ids[index % 3], ids[3 + (index % 4)]]);
  const clear = (id) => [link(id, "none", "--supersedes"), link(id, "none", "--derived-from")];
  const work = [pairs.flatMap(([a, b]) => [link(a, b, "--supersedes"), ...clear(a)]), pairs.flatMap(([a, b]) => [link(b, a, "--derived-from"), ...clear(b)])];
  const workers = work.map((list) => startWorker(t, "run", { studioRoot, work: list }, REGISTRY_WORKER));
  for (const worker of workers) await worker.next();
  for (const worker of workers) worker.go();
  for (const outcomes of await Promise.all(workers.map((worker) => worker.next()))) {
    for (const { code, text: written } of outcomes) assert.ok(code === 0 || /note\.cycle/.test(written), written);
  }
  // Without the end in between: exactly one of the two is written.
  for (let round = 0; round < 2; round += 1) {
    for (const id of ids.slice(0, 2)) await say(id, { supersedes: [], derivedFrom: [] });
    const two = [link(ids[0], ids[1], "--supersedes"), link(ids[1], ids[0], "--derived-from")].map((one) => startWorker(t, "run", { studioRoot, work: [one] }, REGISTRY_WORKER));
    for (const worker of two) await worker.next();
    for (const worker of two) worker.go();
    const codes = (await Promise.all(two.map((worker) => worker.next()))).flat().map(({ code }) => code);
    assert.deepEqual(codes.sort(), [0, 3]);
  }
});

test("UI-4: what a page shows is changed at the revision that it showed, and a request that is sent again writes once", async (t) => {
  const { studioRoot, mine, projects, nodes, session, assign, record, say, all } = await notesSetting(t);
  const nodeId = nodes.find(({ title }) => title === "2. ECS").nodeId;
  const noteId = createId("note");
  const add = (change, more) => addNote({ ...mine, by: "human", on: { nodeId }, noteId, change, apply: true, ...more });
  const outcome = ({ status, isWritten, revision }) => [status, isWritten, revision];
  const refused = (work, rule) => assert.rejects(work, ({ code, details }) => code === "DIRTY_CONFLICT" && details.issues[0].rule === rule);
  assert.deepEqual(outcome(await add({ state: "confirmed" }, { apply: false })), ["changed", false, 1]);
  assert.deepEqual(outcome(await add({ state: "confirmed" })), ["changed", true, 1]);
  assert.deepEqual(outcome(await add({ state: "confirmed" })), ["unchanged", false, 1]);
  await refused(add({ text: "MARKED" }), "note.changed");
  await refused(add({ state: "confirmed" }, { on: { nodeId: nodes[0].nodeId } }), "note.changed");
  assert.equal(Object.keys(await all()).length, 1);

  assert.deepEqual(outcome(await say(noteId, { text: "one" }, { expected: 1 })), ["changed", true, 2]);
  assert.deepEqual(outcome(await say(noteId, { text: "one" }, { expected: 1 })), ["unchanged", false, 2], "its answer was lost");
  await refused(say(noteId, { text: "two" }, { expected: 1 }), "note.changed");
  await refused(say(noteId, { text: "two" }, { expected: 1, apply: false }), "note.changed");
  assert.deepEqual(outcome(await add({ state: "confirmed" })), ["unchanged", false, 2], "the first request, late: what was said since stands");
  assert.equal((await all())[noteId].now.text, "one");
  // Two at once from the same revision: one is written, and the other is told.
  const ends = await Promise.allSettled(["left", "right"].map((text) => say(noteId, { text }, { expected: 2 })));
  assert.deepEqual(ends.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
  assert.equal((await all())[noteId].revisions.length, 3);

  // An ID that another record has is as unknown as any, and one that was deleted does not come back.
  const other = (await assign(session("other"), "a")).sessionId;
  await record(other);
  const foreign = await readGraph({ ...mine, sessionId: other, branchId: (await readRecorded({ ...mine, sessionId: other })).branches[0].branchId });
  await assertCodeAsync(addNote({ ...mine, projectId: projects.a, sessionId: other, by: "human", on: { nodeId: foreign.nodes[0].nodeId }, noteId, change: {}, apply: true }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(add({}, { noteId: "note_x" }), "INVALID_SCHEMA");
  const forget = (more) => deleteNote({ studioRoot, noteId, by: "human", ...more });
  await refused(forget({ expected: 2, apply: true }), "note.changed");
  assert.equal((await forget({ expected: 3 })).note.revisions, 3);
  assert.equal((await forget({ expected: 3, apply: true })).isWritten, true);
  await assertCodeAsync(add({ state: "confirmed" }), "NOT_FOUND_OR_DENIED");
  assert.deepEqual(await all(), {});
});

test("ST-303, C08: deleting a session or a note reaches every file, and no older database brings it back", { timeout: 60_000 }, async (t) => {
  const setting = await notesSetting(t);
  const { studioRoot, at, mine, sessionId, projects, database, put, say, all, backup, restore, session, assign, record, remove } = setting;
  const gone = await put("2. ECS", { text: "GONEMARK ".repeat(500) });
  const kept = await put("1. Rust 🦀", { text: "KEPTMARK", state: "confirmed", supersedes: [gone] });
  await say(gone, { text: "GONEMARK again", state: "confirmed" });
  await say(kept, { text: "KEPTMARK 2" });
  const saved = await backup();
  const copy = `${saved}.copy`;
  copyFileSync(database, copy);
  assert.deepEqual(await deleteNote({ studioRoot, noteId: gone, by: "human" }), { status: "changed", isWritten: false, note: { sessionId, revisions: 2, referredBy: 1 } });
  assert.ok(holding(studioRoot, "GONEMARK").length > 0);
  assert.equal((await deleteNote({ studioRoot, noteId: gone, by: "human", apply: true })).isWritten, true);
  const isGone = async (what) => {
    assert.deepEqual(holding(studioRoot, "GONEMARK"), [], what);
    assert.deepEqual(holding(studioRoot, gone), [join("local/sessions", "00000002.json")], "only its ID stays, in the log");
    const notes = await all();
    assert.deepEqual([Object.keys(notes), notes[kept].revisions.map(({ supersedes }) => supersedes)], [[kept], [[], []]], what);
    await assertCodeAsync(say(gone, { text: "x" }), "NOT_FOUND_OR_DENIED");
    assert.deepEqual((await searchSessions({ ...mine, query: "GONEMARK" })).hits, []);
  };
  await isGone("deleted");
  assert.deepEqual(await deleteNote({ studioRoot, noteId: gone, by: "human", apply: true }), { status: "unchanged", isWritten: false, note: null });
  await assertCodeAsync(deleteNote({ studioRoot, noteId: createId("note"), by: "human", apply: true }), "NOT_FOUND_OR_DENIED");
  // Restored, and put back by hand.
  const preview = await restore(saved, { apply: false });
  assert.deepEqual([preview.missing, preview.missingNotes], [[], 0]);
  const late = await put("3. Vulkan", { text: "since" });
  await say(kept, { text: "KEPTMARK 3" });
  assert.equal((await restore(saved, { apply: false })).missingNotes, 2);
  await deleteNote({ studioRoot, noteId: late, by: "human", apply: true });
  assert.equal((await restore(saved, { apply: false })).missingNotes, 1);
  await restore(saved);
  const log = () => readdirSync(join(studioRoot, ".studio/local/sessions")).length;
  assert.equal(log(), 3);
  assert.deepEqual([Object.keys(await all()), holding(studioRoot, "GONEMARK")], [[kept], []]);
  for (const suffix of ["-wal", "-shm"]) rmSync(`${database}${suffix}`, { force: true });
  copyFileSync(copy, database);
  assert.deepEqual([Object.keys(await all()), holding(studioRoot, "GONEMARK")], [[kept], []]);

  // Taken out, the notes stay for the owner only; in the project again, they are back; in another one, they are not.
  await remove(sessionId);
  await assertCodeAsync(all(), "NOT_FOUND_OR_DENIED");
  assert.deepEqual((await readNotes({ ...mine, projectId: null })).map(({ noteId, source }) => [noteId, source]), [[kept, "unavailable"]]);
  const again = (await listSessions({ ...at, projectId: null })).length;
  assert.equal((await assign(setting.path, "a")).sessionId, sessionId);
  assert.deepEqual(Object.keys(await all()), [kept]);
  const inB = (await assign(setting.path, "b")).sessionId;
  await record(inB);
  assert.deepEqual(await readNotes({ ...at, projectId: projects.b, sessionId: inB }), []);
  assert.equal((await listSessions({ ...at, projectId: null })).length, again + 1);

  // The whole record, with its notes.
  const second = (await assign(session("second"), "a")).sessionId;
  await record(second);
  const deletion = await deleteSession({ studioRoot, sessionId, apply: true });
  assert.equal(deletion.record.notes, 1);
  assert.deepEqual(holding(studioRoot, "KEPTMARK"), []);
  await restore(saved);
  assert.deepEqual(holding(studioRoot, "KEPTMARK"), []);
  await assertCodeAsync(readNotes({ ...mine, projectId: null }), "NOT_FOUND_OR_DENIED");
});

test("ST-303, C08: a note that is deleted while the session file is read is in no answer", async (t) => {
  const { studioRoot, mine, put, all } = await notesSetting(t);
  const kept = await put("2. ECS", { text: "留下的标注" });
  for (const read of [all, async (options) => Object.fromEntries((await searchSessions({ ...mine, query: "标注", ...options })).hits.map(({ note }) => [note.noteId, note]))]) {
    const gone = await put("1. Rust 🦀", { text: "要删的标注", contradicts: [kept] });
    assert.deepEqual(Object.keys(await read()).sort(), [kept, gone].sort());
    const host = { ...mine.host, open: async (path) => {
      const opened = await mine.host.open(path);
      await deleteNote({ studioRoot, noteId: gone, by: "human", apply: true });
      return opened;
    } };
    assert.deepEqual(Object.keys(await read({ host })), [kept]);
  }
});

test("ST-303, C08: killed between the log and the database, a deleted note is not readable", async (t) => {
  const { studioRoot, database, put, all } = await notesSetting(t);
  const gone = await put("2. ECS", { text: "GONEMARK ".repeat(5000) });
  const worker = startWorker(t, "run", { studioRoot, stopAtCommit: true, work: [["command", { args: ["session", "delete-note", gone, "--studio", studioRoot, "--apply"] }]] }, REGISTRY_WORKER);
  await worker.next();
  worker.go();
  assert.deepEqual(await worker.next(), { step: "commit" });
  await worker.kill();
  assert.deepEqual(await all(), {});
  assert.deepEqual(holding(studioRoot, "GONEMARK"), []);
  // The whole file was written anew, so no page is left where something was.
  const db = new DatabaseSync(database);
  t.after(() => db.close());
  assert.equal(db.prepare("PRAGMA freelist_count").get().freelist_count, 0);
});

test("ST-303, O01: a database of ST-302 is upgraded by the person, keeps everything, and takes notes from then on", async (t) => {
  const setting = await copiesSetting(t, ["a"]);
  const { studioRoot, at, projects, place, database, session, assign, record, read, listed, fresh, restore } = setting;
  const { sessionId } = await assign(session("s"), "a");
  await record(sessionId);
  const before = await read(sessionId, "a");
  // The same content in a database that the version before made.
  const first = defineDatabase({ ...contextDatabase, migrations: contextDatabase.migrations.slice(0, 1) });
  const old = join(place, "v1.sqlite");
  await migrateDatabase({ path: old, definition: first, create: true });
  const db = new DatabaseSync(old);
  db.exec("PRAGMA foreign_keys = OFF");
  db.prepare("ATTACH ? AS now").run(database);
  for (const table of ["sessions", "branches", "source_events"]) db.exec(`INSERT INTO main.${table} SELECT * FROM now.${table}`);
  db.close();
  const putOld = () => { for (const suffix of ["-wal", "-shm"]) rmSync(`${database}${suffix}`, { force: true }); copyFileSync(old, database); };
  putOld();
  const error = await assertCodeAsync(read(sessionId, "a"), "UNSUPPORTED_VERSION");
  assert.match(error.message, /studio session upgrade/);
  await assertCodeAsync(addNote({ ...at, projectId: projects.a, sessionId, by: "human", on: { nodeId: `node1:${sessionId}:u1:-:-:message` }, change: {} }), "UNSUPPORTED_VERSION");
  assert.match(await studio(["session", "upgrade", "--to", place, "--studio", studioRoot]), /^Version 1 to 2\.\nPreview only/);
  const upgraded = await upgradeContext({ studioRoot, to: place, apply: true });
  assert.deepEqual([upgraded.from, upgraded.to, upgraded.isWritten, existsSync(upgraded.backup)], [1, 2, true, true]);
  assert.deepEqual(await read(sessionId, "a"), before);
  const { nodes } = await readGraph({ ...at, projectId: projects.a, sessionId, branchId: before.branches[0].branchId });
  const { noteId } = await addNote({ ...at, projectId: projects.a, sessionId, by: "human", on: { nodeId: nodes[0].nodeId }, change: { text: "MARKED" }, apply: true });
  await deleteNote({ studioRoot, noteId, by: "human", apply: true });
  // The upgrade's own backup goes back, also over a database that is still the old one.
  assert.equal((await restore(upgraded.backup, { replaced: fresh() })).missingNotes, 0);
  putOld();
  assert.equal((await restore(upgraded.backup, { replaced: fresh() })).missingNotes, null);
  assert.deepEqual([await listed("a"), await read(sessionId, "a")], [[sessionId], before]);
});

test("ST-303: the command line shows a note before it writes it, and finds the words it stands on", async (t) => {
  const { studioRoot, sessionId, projects, branches, path } = await notesSetting(t);
  const run = (code, ...args) => studio(["session", ...args, "--studio", studioRoot, "--project", projects.a], code);
  const graph = await run(0, "graph", sessionId, "--branch", branches[0].branchId);
  assert.match(graph, /^message by human {2}怎么做？\n {2}node1:[^]*\n {2}item \(proposal\) {2}2\. ECS\n {4}(node1:\S+)/);
  const node = /2\. ECS\n +(\S+)/.exec(graph)[1];
  assert.match(await run(0, "note", sessionId, "--node", node, "--text", "问\n细节", "--follow-up"), /^A new note:\n {2}proposed, follow up\n {2}问\n {2}细节\nPreview only/);
  const written = await run(0, "note", sessionId, "--entry", "a1", "--quote", "Rust 🦀", "--kind", "decision", "--state", "confirmed", "--apply");
  const [id] = /^note_\S+/.exec(written);
  assert.match(written, /\n {2}decision, confirmed\nWritten\.\n$/);
  assert.match(await run(3, "note", sessionId, "--entry", "a1", "--quote", "没有的话 MARKED"), /^INVALID_SCHEMA: [^M]*note\.quoteNotFound\n$/);
  assert.match(await run(3, "note", sessionId, "--entry", "a1", "--quote", ". "), /note\.quoteNotUnique/);
  const [other] = /^note_\S+/.exec(await run(0, "note", sessionId, "--node", node, "--state", "confirmed", "--contradicts", id, "--apply"));
  assert.match(await run(0, "notes", sessionId), new RegExp(`CONFLICT: also confirmed, and contradicts it: ${id}`));
  await run(0, "note", other, "--contradicts", "none", "--supersedes", id, "--apply");
  assert.match(await run(0, "notes", sessionId), new RegExp(`${id} {2}on a1\n {2}> Rust 🦀\n {2}decision, superseded\n {2}Its place was taken by ${other}`));
  assert.equal(await run(0, "note", id, "--state", "confirmed", "--apply"), `${id}\n  decision, confirmed\nNothing changed.\n`);
  rmSync(path);
  assert.match(await run(0, "notes", sessionId), /The session file is not there/);
  const remove = (...args) => studio(["session", "delete-note", other, ...args, "--studio", studioRoot]);
  assert.match(await remove(), /^This would delete for good: the note with 2 revisions\.\n[^]*Preview only/);
  assert.match(await remove("--apply"), /^Deleted for good/);
  assert.equal(await remove("--apply"), "It was deleted before. Nothing changed.\n");
  for (const args of [["note", sessionId], ["note", sessionId, "--entry", "a1"], ["note", sessionId, "--node", node, "--quote", "x"], ["note", id, "--node", node], ["note", id, "--kind", "summary"], ["note", id, "--state", "decided"], ["note", id, "--follow-up", "--no-follow-up"], ["note", id, "--supersedes", "none", "--supersedes", other], ["graph", sessionId], ["delete-note", other]]) {
    assert.match(await run(2, ...args), /^Usage:/, args.join(" "));
  }
});
