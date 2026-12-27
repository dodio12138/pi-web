// Files of a project as a release in the library, without a word written into
// the project (M5-ADR-0070). First a look: what is there, what it says about
// itself, what is in the way, and what is new against the release before. Then
// publishing exactly what the look has shown.

import semver from "semver";
import { canonicalBytes, compareCodeUnits } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS } from "#protocol/decode.ts";
import { createTreeManifest, treeDigest } from "#protocol/digest.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { refusedNameRule } from "#protocol/file-names.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import { createId, type ResourceKey, type StudioId } from "#protocol/ids.ts";
import type { ReleaseRecord, ResourceKind, ResourceManifest, TreeEntry } from "#protocol/manifest.ts";
import { assertRelativePath, foldPath } from "#protocol/path.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import { digestOf } from "#protocol/sha256.ts";
import { readDocument, readTree, storeTree, treeChecker, type ContentStore } from "#registry/content-store.ts";
import { DEFAULT_DRAFT_LIMITS, DRAFT_MANIFEST, readDraftFiles, type Finding } from "#registry/draft-files.ts";
import { type GivenDraft, type Layout, MAIN_ENTRY, madeEntries, parseDraftManifest, pathIn, validateDraft } from "#registry/draft.ts";
import { readableLibraries } from "#registry/grants.ts";
import { readResource, type ReleaseState } from "#registry/lifecycle.ts";
import { type FrontMatter, describeFiles, skillWords } from "#registry/new-draft.ts";
import { LOCK_FILE, PROJECT_FILE } from "#registry/projects.ts";
import { publishDraft } from "#registry/publish.ts";
import { isContentLost, readCatalog, readManifest } from "#registry/snapshot.ts";
import { ownSource, ownSources, readSources, type Source } from "#registry/sources.ts";
import type { OwnWords } from "#registry/text-scan.ts";

/** Every version stays, with all of its files. */
export const LARGE_FILE_BYTES = 20 * 1024 * 1024;
/** Where a release of a task's result says which one it was. */
export const ORIGIN = "dev.pi-web.studio/origin";

/** What files can be made into from here. The other two kinds have none of their own. */
const KEPT_KINDS: readonly ResourceKind[] = ["skill", "knowledge", "asset", "template"];
/**
 * What Studio writes into template.yaml and bundle.yaml. It is there because a
 * package of these kinds begins with it. All that is known of the package stands
 * in its manifest, and nothing reads more out of this file (M6-ADR-0078).
 */
const OWN_ENTRY = Buffer.from("schemaVersion: 1\n");
/** `within`: of a template, the folder of a project that its files stand in. */
export const layoutOf = (kind: ResourceKind, within = ""): Layout => ({
  into: kind === "template" ? ["files", within].filter((part) => part !== "").join("/") : "",
  made: new Map(kind === "template" || kind === "bundle" ? [[MAIN_ENTRY[kind]!, OWN_ENTRY]] : []),
});
const isProjectsOwn = (path: string) => [PROJECT_FILE, LOCK_FILE].includes(foldPath(path.split("/")[0]));

/** The files, and what is known about where they come from. The caller has looked into Git. */
export interface FilesFrom {
  projectId: StudioId<"project">;
  /** Without a link in it. */
  root: string;
  /** The name of the project's folder, which `root` need not have. */
  folder: string;
  /** What was picked: files and folders below `root`. */
  paths: readonly string[];
  /** Ignored files and folders in those that are wanted all the same. */
  also?: readonly string[];
  /** What Git ignores, folders without their "/". */
  ignored?: readonly string[];
  /** What the files are compared with. */
  commit: string | null;
  /** Files and folders that this commit does not hold just so. */
  uncommitted: readonly string[];
  /** The accepted result that the files are of. */
  result?: { taskId: string; attemptId: string; digest: string };
}

/** What a person can change before publishing. */
export interface KeepWords {
  kind: ResourceKind;
  name: string;
  slug: string;
  description: string;
  version: string;
  /** The path of the main entry, below the common folder. */
  entry: string;
  /** Empty when nobody has said. */
  license: string;
  licenseFile: string | null;
}
type Proposed = { [Name in keyof KeepWords]: KeepWords[Name] | null };

