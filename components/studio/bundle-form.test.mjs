// ST-606, U02: what the page makes of several resources that are kept as one, and how a bundle and a template look where they are used.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { binding, clash, key, picked, preview, project, target, trial } from "./__fixtures__/previews.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { bundleOf, bundleOrder, bundleStateOf, changePart, newBundle, nextBundle, togglePart } = await jiti.import("./bundle-form.ts");
const { draftName, isWorthKeeping, newKeepDraft } = await jiti.import("./keep-form.ts");
const { keepApi } = await jiti.import("./studio-client.ts");
const { errorText, bindingRows } = await jiti.import("./studio-view.ts");
const { StudioBundleForm } = await jiti.import("./StudioBundleForm.tsx");
const { StudioSelection } = await jiti.import("./StudioSelection.tsx");
const { StudioProjectList } = await jiti.import("./StudioProjectList.tsx");
const { GateState } = await jiti.import("./StudioGate.tsx");
const { AddResource } = await jiti.import("./StudioLibrary.tsx");

const noop = () => {};
const h = React.createElement;
const render = (type, props) => renderToStaticMarkup(h(I18nProvider, null, h(type, props)));
const text = (html) => html.replace(/<title>[^<]*<\/title>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/[\u2068\u2069]/g, "").replace(/\s+/g, " ").trim();
const found = (n, more) => ({ name: `Name ${n}`, kind: "skill", slug: `slug-${n}`, ...more });
const chosen = (...all) => new Map(all.map((n) => [key(n), { ...found(n), features: [], folder: null }]));
const names = Object.fromEntries([1, 2, 3, 4].map((n) => [key(n), `Name ${n}`]));
const part = (n, range = "^1.0.0") => ({ resource: target(n), range });
const answer = (parts, { last = null, next = null, ...more } = {}) => ({ ...trial({ names, chosen: parts.map(({ resource }) => ({ ...picked(1), resource })), ...more }), bundle: { parts, last, next } });
const LAST = { last: { words: { name: "Kit", description: "d", version: "1.2.0" }, parts: [part(1), part(2)] }, next: { minor: "1.3.0", patch: "1.2.1" } };
const stateOf = (given, said = {}) => bundleStateOf(given, { said });

test("ST-606: a bundle is a draft of its own, which only goes when nothing was done to it", () => {
  const draft = newKeepDraft(newBundle(new Map([[key(1), { ...found(1, { kind: "asset" }), features: ["art"], folder: "x" }], ...chosen(2)])));
  assert.deepEqual([draft.parts.map(([, { folder }]) => folder), bundleOf(draft), draftName(draft), isWorthKeeping(draft)], [[null, null], null, "Name 1, Name 2", false], "where one goes is not the bundle's to say");
  const more = togglePart(draft, key(3), found(3));
  assert.deepEqual([more.parts.map(([one]) => one), isWorthKeeping(more), isWorthKeeping(togglePart(more, key(3), found(3)))], [[key(1), key(2), key(3)], true, false]);
  assert.equal(isWorthKeeping(changePart(draft, key(2), { features: ["light"] })), true);
  const release = { manifest: { metadata: { name: "Kit" }, dependencies: [{ type: "required", target: target(1), range: "^1.0.0" }, { type: "optional", target: target(3), range: "*", feature: "x" }, { type: "required", target: target(2), range: "*" }] }, needs: [{ resource: target(1), name: "Name 1", kind: "skill", version: "1.0.0" }] };
  const next = newKeepDraft(nextBundle(key(9), release, new Map([[key(2), "Two"]])));
  assert.deepEqual([bundleOf(next), draftName(next), next.parts.map(([one, { name }]) => [one, name]), isWorthKeeping(next)], [key(9), "Kit", [[key(1), "Name 1"], [key(2), "Two"]], false]);
});

