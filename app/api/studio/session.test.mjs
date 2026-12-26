// The open chat in Studio (UI-ADR-0043): what the route answers for a chat of
// this project and of any other, and that nothing of Pi's is ever written.
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { longChat, writeSession } from "../../../e2e/studio-fixtures.mjs";
import { createId } from "../../../packages/studio-core/src/index.ts";
import { addNote, assignSession, contextDatabase, listSessions, readEntryNodes, readNotes, readRecorded } from "../../../packages/studio-core/src/context/index.ts";
import { defineDatabase, migrateDatabase } from "../../../packages/studio-core/src/storage/index.ts";
import { projectSetting } from "../../../packages/studio-core/test/support/projects.mjs";
import { piSessions as host } from "../../../packages/studio-adapter-pi/src/index.ts";
import { ROUTES, agentDir, allowFolders, jiti, post, put, send } from "./__fixtures__/studio-routes.mjs";

const { invalidateSessionPathCache } = await jiti.import(join(process.cwd(), "lib/session-reader.ts"));
let count = 0;
/** Two projects, and a way to have a chat in one. */
async function setting(t) {
  const { studioRoot, place, projects } = await projectSetting(t, ["a", "b"]);
  await put({ studioRoot, enabled: true });
  const rootOf = (name) => join(place, name);
  allowFolders(rootOf("a"), rootOf("b"));
  const chatIn = (name, entries = longChat(2)) => {
    const session = `chat-${count += 1}`;
    const path = writeSession(agentDir, session, rootOf(name), entries);
    return { path, session, cwd: rootOf(name), leaf: entries.at(-1)?.id ?? null, entries };
  };
  return { studioRoot, projects, rootOf, chatIn };
}
const TRIAL = { window: 100_000, lock: [], exclude: [] };
const add = ({ cwd, session }, more, status) => post("session", { cwd, session, action: "add", apply: true, ...more }, status);
const view = ({ cwd, session, leaf }, more, status) => post("session", { cwd, session, action: "view", leaf, ...TRIAL, ...more }, status);
const entry = ({ cwd, session, leaf }, id, more, status) => post("session", { cwd, session, action: "entry", leaf, entry: id, isPartly: false, ...TRIAL, ...more }, status);
const ruleOf = ({ error }) => error.details.issues[0].rule;
const HIDDEN = { error: { code: "NOT_FOUND_OR_DENIED", message: "Not found, or access is not allowed.", details: {} } };

test("a chat is put into the project by the person only, and then shown entry by entry", async (t) => {
  const { studioRoot, chatIn } = await setting(t);
  const chat = chatIn("a");
  assert.deepEqual(await view(chat), { state: "absent" });
  assert.deepEqual(await add(chat, { apply: false }), { status: "new", isWritten: false });
  assert.ok(!existsSync(join(studioRoot, ".studio/db/context.sqlite")), "neither looking nor asking writes anything");
  assert.equal((await post("session", { cwd: chat.cwd, session: chat.session, action: "add" }, 400)).error.code, "INVALID_SCHEMA", "it has to be said");
  assert.deepEqual(await add(chat), { status: "new", isWritten: true });
  assert.deepEqual(await add(chat), { status: "unchanged", isWritten: false });

  const seen = await view(chat);
  assert.deepEqual([seen.state, seen.status, seen.leaf, seen.damaged, seen.conflicts], ["ready", "planned", chat.leaf, 0, []]);
  assert.deepEqual(seen.rows.map(({ id }) => id), chat.entries.map(({ id }) => id));
  assert.ok(seen.rows.every(({ sign, pi }) => sign === "in" && pi === "sent"), "there is room for all");
  assert.deepEqual(seen.rows.slice(0, 5).map(({ who, tools }) => [who, tools]), [["human", undefined], ["agent", undefined], ["human", undefined], ["agent", ["read"]], ["tool", ["read"]]]);
  assert.equal(seen.rows[1].title, "# Three directions");
  // The chat shows less than there is, as on another branch or before "Edit from here".
  assert.deepEqual((await view({ ...chat, leaf: "e2" })).rows.map(({ id }) => id), ["e0", "e1", "e2"]);
  assert.deepEqual(await view({ ...chat, leaf: null }), { state: "empty" });
  assert.deepEqual(await view({ ...chat, leaf: "none" }, {}, 404), HIDDEN);

  const { parts, notes, more } = await entry(chat, "e1");
  assert.deepEqual([notes, more], [[], 0]);
  assert.deepEqual(parts.map(({ shape, depth, title, sign }) => [shape, depth, title, sign]), [
    ["section", 0, "# Three directions", undefined], ["item", 1, "1. The keeper has to save oil", undefined], ["item", 1, "2. Ships that must not meet", undefined], ["item", 1, "3. A storm that comes in waves", undefined],
    ["section", 1, "## What I would do", undefined], ["paragraph", 2, "Take the second one: it needs one screen and one input.", undefined], ["code", 2, "```js", undefined],
  ]);
  assert.ok((await entry(chat, "e4")).parts.every(({ isText }) => !isText), "of a tool's result no part goes by itself");
  assert.deepEqual(await entry(chat, "none", {}, 404), HIDDEN);
});

