// The projects of the Studio on the page (M5-ADR-0075): when it counts again, what is new elsewhere, the order, and what a row says.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { ProjectRow, ProjectSwitch } = await jiti.import("./StudioProjects.tsx");
const { countedNow, hasOthers, inOrder, isNewElsewhere, noteSeen, pauseBetween, refreshProjects } = await jiti.import("./studio-projects.ts");
const { keepLooking } = await jiti.import("./studio-watch.ts");
const { momentText } = await jiti.import("./task-view.ts");

const noop = () => {};
const render = (type, props) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(type, props)));
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const count = (id, more) => ({ id, waiting: [], only: null, asking: 0, atWork: 0, ...more });
const named = (id, more) => ({ id, name: id, state: "ready", ...more });
const task = (moment, more) => ({ id: "t", title: "Secret title", moment, why: null, waits: true, lacks: [], waitsFor: [], attempts: [], attempt: null, workflow: null, result: null, ...more });

test("ST-501: with the list closed it counts again only while something can happen in another project", () => {
  const [rest, atWork, asking] = [[count("a"), count("b", { waiting: ["x"] })], [count("a"), count("b", { atWork: 1 })], [count("a"), count("b", { asking: 1 })]];
  assert.deepEqual([rest, atWork, asking, null].map((all) => [pauseBetween(all, "a", false), pauseBetween(all, "a", true)]), [[null, 30_000], [10_000, 3_000], [30_000, 30_000], [null, 5_000]]);
  assert.deepEqual([pauseBetween(atWork, "b", false), pauseBetween(asking, "b", false)], [null, null], "of the open project another part of the page knows");
});

test("ST-501: nothing is asked while nobody can see the page, and nothing after it was given up", (t) => {
  const page = Object.assign(new EventTarget(), { visibilityState: "hidden" });
  Object.assign(globalThis, { document: page, window: new EventTarget() });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  let asked = 0;
  let told;
  let pause = 10;
  const end = keepLooking(() => { asked += 1; }, (listener) => { told = listener; return noop; }, () => pause);
  const back = () => { page.visibilityState = "visible"; page.dispatchEvent(new Event("visibilitychange")); };
  told();
  t.mock.timers.tick(10);
  assert.equal(asked, 0);
  back();
  assert.equal(asked, 1);
  told();
  t.mock.timers.tick(10);
  assert.equal(asked, 2);
  pause = null;
  told();
  t.mock.timers.tick(100_000);
  assert.equal(asked, 2, "at rest there is no timer");
  end();
  back();
  assert.equal(asked, 2);
});

test("ST-501: one request at a time, and after a failure what was known is still there", async () => {
  let answer;
  let asked = 0;
  const ask = () => { asked += 1; return new Promise((resolve) => { answer = resolve; }); };
  const both = [refreshProjects(ask), refreshProjects(ask)];
  answer([count("a")]);
  await Promise.all(both);
  assert.deepEqual([asked, countedNow()], [1, { projects: [count("a")], error: null }]);
  await refreshProjects(async () => { throw new Error("gone"); });
  assert.deepEqual([countedNow().projects, countedNow().error.message], [[count("a")], "gone"]);
});

test("ST-501: a question is told of until it is answered, and anything else until it was seen", (t) => {
  const kept = new Map();
  globalThis.window = { localStorage: { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) } };
  t.after(() => { delete globalThis.window; });
  const told = () => JSON.parse(kept.get("pi-web:studio-seen") ?? "{}");
  const all = [count("a", { waiting: ["1"] }), count("b", { waiting: ["2", "3"] }), count("c")];
  assert.deepEqual([isNewElsewhere(all, "a", told()), isNewElsewhere(all.slice(0, 1), "a", told()), isNewElsewhere(null, "a", told())], [true, false, false]);
  noteSeen({ b: ["2"], c: [] });
  assert.ok(isNewElsewhere(all, "a", told()), "one of them came later");
  noteSeen({ b: ["2", "3"] });
  assert.deepEqual([isNewElsewhere(all, "a", told()), told()], [false, { b: ["2", "3"] }]);
  assert.ok(!isNewElsewhere([count("b", { waiting: ["3"] })], "a", told()), "that one is over is no news");
  assert.ok(isNewElsewhere([count("b", { waiting: ["3"], asking: 1 })], "a", told()));
  assert.ok(!isNewElsewhere([count("b", { waiting: null })], "a", told()));
  noteSeen({ a: ["1"] });
  assert.deepEqual(told(), { b: ["2", "3"], a: ["1"] }, "of the others nothing is forgotten");
  noteSeen({ b: [] });
  assert.deepEqual(told(), { a: ["1"] });
});

test("ST-501: with nothing to switch to there is no way in, and what waits comes first", () => {
  assert.deepEqual([[count("a")], [count("a"), count("b")], []].map((projects) => hasOthers({ projects, error: null }, "a")), [false, true, false]);
  assert.deepEqual([hasOthers({ projects: [count("a")], error: null }, null), hasOthers({ projects: null, error: null }, null), hasOthers({ projects: null, error: {} }, null)], [true, false, true]);
  const all = ["Zoo", "game 10", "game 2", "Ant", "Bee", "Cat"].map((name) => named(name));
  const counts = [count("Zoo", { waiting: ["1"] }), count("Cat", { atWork: 2 }), count("Bee", { waiting: ["1"], atWork: 1 }), count("Ant", { waiting: null })];
  assert.deepEqual(inOrder(all, counts, "en").map(({ name }) => name), ["Bee", "Zoo", "Cat", "Ant", "game 2", "game 10"]);
  assert.deepEqual(inOrder(all, null, "en")[0].name, "Ant");
});

test("ST-501, U02: a row says what waits in the words of the project itself, and nothing where nothing is", () => {
  const row = (project, of, more) => render(ProjectRow, { project, count: of, isHere: false, isBusy: false, onGo: noop, ...more });
  assert.equal(text(row(named("Harbour"), count("Harbour"))), "Harbour");
  assert.equal(text(row(named("Harbour"), undefined)), "Harbour", "before anything was counted");
  const t = (key, values) => `${key} ${JSON.stringify(values ?? {})}`;
  assert.match(momentText(task("asking"), t), /asking/);
  const one = row(named("Harbour"), count("Harbour", { waiting: ["1"], only: task("asking"), asking: 1, atWork: 2 }));
  assert.equal(text(one), "Harbour Pi wants to run a command 2 At work: 2 1 Waiting for you: 1");
  assert.ok(!one.includes("Secret title"));
  assert.equal(text(row(named("Harbour"), count("Harbour", { waiting: ["1", "2"] }))), "Harbour 2 Waiting for you: 2");
  assert.match(row(named("Harbour"), undefined, { isHere: true }), /aria-current="true"/);
  const gone = row(named("Harbour", { state: "gone" }), undefined);
  assert.ok(text(gone) === "Harbour Its folder is not there" && gone.includes('aria-disabled="true"'));
  assert.equal(text(row(named("Harbour", { state: "new" }), undefined)), "Harbour Not opened in Pi Web yet");
  assert.equal(text(row(named("Harbour"), count("Harbour", { waiting: null }))), "Harbour Cannot be read");
  const head = (props) => render(ProjectSwitch, { name: "Harbour", hasNews: false, isOpen: false, onToggle: noop, ...props });
  assert.match(head({ hasNews: true }), /aria-expanded="false" aria-label="Projects: Harbour\. Something waits in another project"/);
  assert.equal(text(head({ name: null })), "Projects");
});
