// A draft directory as a complete, immutable manifest with its tree, or as the
// list of everything that keeps it from being one.

import { canonicalBytes } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS, decodeYaml } from "#protocol/decode.ts";
import { blobDigest, createTreeManifest, revisionDigest, revisionDigestInput, treeDigest } from "#protocol/digest.ts";
import { parseDocument } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { refusedNameRule } from "#protocol/file-names.ts";
import type { ResourceKind, ResourceManifest, TreeEntry, TreeManifest } from "#protocol/manifest.ts";
import type { RevisionDigest, TreeDigest } from "#protocol/schema/common.ts";
import { DEFAULT_DRAFT_LIMITS, DRAFT_MANIFEST, draftChanged, readDraftFiles, type DraftFiles, type DraftLimits, type Finding } from "#registry/draft-files.ts";
import { textScan } from "#registry/text-scan.ts";

/** What publishing would make immutable. */
export interface ValidatedDraft {
  /** With `treeDigest` filled in, and set-like lists in their canonical order. */
  manifest: ResourceManifest;
  revisionDigest: RevisionDigest;
  tree: TreeManifest;
  /** When the tree is not laid out as the directory is. */
  layout?: Layout;
}

export type DraftReport = {
  /** Files that are in the directory but not in the tree, with the reason. */
  exclusions: Finding[];
  /** Things to know that do not prevent publishing. */
  warnings: Finding[];
  problems: Finding[];
} & ({ ok: true; draft: ValidatedDraft } | { ok: false; error: StudioError });

const inManifest = (rule: string, pointer = ""): Finding => ({ path: DRAFT_MANIFEST, rule, pointer });

/** How a package is laid out of which the directory has only the files, or none (M6-ADR-0078). */
export interface Layout {
  /** The folder of the package that the directory's files go into. Empty for the package itself. */
  into: string;
  /** Files that Studio writes itself, by their path in the package. */
  made: ReadonlyMap<string, Uint8Array>;
}
export const pathIn = ({ into }: Layout, path: string) => [into, path].filter((part) => part !== "").join("/");
export const madeEntries = ({ made }: Layout): TreeEntry[] => [...made].map(([path, bytes]) => ({ type: "file", path, blobDigest: blobDigest(bytes), sizeBytes: bytes.length, executable: false }));

function laidOut({ entries, read, paths, problems, exclusions, ...found }: DraftFiles, layout: Layout): DraftFiles {
  const at = <T extends { path: string }>(list: readonly T[]): T[] => list.map((one) => ({ ...one, path: pathIn(layout, one.path) }));
  const above = layout.into.split("/").map((_, index, names) => names.slice(0, index + 1).join("/"));
  const all = (list: readonly TreeEntry[]) => [...at(list), ...madeEntries(layout)];
  return {
    ...found, entries: entries && all(entries), read: all(read), problems: at(problems), exclusions: at(exclusions),
    paths: paths && { files: new Set([...[...paths.files].map((path) => pathIn(layout, path)), ...layout.made.keys()]), directories: new Set([...[...paths.directories].map((path) => pathIn(layout, path)), ...above]) },
  };
}

/** Files that stand in a directory without a manifest of their own (M5-ADR-0070). */
export interface GivenDraft {
  /** In the place of resource.yaml, which is not used then. */
  manifest: Omit<ResourceManifest, "treeDigest">;
  /** Exactly these files and empty folders of the directory. With none, there need not be a directory. */
  paths: readonly string[];
  /** Without it the package is laid out as the directory is. */
  layout?: Layout;
  /** Of the package as a person has seen it. Anything else is PLAN_STALE. */
  treeDigest: TreeDigest;
}

/** The main entry the spec's table (section 7.1) names for a kind; the others have no fixed file name. */
export const MAIN_ENTRY: Partial<Record<ResourceKind, string>> = {
  skill: "SKILL.md",
  template: "template.yaml",
  bundle: "bundle.yaml",
  workflow: "workflow.yaml",
};

/** What resource.yaml says, checked against the paths that are really there. */
function contentProblems(manifest: ResourceManifest, { files, directories }: { files: ReadonlySet<string>; directories: ReadonlySet<string> }, refused: ReadonlySet<string>): Finding[] {
  const problems: Finding[] = [];
  // Refused for a reason of its own, which is already reported.
  const isFile = (path: string) => files.has(path) || refused.has(path);
  const entrypoints = Object.entries(manifest.entrypoints);
  for (const [name, path] of entrypoints) {
    // An asset's main entry may be its folder; every other kind starts from a file.
    if (!isFile(path) && !(manifest.kind === "asset" && directories.has(path))) problems.push(inManifest("entrypoint.notInTree", `/entrypoints/${name}`));
  }
  const main = MAIN_ENTRY[manifest.kind];
  if (main ? !entrypoints.some(([, path]) => path === main) : entrypoints.length === 0) problems.push(inManifest("entrypoint.mainMissing", "/entrypoints"));
  if (manifest.kind === "template" && !directories.has("files") && !refused.has("files")) problems.push({ path: "files", rule: "template.filesMissing" });
  if (manifest.license.file !== undefined && !isFile(manifest.license.file)) problems.push(inManifest("license.fileNotInTree", "/license/file"));
  return problems;
}

