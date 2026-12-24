// Draft directories on a real disk, all synthetic.
import { chmodSync, mkdirSync, readFileSync, readdirSync, lstatSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createId } from "../../src/index.ts";
import { approveSource } from "../../src/registry/index.ts";
import { temporaryDirectory } from "./databases.mjs";

export const LIBRARY = "lib_1aea95be-4263-427f-8a21-d76cbf0057f2";
export const RESOURCE = "res_4324472b-939e-4e7f-8170-ed97509bd1a1";
export const SOURCE = { sourceId: "src_a3d26012-4474-42bf-88a2-c81374d08524", libraryId: LIBRARY };
/** A new Studio in which SOURCE, and any others given, may do everything to their library. */
export async function approvedStudio(t, ...others) {
  const studioRoot = temporaryDirectory(t);
  for (const source of [SOURCE, ...others]) await approveSource({ studioRoot, ...source, allow: ["publish", "lifecycle"] });
  return studioRoot;
}
export const KEY = { libraryId: LIBRARY, resourceId: RESOURCE };

/** A valid package of every kind: its files and its entrypoints. */
export const KINDS = {
  asset: { files: { "sprites/hero.png": "png", "sprites/tree.png": "png2" }, entrypoints: { folder: "sprites" } },
  knowledge: { files: { "index.md": "# 索引\n" }, entrypoints: { index: "index.md" } },
  skill: { files: { "SKILL.md": "# Skill\n", "scripts/run.sh": "echo\n" }, entrypoints: { skill: "SKILL.md" } },
  template: { files: { "template.yaml": "parameters: []\n", "files/project.godot": "x" }, entrypoints: { template: "template.yaml" } },
  bundle: { files: { "bundle.yaml": "resources: []\n" }, entrypoints: { bundle: "bundle.yaml" } },
  workflow: { files: { "workflow.yaml": "steps: []\n" }, entrypoints: { workflow: "workflow.yaml" } },
};

export function manifestOf(kind = "skill", changes = {}) {
  return {
    schemaVersion: 1, identity: { ...KEY, slug: "sample" }, kind, version: "1.0.0", metadata: { name: "Sample", description: "", tags: [] },
    entrypoints: KINDS[kind].entrypoints, dependencies: [], permissionsRequested: [], license: { status: "declared", expression: "MIT" }, ...changes,
  };
}

/** Writes files given as path → text, `[text, mode]`, or null for a directory. */
export function writeFiles(directory, files) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(directory, path);
    mkdirSync(content === null ? target : dirname(target), { recursive: true });
    if (content === null) continue;
    const [text, mode] = Array.isArray(content) ? content : [content, 0o644];
    writeFileSync(target, text);
    chmodSync(target, mode);
  }
}

/** A new draft directory. JSON is YAML too, so the manifest needs no YAML writer. */
export function draftDirectory(t, { kind = "skill", files = KINDS[kind].files, manifest = {}, source = JSON.stringify(manifestOf(kind, manifest), null, 2) } = {}) {
  const directory = join(temporaryDirectory(t), "draft");
  mkdirSync(directory);
  writeFiles(directory, { ...files, ...(source === null ? {} : { "resource.yaml": source }) });
  return directory;
}

export const newKey = () => ({ libraryId: LIBRARY, resourceId: createId("resource") });

/** Every name below a directory with what a write to it would change. */
export function stateOf(directory) {
  return Object.fromEntries(readdirSync(directory, { recursive: true }).sort().map((name) => {
    const stat = lstatSync(join(directory, name), { bigint: true });
    return [name, `${stat.ino} ${stat.mode} ${stat.mtimeNs} ${stat.ctimeNs} ${stat.isFile() ? readFileSync(join(directory, name), "latin1") : ""}`];
  }));
}
