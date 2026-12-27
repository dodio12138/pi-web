// ST-503, U02, S04: what the page makes of a choice and of Studio's answer to it: what is sent, what is said about it, and that nothing unknown looks fine.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { binding, clash, key, picked, release, target, trial } from "./__fixtures__/previews.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { SelectionBar, StudioSelection } = await jiti.import("./StudioSelection.tsx");
const { studioApi, StudioCallError } = await jiti.import("./studio-client.ts");
const { changeChosen, clashingIn, comersIn, foldersOf, keepSelection, keptSelection, NOTHING_CHOSEN, requestOf, switchOf, toggleChosen, verdictOf, withoutBound } = await jiti.import("./selection.ts");

const found = (n, more) => ({ name: `Name ${n}`, kind: "skill", slug: `slug-${n}`, ...more });
const chosenOf = (...all) => all.reduce((before, [n, more]) => toggleChosen(before, key(n), found(n, more)), NOTHING_CHOSEN);
const asset = (slug) => ({ kind: "asset", slug });
const failure = (error, more) => trial({ digest: null, failure: { status: "failed", error, ...more } });

test("ST-503: what is chosen stays in its order, until the person or the project takes it out", (t) => {
  const kept = new Map();
  globalThis.window = { localStorage: { get length() { return kept.size; }, key: (index) => [...kept.keys()][index] ?? null, getItem: (name) => kept.get(name) ?? null, setItem: (name, value) => { kept.set(name, value); }, removeItem: (name) => { kept.delete(name); } } };
  t.after(() => { delete globalThis.window; });
  const two = changeChosen(chosenOf([2], [1]), key(2), { features: ["art"] });
  assert.deepEqual([...two.keys()], [key(2), key(1)]);
  keepSelection("/a", two);
  assert.deepEqual([[...keptSelection("/a")], keptSelection("/b").size], [[...two], 0]);
  keepSelection("/a", NOTHING_CHOSEN);
  assert.equal(kept.size, 0, "nothing is left behind of nothing");
  assert.equal(withoutBound(two, [binding(3)]), two, "the very same, so that nothing is asked again");
  assert.deepEqual([...withoutBound(two, [binding(2)]).keys()], [key(1)]);
  assert.deepEqual([...toggleChosen(two, key(2), found(2)).keys()], [key(1)]);
  assert.equal(changeChosen(two, key(9), { folder: "x" }), two);
});

test("ST-503: each asset has a folder without being asked for one, and never one that is taken", () => {
  const chosen = changeChosen(chosenOf([1, asset("hero")], [2, asset("Hero")], [3], [4, asset("sky")], [5, asset("sea")]), key(5), { folder: "assets/sky" });
  const bindings = [binding(8, { mount: { mode: "managed-asset", path: "Assets/hero" } })];
  const folders = foldersOf(chosen, bindings);
  assert.deepEqual([...folders], [[key(1), "assets/hero-2"], [key(2), "assets/Hero-3"], [key(4), "assets/sky-2"], [key(5), "assets/sky"]]);
  assert.deepEqual(requestOf(changeChosen(chosen, key(3), { features: ["art"] }), folders).slice(1, 3), [{ resource: key(2), mountPath: "assets/Hero-3" }, { resource: key(3), features: ["art"] }]);
});

test("S04: impossible, not to be had, no solver and not known are told apart, and none of them can be added", () => {
  const states = [
    [trial({ chosen: [picked(1)] }), "fits"],
    [trial({ digest: null, failure: clash([1, 2]) }), "clash"],
    [trial({ digest: null, refused: [{ resource: target(1), error: { code: "NOT_FOUND_OR_DENIED", message: "" } }] }), "refused"],
    [trial({ digest: null, refused: [{ resource: target(1), error: { code: "NOT_FOUND_OR_DENIED", message: "" } }, { resource: target(2), error: { code: "SOURCE_INCOMPLETE", message: "" } }] }), "unknown"],
    [failure({ code: "UNSUPPORTED_CAPABILITY", message: "" }, { solverFailure: "missing" }), "noSolver"],
    [failure({ code: "CANCELLED", message: "", details: { reason: "timeout" } }, { solverFailure: "timeout" }), "unknown"],
    [failure({ code: "SOURCE_INCOMPLETE", message: "" }), "unknown"],
    // Nothing that Studio would take, whatever the reason: that must not look as if it fitted.
    [trial({ digest: null }), "refused"],
  ];
  assert.deepEqual(states.map(([answer]) => verdictOf(answer).state), states.map(([, state]) => state));
  assert.deepEqual([...clashingIn(states[1][0], chosenOf([2], [3], [1]))], [key(2), key(1)], "in the order of the choice");
});

test("ST-503: what comes along has the names of all that need it, and can be left out only where it is one feature's doing", () => {
  const answer = trial({ along: [[4, [1, 2]], [5, [[1, "art"]]], [6, [[1, "art"], 2]], [7, [3], "0.9.0"]] });
  assert.deepEqual([...comersIn(answer, (one) => one.slice(-1))], [[key(4), ["1", "2"]], [key(5), ["1"]], [key(6), ["1", "2"]]]);
  const chosen = changeChosen(chosenOf([1], [2]), key(1), { features: ["art"] });
  assert.deepEqual(answer.along.map((one) => switchOf(one, chosen)), [null, { key: key(1), feature: "art" }, null, null]);
  assert.equal(switchOf(answer.along[1], chosenOf([2])), null, "a feature of what the project has is changed there");
});

