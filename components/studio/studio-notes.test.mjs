// What a person is writing about a chat (UI-ADR-0045): no word of it goes, and nobody else's goes unseen.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const stored = new Map();
const listeners = new Map();
let isFull = false;
globalThis.window = {
  addEventListener: (name, listener) => { if (!listeners.has(name)) listeners.set(name, listener); },
  localStorage: new Proxy({}, {
    get: (_, name) => ({ getItem: (key) => stored.get(key) ?? null, setItem: (key, value) => { if (isFull) throw new Error("full"); stored.set(key, value); }, removeItem: (key) => stored.delete(key) })[name],
    ownKeys: () => [...stored.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
  }),
};
const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
/** As a page has it that was just opened. */
const load = () => createJiti(import.meta.url, { tsconfigPaths: true, moduleCache: false });
const notes = await jiti.import("./studio-notes.ts");
const { StudioCallError } = await jiti.import("./studio-client.ts");
const { changeOf, dropClean, draftOf, forgetNote, heldAt, isClean, keepMine, meet, newDraft, notesState, resumeNotes, saveNote, setDraft } = notes;

const NOTE = { id: "note_a", target: { entry: "e1" }, revision: 3, kind: null, says: "confirmed", state: "confirmed", followUp: false, supersedes: [], contradicts: [], text: "Old", quote: "", conflictsWith: [], supersededBy: [] };
const noteWith = (more) => ({ ...NOTE, ...more });
const writing = (words, note = NOTE) => { const draft = draftOf(note, "e1"); return { ...draft, now: { ...draft.now, ...words } }; };
const lost = () => new StudioCallError(0, { code: "NETWORK", message: "" });
const refused = () => new StudioCallError(409, { code: "DIRTY_CONFLICT", message: "", details: { issues: [{ pointer: "", rule: "note.changed" }] } });
let chats = 0;
const newChat = () => ({ cwd: "/a", session: `s${chats += 1}` });
/** Answers in turn: an error is thrown, a function is asked. */
function server(...list) {
  const asked = [];
  const answer = (action) => async (body) => { asked.push([action, body]); let next = list.shift(); if (typeof next === "function") next = await next(body); if (next instanceof Error) throw next; return next; };
  return { asked, addNote: answer("add"), reviseNote: answer("revise"), deleteNote: answer("delete") };
}
const VIEW = { leaf: "e9", window: 1, lock: [], exclude: [] };
const question = () => VIEW;

test("pressing the flag decides and says no more than that", () => {
  const draft = newDraft({ entry: "e1", node: "n" });
  assert.match(draft.id, /^note_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual([changeOf(draft), draft.base, isClean(draft)], [{ state: "confirmed" }, 0, false]);
  const { randomUUID } = crypto;
  Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true });
  try {
    assert.match(newDraft({ entry: "e1" }).id, /^note_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "also without HTTPS");
  } finally {
    Object.defineProperty(crypto, "randomUUID", { value: randomUUID, configurable: true });
  }
});

test("only what the person changed is sent, of links what came and what went", () => {
  const note = noteWith({ supersedes: ["note_x", "note_y"] });
  assert.deepEqual(changeOf(draftOf(note, "e1")), {});
  assert.deepEqual(changeOf(writing({ text: "New", supersedes: ["note_y", "note_z"] }, note)), { text: "New", supersedes: { add: ["note_z"], remove: ["note_x"] } });
  assert.deepEqual(changeOf(writing({ kind: "goal", followUp: true, state: "invalid" })), { kind: "goal", state: "invalid", followUp: true });
});

