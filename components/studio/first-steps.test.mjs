// The way from nothing (M5-ADR-0076): wherever the tab has nothing to show it says what is next, and no button is there that would be refused.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import { binding, key, preview, project } from "./__fixtures__/previews.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { GateState } = await jiti.import("./StudioGate.tsx");
const { StudioProjectList } = await jiti.import("./StudioProjectList.tsx");
const { TasksElsewhere } = await jiti.import("./StudioProjects.tsx");
const { SolverMissing } = await jiti.import("./StudioSettings.tsx");
const { ModelChoice, firstCommand, isAboutModel } = await jiti.import("./StudioTaskStart.tsx");
const { isElsewhereError, isNextInLibrary } = await jiti.import("./studio-view.ts");
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const noop = () => {};
const render = (type, props) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(type, props)));
const text = (html) => html.replace(/<title>[^<]*<\/title>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const buttons = (html) => [...html.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs)].map(([, body]) => text(body));

test("ST-502: a folder that cannot be shown has one button for what is next, whatever the reason", () => {
  const error = { code: "NETWORK", message: "" };
  const gate = (name) => buttons(render(GateState, { gate: name, cwd: "/g/game", name: null, error, onChanged: async () => {}, onOpenSettings: noop, onOpenFolder: noop }));
  assert.deepEqual(Object.fromEntries(["noFolder", "none", "unregistered", "otherStudio", "studioGone", "failed"].map((name) => [name, gate(name)])), {
    noFolder: ["Open folder…"], none: ["Make it a project"], unregistered: ["Register"], otherStudio: ["Settings"], studioGone: ["Settings"], failed: ["Try again"],
  });
});

test("ST-502: the library offers to look at what was added, and only then", () => {
  const next = (more) => isNextInLibrary({ waiting: 1, opened: null, hasChosen: false, bindings: [binding(1)], ...more });
  assert.deepEqual([next(), next({ waiting: 0 })], [true, false]);
  assert.equal(next({ hasChosen: true }), false, "what is chosen has a button of its own at that place");
  assert.equal(next({ opened: key(1) }), true, "under the details of what was added");
  assert.equal(next({ opened: key(1), hasChosen: true }), true, "which lie over the choice");
  assert.equal(next({ opened: key(2) }), false, "another one is to be added first");
});

test("ST-502: without a model, or with one that cannot be used, the way to the models is there", () => {
  const one = { modelId: "one", name: "One", provider: "stub", providerName: "Stub" };
  const shown = (models, why = null) => render(ModelChoice, { models, model: "stub/one", why, onChoose: noop, onOpenModels: noop });
  const there = (html) => buttons(html).includes("Choose a model provider");
  assert.match(text(shown({ options: [], first: null, error: null })), /^No available models Choose a model provider$/);
  assert.equal(there(shown({ options: [one], first: "stub/one", error: null })), false);
  for (const why of ["model", "credentials"]) assert.equal(there(shown({ options: [one], first: "stub/one", error: null }, why)), true, why);
  assert.equal(there(shown({ options: [one], first: null, error: null }, "room")), false);
  const failed = shown({ options: [], first: null, error: { code: "NETWORK", message: "" } });
  assert.deepEqual([there(failed), /Pi Web does not answer/.test(text(failed)), /No available models/.test(text(failed))], [false, true, false], "nobody knows whether there is one");
  assert.equal(shown(null).includes("<button"), false);
  assert.deepEqual([isAboutModel("credentials"), isAboutModel("place"), isAboutModel(null)], [true, false, false]);
});

test("ST-502: in a work tree the tasks lead to the folder that has them, not to another try", () => {
  const error = { code: "DIRTY_CONFLICT", message: "", details: { issues: [{ pointer: "", rule: "project.elsewhere" }] } };
  assert.deepEqual([isElsewhereError(error), isElsewhereError({ code: "NETWORK", message: "" })], [true, false]);
  assert.deepEqual(buttons(render(TasksElsewhere, { project: "p", error, onOpenProject: async () => {} })), ["Open it"]);
});