test("a choice that does not work out is an answer, and anything else an error", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const answer = (status, body) => { globalThis.fetch = async () => new Response(JSON.stringify(body), { status }); return studioApi.trySelection({ cwd: "/a", selected: [] }, new AbortController().signal); };
  const failed = trial({ digest: null, failure: clash([1]) });
  assert.deepEqual(await answer(422, { error: failed.failure.error, ...failed }), { error: failed.failure.error, ...failed });
  await assert.rejects(answer(422, { error: { code: "INVALID_SCHEMA", message: "" } }), StudioCallError);
});

const noop = () => {};
const h = React.createElement;
const state = (more) => ({ chosen: chosenOf([1], [2]), folders: new Map(), trial: null, isPending: false, error: null, isAdding: false, addFailure: null, hasChanged: false, canAdd: false, toggle: noop, change: noop, clear: noop, retry: noop, add: noop, ...more });
const render = (element) => renderToStaticMarkup(h(I18nProvider, null, element));
const text = (html) => html.replace(/<title>[^<]*<\/title>/g, "").replace(/<[^>]+>/g, " ").replace(/[\u2068\u2069]/g, "").replace(/\s+/g, " ").trim();
const page = (more) => render(h(StudioSelection, { selection: state(more), isShown: true, onBack: noop, onClear: noop, onOpen: noop, onFocus: noop, onAdd: noop, onBundle: noop, onOpenSettings: noop }));
const bar = (more) => text(render(h(SelectionBar, { selection: state(more), onNext: noop })));
const names = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [key(n), `Name ${n}`]));

test("ST-503: the page tells what was chosen from what comes along, with what it asks for, each once", () => {
  const answer = trial({ names, chosen: [picked(1, "1.0.0", "2.0.0"), picked(2)], along: [[3, [1, 2]], [4, [1], "0.9.0"]], offered: [[2, "art", 5]], releases: [release(1), release(2), release(3, { permissionsRequested: ["process:git"], license: { status: "unknown" } }), release(4)] });
  const html = page({ trial: answer, canAdd: true });
  assert.equal(text(html), "Chosen: 2 Clear Name 1 1.0.0 newest: 2.0.0 Name 2 1.0.0 Comes along + Added Name 3 1.0.0 for Name 1, Name 2 Gets another version Name 4 0.9.0 → 1.0.0 for Name 1 Could come along Name 5 goes with Name 2 Asks for permission process:git Name 3 License unknown Name 3 Chosen: 2 Comes along: 1 Keep as a bundle… Add to project");
  assert.match(html, /data-studio-focus="select-add" aria-disabled="false"/);
  assert.match(html, /aria-label="Take out: Name 1"/);
  assert.match(html, /aria-label="Take along: Name 5"/);
  assert.equal(bar({ trial: answer }), "Chosen: 2 Comes along: 1 Next");
});

test("ST-503: what does not go together is said in its reasons, with a mark at those that could be taken out", () => {
  const facts = [{ type: "dependency", owner: target(1), target: target(3), range: "^1.0.0" }, { type: "dependency", owner: target(2), target: target(3), range: "^2.0.0" }];
  const answer = trial({ digest: null, names, chosen: [picked(1, null), picked(2, null)], failure: clash([1, 2], facts) });
  const html = page({ trial: answer, chosen: chosenOf([1], [2], [4]) });
  assert.match(text(html), /^Chosen: 3 Clear This does not go together Name 1 needs Name 3 \^1\.0\.0 Name 2 needs Name 3 \^2\.0\.0 Name 1 does not go with it Name 2 does not go with it Name 4 Chosen: 3/, "and nothing about ranges that nobody has written");
  assert.match(html, /data-studio-focus="select-add" aria-disabled="true"/);
  assert.equal(bar({ trial: answer }), "Chosen: 2 This does not go together: Name 1, Name 2 Next");
  // Then no choice is to blame.
  assert.match(text(page({ trial: trial({ digest: null, names, failure: clash([4]) }) })), /What the project has already does not go together/);
});

test("S04: without an answer the page says so, and never that nothing comes along", () => {
  assert.match(bar({ error: { code: "NETWORK", message: "" } }), /^Chosen: 2 Pi Web does not answer/);
  assert.match(bar({ trial: failure({ code: "CANCELLED", message: "" }, { solverFailure: "timeout" }) }), /^Chosen: 2 This took too long and was stopped\. Next$/);
  assert.match(bar({ trial: failure({ code: "UNSUPPORTED_CAPABILITY", message: "" }, { solverFailure: "missing" }) }), /The solver was not found/);
  assert.equal(bar({ trial: trial({ along: [[3, [1]]] }), isPending: true }), "Chosen: 2 Loading… Next", "the answer before is not about this choice");
  assert.match(text(page({ trial: trial({ digest: null, refused: [{ resource: target(2), error: { code: "NOT_FOUND_OR_DENIED", message: "" } }] }) })), /Name 2 .*Add to project$/);
});
