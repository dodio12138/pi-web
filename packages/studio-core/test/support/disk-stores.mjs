// The disk store as its tests see it: references, the files behind them, and ways to damage those.
import assert from "node:assert/strict";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { blobDigest } from "../../src/index.ts";

export const STORE_WORKER = fileURLToPath(new URL("./store-worker.mjs", import.meta.url));
const SPACES = { blob: "blobs", tree: "trees", manifest: "manifests" };

export const refOf = (content, kind = "blob") => ({ kind, digest: blobDigest(Buffer.from(content)), sizeBytes: Buffer.from(content).length });
export async function* once(content) {
  yield Buffer.from(content);
}
export async function readAll(store, ref) {
  const chunks = [];
  for await (const chunk of store.read(ref)) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

export const storePath = (studioRoot, path = "") => join(studioRoot, ".studio/store", path);
export function objectPath(studioRoot, { kind, digest }) {
  const hex = digest.slice(7);
  return storePath(studioRoot, `${SPACES[kind]}/sha256/${hex.slice(0, 2)}/${hex}`);
}
/** The names in incoming/ or quarantine/. */
export const heldIn = (studioRoot, name) => (existsSync(storePath(studioRoot, name)) ? readdirSync(storePath(studioRoot, name)) : []);

/** The object is one ordinary read-only file with these bytes and no other name. */
export function assertIntact(studioRoot, ref, content, message) {
  const path = objectPath(studioRoot, ref);
  const stat = lstatSync(path);
  assert.ok(stat.isFile(), message);
  assert.deepEqual([(stat.mode & 0o7777).toString(8), stat.nlink, readFileSync(path, "utf8")], ["444", 1, content], message);
}

/** Changes an object's file although it is read-only, as a failing disk or another program would. */
function rewrite(path, change) {
  chmodSync(path, 0o644);
  change(path);
  chmodSync(path, 0o444);
}
/**
 * Ways to damage an object. `outside` is a directory for files elsewhere.
 * `kept` checks what is in quarantine afterwards; without it nothing has to be there.
 */
export const DAMAGES = {
  "wrong bytes": { damage: (path) => rewrite(path, () => writeFileSync(path, readFileSync(path, "utf8").replace(/^./, "~"))), kept: (path) => assert.match(readFileSync(path, "utf8"), /^~/) },
  "too long": { damage: (path) => rewrite(path, () => writeFileSync(path, "more", { flag: "a" })), kept: (path) => assert.match(readFileSync(path, "utf8"), /more$/) },
  "cut short": { damage: (path) => rewrite(path, () => truncateSync(path, 3)), kept: (path) => assert.equal(lstatSync(path).size, 3) },
  "empty": { damage: (path) => rewrite(path, () => truncateSync(path, 0)), kept: (path) => assert.equal(lstatSync(path).size, 0) },
  "a directory": {
    damage: (path) => { rmSync(path, { force: true }); mkdirSync(path); writeFileSync(join(path, "evidence"), "x"); },
    kept: (path) => assert.deepEqual(readdirSync(path), ["evidence"]),
  },
  "a link to the right bytes": {
    damage: (path, outside) => { renameSync(path, join(outside, "elsewhere")); symlinkSync(join(outside, "elsewhere"), path); },
    kept: (path) => assert.ok(lstatSync(path).isSymbolicLink()),
  },
  "a link to nothing": { damage: (path) => { rmSync(path); symlinkSync("none", path); }, kept: (path) => assert.ok(lstatSync(path).isSymbolicLink()) },
  "a second name elsewhere": { damage: (path, outside) => linkSync(path, join(outside, "second")), kept: (path) => assert.ok(lstatSync(path).isFile()), isReadable: true },
  "a writable mode": { damage: (path) => chmodSync(path, 0o644), isReadable: true },
  "an executable mode": { damage: (path) => chmodSync(path, 0o555), isReadable: true },
  "gone": { damage: (path) => rmSync(path), isMissing: true },
  "gone with its directory": { damage: (path) => rmSync(dirname(path), { recursive: true }), isMissing: true },
};
if (process.getuid?.() !== 0) DAMAGES["no permission to read"] = { damage: (path) => chmodSync(path, 0), kept: (path) => assert.equal(lstatSync(path).mode & 0o777, 0) };
