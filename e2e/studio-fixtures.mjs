// A Studio with something of everything, for looking at the Studio tab: made
// with the package itself, all of it synthetic (docs/agents/studio.md).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createId } from "../packages/studio-core/src/index.ts";
import { approveSource, initStudio, openDiskStore, publishDraft } from "../packages/studio-core/src/registry/index.ts";

const KINDS = {
  skill: { entrypoints: { skill: "SKILL.md" }, files: { "SKILL.md": "# Skill\n\nWhat an agent should do.\n", "scripts/run.sh": "echo done\n" } },
  asset: { entrypoints: { main: "hero.png" }, files: { "hero.png": "png", "hero.json": "{ \"frames\": 4 }\n" } },
  knowledge: { entrypoints: { index: "index.md" }, files: { "index.md": "# Notes\n" } },
  template: { entrypoints: { template: "template.yaml" }, files: { "template.yaml": "parameters: []\n", "files/project.godot": "[application]\n", "files/src/main.gd": "extends Node\n" } },
};

/** A way to publish into a library of a Studio, also after `createStudio()` has ended. */
export function publisher({ studioRoot, libraryId, sourceId }) {
  const store = openDiskStore(studioRoot);
  return async function publish(slug, { kind = "skill", resourceId = createId("resource"), version = "1.0.0", name = slug, description = "", tags = [], files = KINDS[kind].files, entrypoints = KINDS[kind].entrypoints, needs = [], license = { status: "declared", expression: "MIT" }, permissionsRequested = [] } = {}) {
    const draft = mkdtempSync(join(tmpdir(), "studio-draft-"));
    try {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(draft, path)), { recursive: true });
        writeFileSync(join(draft, path), text);
      }
      writeFileSync(join(draft, "resource.yaml"), JSON.stringify({
        schemaVersion: 1, identity: { libraryId, resourceId, slug }, kind, version, metadata: { name, description, tags }, entrypoints, license, permissionsRequested,
        dependencies: needs.map(({ resourceId: needed, range = "^1.0.0", feature }) => ({ target: { libraryId, resourceId: needed }, range, ...(feature ? { type: "optional", feature } : { type: "required" }) })),
      }));
      await publishDraft({ studioRoot, store, sourceId, draft });
      return { libraryId, resourceId, version, key: `${libraryId}/${resourceId}`, slug, name };
    } finally {
      rmSync(draft, { recursive: true, force: true });
    }
  };
}

/** Returns what each resource is called, and what `publisher()` needs. */
export async function createStudio(studioRoot) {
  await initStudio({ path: studioRoot, name: "Synthetic" });
  const at = { studioRoot, libraryId: createId("library"), sourceId: createId("source") };
  await approveSource({ ...at, allow: ["publish", "lifecycle"] });
  const publish = publisher(at);

  const palette = await publish("palette", { kind: "knowledge", name: "Palette notes", description: "Which colours go together, and why." });
  const painter = await publish("painter", { name: "Sprite painter", description: "Draws and cleans up pixel sprites, one layer at a time.", files: { "SKILL.md": "---\nname: sprite-painter\ndescription: Draws pixel sprites.\n---\n\n# Sprite painter\n" }, needs: [palette], permissionsRequested: ["project.read", "process.execute"] });
  const hero = await publish("hero-pack", { kind: "asset", name: "Hero pack", description: "A hero with four frames.", files: { "hero.png": "one", "hero.json": "{ \"frames\": 4 }\n", "sounds/step.wav": "wav", "sounds/jump.wav": "wav" } });
  const tiles = await publish("forest-tiles", {
    kind: "asset", name: "森林地块与昼夜变化的完整素材包，含四季、雨雪和三种分辨率", description: "三百个小文件，用来看很长的列表：树、石头、水面、草地和它们在白天黑夜的样子。",
    entrypoints: { main: "index.json" },
    files: Object.fromEntries([["index.json", "{}\n"], ...Array.from({ length: 299 }, (_, index) => [`${["trees", "rocks", "water/deep", "grass"][index % 4]}/tile-${String(index).padStart(3, "0")}.png`, `tile ${index}`])]),
  });
  const starter = await publish("godot-starter", { kind: "template", name: "Godot starter", description: "An empty Godot project with one scene." });
  const unknown = await publish("found-font", { kind: "asset", name: "Found font", description: "From an old project. Nobody remembers where it came from.", files: { "font.ttf": "ttf" }, entrypoints: { main: "font.ttf" }, license: { status: "unknown" } });
  const long = await publish("a-name-that-does-not-stop", { name: "AVeryLongNameWithoutAnySpaceInItThatHasToBeCutSomewhereOrItPushesEverythingElseOffTheScreen", description: "One line. ".repeat(60).trim() });
  const topics = ["关卡节奏", "存档", "输入缓冲", "Dialogue", "Camera", "Particles", "调色", "Pathfinding", "Inventory", "本地化", "Shaders", "Tilemaps", "Audio mix", "成就", "Boss patterns", "Tutorial", "Physics", "Menus", "Balancing", "回放", "Weather", "Quests", "Lighting"];
  for (const [index, topic] of topics.entries()) await publish(`topic-${index}`, { kind: index % 3 === 0 ? "knowledge" : "skill", name: topic, description: `Notes and steps about ${topic}.` });
  return { at, palette, painter, hero, tiles, starter, unknown, long };
}