test("what is tried changes the plan of this answer and nothing else", async (t) => {
  const { studioRoot, projects, chatIn } = await setting(t);
  const chat = chatIn("a", longChat(8));
  await add(chat);
  const before = await view(chat);
  const { parts } = await entry(chat, "e1");
  const node = parts[1].id;

  const partly = await view(chat, { exclude: [{ entry: "e1", node }], open: "e1" });
  assert.equal(partly.rows[1].sign, "part");
  const signs = (found) => Object.fromEntries(found.parts.map(({ title, sign, why }) => [title, [sign, why]]));
  assert.deepEqual([signs(partly.open)["1. The keeper has to save oil"], signs(partly.open)["# Three directions"]], [["out", "excluded"], ["part", undefined]]);
  assert.equal(signs(partly.open)["```js"][0], "in", "it has the sign of the section around it");
  assert.deepEqual(await entry(chat, "e1", { isPartly: true, exclude: [{ entry: "e1", node }] }), partly.open, "asked for by itself it is the same");

  const { id: newest } = chat.entries.findLast(({ message: { role } }) => role === "user");
  const conflict = await view(chat, { exclude: [{ entry: newest }] });
  assert.deepEqual([conflict.status, conflict.conflicts], ["conflict", [{ entry: newest, why: "withExcluded", by: newest }]]);
  assert.ok(conflict.rows.length === before.rows.length && conflict.rows.every(({ sign }) => sign === undefined), "nothing was planned, and all is still listed");

  const small = await view(chat, { window: 400, lock: [{ entry: "e4" }] });
  assert.equal(small.status, "tooSmall");
  assert.ok(small.budget.shortBy > 0);
  assert.deepEqual(["e3", "e4"].map((id) => small.rows.find((row) => row.id === id)).map(({ sign, why }) => [sign, why]), [["in", "goesWith"], ["in", "locked"]], "the result brings its call along");
  assert.equal((await view(chat, { window: null })).budget.available, null);

  // Picked on another branch: it waits there, and is no error here.
  assert.deepEqual(await view(chat, { lock: [{ entry: "elsewhere" }] }), before);
  assert.equal((await view(chat, { lock: [{ entry: "e1" }], exclude: [{ entry: "e1", node }] }, 422)).error.code, "PLAN_INVALID");
  assert.deepEqual(await view(chat), before, "nothing of it was kept");
  const [listed] = await listSessions({ studioRoot, host, projectId: projects.a });
  assert.deepEqual([listed.state, listed.events], ["current", chat.entries.length + 1]);
});

