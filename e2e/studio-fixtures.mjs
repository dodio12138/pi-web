// A Studio with something of everything, for looking at the Studio tab: made
// with the package itself, all of it synthetic (docs/agents/studio.md).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
        dependencies: needs.map((target) => ({ target: { libraryId, resourceId: target.resourceId }, range: "^1.0.0", type: "required" })),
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

/** A session in a folder: what makes Pi Web allow it, and open it. */
export function writeSession(agentDir, id, cwd) {
  const directory = join(agentDir, "sessions", "studio");
  mkdirSync(directory, { recursive: true });
  const timestamp = "2026-08-23T00:00:00.000Z";
  const entry = (name, parentId, role, content) => ({ type: "message", id: name, parentId, timestamp, message: { role, content } });
  writeFileSync(join(directory, `2026-08-23T00-00-00-000Z_${id}.jsonl`), `${[
    { type: "session", version: 3, id, timestamp, cwd }, entry("u", null, "user", `Chat in ${id}`), entry("a", "u", "assistant", "Ready."),
  ].map((line) => JSON.stringify(line)).join("\n")}\n`);
}

/** One model that is never called, so that a new chat shows its composer. */
export function writeModels(agentDir) {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { e2e: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "e2e", models: [{ id: "none", name: "None" }] } } }));
}