test("a note that somebody else changed or deleted is met with a question, and mine keeps only what I changed", () => {
  const mine = writing({ text: "Mine" });
  assert.equal(meet(mine, NOTE).state, "clear");
  assert.equal(meet(mine, null).state, "deleted");
  assert.equal(meet(newDraft({ entry: "e1" }), null).state, "clear");
  const theirs = noteWith({ revision: 4, text: "Theirs", state: "disputed" });
  assert.equal(meet(mine, theirs).state, "changed");
  const kept = keepMine(mine, theirs);
  assert.deepEqual([kept.base, changeOf(kept), kept.now.state], [4, { text: "Mine" }, "disputed"]);
  assert.equal(meet(mine, noteWith({ revision: 4, text: "Mine", state: "disputed" })).state, "done", "it says that already");
  // Also when only something was changed that I left alone: I have to see it first.
  assert.equal(meet(mine, noteWith({ revision: 4, state: "disputed" })).state, "changed");
});

test("what was written though its answer was lost is known again, and nobody else's is taken for it", () => {
  const sent = writing({ text: "One" });
  const later = { ...sent, sent: [sent.now], now: { ...sent.now, text: "One and two" } };
  const found = meet(later, noteWith({ revision: 4, text: "One" }));
  assert.deepEqual([found.state, found.draft.base, changeOf(found.draft)], ["clear", 4, { text: "One and two" }]);
  assert.equal(meet({ ...later, now: sent.now }, noteWith({ revision: 4, text: "One" })).state, "done");
  assert.equal(meet(later, noteWith({ revision: 4, text: "Other" })).state, "changed");
  // Another page has the same new note open, and this one wrote less.
  assert.equal(meet(newDraft({ entry: "e1" }, { ...sent.now, text: "Half" }), noteWith({ revision: 1, text: "Whole" })).state, "changed");
});

test("a flag stands for the note that matters most on its place, and for one that is on its way", () => {
  const marks = [{ id: "note_a", entry: "e1", target: { entry: "e1" }, says: "invalid", followUp: true, title: "" }, { id: "note_b", entry: "e1", target: { entry: "e1" }, says: "confirmed", followUp: false, title: "" }, { id: "note_c", entry: "e1", target: null, says: "conflict", followUp: false, title: "" }];
  const draft = newDraft({ entry: "e1", node: "n" });
  const drafts = new Map([[draft.id, draft]]);
  assert.deepEqual(heldAt({ entry: "e1" }, marks, drafts), { id: "note_b", says: "confirmed", isLater: false, draft: null });
  assert.deepEqual(heldAt({ entry: "e1", node: "n" }, marks, drafts), { id: draft.id, says: null, isLater: false, draft }, "nothing is decided before Studio has it");
  assert.equal(heldAt({ entry: "e2" }, marks, drafts), null);
  const written = { ...draft, base: 1, from: draft.now };
  assert.equal(heldAt(draft.target, [], new Map([[draft.id, written]])).says, "confirmed");
});

test("one press is one request, and what is written meanwhile goes on from there", async () => {
  const chat = newChat();
  const draft = newDraft({ entry: "e1" });
  setDraft(chat.session, draft.id, draft);
  let finish;
  const api = server(() => new Promise((resolve) => { finish = resolve; }), { revision: 2, view: "second" });
  const first = saveNote(chat, draft.id, question, api);
  await new Promise(setImmediate);
  const now = () => notesState(chat.session).drafts.get(draft.id);
  assert.ok(now().isSaving);
  setDraft(chat.session, draft.id, { ...now(), now: { ...now().now, text: "Two words" } });
  const second = saveNote(chat, draft.id, question, api);
  assert.equal(api.asked.length, 1, "the second waits for the first");
  finish({ revision: 1, view: "first" });
  await Promise.all([first, second]);
  assert.deepEqual(api.asked, [
    ["add", { ...chat, note: draft.id, change: { state: "confirmed" }, view: VIEW, on: { entry: "e1" } }],
    ["revise", { ...chat, note: draft.id, change: { text: "Two words" }, view: VIEW, expected: 1 }],
  ]);
  assert.ok(isClean(now()));
  assert.deepEqual([notesState(chat.session).outcome.view, notesState(chat.session).outcome.asked], ["second", VIEW]);
  dropClean(chat.session, draft.id);
  assert.ok(now(), "one that is looked at stays");
  dropClean(chat.session, null);
  assert.equal(now(), undefined);
});

