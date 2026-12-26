// The open chat in Studio (UI-ADR-0043): what the route answers for a chat of
// this project and of any other, and that nothing of Pi's is ever written.
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { longChat, writeSession } from "../../../e2e/studio-fixtures.mjs";
import { addNote, assignSession, contextDatabase, listSessions, readEntryNodes, readRecorded } from "../../../packages/studio-core/src/context/index.ts";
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
  const { rows, open } = await view(chat, { open: "e2" });
  assert.deepEqual(rows.filter(({ notes }) => notes).map(({ id, notes }) => [id, [...notes].sort()]), [["e0", ["conflict"]], ["e2", ["conflict", "proposed"]]]);
  const { quote, conflictsWith } = open.notes.find(({ id }) => id === other);
  assert.deepEqual([quote, conflictsWith], ["第二个方向。Ships that must not meet, one screen.", ["One screen"]]);
  assert.deepEqual(open.notes.map(({ kind, says }) => [kind, says]).sort(), [["constraint", "confirmed"], ["decision", "proposed"]]);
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
