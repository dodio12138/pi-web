// The view of a chat as it is drawn (UI-ADR-0043). What moves is in e2e/studio.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { ChatState, EntryDetail, Room } = await jiti.import("./StudioContext.tsx");
const { enMessages: messages } = await jiti.import("@/lib/i18n/messages/en");

const h = React.createElement;
const noop = () => {};
const render = (element) => renderToStaticMarkup(h(I18nProvider, null, element));
const text = (html) => html.replace(/<title>[^<]*<\/title>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/[\u2066\u2069]/g, "").replace(/\s+/g, " ").trim();
const share = (tokens) => ({ tokens, from: "session" });
const BUDGET = { window: 100_000, fixed: share(10_000), reserve: share(20_000), margin: 0, available: 70_000, newestMessage: 20, used: 30_000, shortBy: 0 };
const VIEW = { state: "ready", leaf: "e2", status: "planned", budget: BUDGET, conflicts: [], damaged: 0, rows: [
  { id: "e1", who: "human", title: "One", sign: "in", why: "recent", pi: "sent", upTo: 20 }, { id: "e2", who: "agent", title: "# Two", sign: "out", why: "noRoom", pi: "sent", upTo: 1200 },
] };
const room = (view, props) => render(h(Room, { view: { ...VIEW, ...view }, isLoading: false, isChanged: false, only: null, onOnly: noop, onRoom: noop, onReset: noop, onConflict: noop, ...props }));
const detail = (row, entry, props) => render(h(EntryDetail, { row, isLoading: false, view: VIEW, entry: entry && { id: row.id, parts: [], more: 0, notes: [], ...entry }, error: null, trial: new Map(), isLost: false, onPick: noop, onShow: null, ...props }));

test("the room says that it is a trial, once, and shows numbers that look estimated", () => {
  const plain = room();
  assert.equal(text(plain).split("A trial. Pi goes on as before.").length, 2);
  assert.match(text(plain), /~30k would go in · ~40k free/);
  assert.match(text(plain), /Only Pi sends 1/);
  assert.doesNotMatch(text(plain), /Only here/, "what there is none of has no button");
  assert.match(plain, /role="img" aria-label="[^"]*Kept for the answer[^"]*~20k/);
  assert.doesNotMatch(plain, /Undo what you tried/);
  assert.match(room({}, { isChanged: true }), /Undo what you tried/);
});

test("too little room says how much is missing, and what does not go together leads to it", () => {
  assert.match(text(room({ status: "tooSmall", budget: { ...BUDGET, used: 82_000, shortBy: 12_000 } })), /takes ~82k: ~12k too much/);
  const conflict = room({ status: "conflict", budget: { ...BUDGET, used: 0 }, conflicts: [{ entry: "e1", why: "withExcluded", by: "e2" }] });
  assert.match(conflict, /<button[^>]*studio-room-problem/);
  assert.doesNotMatch(text(conflict), /would go in/);
  assert.match(text(detail(VIEW.rows[0], {}, { conflict: { entry: "e1", why: "withExcluded", by: "e2" } })), /has to go in, but cannot: It holds or needs something you leave out Two/);
  assert.match(text(detail(VIEW.rows[0], {}, { conflict: { entry: "e1", why: "withExcluded", by: "e1" } })), /cannot: You leave it out/);
});

test("with no known room there is no meter, and it can still be typed", () => {
  const html = room({ budget: { ...BUDGET, window: null, available: null } });
  assert.doesNotMatch(html, /studio-meter/);
  assert.match(html, /aria-label="Room in tokens: \?"/);
});

test("an opened entry says why, what Pi does, and holds nothing back of its notes", () => {
  const note = { id: "n", kind: "decision", says: "proposed", text: "Ships", quote: "the ships", conflictsWith: [], supersededBy: [] };
  assert.match(text(detail(VIEW.rows[1], { notes: [note] })), /^No room left Pi sends it ~1k Proposed Decision Ships the ships$/);
  assert.match(text(detail(VIEW.rows[1], { notes: [{ ...note, says: "confirmed", conflictsWith: ["No ships"] }] })), /In conflict Decision Ships the ships ≠ No ships/);
  assert.match(text(detail(VIEW.rows[1], { notes: [{ ...note, says: "superseded", supersededBy: ["Boats"] }] })), /Superseded Decision Ships the ships → Boats/);
  const part = (id, more) => ({ id, depth: 0, shape: "paragraph", title: id, isText: true, ...more });
  assert.doesNotMatch(detail(VIEW.rows[1], { parts: [part("only")] }), /studio-parts/, "one part is the entry itself");
  const html = detail(VIEW.rows[1], { parts: [part("first", { sign: "in" }), part("second", { isText: false, title: null, shape: "image" })], more: 7 });
  assert.match(text(html), /Goes in first .*Stays out Picture \+7$/, "a part without a sign has its entry's");
  assert.deepEqual([...html.matchAll(/aria-label="((?:Keep in|Leave out): [^"]*)"/g)].map(([, label]) => label).filter((label) => !label.includes("Two")), ["Keep in: first", "Leave out: first"]);
});

test("Pi's instructions cannot be picked, and what the chat does not show is said", () => {
  assert.doesNotMatch(detail({ id: "s", who: "system", sign: "in", why: "fixed", pi: "sent" }, {}), /Keep in/);
  assert.match(text(detail(VIEW.rows[0], {}, { isLost: true })), /The chat does not show this one/);
});

test("a chat that is not in the project shows one button and nothing else", () => {
  const state = (name) => render(h(ChatState, { cwd: "/g", sessionId: "s", state: name, onChanged: noop }));
  assert.equal(text(state("absent")), "Put this chat into the project");
  assert.match(text(state("changed")), /Begin a new record$/);
  assert.match(text(state("moved")), /Go on from there$/);
  for (const name of ["missing", "empty"]) assert.doesNotMatch(state(name), /<button/);
});

test("every sign, reason and state that Studio knows has words", async () => {
  const { reasonKey, piKey, noteKey, signKey } = await jiti.import("./context-view.ts");
  const source = await import("node:fs").then(({ readFileSync }) => readFileSync(new URL("../../packages/studio-core/src/context/plan.ts", import.meta.url), "utf8"));
  const valuesOf = (name) => [...new RegExp(`export type ${name} = ([^;]+);`).exec(source)[1].matchAll(/"(\w+)"/g)].map(([, value]) => value);
  const reasons = [...valuesOf("InReason"), ...valuesOf("OutReason")];
  assert.ok(reasons.length >= 20);
  const { NOTE_KINDS, NOTE_STATES } = await import("../../packages/studio-core/src/context/index.ts");
  const keys = [...reasons.map(reasonKey), ...["sent", "edited", "replaced", "leftOut"].map(piKey), ...[...NOTE_STATES, "conflict"].map(noteKey), ...["in", "part", "out"].map(signKey), ...NOTE_KINDS.map((kind) => `studio.context.kind.${kind}`)];
  for (const key of keys) assert.ok(messages[key], key);
});