test("notes come with the entry they stand on, and are never more than was written", async (t) => {
  const { studioRoot, projects, chatIn } = await setting(t);
  const chat = chatIn("a");
  await add(chat);
  await view(chat);
  const [{ sessionId }] = await listSessions({ studioRoot, host, projectId: projects.a });
  const of = { studioRoot, host, projectId: projects.a, sessionId };
  const note = async (id, change) => (await addNote({ ...of, by: "human", on: { nodeId: (await readEntryNodes({ ...of, entryId: id }))[0].node.nodeId }, change, apply: true })).noteId;
  const first = await note("e0", { text: "One screen", kind: "constraint", state: "confirmed" });
  const other = await note("e2", { text: "Two screens", kind: "constraint", state: "confirmed", contradicts: [first] });
  await note("e2", { text: "Maybe", kind: "decision" });
  const { rows, notes, open } = await view(chat, { open: "e2" });
  assert.deepEqual(rows.map(({ id }) => [id, notes.filter((mark) => mark.entry === id).map(({ says }) => says).sort()]).filter(([, says]) => says.length > 0), [["e0", ["conflict"]], ["e2", ["conflict", "proposed"]]]);
  assert.deepEqual(notes.map(({ target, title }) => [target, title]).sort(([, a], [, b]) => (a < b ? -1 : 1)), [[{ entry: "e2" }, "Maybe"], [{ entry: "e0" }, "One screen"], [{ entry: "e2" }, "Two screens"]]);
  const { quote, conflictsWith } = open.notes.find(({ id }) => id === other);
  assert.deepEqual([quote, conflictsWith], ["第二个方向。Ships that must not meet, one screen.", ["One screen"]]);
  assert.deepEqual(open.notes.map(({ kind, says }) => [kind, says]).sort(), [["constraint", "confirmed"], ["decision", "proposed"]]);
});

const newNote = () => createId("note");
const VIEW = (chat, open) => ({ view: { leaf: chat.leaf, ...TRIAL, ...(open ? { open } : {}) } });
const write = ({ cwd, session }, body, status) => post("session", { cwd, session, apply: true, ...body }, status);
const decide = (chat, note, on, change = { state: "confirmed" }, more = {}, status) => write(chat, { action: "addNote", note, on, change, ...more }, status);
const revise = (chat, note, expected, change, more = {}, status) => write(chat, { action: "reviseNote", note, expected, change, ...more }, status);
const forget = (chat, note, expected, more = {}, status) => write(chat, { action: "deleteNote", note, expected, ...more }, status);

