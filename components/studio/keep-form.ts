import type { MessageKey } from "@/lib/i18n/types";
import { newId } from "./new-id";
import type { Chosen } from "./selection";
import { keepApi, type BundleOrder, type KeepDone, type KeepLook, type KeepOrder, type WorkflowOrder } from "./studio-client";
import { untilAnswered } from "./studio-orders";
import { someNames } from "./studio-view";
import { keepWritten, writtenFor } from "./task-form";

// What is to go from the project into the library (M5-ADR-0070): what was picked
// and what the person says of it, how that goes together with what Studio has
// read, and sending it. The draft outlives the tab.

export type KeepWords = KeepOrder["words"];
export const FOUND = "found";
export const OWN = "own";
export interface KeepDraft {
  /** The ID that a new resource gets. */
  id: string;
  /** The task whose accepted result the files are of, instead of the folder. */
  from: { attempt: string; title: string } | null;
  paths: string[];
  /** What was picked without the person. Null until it is known what a result has changed. */
  first: string[] | null;
  /** What Git ignores and comes along all the same. */
  also: string[];
  /** Files that stay out, below the common folder. */
  without: string[];
  /** What the person has said otherwise than Studio has read. */
  said: Partial<KeepWords>;
  /** What it becomes: a new version of this one, or of the one that Studio finds, or a resource of its own. */
  resource: string | typeof FOUND | typeof OWN;
  /** Of a template: the folder that its files are to stand in in a project. Null as Studio proposes. */
  within: string | null;
  /** Instead of files: what a bundle is made of, by key and in this order (M6-ADR-0078). */
  parts: [string, Chosen][] | null;
  /** Instead of files: the tasks that are kept as a workflow, by ID (M6-ADR-0079). */
  tasks: string[] | null;
  /** The person knows that what they wait for besides is not in it. */
  leavesOut?: boolean;
  /** What it was called before. */
  name: string;
  /** On its way. Whoever got no answer sends the very same again. */
  sent: AnyOrder | null;
}
export type AnyOrder = KeepOrder | BundleOrder | WorkflowOrder;
const partNames = (parts: readonly [string, Pick<Chosen, "features">][]) => parts.map(([key, { features }]) => [key, ...features].join(" "));
export const newKeepDraft = (more: Partial<KeepDraft> = {}): KeepDraft => ({ id: `res_${newId()}`, from: null, paths: [], first: more.parts ? partNames(more.parts) : more.tasks ?? more.paths ?? [], also: [], without: [], said: {}, resource: FOUND, within: null, parts: null, tasks: null, name: "", sent: null, ...more });
/** Whether the person has done anything that would be lost. */
export const isWorthKeeping = ({ paths, first, also, without, said, parts, tasks, sent }: KeepDraft) => sent !== null || also.length > 0 || without.length > 0 || Object.keys(said).length > 0 || [...parts ? partNames(parts) : tasks ?? paths].sort().join("\n") !== [...first ?? []].sort().join("\n");
export const baseNameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
/** What a draft is called where nothing has been read yet. */
export const draftName = ({ said, name, from, paths, parts }: KeepDraft): string => said.name || name || from?.title || (parts ? someNames(parts.map(([, part]) => part.name)) : baseNameOf(paths[0] ?? ""));

// Picking

const isBelow = (path: string, folder: string) => path.startsWith(`${folder}/`);
export type Picked = "in" | "above" | "partly" | "out";
/** `above`: with a folder that it is in. `partly`: something in this folder. */
export function pickOf(paths: readonly string[], path: string): Picked {
  if (paths.includes(path)) return "in";
  if (paths.some((one) => isBelow(path, one))) return "above";
  return paths.some((one) => isBelow(one, path)) ? "partly" : "out";
}
/** What is ignored in a picked folder stays out until it is picked itself. */
export const pickOfIgnored = ({ paths, also }: Pick<KeepDraft, "paths" | "also">, path: string): Picked => (pickOf(paths, path) === "above" ? pickOf(also, path) : pickOf(paths, path));
/** A folder that is picked stands for all that is in it. */
export const togglePath = (paths: readonly string[], path: string): string[] => (paths.includes(path) ? paths.filter((one) => one !== path) : [...paths.filter((one) => !isBelow(one, path)), path]);
export function togglePick({ paths, also, ...draft }: KeepDraft, path: string, isIgnored: boolean): KeepDraft {
  if (isIgnored && pickOf(paths, path) === "above") return { ...draft, paths, also: togglePath(also, path), without: [] };
  const next = togglePath(paths, path);
  return { ...draft, paths: next, also: also.filter((one) => pickOf(next, one) === "above"), without: [] };
}
export const foldersAbove = (path: string): string[] => path.split("/").slice(0, -1).map((_name, at, names) => names.slice(0, at + 1).join("/"));