test("a write that fails keeps every word and says why, and the next one goes through", async () => {
  const chat = newChat();
  const mine = writing({ text: "Mine" });
  setDraft(chat.session, mine.id, mine);
  const api = server(lost(), refused(), { revision: 4 });
  const now = () => notesState(chat.session).drafts.get(mine.id);
  await saveNote(chat, mine.id, question, api);
  assert.deepEqual([now().now.text, now().error.code, now().isSaving, now().base], ["Mine", "NETWORK", false, 3]);
  await saveNote(chat, mine.id, question, api);
  assert.deepEqual([now().now.text, now().error.code], ["Mine", "DIRTY_CONFLICT"]);
  assert.equal(notesState(chat.session).outcome.error.code, "DIRTY_CONFLICT");
  await saveNote(chat, mine.id, question, api);
  assert.deepEqual([isClean(now()), now().error, now().base], [true, null, 4]);
  await saveNote(chat, mine.id, question, api);
  assert.equal(api.asked.length, 3, "there was nothing left to write");
});

test("a page that comes back has the words, and asks again for what it did not hear the end of", async () => {
  const chat = newChat();
  const [typed, sent] = [writing({ text: "Half a sen" }), { ...writing({ text: "Whole" }, noteWith({ id: "note_b" })) }];
  setDraft(chat.session, typed.id, typed);
  setDraft(chat.session, sent.id, { ...sent, sent: [sent.now], isSaving: true });
  setDraft("elsewhere", "note_z", writing({ text: "z" }, noteWith({ id: "note_z" })));
  const fresh = await load().import("./studio-notes.ts");
  const drafts = () => fresh.notesState(chat.session).drafts;
  assert.deepEqual([...drafts()].map(([id, { now, isSaving }]) => [id, now.text, isSaving]).sort(), [["note_a", "Half a sen", false], ["note_b", "Whole", false]]);
  const api = server({ revision: 4 });
  fresh.resumeNotes(chat, question, api);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(api.asked.map(([action, { note }]) => [action, note]), [["revise", "note_b"]], "what was only typed waits for the person");
  assert.ok(![...stored.keys()].some((key) => key.includes("note_b")), "and what is written is kept no longer");
  resumeNotes(chat, question, server());
  // What nobody came back to goes one day.
  const at = Date.now;
  Date.now = () => at() + fresh.KEPT_MS + 1000;
  try {
    assert.equal((await load().import("./studio-notes.ts")).notesState(chat.session).drafts.size, 0);
  } finally {
    Date.now = at;
  }
  assert.equal(stored.size, 0);
});

test("when the browser keeps nothing, it asks before the page goes", () => {
  const leave = () => { let isAsked = false; listeners.get("beforeunload")({ preventDefault: () => { isAsked = true; } }); return isAsked; };
  const { session } = newChat();
  setDraft(session, NOTE.id, writing({ text: "x" }));
  isFull = true;
  try {
    assert.equal(leave(), false);
    setDraft(session, NOTE.id, writing({ text: "xy" }));
    assert.equal(leave(), true);
    setDraft(session, NOTE.id, draftOf(NOTE, "e1"));
    assert.equal(leave(), false, "nothing is waiting any more");
  } finally {
    isFull = false;
  }
});

test("a note that is gone already counts as deleted, and any other failure is told", async () => {
  const chat = newChat();
  setDraft(chat.session, NOTE.id, writing({ text: "x" }));
  await assert.rejects(forgetNote(chat, NOTE.id, 3, question, server(refused())));
  assert.equal(notesState(chat.session).drafts.size, 1);
  const api = server(new StudioCallError(404, { code: "NOT_FOUND_OR_DENIED", message: "" }));
  await forgetNote(chat, NOTE.id, 3, question, api);
  assert.deepEqual(api.asked, [["delete", { ...chat, note: NOTE.id, expected: 3, apply: true, view: VIEW }]]);
  assert.deepEqual([notesState(chat.session).drafts.size, notesState(chat.session).outcome.error], [0, null], "and the line goes on after a failure");
});