test("ST-606, R01: the number follows what came and went, the same is no new version, and exactly what is shown is sent", () => {
  assert.deepEqual(stateOf(answer([part(1)])).missing, ["name", "description"]);
  assert.deepEqual([stateOf(answer([part(1)])).words.version, stateOf(answer([part(1)])).added.size], ["1.0.0", 0], "a first one is not new against anything");
  const same = stateOf(answer([part(1), part(2)], LAST));
  assert.deepEqual([same.isSame, same.missing, same.words], [true, [], { name: "Kit", description: "d", version: "1.2.1" }]);
  const other = stateOf(answer([part(1, "^2.0.0"), part(3)], LAST));
  assert.deepEqual([[...other.added], [...other.moved], other.gone, other.words.version, other.isSame], [[key(3)], [[key(1), { from: "^1.0.0", to: "^2.0.0" }]], [key(2)], "1.3.0", false]);
  assert.equal(stateOf(answer([part(1, "^2.0.0"), part(2)], LAST)).words.version, "1.2.1");
  assert.equal(stateOf(answer([part(1), part(2)], LAST), { description: "e" }).isSame, false);
  assert.deepEqual([stateOf(answer([part(1)], LAST), { version: "1.2.0" }).missing, stateOf(answer([part(1)], LAST), { version: "x" }).missing], [["higher"], ["version"]]);
  assert.deepEqual(stateOf(answer([], LAST)).gone, [], "without an answer nobody knows what is gone");

  const draft = { ...newKeepDraft({ resource: key(9), parts: [...chosen(1)] }), said: { name: " Kit 2 " } };
  const given = answer([part(1), part(4)], LAST);
  assert.deepEqual(bundleOrder(draft, given, stateOf(given, draft.said)), { action: "bundle", bundle: key(9), resource: target(9).resourceId, selected: [{ resource: key(1) }], words: { name: "Kit 2", description: "d", version: "1.3.0" }, parts: [{ resource: key(1), range: "^1.0.0" }, { resource: key(4), range: "^1.0.0" }] });
});

test("ST-606: a bundle goes to its own route, without a word that this does not take", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let sent;
  globalThis.fetch = async (path, { body }) => { sent = [path, JSON.parse(body)]; return new Response("{}"); };
  await keepApi.publish("/a", { action: "bundle", bundle: null, resource: "res_1", selected: [], words: {}, parts: [] });
  assert.deepEqual(sent, ["/api/studio/bundle", { cwd: "/a", bundle: null, resource: "res_1", selected: [], words: {}, parts: [], apply: true }]);
});

const selection = (given, more) => ({ chosen: chosen(1, 2), folders: new Map(), trial: given, isPending: false, error: null, isAdding: false, addFailure: null, hasChanged: false, canAdd: given?.digest != null, toggle: noop, change: noop, clear: noop, retry: noop, add: noop, ...more });
const form = (given, draft = {}, more) => render(StudioBundleForm, { draft: { ...newKeepDraft({ resource: key(9), name: "Kit", parts: [...chosen(1, 2)] }), ...draft }, bundle: selection(given), isShown: true, error: null, onChange: noop, onBack: noop, onDiscard: noop, onPublish: noop, onOpen: noop, onFocus: noop, onOpenSettings: noop, ...more });

test("ST-606: the page of a bundle says what is in it and what has changed, and a part that nobody else could read cannot go in", () => {
  const html = form(answer([part(1, "^2.0.0"), part(2)], { ...LAST, last: { ...LAST.last, parts: [part(1), part(3)] } }));
  assert.match(text(html), /Name 1 \^1\.0\.0 → \^2\.0\.0/);
  assert.match(text(html), /\+ Added Name 2/);
  assert.match(text(html), /− Removed Name 3/);
  assert.match(html, /data-studio-focus="put-publish" aria-disabled="false"/);
  assert.match(form(answer([part(1), part(2)], LAST)), /The same as 1\.2\.0[^]*data-studio-focus="put-publish" aria-disabled="true"/);
  const refusal = (rule) => ({ code: "PLAN_INVALID", message: "Studio's words", details: { issues: [{ pointer: "/parts", rule }] } });
  const refused = form(answer([], { digest: null, chosen: [picked(1), picked(2)], refused: [{ resource: target(2), error: refusal("bundle.private") }, { resource: target(4), error: refusal("bundle.inItself") }] }));
  assert.match(text(refused), /Name 4 : The bundle is in this one already\..*Name 2 .*Private to one project/, "also for one that only comes along");
  assert.match(refused, /data-studio-focus="put-publish" aria-disabled="true"/);
  assert.match(text(form(answer([], { digest: null, failure: clash([1, 2]) }))), /This does not go together/);
  assert.equal(errorText(refusal("bundle.private"), (name) => name).detail, undefined);
});