/** Why publishing would never have made this release, for one that was published elsewhere. Its digests and paths are checked already. */
export function packageProblems(manifest: ResourceManifest, { entries }: TreeManifest): Finding[] {
  const files = new Set<string>();
  const directories = new Set<string>();
  const problems: Finding[] = [];
  for (const { type, path } of entries) {
    (type === "file" ? files : directories).add(path);
    const names = path.split("/");
    for (let depth = 1; depth < names.length; depth += 1) directories.add(names.slice(0, depth).join("/"));
    const rule = path === DRAFT_MANIFEST ? "exclude.manifestSource" : names.map(refusedNameRule).find((found) => found !== null);
    if (rule) problems.push({ path, rule });
  }
  return [...problems, ...contentProblems(manifest, { files, directories }, new Set())];
}

function licenseWarnings({ license }: ResourceManifest): Finding[] {
  if (license.status === "unknown") return [inManifest("license.unknown", "/license/status")];
  return license.expression === undefined && license.file === undefined ? [inManifest("license.declaredWithoutTerms", "/license")] : [];
}

const NO_FILES: DraftFiles = { entries: [], read: [], paths: { files: new Set(), directories: new Set() }, manifest: null, problems: [], remarks: [], exclusions: [] };

const NO_DIGEST = `sha256:${"0".repeat(64)}`;

/** resource.yaml is a ResourceManifest whose treeDigest may be absent, and nothing else about it is looser. */
export function parseDraftManifest(source: string | Uint8Array, maxBytes: number): { manifest: ResourceManifest; statesDigest: boolean } {
  const value = decodeYaml(source, { ...DEFAULT_DECODE_LIMITS, maxBytes });
  const statesDigest = typeof value !== "object" || value === null || Object.hasOwn(value, "treeDigest");
  const complete = statesDigest || Array.isArray(value) ? value : { ...value, treeDigest: NO_DIGEST };
  return { manifest: parseDocument("ResourceManifest", complete), statesDigest };
}

/**
 * Reads a draft and reports all its problems together. Never writes to it.
 * Throws only when no answer about the draft is possible: it is not there, or it
 * changed while it was read.
 */
export async function validateDraft(directory: string, limits: Partial<DraftLimits> = {}, given?: GivenDraft): Promise<DraftReport> {
  const allLimits = { ...DEFAULT_DRAFT_LIMITS, ...limits };
  const { layout } = given ?? {};
  // What stands deeper in the package than here is still not too deep there.
  const depth = layout?.into ? layout.into.split("/").length : 0;
  const found = given?.paths.length === 0 ? NO_FILES : await readDraftFiles(directory, { ...allLimits, maxDepth: allLimits.maxDepth - depth }, given && { pick: { paths: given.paths } });
  const { entries, paths, manifest: written, exclusions, ...rest } = layout ? laidOut(found, layout) : found;
  const problems = [...rest.problems];
  const source = given ? canonicalBytes(given.manifest) : written;
  const warnings: Finding[] = [];
  if (given) {
    // What it says is published, too.
    const scan = textScan();
    scan.add(source!);
    problems.push(...scan.marks().map(({ rule }) => inManifest(rule)));
    // Files that Studio writes hold what a person has said, too: nobody has looked into these yet.
    for (const [path, bytes] of layout?.made ?? []) {
      const own = textScan();
      own.add(bytes);
      problems.push(...own.marks().map((mark) => ({ path, ...mark })));
    }
  }

  let parsed: ReturnType<typeof parseDraftManifest> | null = null;
  let refused: StudioError | null = null;
  if (source) {
    try {
      parsed = parseDraftManifest(source, allLimits.maxManifestBytes);
      warnings.push(...licenseWarnings(parsed.manifest));
    } catch (error) {
      if (!(error instanceof StudioError)) throw error;
      if (error.code === "INVALID_SCHEMA") problems.push(...(error as StudioError<"INVALID_SCHEMA">).details.issues.map((issue) => ({ path: DRAFT_MANIFEST, ...issue })));
      else {
        // A newer schema or a critical extension: not the author's mistake, so the error itself is the answer.
        refused = error;
        problems.push(inManifest(error.code === "UNSUPPORTED_VERSION" ? "version.unsupported" : "extension.criticalUnsupported"));
      }
    }
  }

  if (parsed && paths) problems.push(...contentProblems(parsed.manifest, paths, new Set(problems.map((problem) => problem.path))));
  if (entries) {
    // Git does not keep these, so a clone of the draft would have another digest.
    warnings.push(...entries.filter((entry) => entry.type === "directory").map(({ path }) => ({ path, rule: "tree.emptyDirectory" })));
    const tree = createTreeManifest(entries);
    const digest = treeDigest(tree);
    if (given && given.treeDigest !== digest) throw draftChanged();
    if (parsed?.statesDigest && parsed.manifest.treeDigest !== digest) problems.push(inManifest("draft.treeDigestMismatch", "/treeDigest"));
    if (parsed && problems.length === 0) {
      const manifest = revisionDigestInput({ ...parsed.manifest, treeDigest: digest });
      return { ok: true, draft: { manifest, revisionDigest: revisionDigest(manifest), tree, ...(layout ? { layout } : {}) }, exclusions, warnings, problems };
    }
  }
  const error = refused ?? invalid(problems.map(({ rule, pointer = "", line, column }) => ({ pointer, rule, ...(line ? { line } : {}), ...(column ? { column } : {}) })), "ResourceDraft");
  return { ok: false, error, exclusions, warnings, problems };
}
