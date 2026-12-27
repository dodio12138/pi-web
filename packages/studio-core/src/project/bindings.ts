// Which resources a project wants: the bindings in its project.yaml
// (M2-ADR-0029). Nothing here chooses a release for it; that is resolving.

import { canonicalize } from "#protocol/canonical.ts";
import { parseDocument } from "#protocol/document.ts";
import { StudioError, type PublicError } from "#protocol/errors.ts";
import { createId, formatResourceKey, type ResourceKey } from "#protocol/ids.ts";
import type { ResourceKind } from "#protocol/manifest.ts";
import { assertRelativePath } from "#protocol/path.ts";
import type { Binding, Mount, ProjectManifest } from "#protocol/project.ts";
import { readManifestFile, type ManifestFile, type ProjectPlace } from "#project/files.ts";
import { bindingsYaml, replaceManifest, withBindings } from "#project/manifest-edit.ts";
import { policyOf } from "#project/policy.ts";
import { readCatalogSnapshot, type CatalogOptions } from "#registry/snapshot.ts";
import { RangeCache, incompleteness, newChoices, type Candidate } from "#resolver/domain.ts";
import type { CatalogSnapshot } from "#resolver/types.ts";

export interface BindingChange {
  /** `unchanged`: project.yaml says so already. `refused`: writing it could lose something that a person wrote there. */
  status: "changed" | "unchanged" | "refused";
  /** Whether project.yaml was written. Only a change that is applied is. */
  isWritten: boolean;
  previous: Binding | null;
  /** Null when it is taken out. A new one gets its ID when it is written: a preview shows another. */
  binding: Binding | null;
  /** Only when refused: why, and all bindings as YAML, for a person to put in. */
  error?: PublicError;
  yaml?: string;
}

/** The binding of a resource, or null. With several, nobody can say which one is meant. */
function bindingOf({ bindings }: ProjectManifest, target: ResourceKey): Binding | null {
  const key = formatResourceKey(target);
  const found = bindings.flatMap((binding, index) => (formatResourceKey(binding.target) === key ? [{ binding, index }] : []));
  if (found.length < 2) return found[0]?.binding ?? null;
  const shown = found.slice(0, 5).map(({ binding }) => binding.bindingId).join(", ");
  throw new StudioError("PLAN_INVALID", { issues: found.slice(0, 5).map(({ index }) => ({ pointer: `/bindings/${index}`, rule: "binding.duplicateTarget" })) }, {
    message: `project.yaml binds this resource ${found.length} times: ${shown}${found.length > 5 ? " and more" : ""}. Change it there by hand.`,
  });
}

/** Puts these bindings into project.yaml, in one step. Answers with the reason, and all of them as YAML, where a program cannot do that without a loss. */
export async function writeBindings(file: ManifestFile, wanted: Binding[], apply: boolean): Promise<{ error: PublicError; yaml: string } | null> {
  const next = withBindings(file, wanted);
  if (!next) {
    const error = new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "/bindings", rule: "bindings.handWritten" }] }, {
      message: "The bindings in project.yaml are not written as this command writes them, so it could lose something there, such as a comment. Nothing was changed.",
    });
    return { error: error.toPublic(), yaml: bindingsYaml(wanted) };
  }
  if (apply) await replaceManifest(file, next);
  return null;
}

async function change(file: ManifestFile, previous: Binding | null, binding: Binding | null, apply: boolean): Promise<BindingChange> {
  if (canonicalize(previous) === canonicalize(binding)) return { status: "unchanged", isWritten: false, previous, binding };
  const { bindings } = file.manifest;
  const wanted = binding && !previous ? [...bindings, binding] : bindings.flatMap((known) => (known !== previous ? [known] : binding ? [binding] : []));
  const refused = await writeBindings(file, wanted, apply);
  return refused ? { status: "refused", isWritten: false, previous, binding, ...refused } : { status: "changed", isWritten: apply, previous, binding };
}

/** What a person says of a binding. */
export interface WantedBinding {
  target: ResourceKey;
  /** `^` of the best release that could be chosen now, unless given or bound already. */
  range?: string;
  isPinned?: boolean;
  /** All features, not more of them. */
  features?: string[];
  /** Where an asset or a template goes, relative to the project. */
  mountPath?: string;
}
export interface BindOptions extends CatalogOptions, ProjectPlace, WantedBinding {
  /** Without it project.yaml is only read. */
  apply?: boolean;
}