/** All of these files, or none of them once all are out. */
export function toggleFiles(without: readonly string[], files: readonly string[]): string[] {
  const out = new Set(without);
  const isAllOut = files.every((file) => out.has(file));
  for (const file of files) if (isAllOut) out.delete(file); else out.add(file);
  return [...out];
}

// What it comes to

export type Missing = "files" | "kind" | "name" | "description" | "entry" | "slug" | "version" | "higher";
export interface KeepState {
  words: { [Name in keyof KeepWords]: KeepWords[Name] | null };
  entries: KeepLook["entries"];
  /** Paths of files that go in. */
  files: string[];
  problems: KeepLook["problems"];
  remarks: KeepLook["remarks"];
  /** In the order of the page. */
  missing: Missing[];
  /** Nothing is new since the release before. */
  isSame: boolean;
  isCommitted: boolean;
  /** Only of a template: the folder that its files stand in in a project; empty for the project itself. */
  within: string | null;
  /** Files that stay out whatever the person says, because no template has them. */
  neverIn: string[];
}

export const VERSION = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;
/** Whether it is certainly not higher. What comes after a "-" is Studio's to compare. */
export function isNotHigher(version: string, last: string): boolean {
  const [one, other] = [version, last].map((text) => VERSION.exec(text)!.slice(1, 4).map(Number));
  const at = one.findIndex((number, index) => number !== other[index]);
  return at < 0 ? !version.includes("-") && !last.includes("-") : one[at] < other[at];
}

export function stateOf(look: KeepLook, { id, said, without, within: place }: Pick<KeepDraft, "id" | "said" | "without" | "within">): KeepState {
  const isTemplate = (look.last ? look.last.words.kind : said.kind ?? look.words.kind) === "template";
  // What the last one has decided stays, or every file would be another one.
  const within = !isTemplate ? null : look.last ? look.within : place ?? look.within;
  const neverIn = within === "" ? look.projectFiles : [];
  const out = new Set([...without, ...neverIn]);
  const stays = ({ path }: { path: string }) => !out.has(path);
  const entries = look.entries.filter(stays);
  const files = entries.flatMap(({ type, path }) => (type === "file" ? [path] : []));
  const there = new Set(files);
  // By what goes in, and not by what is left out again.
  const isOtherShape = look.gone.length > 0 || look.entries.some(({ path }) => (look.changes[path] === "added") !== out.has(path));
  const words = { ...look.words, ...(look.next ? { version: isOtherShape ? look.next.minor : look.next.patch } : {}), ...said, ...(look.last ? { kind: look.last.words.kind } : {}) };
  if (words.kind === "skill") words.entry = "SKILL.md";
  // Studio writes it.
  if (isTemplate) words.entry = "template.yaml";
  // A name without a Latin letter gives none. Nobody has to make one up: it only names a folder.
  words.slug ??= `${words.kind ?? "item"}-${id.slice(-4)}`;
  if (words.licenseFile && !there.has(words.licenseFile)) words.licenseFile = null;
  const isThere = (path: string | null) => path !== null && (there.has(path) || (words.kind === "asset" && files.some((file) => isBelow(file, path))));
  // A pack of pictures begins nowhere, so nobody is asked: the folder that all of it is in, or the first file.
  if (words.kind === "asset" && !isThere(words.entry) && files.length > 0) {
    const [top, ...inside] = files[0].split("/");
    words.entry = inside.length > 0 && files.every((file) => isBelow(file, top)) ? top : files[0];
  }
  const version = words.version?.trim() ?? "";
  const missing = ([
    ["files", files.length === 0], ["kind", !words.kind], ["name", !words.name?.trim()], ["description", !words.description?.trim()], ["entry", files.length > 0 && words.kind !== null && !isTemplate && !isThere(words.entry)], ["slug", !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(words.slug ?? "")],
    ["version", !VERSION.test(version)], ["higher", VERSION.test(version) && look.last !== null && isNotHigher(version, look.last.words.version)],
  ] as const).flatMap(([name, isMissing]) => (isMissing ? [name] : []));
  const isSame = look.last !== null && !look.last.isOtherwise && look.gone.length === 0 && Object.keys(look.changes).every((path) => out.has(path) && look.changes[path] === "added")
    && look.entries.every(({ path }) => stays({ path }) || look.changes[path] === "added") && Object.entries(words).every(([name, value]) => name === "version" || look.last!.words[name as keyof KeepWords] === value);
  return {
    words, entries, files, problems: look.problems.filter(stays), remarks: look.remarks.filter(stays), missing, isSame,
    isCommitted: look.commit !== null && !look.uncommitted.some((path) => there.has(path)), within, neverIn,
  };
}