export interface LastRelease {
  key: ResourceKey;
  words: KeepWords;
  /** Something that is not among the words is another by now, such as a dependency. */
  isOtherwise: boolean;
  /** Found by where the files come from, and not named by the caller. */
  isFound: boolean;
}
export interface FilesLook {
  /** The common folder, below which all paths here are. Empty for the project itself. */
  base: string;
  /** What could be read. */
  entries: readonly TreeEntry[];
  /** Those that say how this very project is put together. No template has them. */
  projectFiles: string[];
  /** Were it a template: the folder that its files stand in in a project, which is the common one or "". */
  within: string;
  /** Against the release before. */
  changes: Record<string, "added" | "changed">;
  gone: string[];
  problems: Finding[];
  remarks: Finding[];
  leftOut: Finding[];
  /** Null for what nobody has said yet. */
  words: Proposed;
  /** The numbers to choose from for a new version: when files come or go, and when they only change. */
  next: { minor: string; patch: string } | null;
  /** The identity that it will have. Null for a part that is not settled: a new ID, or a library that is not there yet. */
  target: { libraryId: StudioId<"library"> | null; resourceId: StudioId<"resource"> | null };
  last: LastRelease | null;
  /** Comes along from the release before, or from the folder's own resource.yaml. */
  carried: Pick<ResourceManifest, "dependencies" | "permissionsRequested">;
  commit: string | null;
  /** Files that it does not hold just so. With one of them the release names no commit. */
  uncommitted: string[];
  /** Of all that is published and is neither a file nor a word above. */
  basis: string;
}

export interface LookOptions {
  studioRoot: string;
  store: ContentStore;
  from: FilesFrom;
  /** The resource to make a new version of; null for a new one. Without it, the one that came from the same place. */
  resource?: ResourceKey | null;
  own?: OwnWords;
  signal?: AbortSignal;
}

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const isBelow = (path: string, folder: string) => folder === "" || path === folder || path.startsWith(`${folder}/`);
const below = (path: string, folder: string) => (path === folder ? "" : folder === "" ? path : path.slice(folder.length + 1));

/** The one folder that was picked, or the lowest one with all that was. Never one that no file may be in. */
async function baseOf({ root, paths, also = [] }: FilesFrom): Promise<string> {
  if (paths.length === 0) throw invalid([{ pointer: "/paths", rule: "paths.none" }], "Files");
  for (const path of [...paths, ...also]) assertRelativePath(path);
  const isFolder = paths.length === 1 && (await resolveInsideRoot(root, paths[0])).type === "directory";
  let base = isFolder ? paths[0] : parentOf(paths[0]);
  while (!paths.every((path) => isBelow(path, base) && (isFolder || path !== base))) base = parentOf(base);
  while (base.split("/").some((name) => refusedNameRule(name) !== null)) base = parentOf(base);
  return base;
}
async function directoryOf(root: string, base: string): Promise<string> {
  if (base === "") return root;
  const { absolutePath, type } = await resolveInsideRoot(root, base);
  if (type !== "directory") throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "This folder is not there any more." });
  return absolutePath;
}

/** What the folder's own resource.yaml says, when it was picked with it. */
async function ownManifest(directory: string, picked: readonly string[]): Promise<{ own: ResourceManifest | null; problems: Finding[] }> {
  if (!picked.includes("") && !picked.includes(DRAFT_MANIFEST)) return { own: null, problems: [] };
  try {
    return { own: parseDraftManifest(await readFileInsideRoot(directory, DRAFT_MANIFEST, DEFAULT_DRAFT_LIMITS.maxManifestBytes, { refuseHardLinks: true }), DEFAULT_DRAFT_LIMITS.maxManifestBytes).manifest, problems: [] };
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    // Not there, or refused where the files are read.
    if (error.code === "NOT_FOUND_OR_DENIED" || error.code === "PERMISSION_DENIED") return { own: null, problems: [] };
    if (error.code !== "INVALID_SCHEMA") return { own: null, problems: [{ path: DRAFT_MANIFEST, rule: "version.unsupported" }] };
    return { own: null, problems: (error as StudioError<"INVALID_SCHEMA">).details.issues.map((issue) => ({ path: DRAFT_MANIFEST, ...issue })) };
  }
}