/** A Studio for choosing several at once: two that need a third, two that never go together, and one that can bring more. Returns their names. */
export async function createChoice(studioRoot, language) {
  await initStudio({ path: studioRoot, name: "Choice" });
  const at = { studioRoot, libraryId: createId("library"), sourceId: createId("source") };
  await approveSource({ ...at, allow: ["publish", "lifecycle"] });
  const publish = publisher(at);
  const names = {
    en: { colours: "Colours", painter: "Ship painter", waves: "Wave maker", harbour: "Harbour", lamps: "Lamps", frames: "Old frames", waver: "Flag waver", folder: "Flag folder" },
    zh: { colours: "调色笔记", painter: "画船", waves: "海浪", harbour: "港口素材", lamps: "船灯", frames: "逐帧动画", waver: "旗子飘动", folder: "旗子收起" },
  }[language];
  const make = (slug, more) => publish(slug, { name: names[slug], description: `${names[slug]}: synthetic.`, ...more });
  const colours = await make("colours", { kind: "knowledge", permissionsRequested: ["project.read"] });
  const lamps = await make("lamps", { license: { status: "unknown" } });
  await make("painter", { needs: [colours] });
  await make("waves", { needs: [colours, { ...lamps, feature: "lamps" }] });
  await make("harbour", { kind: "asset" });
  const frames = await make("frames");
  await make("frames", { resourceId: frames.resourceId, version: "2.0.0" });
  await make("waver", { needs: [frames] });
  await make("folder", { needs: [{ ...frames, range: "^2.0.0" }] });
  return { names, frames };
}

const timestamp = "2026-08-23T00:00:00.000Z";
const entry = (id, parentId, role, content, more = {}) => ({ type: "message", id, parentId, timestamp, message: { role, content, ...more } });

/** A session in a folder: what makes Pi Web allow it, and open it. Returns its file. */
export function writeSession(agentDir, id, cwd, entries = [entry("u", null, "user", `Chat in ${id}`), entry("a", "u", "assistant", "Ready.")]) {
  const directory = join(agentDir, "sessions", "studio");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `2026-08-23T00-00-00-000Z_${id}.jsonl`);
  writeFileSync(path, `${[{ type: "session", version: 3, id, timestamp, cwd }, ...entries].map((line) => JSON.stringify(line)).join("\n")}\n`);
  return path;
}

/** A chat about a game with something of everything: a decision, tools, an answer in parts, and as many turns as asked for. */
export function longChat(turns = 12) {
  const entries = [];
  const add = (role, content, more) => entries.push(entry(`e${entries.length}`, entries.at(-1)?.id ?? null, role, content, more));
  add("user", "Make a small game about a lighthouse. 先想清楚玩法，再写代码。");
  add("assistant", [{ type: "text", text: "# Three directions\n\n1. The keeper has to save oil\n2. Ships that must not meet\n3. A storm that comes in waves\n\n## What I would do\n\nTake the second one: it needs one screen and one input.\n\n```js\nconst ships = [];\n```" }]);
  add("user", "第二个方向。Ships that must not meet, one screen.");
  for (let turn = 0; turn < turns; turn += 1) {
    add("assistant", [{ type: "text", text: `Step ${turn + 1}: I look at the ships first.` }, { type: "toolCall", id: `call${turn}`, name: turn % 3 === 2 ? "bash" : "read", arguments: { path: `src/ship-${turn}.js` } }]);
    add("toolResult", [{ type: "text", text: `export const speed = ${turn};\n`.repeat(40) }], { toolCallId: `call${turn}`, toolName: turn % 3 === 2 ? "bash" : "read", isError: false });
    add("assistant", [{ type: "text", text: `Ship ${turn + 1} keeps its distance now.\n\n- It turns before it is too late\n- The light slows it down` }]);
    add("user", ["The light should turn slower.", "雾里的船看不清，怎么办？", "Add a second harbour."][turn % 3]);
  }
  add("assistant", [{ type: "text", text: "Done. The ships keep their distance, and the light turns slower." }]);
  return entries;
}

/** Where a task comes from: two passages, with enough around them that a chat has to scroll to show them. */
export function passageChat([first, second]) {
  const entries = [];
  const add = (role, content) => entries.push(entry(`p${entries.length}`, entries.at(-1)?.id ?? null, role, content));
  add("user", "What is missing at the harbour?");
  add("assistant", [{ type: "text", text: `${first}\n\n${second}` }]);
  for (let turn = 0; turn < 8; turn += 1) {
    add("user", `And then, ${turn + 1}?`);
    add("assistant", [{ type: "text", text: "The ships wait outside.\n\n".repeat(6).trim() }]);
  }
  return entries;
}