const mountInvalid = (rule: string, message: string) => new StudioError("PLAN_INVALID", { issues: [{ pointer: "/mount/path", rule }] }, { message });

/** How a kind gets into a project (section 10.1 of the specification). */
function mountOf(kind: ResourceKind, path: string | undefined): Mount {
  if (path !== undefined) assertRelativePath(path);
  if (kind === "template") return { mode: "seed", ...(path === undefined ? {} : { path }) };
  if (kind === "asset") {
    if (path === undefined) throw mountInvalid("mount.pathRequired", "An asset is copied into the project, so it needs a mount: the directory for it.");
    return { mode: "managed-asset", path };
  }
  if (path !== undefined) throw mountInvalid("mount.notAllowed", `Only agents read this resource (${kind}). It is not copied into the project, so it has no mount.`);
  return { mode: "agent-only" };
}

/** What was looked for, and why none of what there is will do. */
function noRelease(releases: readonly Candidate[], range: string | undefined): StudioError {
  const known = releases.map(({ version, exclusions }) => `${version}${exclusions.length > 0 ? ` (${exclusions.map(({ reason }) => reason).join(", ")})` : ""}`);
  const message = `${range === undefined ? "No release can be newly chosen" : `No release that can be newly chosen matches ${range}`}. There ${known.length === 1 ? "is" : "are"}: ${known.join(", ")}`;
  return new StudioError("UNSATISFIABLE", { reason: "version" }, { message: message.length > 500 ? `${message.slice(0, 499)}…` : message });
}

/** The binding that a resource gets, or the one it has with what is given changed, and the best version that could be newly chosen. What the project may not see is the same error as what is not there. */
export function bindingFor(snapshot: CatalogSnapshot, manifest: ProjectManifest, { target, range, isPinned, features, mountPath }: WantedBinding): { previous: Binding | null; binding: Binding; slug: string; kind: ResourceKind; best: string | null } {
  const reason = snapshot.sources.some(({ libraryId }) => libraryId === target.libraryId) ? incompleteness(snapshot, target.libraryId) : null;
  if (reason) throw new StudioError("SOURCE_INCOMPLETE", { reason }, { message: "Not everything in this library can be read, so nobody can say which releases there are." });
  const releases = newChoices(snapshot, manifest, target);
  if (releases.length === 0) throw new StudioError("NOT_FOUND_OR_DENIED", {});

  const previous = bindingOf(manifest, target);
  const { identity: { slug }, kind } = releases[0].manifest;
  const choices = releases.filter(({ exclusions }) => exclusions.length === 0);
  if (!previous && choices.length === 0) throw noRelease(releases, range);
  const binding = parseDocument("Binding", {
    ...(previous ?? { bindingId: createId("binding"), target }),
    range: range ?? previous?.range ?? `^${choices[0].version}`,
    features: features ?? previous?.features ?? [],
    updateMode: isPinned === undefined ? previous?.updateMode ?? "manual" : isPinned ? "pinned" : "manual",
    mount: previous && mountPath === undefined ? previous.mount : mountOf(kind, mountPath),
  });
  const ranges = new RangeCache();
  if (range !== undefined && !choices.some(({ version }) => ranges.matches(version, range))) throw noRelease(releases, range);
  return { previous, binding, slug, kind, best: choices[0]?.version ?? null };
}

/** Binds a resource that the project may read, or changes its binding: then only what is given changes. */
export async function bindResource({ studioRoot, store, projectId, at, apply = false, ...wanted }: BindOptions): Promise<BindingChange & { slug: string; kind: ResourceKind }> {
  const file = await readManifestFile({ studioRoot, projectId, at });
  const { manifest } = file;
  const { snapshot } = await readCatalogSnapshot({ studioRoot, store, policy: policyOf(manifest), projectId });
  const { previous, binding, slug, kind } = bindingFor(snapshot, manifest, wanted);
  return { ...await change(file, previous, binding, apply), slug, kind };
}

export interface UnbindOptions extends ProjectPlace {
  target: ResourceKey;
  /** Without it project.yaml is only read. */
  apply?: boolean;
}

/** Takes a resource's binding out. Whether the resource can still be read does not matter. */
export async function unbindResource({ studioRoot, projectId, at, target, apply = false }: UnbindOptions): Promise<BindingChange> {
  const file = await readManifestFile({ studioRoot, projectId, at });
  return change(file, bindingOf(file.manifest, target), null, apply);
}