/** Exactly what the page shows. Only when nothing is missing. */
export function orderOf(draft: KeepDraft, look: KeepLook, { words, entries, within }: KeepState): KeepOrder {
  const { last, target, basis } = look;
  const trimmed = Object.fromEntries(Object.entries(words).map(([name, value]) => [name, typeof value === "string" ? value.trim() : value])) as unknown as KeepWords;
  return {
    action: "publish", ...(draft.from ? { attempt: draft.from.attempt } : {}), paths: draft.paths, also: draft.also, resource: last ? last.resource.split("/")[1] : target.resource ?? draft.id, library: target.library, isNew: last === null,
    words: trimmed, entries: [...entries], basis, ...(within === null ? {} : { within }),
  };
}

/** Why something about a file is said, by its rule or the area of it. */
const RULES: Record<string, MessageKey> = {
  "secret.fileName": "studio.put.rule.fileName", "secret.privateKey": "studio.put.rule.privateKey", "secret.token": "studio.put.rule.token", "secret.assigned": "studio.put.rule.assigned",
  "private.path": "studio.put.rule.path", "private.user": "studio.put.rule.user", "file.lfsPointer": "studio.put.rule.pointer", "file.symlink": "studio.put.rule.link", "file.hardLink": "studio.put.rule.link",
  "file.missing": "studio.put.rule.missing", "file.unreadable": "studio.put.rule.unreadable", "file.large": "studio.put.rule.large", "file.tooLarge": "studio.put.rule.tooLarge", "draft.tooLarge": "studio.put.rule.tooLarge", "draft.tooManyEntries": "studio.put.rule.tooMany",
  path: "studio.put.rule.name", exclude: "studio.put.rule.never",
};
export function ruleKey({ path, rule }: { path: string; rule: string }): MessageKey {
  if (path === "resource.yaml" && !rule.startsWith("secret.")) return "studio.put.rule.manifest";
  if (path === "SKILL.md" && !Object.hasOwn(RULES, rule)) return "studio.put.rule.skill";
  return RULES[rule] ?? RULES[rule.split(".")[0]] ?? "studio.put.rule.other";
}
export interface Said { path: string; rule: string; lines: number[] }
/** The same thing about the same file is said once, with all its lines. */
export function byFile(findings: readonly { path: string; rule: string; line?: number }[]): Said[] {
  const found = new Map<string, Said>();
  for (const { path, rule, line } of findings) {
    const key = `${path}\n${ruleKey({ path, rule })}`;
    const one = found.get(key) ?? { path, rule, lines: [] };
    found.set(key, one);
    if (line !== undefined && !one.lines.includes(line)) one.lines.push(line);
  }
  return [...found.values()];
}

// Drafts, and sending

export const keptDrafts = (cwd: string): Map<string, KeepDraft> => writtenFor<KeepDraft>("put", cwd);
export const writeDraft = (cwd: string, draft: KeepDraft) => keepWritten("put", cwd, draft.id, isWorthKeeping(draft) ? draft : null);
export const dropDraft = (cwd: string, id: string) => keepWritten("put", cwd, id, null);

const running = new Map<string, Promise<KeepDone>>();
/**
 * Publishes a draft. It goes on whatever becomes of the tab, and the page after
 * a reload goes on with it (`draft.sent`): Studio does the same one only once.
 */
export function publishDraft(cwd: string, draft: KeepDraft & { sent: AnyOrder }, { api = keepApi.publish, wait }: { api?: typeof keepApi.publish; wait?: () => Promise<void> } = {}): Promise<KeepDone> {
  const known = running.get(draft.id);
  if (known) return known;
  writeDraft(cwd, draft);
  const sending = untilAnswered(() => api(cwd, draft.sent), wait).then(
    (done) => { dropDraft(cwd, draft.id); return done; },
    (cause: unknown) => { writeDraft(cwd, { ...draft, sent: null }); throw cause; },
  ).finally(() => { running.delete(draft.id); });
  running.set(draft.id, sending);
  return sending;
}