export const highest = (releases: readonly ReleaseState[]) => releases.reduce<ReleaseState | null>((best, one) => (best && semver.gt(best.entry.record.version, one.entry.record.version) ? best : one), null);
/** What may publish there for this project. */
export const sourceFor = (sources: readonly Source[], libraryId: string, projectId: string) =>
  sources.find((source) => source.libraryId === libraryId && source.allow.includes("publish") && (source.type === "local" || source.projectId === projectId));

export const wordsOf = ({ kind, version, metadata: { name, description }, identity: { slug }, entrypoints, license }: Omit<ResourceManifest, "treeDigest">): KeepWords => ({
  kind, name, slug, description, version, entry: entrypoints[mainKey(kind, entrypoints)] ?? "", license: license.expression ?? "", licenseFile: license.file ?? null,
});
const mainKey = (kind: ResourceKind, entrypoints: Record<string, string> = {}): string => {
  const names = Object.keys(entrypoints);
  return names.find((name) => entrypoints[name] === MAIN_ENTRY[kind]) ?? names.sort(compareCodeUnits)[0] ?? kind;
};
/** What makes two releases the same to whoever uses them. */
const contentOf = (manifest: ResourceManifest) => digestOf(canonicalBytes({ ...without(manifest, "version", "provenance"), extensions: without(manifest.extensions ?? {}, ORIGIN) }));
const without = (record: object, ...names: string[]) => Object.fromEntries(Object.entries(record).filter(([name]) => !names.includes(name)));
const isSame = (one: unknown, other: unknown) => digestOf(canonicalBytes(one)) === digestOf(canonicalBytes(other));

/** The words of a release, with its paths as they are in the folder that the files are from. */
function wordsIn(manifest: ResourceManifest, layout: Layout): KeepWords {
  const words = wordsOf(manifest);
  return { ...words, licenseFile: words.licenseFile && pathOutOf(layout, words.licenseFile) };
}
/** Null for what does not stand below the folder that the files went into. */
const pathOutOf = ({ into }: Layout, path: string) => (into === "" ? path : path.startsWith(`${into}/`) ? path.slice(into.length + 1) : null);

interface Plan {
  directory: string;
  base: string;
  picked: string[];
  own: ResourceManifest | null;
  problems: Finding[];
  target: FilesLook["target"];
  last: { manifest: ResourceManifest; record: ReleaseRecord; isFound: boolean } | null;
  /** What is published beside the files and the words. */
  rest: { carried: Partial<ResourceManifest>; others: Record<string, string>; main: string | null };
}

/** The resource of which a release was made of the same files of this project. Of several, the one that was published last. */
async function madeOf({ studioRoot, store, from }: LookOptions): Promise<ResourceKey | null> {
  const { releases } = await readCatalog({ studioRoot, store });
  const files = [...from.paths].sort(compareCodeUnits);
  const keys = new Map<string, ResourceKey>();
  for (const { lifecycle, manifest: { provenance, identity: { libraryId, resourceId } } } of releases) {
    if ((lifecycle === "published" || lifecycle === "deprecated") && provenance?.sourceProjectId === from.projectId && isSame(provenance.sourceFiles ?? [], files)) keys.set(resourceId, { libraryId, resourceId });
  }
  const found = await Promise.all([...keys.values()].map(async (key) => ({ key, at: (await readResource(studioRoot, key)).releases.at(-1)!.entry.record.publishedAt })));
  return found.sort((a, b) => compareCodeUnits(b.at, a.at))[0]?.key ?? null;
}

/** What a new release takes from the one before it, or from resource.yaml, without a person having a word in it here. */
export function restOf(before: ResourceManifest | null): Plan["rest"] {
  const main = before && mainKey(before.kind, before.entrypoints);
  const { metadata, dependencies = [], permissionsRequested = [], environment, license, provenance, extensions } = before ?? {};
  const kept = without(extensions ?? {}, ORIGIN);
  return {
    main, others: Object.fromEntries(Object.entries(before?.entrypoints ?? {}).filter(([name]) => name !== main)),
    carried: {
      dependencies, permissionsRequested, metadata: { name: "", description: "", tags: metadata?.tags ?? [], ...(metadata?.authors ? { authors: metadata.authors } : {}) },
      ...(environment ? { environment } : {}), ...(license?.redistribution ? { license: { status: "unknown", redistribution: license.redistribution } } : {}),
      ...(provenance?.derivedFrom ? { provenance: { derivedFrom: provenance.derivedFrom } } : {}), ...(Object.keys(kept).length > 0 ? { extensions: kept } : {}),
    },
  };
}

