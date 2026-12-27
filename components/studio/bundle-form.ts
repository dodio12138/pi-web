import { FOUND, OWN, VERSION, isNotHigher, type KeepDraft, type Missing } from "./keep-form";
import { changeChosen, toggleChosen, type Chosen, type Selection } from "./selection";
import type { BundleAnswer, BundleOrder, BundleWords, StudioRelease } from "./studio-client";
import { keyOf, nameOf } from "./studio-view";

// Several resources that are to be kept as one (M6-ADR-0078): a draft like that
// of files (keep-form.ts), with parts in their place, and how it goes together
// with what Studio says of them. What goes together is never decided here.

/** A new bundle of what is chosen. */
export const newBundle = (chosen: Selection): Partial<KeepDraft> => ({ resource: OWN, parts: [...chosen].map(([key, part]) => [key, { ...part, folder: null }]) });
/** The next version of a bundle, with its parts chosen. */
export const nextBundle = (key: string, { manifest: { metadata: { name }, dependencies }, needs }: StudioRelease, names: ReadonlyMap<string, string>): Partial<KeepDraft> => ({
  resource: key, name,
  parts: dependencies.filter(({ type }) => type === "required").map(({ target }): [string, Chosen] => {
    const part = keyOf(target);
    const known = needs.find(({ resource }) => keyOf(resource) === part);
    return [part, { name: known?.name ?? nameOf(part, names), kind: known?.kind ?? "", slug: "", features: [], folder: null }];
  }),
});
export const bundleOf = ({ resource }: Pick<KeepDraft, "resource">): string | null => (resource === OWN || resource === FOUND ? null : resource);

const partsWith = (draft: KeepDraft, change: (chosen: Selection) => Selection): KeepDraft => ({ ...draft, parts: [...change(new Map(draft.parts))] });
export const togglePart = (draft: KeepDraft, key: string, resource: Pick<Chosen, "name" | "kind" | "slug">) => partsWith(draft, (chosen) => toggleChosen(chosen, key, resource));
export const changePart = (draft: KeepDraft, key: string, change: Partial<Chosen>) => partsWith(draft, (chosen) => changeChosen(chosen, key, change));

export interface BundleState {
  words: BundleWords;
  missing: Missing[];
  /** Against the version before: parts that are new, and the range that another one had. */
  added: ReadonlySet<string>;
  moved: ReadonlyMap<string, { from: string; to: string }>;
  gone: string[];
  isSame: boolean;
}
export function bundleStateOf({ bundle: { parts, last, next } }: BundleAnswer, { said }: Pick<KeepDraft, "said">): BundleState {
  const before = new Map(last?.parts.map(({ resource, range }) => [keyOf(resource), range]));
  const now = new Map(parts.map(({ resource, range }) => [keyOf(resource), range]));
  const added = new Set(last ? [...now.keys()].filter((key) => !before.has(key)) : []);
  // While Studio has no parts to tell, nothing is gone either.
  const gone = parts.length > 0 ? [...before.keys()].filter((key) => !now.has(key)) : [];
  const moved = new Map([...now].flatMap(([key, to]) => { const from = before.get(key); return from !== undefined && from !== to ? [[key, { from, to }] as const] : []; }));
  const words = {
    name: said.name ?? last?.words.name ?? "", description: said.description ?? last?.words.description ?? "",
    version: said.version ?? (next ? added.size + gone.length > 0 ? next.minor : next.patch : "1.0.0"),
  };
  const version = words.version.trim();
  const missing = ([
    ["name", words.name.trim() === ""], ["description", words.description.trim() === ""], ["version", !VERSION.test(version)], ["higher", VERSION.test(version) && last !== null && isNotHigher(version, last.words.version)],
  ] as const).flatMap(([name, isMissing]) => (isMissing ? [name] : []));
  return { words, missing, added, moved, gone, isSame: last !== null && added.size + gone.length + moved.size === 0 && words.name === last.words.name && words.description === last.words.description };
}

/** Exactly what the page shows. Only when nothing is missing. */
export function bundleOrder(draft: KeepDraft, { bundle: { parts } }: BundleAnswer, { words }: BundleState): BundleOrder {
  const bundle = bundleOf(draft);
  return {
    action: "bundle", bundle, resource: bundle ? bundle.split("/")[1] : draft.id, selected: askedParts(draft),
    words: { name: words.name.trim(), description: words.description.trim(), version: words.version.trim() }, parts: parts.map(({ resource, range }) => ({ resource: keyOf(resource), range })),
  };
}
export const askedParts = ({ parts }: Pick<KeepDraft, "parts">): BundleOrder["selected"] => (parts ?? []).map(([resource, { features }]) => ({ resource, ...(features.length > 0 ? { features } : {}) }));
