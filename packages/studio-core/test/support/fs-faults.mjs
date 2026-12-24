// Failures and pauses in node:fs/promises, without a seam in the code under
// test: Node hands a patched function on to every module that imported it.
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

/** Replaces functions; each replacement gets the real one first. Returns what restores them. */
export function patchFs(replacements) {
  const originals = Object.fromEntries(Object.keys(replacements).map((name) => [name, fs[name]]));
  for (const [name, replace] of Object.entries(replacements)) fs[name] = (...args) => replace(originals[name], ...args);
  syncBuiltinESMExports();
  return () => {
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  };
}

/** For one test only. */
export function faults(t, replacements) {
  const restore = patchFs(replacements);
  t.after(restore);
  return restore;
}

export const systemError = (code) => Object.assign(new Error(`${code}: injected at /home/someone/private`), { code, syscall: "injected" });