test("ST-606: what the project has already is only good for a bundle, and a template says once what it is", () => {
  const page = (given, more) => render(StudioSelection, { selection: selection(given, more), isShown: true, onBack: noop, onClear: noop, onOpen: noop, onFocus: noop, onAdd: noop, onBundle: noop, onOpenSettings: noop });
  const all = page(trial({ digest: null, names, present: [target(1), target(2)] }));
  assert.match(text(all), /Name 1 In the project Name 2 In the project .*Keep as a bundle…$/);
  assert.match(all, /<button(?=[^>]*data-studio-focus="select-bundle")[^>]*config-button-primary/);
  assert.doesNotMatch(all, /select-add/);
  const template = new Map([[key(1), { ...found(1, { kind: "template" }), features: [], folder: null }]]);
  const one = page(trial({ names, chosen: [picked(1)] }), { chosen: template, folders: new Map([[key(1), ""]]) });
  assert.match(text(one), /Name 1 1\.0\.0 The project's own folder Copied in once\. The files are yours from then on\./);
  assert.doesNotMatch(one, /select-bundle/, "one alone is no bundle");
});

test("ST-606: in the project a bundle has its parts under it, and a template that was used offers no update", () => {
  const parts = [3, 4].map((n) => ({ resource: target(n), name: `Name ${n}`, kind: "skill", version: "1.0.0" }));
  const list = (...bindings) => render(StudioProjectList, {
    cwd: "/g", project: project(bindings), error: null, preview: preview(), previewError: null, names: new Map(Object.entries(names)), run: null, isLoading: false, isSolverMissing: false,
    onChanged: async () => {}, onLearn: noop, onOpen: noop, onUpdate: noop, onOpenSettings: noop, onOpenLibrary: noop, onFocus: noop, sessionId: "s", onSessionReloaded: noop,
  });
  const html = list(binding(1, { kind: "bundle", parts }), binding(2));
  assert.equal(text(html), "Name 1 1.0.0 Parts: 2 Name 3 1.0.0 Name 4 1.0.0 Name 2 1.0.0");
  assert.equal(html.match(/aria-haspopup="menu"/g).length, 2, "nothing can be done to a part by itself");
  assert.equal(html.match(/class="studio-part-row" data-studio-focus/g).length, 2, "but each opens");
  assert.doesNotMatch(text(list(binding(1, { kind: "bundle", parts: Array(7).fill(parts[0]) }))), /Name 3/, "many begin closed");
  const newer = { version: "2.0.0", isInRange: true };
  assert.equal(text(list(binding(1, { kind: "template", newer }))), "Name 1 1.0.0 Files are yours");
  assert.equal(text(list(binding(1, { kind: "template", lockedVersion: null }))), "Name 1 1.0.0 Not applied yet");
  assert.deepEqual(bindingRows([binding(1, { kind: "template", newer }), binding(2, { kind: "bundle", newer })], null, new Map()).map((row) => row.newer), [null, newer]);
});

test("ST-606: a new project can begin with a template, and nothing asks where there is none", () => {
  const gate = (templates) => render(GateState, { gate: "none", cwd: "/g/game", name: null, error: null, templates, onChanged: async () => {}, onOpenSettings: noop, onOpenFolder: noop });
  assert.doesNotMatch(gate(undefined), /<select/);
  const html = gate([{ key: key(1), name: "Start", description: "One scene." }]);
  assert.match(text(html), /No template Start Make it a project$/);
  assert.match(html, /<option value="" selected="">No template/);
  const add = render(AddResource, { cwd: "/g", resourceKey: key(1), name: "Start", kind: "template", slug: "start", isBound: false, isCompact: true, onChanged: async () => {}, onAnnounce: noop });
  assert.match(add, /aria-expanded="false"/, "it asks where, and nothing is an answer");
});