test("a person decides, changes, takes the place of and deletes, and each answer has the view with it", async (t) => {
  const { studioRoot, projects, chatIn } = await setting(t);
  const chat = chatIn("a");
  const bytes = readFileSync(chat.path);
  await add(chat);
  await view(chat);
  const { parts } = await entry(chat, "e1");
  const [oil, ships] = ["1. The keeper has to save oil", "2. Ships that must not meet"].map((title) => ({ entry: "e1", node: parts.find((part) => part.title === title).id }));
  const [first, second, whole] = [newNote(), newNote(), newNote()];
  assert.deepEqual(await decide(chat, first, oil, { state: "confirmed" }, { apply: false }), { revision: 1 });
  assert.equal((await post("session", { cwd: chat.cwd, session: chat.session, action: "addNote", note: first, on: oil, change: {} }, 400)).error.code, "INVALID_SCHEMA", "it has to be said");
  assert.deepEqual((await view(chat)).notes, []);
  const written = await decide(chat, first, oil, { state: "confirmed" }, VIEW(chat, "e1"));
  assert.equal(written.revision, 1);
  assert.deepEqual(written.view, await view(chat, { open: "e1" }), "the plan and the notes are those of the moment after");
  assert.deepEqual(written.view.notes, [{ id: first, entry: "e1", target: oil, says: "confirmed", followUp: false, title: "1. The keeper has to save oil" }]);
  assert.deepEqual(await decide(chat, first, oil), { revision: 1 }, "sent again");
  assert.equal((await view(chat)).notes.length, 1);

  const { view: next } = await decide(chat, second, ships, { state: "confirmed", text: "Better", supersedes: { add: [first], remove: [] } }, VIEW(chat, "e1"));
  assert.deepEqual(next.notes.map(({ id, says }) => [id, says]).sort(), [[first, "superseded"], [second, "confirmed"]].sort());
  assert.deepEqual(next.open.notes.map(({ id, revision, state, supersedes, supersededBy }) => [id, revision, state, supersedes, supersededBy]).sort(), [[first, 1, "confirmed", [], ["Better"]], [second, 1, "confirmed", [first], []]].sort());
  assert.deepEqual(next.open.parts.filter(({ why }) => why === "outdated").map(({ id }) => id), [oil.node], "and the plan goes by it");
  await decide(chat, whole, { entry: "e0" }, { text: "All of it", followUp: true });
  const seen = await view(chat);
  assert.deepEqual(seen.notes.find(({ id }) => id === whole).target, { entry: "e0" });

  // What is not said stays, and another page that did not see it writes nothing over it.
  assert.equal((await revise(chat, second, 1, { followUp: true })).revision, 2);
  assert.equal(ruleOf(await revise(chat, second, 1, { text: "Mine" }, VIEW(chat), 409)), "note.changed");
  assert.equal(ruleOf(await forget(chat, second, 1, {}, 409)), "note.changed");
  assert.deepEqual((await entry(chat, "e1")).notes.filter(({ id }) => id === second).map(({ text, followUp, supersedes }) => [text, followUp, supersedes]), [["Better", true, [first]]]);
  assert.equal(ruleOf(await revise(chat, first, 1, { supersedes: { add: [second], remove: [] } }, {}, 422)), "note.cycle");

  assert.deepEqual(await forget(chat, first, 1, { apply: false }), { revisions: 1, referredBy: 1 });
  assert.equal((await view(chat)).notes.length, 3);
  const { view: left } = await forget(chat, first, 1, VIEW(chat, "e1"));
  assert.deepEqual(left.notes.map(({ id }) => id).sort(), [second, whole].sort());
  assert.deepEqual(left.open.notes[0].supersedes, []);
  assert.deepEqual(await forget(chat, first, 1, {}, 404), HIDDEN);
  assert.deepEqual(await decide(chat, first, oil, { state: "confirmed" }, {}, 404), HIDDEN, "a request that comes late does not bring it back");
  assert.deepEqual(readFileSync(chat.path), bytes);
  const [{ sessionId }] = await listSessions({ studioRoot, host, projectId: projects.a });
  assert.deepEqual((await readNotes({ studioRoot, host, projectId: projects.a, sessionId })).flatMap(({ revisions }) => revisions.map(({ author }) => author)), ["human", "human", "human"]);
});

test("what a note names on another branch stays when its links are changed here", async (t) => {
  const { chatIn } = await setting(t);
  const chat = chatIn("a");
  appendFileSync(chat.path, `${JSON.stringify({ ...chat.entries[0], id: "side", parentId: "e2" })}\n`);
  await add(chat);
  const there = { ...chat, leaf: "side" };
  await view(there);
  const [mine, beside, here] = [newNote(), newNote(), newNote()];
  await decide(chat, beside, { entry: "side" });
  await decide(chat, here, { entry: "e2" });
  await decide(chat, mine, { entry: "e0" }, { state: "confirmed", supersedes: { add: [beside], remove: [] } });
  assert.deepEqual((await entry(chat, "e0")).notes[0].supersedes, [], "not seen from here");
  await revise(chat, mine, 1, { supersedes: { add: [here], remove: [] } });
  assert.deepEqual((await entry(there, "e0")).notes[0].supersedes, [beside, here].sort());
  await revise(chat, mine, 2, { supersedes: { add: [], remove: [here] } });
  assert.deepEqual((await entry(there, "e0")).notes[0].supersedes, [beside]);
});