async function planOf(options: LookOptions): Promise<Plan> {
  const { studioRoot, store, from, resource } = options;
  const base = await baseOf(from);
  const directory = await directoryOf(from.root, base);
  const picked = [...from.paths, ...(from.also ?? []).filter((path) => from.paths.some((one) => isBelow(path, one)))].map((path) => below(path, base));
  const { own, problems } = await ownManifest(directory, picked);
  const [sources, readable] = [await readSources(studioRoot), await readableLibraries(studioRoot, from.projectId)];
  const mayPublish = (libraryId: string) => readable.has(libraryId as StudioId<"library">) && sourceFor(sources, libraryId, from.projectId) !== undefined;
  if (resource && !readable.has(resource.libraryId)) throw new StudioError("NOT_FOUND_OR_DENIED", {});
  if (resource && !mayPublish(resource.libraryId)) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "Nothing is published to this library from here." });

  const known = own && mayPublish(own.identity.libraryId) ? { libraryId: own.identity.libraryId, resourceId: own.identity.resourceId } : null;
  const found = resource !== undefined ? null : known ?? await madeOf(options);
  const key = resource ?? (found && mayPublish(found.libraryId) ? found : null);
  const newest = key && highest((await readResource(studioRoot, key)).releases);
  if (resource && !newest) throw new StudioError("NOT_FOUND_OR_DENIED", {});
  const last = newest ? { manifest: await readManifest(store, newest.entry), record: newest.entry.record, isFound: resource === undefined } : null;

  return {
    directory, base, picked, own, problems, last,
    target: { libraryId: key?.libraryId ?? ownSources(sources)[0]?.libraryId ?? null, resourceId: key?.resourceId ?? null },
    rest: restOf(own ?? last?.manifest ?? null),
  };
}

const uncommittedIn = ({ uncommitted }: FilesFrom, base: string, entries: readonly TreeEntry[]): string[] => {
  const others = new Set(uncommitted);
  const isCovered = (path: string): boolean => path !== "" && (others.has(path) || isCovered(parentOf(path)));
  return entries.flatMap(({ type, path }) => (type === "file" && isCovered(base === "" ? path : `${base}/${path}`) ? [path] : []));
};
const basisOf = ({ target, last, rest }: Plan, { commit, result }: FilesFrom): string =>
  // Not the library: the first one may be made in the meantime, and it is the person's own either way.
  digestOf(canonicalBytes({ resourceId: target.resourceId, last: last?.record.revisionDigest ?? null, rest, commit, result: result ?? null }));

function manifestOf({ rest: { carried, others, main } }: Plan, { projectId, paths, result }: FilesFrom, commit: string | null, key: ResourceKey, { kind, name, slug, description, version, entry, license, licenseFile }: KeepWords, isThere: (path: string) => boolean): Omit<ResourceManifest, "treeDigest"> {
  const { metadata, dependencies = [], permissionsRequested = [], environment, provenance, extensions } = carried;
  const kept = { ...extensions, ...(result ? { [ORIGIN]: { ...result } } : {}) };
  return {
    schemaVersion: 1, identity: { ...key, slug }, kind, version, metadata: { ...metadata!, name, description },
    entrypoints: { ...Object.fromEntries(Object.entries(others).filter(([, path]) => isThere(path))), [main ?? kind]: entry },
    dependencies, permissionsRequested, ...(environment ? { environment } : {}),
    license: { ...carried.license, status: license || licenseFile ? "declared" : "unknown", ...(license ? { expression: license } : {}), ...(licenseFile ? { file: licenseFile } : {}) },
    provenance: { ...provenance, sourceProjectId: projectId, sourceFiles: [...paths], ...(commit ? { sourceCommit: commit } : {}) },
    ...(Object.keys(kept).length > 0 ? { extensions: kept } : {}),
  };
}

