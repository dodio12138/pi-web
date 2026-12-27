// ST-503: asking what a choice comes to: one question at a time, never an old answer for a new choice, and adding only what was shown. With a real react-dom that draws nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { binding, key, target, trial } from "./__fixtures__/previews.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { createRoot } = await jiti.import("react-dom/client");
const { NOT_READ, useSelection } = await jiti.import("./useSelection.ts");
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** The hook in a page of its own, with the pauses and the answers in the hands of the test. */
async function mounted(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const noop = () => {};
  const listeners = new Set();
  const kept = new Map();
  const document = { nodeType: 9, activeElement: null, addEventListener: noop, removeEventListener: noop };
  const window = {
    event: undefined, document, HTMLIFrameElement: class {},
    addEventListener: (name, listener) => { if (name === "focus") listeners.add(listener); }, removeEventListener: (name, listener) => { listeners.delete(listener); },
    localStorage: { get length() { return kept.size; }, key: (index) => [...kept.keys()][index] ?? null, getItem: (name) => kept.get(name) ?? null, setItem: (name, value) => { kept.set(name, value); }, removeItem: (name) => { kept.delete(name); } },
  };
  document.defaultView = window;
  const container = { nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document, addEventListener: noop, removeEventListener: noop };
  document.documentElement = container;
  const real = { window: globalThis.window, fetch: globalThis.fetch };
  globalThis.window = window;
  const asked = [];
  globalThis.fetch = (path, { body, signal }) => new Promise((resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason));
    asked.push({ body: JSON.parse(body), signal, answer: (status, given) => React.act(async () => resolve(new Response(JSON.stringify(given), { status }))) });
  });
  let now;
  const props = { bindings: [], isShown: true };
  function Page(given) { now = useSelection("/a", given.bindings, given.isShown); return null; }
  let root;
  const show = (more) => React.act(async () => root.render(React.createElement(Page, Object.assign(props, more))));
  const open = async () => { root = createRoot(container); await show(); };
  await open();
  t.after(async () => { await React.act(async () => root.unmount()); Object.assign(globalThis, real); });
  return {
    asked, show, now: () => now, keys: () => [...now.chosen.keys()],
    act: (work) => React.act(async () => { await work(now); }),
    settle: () => React.act(async () => t.mock.timers.tick(1000)),
    focus: () => React.act(async () => { for (const listener of listeners) listener(); }),
    async reload() { await React.act(async () => root.unmount()); await open(); },
  };
}
const found = (n) => ({ name: `Name ${n}`, kind: "skill", slug: `slug-${n}` });
const resources = ({ body }) => body.selected.map(({ resource }) => resource);

test("ST-503: ticking several is one question, and a change gives up the one before", async (t) => {
  const page = await mounted(t);
  await page.settle();
  assert.equal(page.asked.length, 0, "nothing is chosen, so there is nothing to ask");
  await page.act((now) => { now.toggle(key(1), found(1)); now.toggle(key(2), found(2)); });
  assert.deepEqual([page.now().isPending, page.asked.length], [true, 0]);
  await page.settle();
  assert.deepEqual(page.asked.map(resources), [[key(1), key(2)]]);

  await page.act((now) => now.toggle(key(3), found(3)));
  assert.equal(page.asked[0].signal.aborted, true);
  await page.asked[0].answer(200, trial());
  assert.deepEqual([page.now().trial, page.now().canAdd], [null, false], "an answer that comes all the same is not about this choice");
  await page.settle();
  await page.asked[1].answer(200, trial());
  assert.deepEqual([page.now().isPending, page.now().canAdd], [false, true]);

  // The answer stays on the page while the next one is awaited, and is good for nothing.
  await page.act((now) => now.toggle(key(3), found(3)));
  assert.deepEqual([page.now().trial !== null, page.now().isPending, page.now().canAdd], [true, true, false]);
  assert.equal(await page.now().add(), false);
  assert.equal(page.asked.length, 2);
  await page.settle();
  await page.asked[2].answer(503, { error: { code: "SOURCE_UNAVAILABLE", message: "" } });
  assert.deepEqual([page.now().error.code, page.now().trial, page.now().canAdd], ["SOURCE_UNAVAILABLE", null, false]);
});

