// Projects with a lock, made without the solver, their exports, and ways to forge one.
import { mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { dump } from "js-yaml";
import { blobDigest, canonicalBytes, createId, lockDigestInput, lockInstanceId, parseYamlDocument } from "../../src/index.ts";
import { initStudio, openDiskStore } from "../../src/registry/index.ts";
import { RESOLVER_VERSION, manifestInputDigest } from "../../src/resolver/index.ts";
import { studio } from "./cli.mjs";
import { projectSetting } from "./projects.mjs";

const isSame = (a, b) => a.libraryId === b.libraryId && a.resourceId === b.resourceId;
export const nameOf = ({ libraryId, resourceId }) => `${libraryId}/${resourceId}`;

/** projectSetting() whose projects can be locked, and a second Studio, without anything in it. */
export async function exportSetting(t, names = ["a", "b"]) {
  const setting = await projectSetting(t, names);
  const { place, studioRoot, projects, open } = setting;
  const other = join(place, "other-studio");
  await initStudio({ path: other, name: "Other" });
  const run = (args, code) => studio([...args, "--studio", studioRoot], code);
  return {
    ...setting, other, otherStore: openDiskStore(other), run,
    there: (args, code) => studio([...args, "--studio", other], code),
    rootOf: (project) => join(place, project),
    /** Binds `[release, mount]` and locks these and `dependencies`, as an apply would. */
    async lock(project, bound, dependencies = []) {
      const file = join(place, project, "project.yaml");
      const manifest = parseYamlDocument("ProjectManifest", readFileSync(file));
      manifest.bindings = bound.map(([{ libraryId, resourceId }, mount = { mode: "agent-only" }]) => ({
        bindingId: createId("binding"), target: { libraryId, resourceId }, range: "^1.0.0", features: [], updateMode: "manual", mount,
      }));
      writeFileSync(file, dump(manifest, { noRefs: true }));
      const instances = [];
      for (const release of [...bound.map(([bind]) => bind), ...dependencies]) {
        const { record, manifest: { dependencies: specs } } = await open(project, release);
        const ref = { libraryId: record.libraryId, resourceId: record.resourceId, version: record.version, revisionDigest: record.revisionDigest };
        instances.push({ instanceId: lockInstanceId(ref, projects[project]), ...ref, specs });
      }
      const idOf = (target) => instances.find((instance) => isSame(instance, target)).instanceId;
      const lock = lockDigestInput({
        schemaVersion: 1, projectId: projects[project], inputDigest: manifestInputDigest(manifest), resolverVersion: RESOLVER_VERSION, resolutionEnvironment: {},
        instances: instances.map(({ specs, ...instance }) => ({ ...instance, dependencies: specs.map(({ target, range, type }) => ({ targetInstanceId: idOf(target), range, type })) })),
        roots: manifest.bindings.map(({ bindingId, target }) => ({ bindingId, instanceId: idOf(target) })),
      });
      writeFileSync(join(place, project, "project.lock.yaml"), dump(lock, { noRefs: true }));
    },
    export: (project, target, args = [], code = 0) => run(["project", "export", projects[project], "--to", target, ...args, "--json"], code),
  };
}

const SPACES = { blob: "blobs", tree: "trees", manifest: "manifests" };
export const objectIn = (directory, { kind, digest }) => join(directory, SPACES[kind], "sha256", digest.slice(7, 9), digest.slice(7));
export const documentIn = (directory) => JSON.parse(readFileSync(join(directory, "export.json"), "utf8"));

/** Changes export.json and gives it a digest that fits, as somebody would who wants to deceive. */
export function reseal(directory, change) {
  const body = documentIn(directory);
  delete body.exportDigest;
  change(body);
  writeFileSync(join(directory, "export.json"), JSON.stringify({ ...body, exportDigest: blobDigest(canonicalBytes(body)) }));
}

function exchange(directory, objects, kind, old, bytes) {
  const digest = blobDigest(bytes);
  const next = { kind, digest, sizeBytes: bytes.length };
  objects.splice(objects.findIndex((object) => object.kind === kind && object.digest === old), 1, next);
  const before = objectIn(directory, { kind, digest: old });
  rmSync(before);
  if (readdirSync(dirname(before)).length === 0) rmdirSync(dirname(before));
  mkdirSync(dirname(objectIn(directory, next)), { recursive: true });
  writeFileSync(objectIn(directory, next), bytes);
  return digest;
}
const readObject = (directory, kind, digest) => JSON.parse(readFileSync(objectIn(directory, { kind, digest }), "utf8"));

/** Changes the manifest of a release, or its tree, with every digest above it, so that only the rules can tell. `treeBytes` writes the tree. */
export function forge(directory, slug, { manifest: changeManifest = () => {}, tree: changeTree, treeBytes = canonicalBytes, entry: changeEntry = () => {} }) {
  reseal(directory, ({ releases, objects }) => {
    const release = releases.find((known) => known.slug === slug);
    const { record } = release;
    const manifest = readObject(directory, "manifest", record.revisionDigest);
    if (changeTree) {
      const tree = readObject(directory, "tree", manifest.treeDigest);
      changeTree(tree);
      manifest.treeDigest = exchange(directory, objects, "tree", manifest.treeDigest, Buffer.from(treeBytes(tree)));
    }
    changeManifest(manifest);
    record.revisionDigest = exchange(directory, objects, "manifest", record.revisionDigest, canonicalBytes(manifest));
    release.license = manifest.license;
    changeEntry(release);
  });
}

/** Everything below a directory as one text, names included. */
export const everythingIn = (directory) => readdirSync(directory, { recursive: true, withFileTypes: true }).map((entry) => `${entry.name}\n${entry.isFile() ? readFileSync(join(entry.parentPath, entry.name), "latin1") : ""}`).join("\n");