/** Selects a paragraph of a chat as a person does. By touch there is no drag to repeat, so the selection is made and the finger lifted. */
export async function selectPassage(page, text, { isTouch = false } = {}) {
  const passage = page.locator(".chat-transcript p").filter({ hasText: text }).first();
  await passage.scrollIntoViewIfNeeded();
  if (!isTouch) return passage.click({ clickCount: 3 });
  await passage.evaluate((element) => {
    getSelection().selectAllChildren(element);
    element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
  });
}

/** One model that is never called, so that a new chat shows its composer. */
export function writeModels(agentDir) {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { e2e: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "e2e", models: [{ id: "none", name: "None" }] } } }));
}

/** Nothing in here reaches out of the screen, and everything to press is for a finger. */
export async function fitsPhone(root) {
  const wide = await root.evaluate((element) => [...element.querySelectorAll("*")].filter((one) => one.getClientRects().length > 0 && one.getBoundingClientRect().right > window.innerWidth + 1).map((one) => String(one.className)));
  assert.deepEqual(wide, [], "nothing reaches out of the screen");
  const low = await root.locator("button:visible, a:visible").evaluateAll((all) => all.filter((one) => one.getBoundingClientRect().height < 41).map((one) => one.textContent || one.ariaLabel));
  assert.deepEqual(low, [], "everything to press is for a finger");
}

/** Opens Studio by touch. The toolbar's menu closes when the session has arrived, which may be just after it was opened; then it is opened again. */
export async function openStudioOnPhone(page) {
  const [more, studio] = [page.locator("[data-mobile-toolbar-more]"), page.locator("[data-studio-button]").filter({ visible: true })];
  for (let tries = 0; ; tries += 1) {
    await more.tap();
    const isOpen = await studio.tap({ timeout: 3000 }).then(() => true, (error) => { if (tries === 20) throw error; return false; });
    if (isOpen) return;
    if (await more.getAttribute("aria-expanded") === "true") await more.tap();
  }
}

/** A server for one agent directory, which finds nothing of whoever runs the test. Returns its address, and how to end it. */
export async function startServer({ root, mode, agentDir, home }) {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const server = spawn(process.execPath, [join(root, "node_modules/next/dist/bin/next"), mode, "-H", "127.0.0.1", "-p", String(port)], {
    cwd: root, env: { ...process.env, HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_WEB_PASSWORD: "", NEXT_TELEMETRY_DISABLED: "1" }, stdio: ["ignore", "inherit", "inherit"],
  });
  const stop = async () => {
    if (server.exitCode !== null) return;
    server.kill("SIGTERM");
    const forceKill = setTimeout(() => server.kill("SIGKILL"), 10_000);
    await once(server, "exit");
    clearTimeout(forceKill);
  };
  try {
    for (const deadline = Date.now() + 90_000; !(await fetch(`${base}/api/studio/settings`).then(({ ok }) => ok, () => false));) {
      assert.ok(Date.now() < deadline && server.exitCode === null, "the server starts");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  } catch (error) {
    await stop();
    throw error;
  }
  return { base, stop };
}

/** What a person types into a shell of their own, with a name of their own and nothing of this machine's settings. */
export const shell = (command, cwd) => execFileSync("sh", ["-c", command], {
  cwd, encoding: "utf8",
  env: {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "init.defaultBranch", GIT_CONFIG_VALUE_0: "main", GIT_CONFIG_KEY_1: "commit.gpgsign", GIT_CONFIG_VALUE_1: "false",
    GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@localhost", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@localhost",
  },
});

/** The tab, by what is on the screen. `next`: the one solid button that stands there, which is the next step. */
export function studioOf(page) {
  const panel = page.locator(".studio-panel");
  const button = (name) => panel.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
  return {
    panel, button,
    said: (text) => panel.getByText(text).filter({ visible: true }).first().waitFor(),
    view: (name) => panel.locator(".studio-segments button").nth(["project", "library", "context", "tasks"].indexOf(name)),
    tick: (name) => panel.locator("label.studio-tick", { has: page.getByRole("checkbox", { name, exact: true }) }).filter({ visible: true }),
    isNamed: (name) => page.waitForFunction((text) => document.querySelector('.studio-panel [data-studio-focus="projects"] .studio-name')?.textContent === text, name),
    async next(name) {
      await page.waitForFunction((wanted) => {
        const solid = [...document.querySelectorAll(".studio-panel .config-button-primary")].filter((one) => one.getClientRects().length > 0 && one.getAttribute("aria-disabled") !== "true");
        return solid.length === 1 && solid[0].textContent.trim() === wanted;
      }, name);
      return button(name);
    },
  };
}

/** Picks a folder by its path, as somebody does who knows where it is. */
export async function pickFolder(page, path) {
  const picker = page.locator(".directory-picker-panel").first();
  await picker.locator("input.directory-picker-path").first().fill(path);
  await picker.getByRole("button", { name: /^(Select this folder|选择此文件夹)$/ }).click();
}
