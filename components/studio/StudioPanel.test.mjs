import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";
import { binding, change, conflict, decision, key, operation, preview, project, release } from "./__fixtures__/previews.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { StudioProjectList } = await jiti.import("./StudioProjectList.tsx");
const { StudioPreviewView } = await jiti.import("./StudioPreview.tsx");
const { AddResource } = await jiti.import("./StudioLibrary.tsx");
const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const h = React.createElement;
const noop = () => {};
const render = (element) => renderToStaticMarkup(h(I18nProvider, null, element));
const decode = (html) => html.replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const text = (html) => decode(html.replace(/<title>[^<]*<\/title>/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
/** The opening tags of all buttons, by their accessible name or text. */
const buttons = (html) => new Map([...html.matchAll(/<button\b([^>]*)>(.*?)<\/button>/gs)].map(([, tag, body]) => [decode(/aria-label="([^"]*)"/.exec(tag)?.[1] ?? "") || text(body), tag]));

const names = new Map([1, 2, 3, 4].map((n) => [key(n), `Name ${n}`]));
const list = (props) => render(h(StudioProjectList, {
  cwd: "/g", project: project([binding(1)]), error: null, preview: preview(), previewError: null, names, run: null, isLoading: false, isSolverMissing: false,
  onChanged: async () => {}, onLearn: noop, onOpen: noop, onUpdate: noop, onOpenSettings: noop, onOpenLibrary: noop, onFocus: noop, sessionId: "s", onSessionReloaded: noop, ...props,
}));
const shown = (props) => render(h(StudioPreviewView, { cwd: "/g", intent: { mode: "install" }, known: preview(), names, bindings: [binding(1)], run: null, isShown: true, onBack: noop, onApply: noop, onStale: noop, ...props }));

test("a row in order is a name and a version, and any other says why, but not its license, which matters when it is passed on", () => {
  assert.equal(text(list()), "Name 1 1.0.0");
  const html = list({ project: project([
    binding(1, { lockedVersion: null, isLicenseUnknown: true }), binding(2, { updateMode: "pinned" }), binding(3, { slug: null, name: null, kind: null, bestVersion: null }), binding(4, { newer: { version: "1.2.0", isInRange: true } }),
  ]) });
  assert.match(text(html), /Name 1 1\.0\.0 Not applied yet Name 2 1\.0\.0 Name 3 1\.0\.0 Cannot be read any more Name 4 1\.0\.0 1\.2\.0$/);
  const all = buttons(html);
  assert.ok(all.has("Update to 1.2.0: Name 4"));
  assert.ok(![...all.keys()].some((name) => /^Name 3/.test(name)), "there is nothing to open of what cannot be read");
  assert.match(html, /aria-label="Pinned to this version"/);
});

test("above the list stands what a person has to do something about, each with its one button", () => {
  assert.ok(buttons(list({ project: project([binding(1)], { isInterrupted: true }) })).has("Restore"));
  assert.ok(!buttons(list({ project: project([binding(1)], { isInterrupted: true }), run: { state: "running", request: {} } })).has("Restore"), "its own apply is no interruption");
  assert.ok(buttons(list({ isSolverMissing: true, previewError: { code: "SOURCE_UNAVAILABLE", message: "x" } })).has("Settings"));
  assert.match(text(list({ run: { state: "done", request: {}, answer: { status: "applied", replaced: ".studio/replaced/x" } } })), /Your old files are in \.studio\/replaced\/x/);
  assert.match(text(list({ error: { code: "NETWORK", message: "" } })), /Pi Web does not answer.*Try again Name 1/, "what was read before is still there");
  assert.ok(buttons(list({ project: project([], { hasLock: false }), preview: null })).has("Open the library"));
});

test("after an apply that changed a Skill one line says so, with the button for the open chat", () => {
  const done = (answer, more) => list({ run: { state: "done", request: {}, answer: { status: "applied", generationId: "gen_1", replaced: null, areSkillsChanged: true, ...answer } }, ...more });
  assert.match(text(done()), /^New chats have the changed Skills\. An open one keeps its own until it is reloaded\. Reload session Name 1/);
  assert.match(done(), /<div class="studio-notice is-plain" role="status">/, "quietly");
  assert.ok(!buttons(done({}, { sessionId: null })).has("Reload session"), "no chat is open");
  assert.equal(text(done({ areSkillsChanged: false })), "Name 1 1.0.0");
  const both = done({ replaced: ".studio/replaced/x" });
  assert.match(text(both), /New chats have .* Your old files are in \.studio\/replaced\/x/);
  assert.equal(both.match(/studio-notice /g).length, 1);
  assert.ok(!buttons(done({ areSkillsChanged: false, replaced: ".studio/replaced/x" })).has("Reload session"));
});

test("a conflict comes first, with three choices that say what they do, and Apply waits for all", () => {
  const plan = { conflicts: [conflict("art/a.png"), conflict("art/b.png", { isWanted: false }), conflict("dir", { rule: "file.directory" })], operations: [operation("art/new.png")] };
  const html = shown({ known: preview({ plan, changes: [change(1)], releases: [release(1)] }) });
  const words = text(html);
  assert.ok(words.indexOf("These files are yours") < words.indexOf("Resources") && words.indexOf("Resources") < words.indexOf("Files: 1"));
  const groups = [...html.matchAll(/<div role="group" aria-label="([^"]*)" class="studio-choices">(.*?)<\/div>/gs)].map(([, label, body]) => [label, [...buttons(body).keys()].map((name) => name.split(":")[0])]);
  assert.deepEqual(groups, [["All in art (2)", ["Keep mine", "Replace", "Save beside"]], ["art/a.png", ["Keep mine", "Replace", "Save beside"]], ["art/b.png", ["Keep mine", "Replace"]]]);
  assert.match(html, /title="The library&#x27;s file takes its place; yours moves to \.studio\/replaced"/);
  assert.match(html, /title="Your file moves to \.studio\/replaced and nothing takes its place"/, "of a file that is not wanted any more");
  assert.match(words, /dir Something else stands here/);
  assert.match(words, /Files left to decide: 3/);
  assert.match(buttons(html).get("Apply"), /aria-disabled="true"/);
});

test("what is only known from before is shown, and never applied", () => {
  const html = shown({ known: preview({ changes: [change(1)] }) });
  assert.match(text(html), /Name 1 1\.0\.0/);
  assert.match(buttons(html).get("Apply"), /aria-disabled="true"/);
  assert.match(text(shown()), /Everything is in place$/);
  assert.ok(!buttons(shown()).has("Apply"));
  assert.match(text(shown({ intent: { mode: "update", targets: [key(1)] }, bindings: [binding(1, { newer: { version: "2.0.0", isInRange: true } })] })), /Update Name 1 There is a newer version, but another resource does not go with it/);
});

test("while it runs, Apply says so, cannot be pressed, and the choices stand still", () => {
  const plan = { decisions: [decision("a", "keep")] };
  const html = shown({ known: preview({ plan }), run: { state: "running", request: {} } });
  assert.match(text(html), /Goes on if you leave Applying…$/);
  assert.match(buttons(html).get("Applying…"), /aria-disabled="true"/);
  assert.match(buttons(html).get("Keep mine: Your file stays and is yours from now on"), /aria-disabled="true"/);
  assert.match(text(shown({ known: preview({ plan }), run: { state: "failed", request: {}, error: { code: "SOURCE_UNAVAILABLE", message: "", details: { reason: "storageFull" } } } })), /The disk is full\. Nothing was changed\./);
});

test("many files start with their folders closed, a few with them open", () => {
  const files = (count) => shown({ known: preview({ plan: { operations: Array.from({ length: count }, (_, index) => operation(`art/${index}.png`)) } }) });
  assert.match(files(10), /aria-expanded="true"/);
  assert.match(text(files(10)), /art \+10 \+ Added 0\.png/);
  assert.match(files(11), /aria-expanded="false"/);
  assert.doesNotMatch(files(11), /0\.png/);
});

test("a resource that the project has gets a mark in the place of its button", () => {
  const add = (props) => buttons(render(h(AddResource, { cwd: "/g", resourceKey: key(1), name: "Hero", kind: "asset", slug: "hero", isBound: false, isCompact: true, onChanged: async () => {}, onAnnounce: noop, ...props })));
  assert.match(add().get("Add to project: Hero"), /aria-expanded="false"/, "an asset asks for its folder first");
  assert.doesNotMatch(add({ kind: "skill" }).get("Add to project: Hero"), /aria-expanded/);
  assert.match(add({ isBound: true }).get("In the project: Hero"), /aria-disabled="true"/);
});

test("a page with Studio off loads the switch and nothing else of it", async () => {
  const shell = await read("../AppShell.tsx");
  assert.match(shell, /const StudioPanel = dynamic\(\(\) => loadPagePart\(\(\) => import\("\.\/studio\/StudioPanel"\)\.then\(\(mod\) => mod\.StudioPanel\)\), \{ ssr: false \}\);/);
  assert.deepEqual([...shell.matchAll(/^import .*from "\.\/studio\/([^"]+)";/gm)].map(([, name]) => name), ["studio-tab"]);
  assert.match(shell, /\{studio\.isOn && \(\s*<button/);
  // Its panel belongs to the open chat's folder, a worktree's included, and not to the workspace.
  // Only the chat of a run is about the project from which its work tree was made (M5-ADR-0074).
  assert.match(shell, /<StudioPanel active=\{[^}]*\} cwd=\{studioCwd\}/);
  assert.match(shell, /const studioCwd = studioRun\?\.project \?\? projectTrustCwd;/);
  // The style comes with the panel. The settings block is in the page before the switch is on.
  for (const name of ["studio-tab.ts", "studio-ask.ts", "studio-client.ts", "studio-view.ts", "StudioSettings.tsx"]) assert.doesNotMatch(await read(`./${name}`), /studio\.css|from "\.\/Studio(Panel|Parts)/, name);
  assert.match(await read("./StudioPanel.tsx"), /import "\.\/studio\.css";/);
});

test("no code of studio-core reaches the browser: only its types", async () => {
  for (const name of ["studio-client.ts", "studio-view.ts", "StudioPreview.tsx"]) {
    for (const [line] of (await read(`./${name}`)).matchAll(/^import .*studio-core.*$/gm)) assert.match(line, /^import type /, `${name}: ${line}`);
  }
});

test("the tab uses the page's own colours", async () => {
  const css = await read("./studio.css");
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i);
  assert.deepEqual([...new Set([...css.matchAll(/font-size: (\d+)px/g)].map(([, size]) => Number(size)))].sort((a, b) => a - b), [11, 12, 13, 14, 16]);
});