test("ST-503: a choice outlives the page, is looked at again on coming back, and ends when the project has it", async (t) => {
  const page = await mounted(t);
  await page.act((now) => { now.toggle(key(1), found(1)); now.toggle(key(2), found(2)); });
  await page.reload();
  assert.deepEqual(page.keys(), [key(1), key(2)]);
  await page.settle();
  await page.asked.at(-1).answer(200, trial());
  await page.focus();
  assert.equal(page.now().isPending, false, "quietly");
  await page.settle();
  assert.equal(page.asked.length, 2);
  await page.show({ isShown: false });
  assert.equal(page.asked[1].signal.aborted, true, "nobody looks at it any more");
  await page.show({ isShown: true, bindings: [binding(1)] });
  assert.deepEqual(page.keys(), [key(2)]);
  assert.deepEqual([page.now().isPending, page.now().canAdd], [true, false]);
  await page.settle();
  // The same choice, for a project that has changed.
  await page.asked.at(-1).answer(200, trial());
  await page.show({ bindings: [binding(1, { range: "^2.0.0" })] });
  assert.equal(page.now().isPending, true);
});

test("ST-606: what the project has already can be chosen for a bundle, and stays chosen when the page has read the project again", async (t) => {
  const page = await mounted(t);
  await page.show({ bindings: NOT_READ });
  await page.act((now) => { now.toggle(key(1), found(1)); now.toggle(key(2), found(2)); });
  await page.reload();
  await page.show({ bindings: [binding(1)] });
  assert.deepEqual(page.keys(), [key(1), key(2)]);
  await page.show({ bindings: [binding(1)] });
  assert.deepEqual(page.keys(), [key(1), key(2)], "the same once more");
  await page.show({ bindings: [binding(1), binding(2)] });
  assert.deepEqual(page.keys(), [key(1)], "added meanwhile, so it has got what it was chosen for");
  await page.settle();
  await page.asked.at(-1).answer(200, trial({ digest: null, present: [target(1)] }));
  assert.deepEqual([page.now().isPending, page.now().canAdd], [false, false]);
});

test("ST-503: adding sends the digest that was shown, and what was not added stays chosen", async (t) => {
  const page = await mounted(t);
  await page.act((now) => now.toggle(key(1), found(1)));
  await page.settle();
  const shown = trial();
  await page.asked[0].answer(200, shown);
  let added;
  const press = () => page.act((now) => { added = now.add(); });
  await press();
  assert.deepEqual([page.asked[1].body.apply, page.asked[1].body.digest, page.now().isAdding, page.now().canAdd], [true, shown.digest, true, false]);
  await page.act((now) => now.toggle(key(2), found(2)));
  assert.deepEqual(page.keys(), [key(1)], "what is on its way cannot be changed");
  assert.equal(await page.now().add(), false, "and goes only once");
  assert.equal(page.asked.length, 2);
  await page.asked[1].answer(409, { error: { code: "PLAN_STALE", message: "" } });
  assert.deepEqual([await added, page.now().hasChanged, page.now().canAdd, page.keys()], [false, true, false, [key(1)]]);

  await page.settle();
  await page.asked[2].answer(200, shown);
  await press();
  await page.asked[3].answer(409, { error: { code: "PLAN_INVALID", message: "" }, change: { status: "refused", yaml: "bindings:" } });
  assert.deepEqual([await added, page.now().addFailure.yaml, page.now().hasChanged, page.keys()], [false, "bindings:", false, [key(1)]]);
  await page.settle();
  await page.asked[4].answer(200, shown);
  await press();
  await page.asked[5].answer(200, { status: "changed" });
  assert.deepEqual([await added, page.keys()], [true, []]);
  await page.reload();
  assert.deepEqual(page.keys(), []);
});
