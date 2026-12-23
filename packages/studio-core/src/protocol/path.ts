// Which relative paths a package or project may use. The rules are the union of
// what Linux, macOS and Windows would refuse or merge, so a path accepted on one
// machine means the same file on another. Nothing is normalised: a path is
// either usable as written or rejected. This module never touches a disk.

import { invalid, type Issue } from "#protocol/errors.ts";

export const MAX_PATH_BYTES = 1024;
export const MAX_COMPONENT_BYTES = 255;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** Marks that reorder the text around them, so a name can be shown as another. ZWJ and ZWNJ stay legal: emoji and Persian need them. */
const BIDI_CONTROL = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const WINDOWS_FORBIDDEN = /[<>:"|?*]/;
const RESERVED_STEM = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3])$/i;

/** The rule a path breaks, or null when it is safe. */
export function relativePathProblem(path: unknown): string | null {
  if (typeof path !== "string") return "path.notString";
  if (path === "") return "path.empty";
  if (!path.isWellFormed()) return "path.loneSurrogate";
  if (CONTROL.test(path)) return "path.controlCharacter";
  if (BIDI_CONTROL.test(path)) return "path.bidiControl";
  if (path.includes("\\")) return "path.backslash";
  if (path.startsWith("/")) return "path.absolute";
  if (/^[A-Za-z]:/.test(path)) return "path.drive";
  if (Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES) return "path.tooLong";
  if (path.normalize("NFC") !== path) return "path.notNfc";
  for (const component of path.split("/")) {
    if (component === "") return "path.emptyComponent";
    if (component === "." || component === "..") return "path.dotComponent";
    if (Buffer.byteLength(component, "utf8") > MAX_COMPONENT_BYTES) return "path.tooLong";
    if (WINDOWS_FORBIDDEN.test(component)) return "path.forbiddenCharacter";
    if (/[. ]$/.test(component)) return "path.trailingDotOrSpace";
    // Windows reads "CON.txt" and "CON .txt" as the console device too.
    if (RESERVED_STEM.test(component.split(".", 1)[0].trimEnd())) return "path.reservedName";
  }
  return null;
}

export function assertRelativePath(path: string): string {
  const rule = relativePathProblem(path);
  if (rule) throw invalid([{ pointer: "", rule }], "RelativePath");
  return path;
}

/**
 * A key under which two names a case-insensitive or normalising file system
 * would merge are equal. Upper-casing first applies the expanding mappings
 * (ß, ﬁ); lower-casing then joins what still differs (K and the Kelvin sign).
 * It may join a few names no file system does (ı and i): rejecting is safe.
 */
export function foldPath(path: string): string {
  return path.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

export interface PathEntry {
  path: string;
  type: "file" | "directory";
}

/** Rules a set of paths breaks together. Pointers index into `entries`. */
export function pathSetIssues(entries: readonly PathEntry[]): Issue[] {
  const issues: Issue[] = [];
  const seen = new Map<string, { spelling: string; type: PathEntry["type"]; listed: boolean; hasChildren: boolean; index: number }>();
  entries.forEach((entry, index) => {
    const pointer = `/${index}/path`;
    const problem = relativePathProblem(entry.path);
    if (problem) {
      issues.push({ pointer, rule: problem });
      return;
    }
    const components = entry.path.split("/");
    let spelling = "";
    for (let depth = 0; depth < components.length; depth++) {
      spelling = depth === 0 ? components[0] : `${spelling}/${components[depth]}`;
      const isEntry = depth === components.length - 1;
      const type = isEntry ? entry.type : "directory";
      const key = foldPath(spelling);
      const known = seen.get(key);
      if (!known) {
        seen.set(key, { spelling, type, listed: isEntry, hasChildren: !isEntry, index });
        continue;
      }
      if (known.spelling !== spelling) {
        issues.push({ pointer, rule: "path.collision" });
        return;
      }
      if (known.type !== type) {
        issues.push({ pointer, rule: "path.fileDirectoryConflict" });
        return;
      }
      if (isEntry && known.listed) {
        issues.push({ pointer, rule: "path.duplicate" });
        return;
      }
      if (isEntry) Object.assign(known, { listed: true, index });
      else known.hasChildren = true;
    }
  });
  // Otherwise one tree would have two digests: with and without the entry.
  for (const known of seen.values()) {
    if (known.type === "directory" && known.listed && known.hasChildren) {
      issues.push({ pointer: `/${known.index}/path`, rule: "path.directoryNotEmpty" });
    }
  }
  return issues;
}