test("notes of another chat or project cannot be told from none, and nobody deletes them from here", async (t) => {
  const { rootOf, chatIn } = await setting(t);
  const [mine, beside, theirs] = [chatIn("a"), chatIn("a"), chatIn("b")];
  const notes = new Map();
  for (const chat of [mine, beside, theirs]) {
    await add(chat);
    await view(chat);
    notes.set(chat, newNote());
    await decide(chat, notes.get(chat), { entry: "e0" });
  }
  const { parts: [{ id: node }] } = await entry(theirs, "e1");
  for (const chat of [mine, { ...theirs, cwd: rootOf("a") }]) {
    for (const note of [notes.get(beside), notes.get(theirs), newNote(), "note_x"]) {
      assert.deepEqual([await revise(chat, note, 1, { text: "x" }, {}, 404), await forget(chat, note, 1, {}, 404), await forget(chat, note, 1, { apply: false }, 404)], [HIDDEN, HIDDEN, HIDDEN]);
    }
    for (const on of [{ entry: "none" }, { entry: "e1", node }, { entry: "e0", node: "x" }]) assert.deepEqual(await decide(chat, newNote(), on, {}, {}, 404), HIDDEN);
  }
  assert.deepEqual(await decide(mine, notes.get(theirs), { entry: "e0" }, {}, {}, 404), HIDDEN);
  assert.deepEqual(await decide(mine, newNote(), { entry: "e0" }, { contradicts: { add: [notes.get(beside)], remove: [] } }, {}, 404), HIDDEN);
  // Deleted there, it is no less unknown here.
  await forget(theirs, notes.get(theirs), 1);
  assert.deepEqual(await forget(mine, notes.get(theirs), 1, {}, 404), HIDDEN);
  for (const chat of [mine, beside]) assert.equal((await view(chat)).notes.length, 1);
});

test("a note is written though the page is gone, and its words are in no error and no log", async (t) => {
  const { chatIn } = await setting(t);
  const chat = chatIn("a");
  await add(chat);
  await view(chat);
  const { error: log } = console;
  const logged = [];
  console.error = (...parts) => logged.push(parts.map(String).join(" "));
  t.after(() => { console.error = log; });
  const MARK = "MARKEDWORDS";
  const note = newNote();
  const page = new AbortController();
  const answer = ROUTES.session.POST(new Request("http://localhost/api/studio/session", { method: "POST", signal: page.signal, headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ cwd: chat.cwd, session: chat.session, action: "addNote", apply: true, note, on: { entry: "e0" }, change: { text: MARK } }) }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  page.abort();
  await answer;
  assert.equal((await entry(chat, "e0")).notes[0].text, MARK);
  // Written, though no view can follow.
  assert.deepEqual(await revise(chat, note, 1, { state: "confirmed" }, { view: { leaf: "none", ...TRIAL } }), { revision: 2, view: null });
  const wrong = [{ text: `${MARK}\0` }, { text: `${MARK}\ud800` }, { text: MARK.repeat(6000) }, { text: `${MARK}${"字".repeat(30_000)}` }, { kind: MARK }, { state: MARK }, { [MARK]: 1 }, { supersedes: { add: [MARK], remove: [] } }];
  for (const change of wrong) {
    for (const answered of [await send("session", { method: "POST", body: { cwd: chat.cwd, session: chat.session, action: "addNote", apply: true, note: newNote(), on: { entry: "e0" }, change } }), await send("session", { method: "POST", body: { cwd: chat.cwd, session: chat.session, action: "reviseNote", apply: true, note, expected: 2, change } })]) {
      assert.ok(answered.status >= 400 && answered.status < 500, String(answered.status));
      assert.ok(!JSON.stringify(answered.body).includes(MARK));
    }
  }
  // The file was rewritten: a note cannot be put on it, and what there is stays.
  writeFileSync(chat.path, readFileSync(chat.path, "utf8").replace("lighthouse", MARK));
  assert.equal((await decide(chat, newNote(), { entry: "e0" }, { text: MARK }, {}, 500)).error.code, "INTEGRITY_FAILED");
  assert.ok(!logged.join("\n").includes(MARK), logged.join("\n"));
  assert.ok(logged.length > 0, "that something went wrong is there");
});

