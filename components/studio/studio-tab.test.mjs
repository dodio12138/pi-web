// The switch and the tab, as the whole page shares them: another Studio, and a tab from before there was a folder (M5-ADR-0076).
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

// Hooks run here against a stand-in for React's, because there is no page.
const shim = fileURLToPath(new URL("../../hooks/__fixtures__/react-hook-shim.mjs", import.meta.url));
const { renderHook } = await import(pathToFileURL(shim).href);
const jiti = createJiti(import.meta.url, { tsconfigPaths: true, alias: { react: shim } });
const { acceptTasks, refreshTasks, useTasks } = await jiti.import("./studio-watch.ts");
const { changeStudioSettings, readStudioSettings, useStudioTab } = await jiti.import("./studio-tab.ts");
const { countedNow } = await jiti.import("./studio-projects.ts");
const noop = () => {};

test("ST-502: another Studio knows nothing of what waited in the one before", async (t) => {
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  let root = "/one";
  const counts = [];
  globalThis.fetch = async (path) => {
    if (path.endsWith("/projects")) counts.push(root);
    return Response.json(path.endsWith("/settings") ? { enabled: true, studioRoot: root } : [{ id: root, waiting: [], only: null, asking: 0, atWork: 0 }]);
  };
  const page = renderHook(() => useTasks("/g").view?.waits ?? null);
  const known = () => { page.flush(); return page.result; };
  await readStudioSettings();
  acceptTasks("/g", { waits: 2, rows: [], questions: [] });
  assert.equal(known(), 2);
  let answer;
  const late = refreshTasks("/g", () => new Promise((resolve) => { answer = resolve; }));
  await changeStudioSettings({ enabled: true });
  assert.deepEqual([counts, known()], [[], 2], "the same Studio");
  root = "/two";
  await changeStudioSettings({ studioRoot: root });
  await new Promise(setImmediate);
  answer({ waits: 3, rows: [], questions: [] });
  await late;
  assert.equal(known(), null);
  assert.deepEqual([counts, countedNow().projects.map(({ id }) => id)], [["/two"], ["/two"]]);
});

test("ST-502: a tab that was opened before there was a folder is there again after a reload", async (t) => {
  const kept = new Map();
  const real = [globalThis.window, globalThis.fetch];
  globalThis.window = { sessionStorage: { getItem: (name) => kept.get(name) ?? null, setItem: (name, value) => kept.set(name, value), removeItem: (name) => kept.delete(name) } };
  globalThis.fetch = async () => Response.json({ enabled: true, studioRoot: "/one" });
  t.after(() => { [globalThis.window, globalThis.fetch] = real; });
  let ready = false;
  const tab = renderHook(() => useStudioTab({ ready, active: true, panelOpen: true, onRestore: noop, onOff: noop }));
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  tab.flush();
  tab.result.setOpen(true);
  tab.flush();
  assert.equal(tab.result.isOpen, true);
  assert.equal(kept.size, 0, "until then it would take the place of what is to be restored");
  ready = true;
  tab.rerender();
  assert.deepEqual([...kept.values()].map((saved) => JSON.parse(saved)), [{ active: true, panelOpen: true }]);
});