/** Content of the last release that is damaged or gone. Publishing the same again puts it back, so that is no reason not to look. */
const isLost = (error: unknown) => error instanceof StudioError && isContentLost(error);

async function skillBefore(store: ContentStore, entry: TreeEntry | undefined): Promise<FrontMatter> {
  if (entry?.type !== "file" || entry.sizeBytes > DEFAULT_DECODE_LIMITS.maxBytes) return {};
  return readDocument(store, { kind: "blob", digest: entry.blobDigest, maxBytes: entry.sizeBytes }).then((bytes) => skillWords(bytes).said, (error: unknown) => { if (isLost(error)) return {}; throw error; });
}

/** Reads the files and says all that a person should see before publishing them. Writes nothing. */
export async function lookAtFiles(options: LookOptions): Promise<FilesLook> {
  const { store, from, own: ownWords, signal } = options;
  const plan = await planOf(options);
  const { directory, base, picked, own, last, target, rest } = plan;
  const ignored = new Set((from.ignored ?? []).filter((path) => isBelow(path, base)).map((path) => below(path, base)));
  const { read, problems, remarks, exclusions } = await readDraftFiles(directory, DEFAULT_DRAFT_LIMITS, { pick: { paths: picked, ignored, own: ownWords }, signal });

  const files = new Set(read.flatMap(({ type, path }) => (type === "file" ? [path] : [])));
  const said = await describeFiles(directory, [...files].filter((path) => !path.includes("/")), base === "" ? from.folder : base.slice(base.lastIndexOf("/") + 1));
  const tree = last ? await readTree(store, last.manifest.treeDigest).then(({ entries }) => entries, (error: unknown) => { if (isLost(error)) return []; throw error; }) : [];
  // As the last one was made; or else a folder that was picked is the template, and files stay in theirs.
  const within = last?.manifest.kind === "template" ? base !== "" && tree.every(({ path }) => !path.startsWith("files/") || path.startsWith(`files/${base}/`)) ? base : "" : from.paths.length === 1 && from.paths[0] === base ? "" : base;
  const layout = layoutOf(last?.manifest.kind ?? "asset", within);
  const lastWords = last && wordsIn(last.manifest, layout);
  const before = own ? wordsOf(own) : lastWords;
  const kind = last?.manifest.kind ?? before?.kind ?? said.kind ?? null;
  const [only, ...more] = files;
  const isEntry = (path: string) => files.has(path) || [...files].some((file) => file.startsWith(`${path}/`));
  // Of a single file nobody has to say which one it begins with.
  const entry = before && isEntry(before.entry) ? before.entry : kind && MAIN_ENTRY[kind] || (files.has("index.md") ? "index.md" : more.length === 0 ? only ?? null : null);

  const old = new Map(tree.flatMap((one) => { const path = pathOutOf(layout, one.path); return path === null ? [] : [[path, { ...one, path }]]; }));
  const isMadeOtherwise = !isSame(tree.filter(({ path }) => pathOutOf(layout, path) === null), madeEntries(layout));
  const changes: FilesLook["changes"] = {};
  if (last) for (const one of read) if (!old.has(one.path)) changes[one.path] = "added"; else if (!isSame(old.get(one.path), one)) changes[one.path] = "changed";
  const there = new Set([...read, ...problems].map(({ path }) => path));
  const gone = [...old.keys()].filter((path) => !there.has(path));
  const next = last && { minor: semver.inc(last.record.version, "minor")!, patch: semver.inc(last.record.version, "patch")! };
  const isOtherShape = gone.length > 0 || Object.values(changes).includes("added");
  // A word that was SKILL.md's own follows it. One that a person changed stays theirs.
  const saidBefore = await skillBefore(store, old.get("SKILL.md"));
  const follow = (name: "name" | "description" | "license", now: string | undefined) => {
    if (own || !last) return before?.[name] || now;
    const said = lastWords![name];
    return now !== undefined && said === saidBefore[name] ? now : said;
  };
  return {
    base, entries: read, changes, gone, problems: [...plan.problems, ...problems], leftOut: exclusions.filter(({ rule }) => rule !== "exclude.manifestSource"),
    projectFiles: read.flatMap(({ path }) => (isProjectsOwn(path) ? [path] : [])), within,
    // Of SKILL.md: why something that it says about itself was not taken.
    remarks: [...said.problems.filter(({ rule }) => rule !== "frontMatter.missing"), ...remarks, ...read.flatMap((one) => (one.type === "file" && one.sizeBytes > LARGE_FILE_BYTES ? [{ path: one.path, rule: "file.large" }] : []))],
    words: {
      // A folder with a template.yaml is laid out as a package already, and not as a project: whether it is to be one all the same, only a person can say.
      kind: kind && KEPT_KINDS.includes(kind) && (kind !== "template" || last) ? kind : null, entry,
      name: follow("name", last ? said.said.name : said.name) ?? null, description: follow("description", said.description) || null,
      slug: before?.slug ?? (said.slug || null), version: next ? isOtherShape ? next.minor : next.patch : own?.version ?? "1.0.0",
      license: follow("license", said.license.expression) ?? "", licenseFile: said.license.file ?? (before?.licenseFile && files.has(before.licenseFile) ? before.licenseFile : null),
    },
    next, target, last: last && { key: { libraryId: last.record.libraryId, resourceId: last.record.resourceId }, words: lastWords!, isOtherwise: isMadeOtherwise || !isSame(restOf(last.manifest), rest), isFound: last.isFound },
    carried: { dependencies: rest.carried.dependencies!, permissionsRequested: rest.carried.permissionsRequested! },
    commit: from.commit, uncommitted: uncommittedIn(from, base, read), basis: basisOf(plan, from),
  };
}

