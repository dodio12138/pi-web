// Projects whose files are changed, and what can go wrong on the way.
import { lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { blobDigest } from "../../src/index.ts";
import { applyChanges, recoverChanges, withProjectLock } from "../../src/project/index.ts";
import { onDiskSteps } from "./disk-steps.mjs";
import { systemError } from "./fs-faults.mjs";

export const digest = (text) => blobDigest(Buffer.from(text));

/** `[path, old text or null, new text or null, isExecutable]` as a change. */
export function changeOf([path, old, next, executable = false]) {
  const bytes = next === null ? null : Buffer.from(next);
  return { path, expected: old === null ? null : digest(old), next: bytes && { digest: blobDigest(bytes), sizeBytes: bytes.length, executable, async *read() { yield bytes; } } };
}
export const change = (root, { list, ...options }) => withProjectLock(root, (writer) => applyChanges(writer, list.map(changeOf), options));
export const recover = async (root) => (await withProjectLock(root, recoverChanges)).status;

/** Every name in a project but Studio's own, with its mode and content; with `isExact`, also which file it is. */
export function filesOf(root, isExact = false) {
  const own = (name) => name === ".studio" || (name.startsWith(".studio/") && !/^\.studio\/(projection|active-generation)\.json$/.test(name));
  return Object.fromEntries(readdirSync(root, { recursive: true }).filter((name) => !own(name)).sort().map((name) => {
    const path = join(root, name);
    const stat = lstatSync(path, { bigint: true });
    const content = stat.isFile() ? readFileSync(path, "latin1") : stat.isSymbolicLink() ? `-> ${readlinkSync(path)}` : "/";
    return [name, `${(Number(stat.mode) & 0o7777).toString(8)} ${content}${isExact && stat.isFile() ? ` ${stat.ino} ${stat.mtimeNs} ${stat.nlink}` : ""}`];
  }));
}
export const without = (files, path) => Object.fromEntries(Object.entries(files).filter(([name]) => name !== path));
/** What changes left in .studio/staging: the files of each operation. */
export const stagedIn = (root) => readdirSync(join(root, ".studio"), { recursive: true }).filter((name) => /^staging\/./.test(name)).map((name) => name.replace(/op_[-0-9a-f]{36}/, "<operation>").replace(/\.tmp-.*/, ".tmp")).sort();

/** Runs `work` and returns the names of its disk steps. `before(name, index)` may throw at one. */
export async function stepsOf(root, work, before = () => {}) {
  const steps = [];
  const restore = onDiskSteps(root, (name) => { steps.push(name); return before(name, steps.length - 1); });
  try {
    await work();
  } finally {
    restore();
  }
  return steps;
}

/**
 * Runs `work` until the step before which it "dies": from there on every step
 * fails, so nothing the code does to clean up reaches the disk. That leaves the
 * same files as a killed process, without the time to start one. Says whether it got there.
 */
export async function dieAt(root, at, work) {
  let isDead = false;
  await stepsOf(root, work, (_, index) => {
    isDead ||= index === at;
    if (isDead) throw systemError("EIO");
  }).catch((error) => { if (!isDead) throw error; });
  return isDead;
}