test("ST-502: what can be done about a missing solver is true for where it is looked for", () => {
  const said = (from) => text(render(SolverMissing, { from }));
  assert.match(said("checkout"), /Build it in Pi Web's source folder: cargo build/);
  for (const [from, place] of [["environment", "STUDIO_SOLVER_PATH"], ["settings", "pi-web-studio.json"]]) {
    assert.ok(said(from).includes(place));
    assert.doesNotMatch(said(from), /cargo|Build/, "one that is built would not be used");
  }
});

test("ST-502: no update and no reload is offered that would be refused", () => {
  const list = (props) => render(StudioProjectList, {
    cwd: "/g", project: project([binding(1, { newer: { version: "1.2.0", isInRange: true } }), binding(2, { newer: { version: "2.0.0", isInRange: false } })]), error: null, preview: preview(), previewError: null, names: new Map([[key(1), "One"], [key(2), "Two"]]), run: null, isLoading: false, isSolverMissing: false,
    onChanged: async () => {}, onLearn: noop, onOpen: noop, onUpdate: noop, onOpenSettings: noop, onOpenLibrary: noop, onFocus: noop, sessionId: "s", isChatRunning: false, onSessionReloaded: noop, ...props,
  });
  const updates = (html) => [...html.matchAll(/aria-label="Update to ([^"]*)"/g)].map(([, name]) => name);
  assert.deepEqual(updates(list()), ["1.2.0: One", "2.0.0: Two"]);
  // The second only writes another range, which needs no solver.
  assert.deepEqual(updates(list({ isSolverMissing: true })), ["2.0.0: Two"]);
  assert.deepEqual(updates(list({ project: project([binding(1, { newer: { version: "1.2.0", isInRange: true } })], { isInterrupted: true }) })), []);
  const applied = (isChatRunning) => list({ isChatRunning, run: { state: "done", request: {}, answer: { status: "applied", generationId: "g", replaced: null, areSkillsChanged: true } } });
  assert.deepEqual([applied(false), applied(true)].map((html) => [buttons(html).includes("Reload session"), text(html).includes("New chats have the changed Skills.")]), [[true, true], [false, true]]);
});

test("ST-502, U01: what the page takes for a covered chat is what the style covers", async () => {
  const [, width] = /PANEL_OVER_CHAT_QUERY = "\(max-width: (\d+)px\)"/.exec(await read("../../hooks/useIsMobile.ts"));
  const { SPLIT_PANEL_MIN_WIDTH } = await jiti.import("@/lib/panel-layout");
  assert.equal(Number(width), SPLIT_PANEL_MIN_WIDTH - 1);
  assert.match(await read("../../app/globals.css"), new RegExp(`@media \\(min-width: 641px\\) and \\(max-width: ${width}px\\) \\{\\s*\\.right-panel-resize-handle \\{\\s*display: none;`));
  assert.match(await read("../AppShell.tsx"), /isCovered: isPanelOverChat \|\| rightPanelFullWidth,/);
});

test("ST-502: what the person is to run first makes the commit whole, also when the project has resources", () => {
  assert.equal(firstCommand("repository.none", false), 'git init && git add project.yaml && git commit -m "Studio"');
  assert.equal(firstCommand("repository.none", true), 'git init && git add project.yaml project.lock.yaml && git commit -m "Studio"');
  for (const rule of ["repository.noCommit", "repository.projectNotCommitted", "repository.notLocked"]) assert.equal(firstCommand(rule, true), 'git add project.yaml project.lock.yaml && git commit -m "Studio"', rule);
  // There is no lock to commit before they were applied.
  assert.equal(firstCommand("repository.notLocked", false), null);
  assert.equal(firstCommand("repository.filter", true), null);
});