export interface PublishFilesOptions extends Omit<LookOptions, "resource" | "own" | "signal"> {
  /** `libraryId` is null for the person's own library, also when that is only made by this. */
  target: { libraryId: StudioId<"library"> | null; resourceId: StudioId<"resource"> };
  /** Whether it is a new version of that resource, or its first. */
  isNew: boolean;
  words: KeepWords;
  /** Those of the look that are to be published. */
  entries: readonly TreeEntry[];
  /** Of the look. */
  basis: string;
  /** Of a template: the folder of a project that its files are to stand in: the common one of the look, or "". */
  within?: string;
}
export interface KeptRelease {
  /** `unchanged`: this was published before, by this very request or because nothing is new. */
  status: "published" | "unchanged";
  record: ReleaseRecord;
}

/**
 * Whether this version is there already, just so: whoever got no answer asks
 * again. Null when it can be published, as far as versions go; an error when
 * something else is there. `isNew`: it is to be the first of its resource.
 */
export async function publishedAs({ studioRoot, store, key, version, isNew }: Pick<LookOptions, "studioRoot" | "store"> & { key: ResourceKey; version: string; isNew: boolean }, isIt: (manifest: ResourceManifest) => boolean): Promise<KeptRelease | null> {
  const { releases } = await readResource(studioRoot, key);
  const same = releases.find(({ entry }) => entry.record.version === version);
  if (same) {
    if (isIt(await readManifest(store, same.entry))) return { status: "unchanged", record: same.entry.record };
    throw new StudioError("IDENTITY_CONFLICT", { reason: "releaseDigest" }, { message: "This version is already published with other content." });
  }
  if (isNew && releases.length > 0) throw new StudioError("IDENTITY_CONFLICT", { reason: "duplicateId" }, { message: "This resource is there already." });
  const newest = highest(releases);
  if (newest && semver.valid(version) && !semver.gt(version, newest.entry.record.version)) throw invalid([{ pointer: "/words/version", rule: "version.notHigher" }], "Words");
  return null;
}

const stale = (what: string) => new StudioError("PLAN_STALE", { changed: ["files"] }, { message: `${what} Look at it again.` });

/**
 * Publishes what a look has shown, or nothing. Safe to send again: a version of
 * a resource is published once, so the same request finds what it did before,
 * also when the project has changed since then.
 */