test("a chat of another project, of another folder and one that is not there cannot be told apart", async (t) => {
  const { studioRoot, projects, rootOf, chatIn } = await setting(t);
  const [mine, theirs] = [chatIn("a"), chatIn("b")];
  await add(mine);
  await add(theirs);
  await view(theirs);
  const inA = (chat) => ({ ...chat, cwd: rootOf("a") });
  for (const chat of [inA(theirs), { ...mine, session: "none" }, { ...mine, session: "../a" }]) {
    assert.deepEqual([await add(chat, {}, 404), await add(chat, { move: true, restart: true }, 404), await view(chat, {}, 404), await entry(chat, "e0", {}, 404)], [HIDDEN, HIDDEN, HIDDEN, HIDDEN], chat.session);
  }

  // One that ran here and was put elsewhere: not here, and it is asked before it is taken from there.
  const moved = chatIn("a");
  await assignSession({ studioRoot, host, path: moved.path, projectId: projects.b, apply: true });
  assert.deepEqual(await view(moved), { state: "absent" });
  assert.deepEqual(await entry(moved, "e0", {}, 404), HIDDEN);
  const refused = await add(moved, {}, 409);
  assert.equal(ruleOf(refused), "session.inAnother");
  assert.ok(!JSON.stringify(refused).includes(projects.b));
  assert.equal((await listSessions({ studioRoot, host, projectId: projects.b })).length, 2, "it is still there");
  assert.deepEqual(await add(moved, { move: true }), { status: "new", isWritten: true });
  assert.equal((await view(moved)).state, "ready");
});

test("a chat grows, and its file may be rewritten, moved or gone", async (t) => {
  const { studioRoot, projects, chatIn } = await setting(t);
  const chat = chatIn("a");
  await add(chat);
  await view(chat);
  const line = (id, parentId) => `${JSON.stringify({ ...chat.entries[0], id, parentId })}\n`;
  appendFileSync(chat.path, line("new", chat.leaf));
  assert.equal((await view({ ...chat, leaf: "new" })).rows.at(-1).id, "new", "the record is brought up to date by looking");
  appendFileSync(chat.path, `not JSON\n${line("newer", "new")}`);
  assert.equal((await view({ ...chat, leaf: "newer" })).damaged, 1);

  const text = readFileSync(chat.path, "utf8");
  writeFileSync(chat.path, text.replace("lighthouse", "windmill"));
  assert.deepEqual(await view(chat), { state: "changed" });
  assert.equal(ruleOf(await add(chat, {}, 409)), "session.changed");
  assert.deepEqual(await add(chat, { restart: true }), { status: "new", isWritten: true });
  assert.match((await view(chat)).rows[0].title, /windmill/);
  assert.equal((await listSessions({ studioRoot, host, projectId: null })).length, 2, "the old record is kept");

  const place = chat.path.replace("sessions/studio", "sessions/elsewhere");
  mkdirSync(join(agentDir, "sessions/elsewhere"), { recursive: true });
  renameSync(chat.path, place);
  invalidateSessionPathCache(chat.session);
  assert.deepEqual(await view(chat), { state: "moved" });
  assert.deepEqual(await add(chat), { status: "moved", isWritten: true });
  assert.equal((await view(chat)).state, "ready");

  rmSync(place);
  assert.deepEqual(await view(chat), { state: "missing" });
  assert.deepEqual(await view({ ...chatIn("a"), session: chat.session }), { state: "missing" });
  assert.equal((await readRecorded({ studioRoot, projectId: projects.a, sessionId: (await listSessions({ studioRoot, host, projectId: projects.a }))[0].sessionId })).events.length > 0, true, "what was recorded is still there");
});

test("two pages that look at once while the chat grows never take it for a changed one", async (t) => {
  const { chatIn } = await setting(t);
  const chat = chatIn("a", longChat(100));
  await add(chat);
  let [last, more] = [chat.leaf, 0];
  const growing = setInterval(() => {
    const id = `more${more += 1}`;
    appendFileSync(chat.path, `${JSON.stringify({ ...chat.entries[0], id, parentId: last })}\n`);
    last = id;
  }, 10);
  try {
    for (let round = 0; round < 6; round += 1) for (const { state } of await Promise.all([view(chat), view(chat)])) assert.equal(state, "ready");
  } finally {
    clearInterval(growing);
  }
  assert.ok(more > 50);
});

