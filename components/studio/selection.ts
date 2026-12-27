import { keepWritten, writtenFor } from "./task-form";
import type { BindingOverview, ClientError, ReleaseSummary, SelectRequest, SelectTrial } from "./studio-client";
import { keyOf, suggestedFolder } from "./studio-view";

// What a person has chosen in the library and not added yet (M5-ADR-0073), and
// what the page says of Studio's answer about it. What goes together is never
// decided here.

export interface Chosen {
  name: string;
  kind: string;
  slug: string;
  /** Features that the person has switched on. */
  features: string[];
  /** Where an asset or a template goes, if the person has said so. */
  folder: string | null;
}
/** By key, in the order in which they were chosen. */
export type Selection = ReadonlyMap<string, Chosen>;
export const NOTHING_CHOSEN: Selection = new Map();

/** It outlives the tab, in one entry for each folder. */
export const keepSelection = (cwd: string, selection: Selection): boolean => keepWritten("select", cwd, cwd, selection.size > 0 ? [...selection] : null);
export const keptSelection = (cwd: string): Selection => new Map(writtenFor<[string, Chosen][]>("select", cwd).get(cwd));

export function toggleChosen(selection: Selection, key: string, { name, kind, slug }: Pick<Chosen, "name" | "kind" | "slug">): Selection {
  const next = new Map(selection);
  if (!next.delete(key)) next.set(key, { name, kind, slug, features: [], folder: null });
  return next;
}
export function changeChosen(selection: Selection, key: string, change: Partial<Chosen>): Selection {
  const known = selection.get(key);
  return known ? new Map(selection).set(key, { ...known, ...change }) : selection;
}
/**
 * Without what the project has got since `before`. What it had already may be
 * chosen all the same, for a bundle (M6-ADR-0078). The very same when that is none of them.
 */
export function withoutBound(selection: Selection, bindings: readonly Pick<BindingOverview, "target">[], before: readonly Pick<BindingOverview, "target">[] = []): Selection {
  const had = new Set(before.map(({ target }) => keyOf(target)));
  const bound = new Set(bindings.map(({ target }) => keyOf(target)).filter((key) => !had.has(key)));
  const left = [...selection].filter(([key]) => !bound.has(key));
  return left.length === selection.size ? selection : new Map(left);
}

/** Where each chosen asset goes: as the person said, or into a folder that nothing else here has. A template goes into the project itself, which is "", unless they said otherwise. */
export function foldersOf(selection: Selection, bindings: readonly Pick<BindingOverview, "mount">[]): Map<string, string> {
  const templates = [...selection].filter(([, { kind }]) => kind === "template").map(([key, { folder }]) => [key, folder ?? ""] as const);
  const assets = [...selection].filter(([, { kind }]) => kind === "asset");
  const said = assets.flatMap(([, { folder }]) => folder ?? []);
  // On some disks two names that differ in case only are one.
  const taken = new Set([...bindings.flatMap(({ mount }) => (mount.mode === "managed-asset" ? [mount.path] : [])), ...said].map((path) => path.toLowerCase()));
  return new Map([...templates, ...assets.map(([key, { folder, slug }]) => {
    if (folder !== null) return [key, folder] as const;
    let path = suggestedFolder(slug);
    for (let count = 2; taken.has(path.toLowerCase()); count += 1) path = `${suggestedFolder(slug)}-${count}`;
    taken.add(path.toLowerCase());
    return [key, path] as const;
  })]);
}
export const requestOf = (selection: Selection, folders: ReadonlyMap<string, string>): SelectRequest["selected"] => [...selection].map(([resource, { features }]) => {
  const mountPath = folders.get(resource);
  return { resource, ...(features.length > 0 ? { features } : {}), ...(mountPath ? { mountPath } : {}) };
});

// Studio's answer

/**
 * `fits`: all of it can be added. `clash`: it is proved that it cannot.
 * `refused`: some cannot be had at all, whatever else is chosen. `present`: the
 * project has all of them, so there is nothing to add. `noSolver` and
 * `unknown`: nobody knows, which must not look like any of the others.
 */
export type Verdict = { state: "fits" | "clash" | "refused" | "present" | "noSolver" } | { state: "unknown"; error: ClientError };
export function verdictOf({ failure, refused, digest, chosen, present }: SelectTrial): Verdict {
  if (failure?.explanation) return { state: "clash" };
  if (failure) return failure.solverFailure === "missing" ? { state: "noSolver" } : { state: "unknown", error: failure.error };
  const unread = refused.find(({ error }) => error.code === "SOURCE_INCOMPLETE");
  if (unread) return { state: "unknown", error: unread.error };
  return { state: refused.length > 0 ? "refused" : chosen.length === 0 && present.length > 0 ? "present" : digest === null ? "refused" : "fits" };
}

/** The chosen ones among those that cannot all be had. None: it is the project itself that does not hold together. */
export function clashingIn({ failure }: SelectTrial, selection: Selection): Set<string> {
  const roots = new Set(failure?.explanation?.roots.map(({ target }) => keyOf(target)));
  return new Set([...selection.keys()].filter((key) => roots.has(key)));
}

/** By name: Studio's own order is that of IDs, which say nothing. */
export const byName = (a: string, b: string): number => a.localeCompare(b);

/** What comes along without being chosen, with the names of those that need it. What only gets another version was there before. */
export function comersIn({ along }: SelectTrial, nameOf: (key: string) => string): Map<string, string[]> {
  return new Map(along.filter(({ from }) => from === null).map(({ resource, by }) => [keyOf(resource), by.map((one) => nameOf(keyOf(one.resource))).sort(byName)]));
}

/** The feature to switch off so that it does not come along, if that is up to one chosen resource. */
export function switchOf({ by }: Pick<SelectTrial["along"][number], "by">, selection: Selection): { key: string; feature: string } | null {
  const [first, ...rest] = by;
  if (first?.feature === undefined || rest.length > 0) return null;
  const key = keyOf(first.resource);
  return selection.get(key)?.features.includes(first.feature) ? { key, feature: first.feature } : null;
}

export const licenseText = ({ license }: Pick<ReleaseSummary, "license">): string | null => (license.status === "unknown" ? null : license.expression ?? license.file ?? null);