export async function publishFiles(options: PublishFilesOptions): Promise<KeptRelease> {
  assertOutsideAttempt();
  const { studioRoot, store, from, target, isNew, entries, basis, within = "" } = options;
  const layout = layoutOf(options.words.kind, within);
  const words = { ...options.words, licenseFile: options.words.licenseFile && pathIn(layout, options.words.licenseFile) };
  if (options.words.kind === "template" && within === "" && entries.some(({ path }) => isProjectsOwn(path))) throw invalid([{ pointer: "/entries", rule: "template.projectFile" }], "Files");
  const tree = createTreeManifest([...entries.map((entry) => ({ ...entry, path: pathIn(layout, entry.path) })), ...madeEntries(layout)]);
  const digest = treeDigest(tree);
  if (!entries.some(({ type }) => type === "file")) throw invalid([{ pointer: "/entries", rule: "paths.none" }], "Files");
  for (const name of ["name", "description"] as const) if (words[name].trim() === "") throw invalid([{ pointer: `/words/${name}`, rule: "text.blank" }], "Words");
  /** Its files may have been lost in the store since. Those here are the same, unless somebody has changed them. */
  const putBack = async (known: KeptRelease): Promise<KeptRelease> => {
    if ((await treeChecker(store)(digest)).length === 0) return known;
    try {
      await storeTree(store, await directoryOf(from.root, await baseOf(from)), tree, digest, layout);
    } catch (error) {
      if (!(error instanceof StudioError) || !["PLAN_STALE", "NOT_FOUND_OR_DENIED", "INVALID_SCHEMA"].includes(error.code)) throw error;
    }
    return known;
  };
  const libraryId = target.libraryId ?? ownSources(await readSources(studioRoot))[0]?.libraryId;
  if (libraryId) {
    const key = { libraryId, resourceId: target.resourceId };
    if (!(await readableLibraries(studioRoot, from.projectId)).has(libraryId)) throw new StudioError("NOT_FOUND_OR_DENIED", {});
    const known = await publishedAs({ studioRoot, store, key, version: words.version, isNew }, (manifest) => manifest.treeDigest === digest && isSame(wordsOf(manifest), words));
    if (known) return putBack(known);
  }

  const plan = await planOf({ studioRoot, store, from, resource: isNew ? null : { libraryId: libraryId!, resourceId: target.resourceId } });
  const commit = uncommittedIn(from, plan.base, entries).length === 0 ? from.commit : null;
  // As the look said it: nothing of a new resource is settled there but what its own resource.yaml says.
  const seen = isNew && plan.own?.identity.resourceId === target.resourceId ? { ...plan, target: { ...plan.target, resourceId: target.resourceId } } : plan;
  if (basisOf(seen, from) !== basis) throw stale("Something else that would be published has changed.");
  if (within !== "" && within !== plan.base) throw invalid([{ pointer: "/within", rule: "path.otherFolder" }], "Files");
  const paths = new Set(tree.entries.map(({ path }) => path));
  const given = (library: StudioId<"library">): GivenDraft => ({
    paths: entries.map(({ path }) => path), layout, treeDigest: digest,
    manifest: manifestOf(plan, from, commit, { libraryId: library, resourceId: target.resourceId }, words, (path) => paths.has(path) || [...paths].some((file) => file.startsWith(`${path}/`))),
  });
  if (plan.last && contentOf(plan.last.manifest) === contentOf({ ...given(plan.last.record.libraryId).manifest, treeDigest: digest })) return putBack({ status: "unchanged", record: plan.last.record });

  return publishGiven({ studioRoot, store, projectId: from.projectId, libraryId, directory: plan.directory, given });
}

/** Publishes to this library, or to the person's own, which is made for the first one. */
export async function publishGiven({ studioRoot, store, projectId, libraryId, directory, given }: Pick<LookOptions, "studioRoot" | "store"> & {
  projectId: StudioId<"project">; libraryId: StudioId<"library"> | undefined; directory: string; given: (libraryId: StudioId<"library">) => GivenDraft;
}): Promise<KeptRelease> {
  let source = libraryId && sourceFor(await readSources(studioRoot), libraryId, projectId);
  if (libraryId && !source) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "Nothing is published to this library from here." });
  if (!source) {
    // A library that would then be empty is not made.
    const report = await validateDraft(directory, {}, given(createId("library")));
    if (!report.ok) throw report.error;
    source = await ownSource(studioRoot);
  }
  const { status, record } = await publishDraft({ draft: directory, studioRoot, store, sourceId: source.sourceId, given: given(source.libraryId) });
  return { status: status === "published" ? "published" : "unchanged", record };
}