test("no session file and nothing of Pi's is written, and the server loads none of this work", async (t) => {
  const { chatIn } = await setting(t);
  const chat = chatIn("a");
  const everything = () => Object.fromEntries(readdirSync(agentDir, { recursive: true, withFileTypes: true }).filter((file) => file.isFile()).map((file) => [join(file.parentPath, file.name), readFileSync(join(file.parentPath, file.name)).toString("base64")]));
  const before = everything();
  await add(chat);
  await view(chat, { lock: [{ entry: "e1" }], exclude: [{ entry: "e0" }], open: "e1" });
  await entry(chat, "e1");
  const note = newNote();
  await decide(chat, note, { entry: "e0" });
  await revise(chat, note, 1, { text: "x" });
  await forget(chat, note, 2);
  assert.deepEqual(everything(), before);
  assert.deepEqual(readdirSync(chat.cwd), ["project.yaml"], "nor in the project's folder");
  const loaded = Object.keys(createRequire(import.meta.url).cache);
  assert.ok(loaded.some((path) => path.includes("studio-core/src/registry")), "the cache shows what was loaded");
  assert.deepEqual(loaded.filter((path) => /studio-core\/src\/context|studio-adapter-pi|studio-context-child/.test(path)), []);
});

test("a database of an older version is left as it is, and says how it is upgraded", async (t) => {
  const { studioRoot, chatIn } = await setting(t);
  const chat = chatIn("a");
  await add(chat);
  const path = join(studioRoot, ".studio/db/context.sqlite");
  rmSync(path);
  await migrateDatabase({ path, definition: defineDatabase({ ...contextDatabase, migrations: contextDatabase.migrations.slice(0, 1) }), create: true });
  copyFileSync(path, `${path}.before`);
  const { error } = await view(chat, {}, 422);
  assert.deepEqual([error.code, error.details.direction], ["UNSUPPORTED_VERSION", "older"]);
  assert.match(error.message, /studio session upgrade/);
  assert.deepEqual(readFileSync(path), readFileSync(`${path}.before`));
});

test("a page that goes away ends what was only looked at, and not what was asked to be written", async (t) => {
  const { chatIn } = await setting(t);
  const chat = chatIn("a");
  const { CONTEXT_LIMITS } = await jiti.import(join(process.cwd(), "lib/studio-context.ts"));
  const { atOnce } = CONTEXT_LIMITS;
  t.after(() => { CONTEXT_LIMITS.atOnce = atOnce; });
  // One after the other, so that the page is gone before its own turn comes.
  CONTEXT_LIMITS.atOnce = 1;
  const leave = async (body) => {
    const page = new AbortController();
    const first = view(chat);
    const answer = ROUTES.session.POST(new Request("http://localhost/api/studio/session", { method: "POST", signal: page.signal, headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ cwd: chat.cwd, session: chat.session, ...body }) }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    page.abort();
    await first;
    return (await answer).json();
  };
  assert.equal((await leave({ action: "view", leaf: chat.leaf, ...TRIAL })).error?.code, "CANCELLED");
  assert.deepEqual(await leave({ action: "add", apply: true }), { status: "new", isWritten: true });
  assert.equal((await view(chat)).state, "ready");
});

test("a request that is not right starts nothing", async (t) => {
  const { chatIn } = await setting(t);
  const chat = chatIn("a");
  for (const body of [{ action: "view" }, { action: "drop" }, { action: "view", leaf: "e0", ...TRIAL, window: 0 }, { action: "view", leaf: "e0", ...TRIAL, lock: ["e0"] }, { action: "view", leaf: "e0", ...TRIAL, path: "/etc/passwd" }, { action: "view", leaf: "e0", ...TRIAL, lock: Array(501).fill({ entry: "e" }) }]) {
    assert.equal((await send("session", { method: "POST", body: { cwd: chat.cwd, session: chat.session, ...body } })).status, 400, JSON.stringify(body).slice(0, 80));
  }
});
