// Opening a project in another Studio than the one it was made in
// (M2-ADR-0033). project.yaml names its Studio, so that nobody does this by
// accident; whoever wants it changes that one line, here or by hand.

import { dirname } from "node:path";
import { canonicalize } from "#protocol/canonical.ts";
import { DEFAULT_DECODE_LIMITS } from "#protocol/decode.ts";
import { parseYamlDocument } from "#protocol/document.ts";
import { StudioError, type PublicError } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import type { StudioId } from "#protocol/ids.ts";
import type { ProjectManifest } from "#protocol/project.ts";
import { aboutFile } from "#project/files.ts";
import { replaceManifest } from "#project/manifest-edit.ts";
import { PROJECT_FILE, readProjects, registerProject, type RegisterOptions, type Registration } from "#registry/projects.ts";
import { readStudio } from "#registry/studio.ts";

export interface AdoptOptions extends RegisterOptions {
  /** Without it, only what would change is said. */
  apply?: boolean;
}
export interface Adoption {
  /** `refused`: a program cannot change that line without a loss, so a person has to. */
  status: "changed" | "unchanged" | "refused";
  projectId: StudioId<"project">;
  /** The Studio that project.yaml names, and this one. */
  from: StudioId<"studio">;
  to: StudioId<"studio">;
  /** Where a project with this ID is registered here already; null if nowhere. What that one may read, this one may then. */
  previousRoot: string | null;
  /** Null unless it was applied. */
  registration: Registration | null;
  error?: PublicError;
}

/** The file with this Studio instead of its own, or null. Only a line of its own is exchanged, and the result is read back. */
export function withStudio(bytes: Uint8Array, manifest: ProjectManifest, studioId: StudioId<"studio">): Uint8Array | null {
  const text = Buffer.from(bytes).toString("utf8");
  const lines = [...text.matchAll(new RegExp(`(^|\\n)(\\ufeff?studioId:[ \\t]+["']?)${manifest.studioId}(?![\\w-])`, "g"))];
  if (lines.length !== 1) return null;
  const [{ index, 0: line }] = lines;
  const end = index + line.length;
  const next = Buffer.from(text.slice(0, end - manifest.studioId.length) + studioId + text.slice(end), "utf8");
  try {
    return canonicalize(parseYamlDocument("ProjectManifest", next)) === canonicalize({ ...manifest, studioId }) ? next : null;
  } catch (error) {
    if (error instanceof StudioError) return null;
    throw error;
  }
}

const refusal = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "/studioId", rule: "yaml.notEditable" }] }, { message: `${PROJECT_FILE}: This line is not written as Studio writes it, so nothing was changed.` });

/** Makes this Studio the one that a project names, and registers it here. If it is stopped in between, doing it again does the rest. */
export async function adoptProject({ studioRoot, root: directory, apply = false }: AdoptOptions): Promise<Adoption> {
  const { studioId: to } = await readStudio(studioRoot);
  const { root, bytes, manifest } = await aboutFile(PROJECT_FILE, async () => {
    const found = await readFileInsideRoot(directory, PROJECT_FILE, DEFAULT_DECODE_LIMITS.maxBytes);
    return { root: dirname((await resolveInsideRoot(directory, PROJECT_FILE)).absolutePath), bytes: found, manifest: parseYamlDocument("ProjectManifest", found) };
  }, "This is not a project: the file is not there or cannot be read.");
  const { projectId, studioId: from } = manifest;
  // A damaged log stops this before the file is changed.
  const previousRoot = (await readProjects(studioRoot)).find((project) => project.projectId === projectId)?.root ?? null;
  const about = { projectId, from, to, previousRoot, registration: null };
  if (from !== to) {
    const next = withStudio(bytes, manifest, to);
    if (!next) return { status: "refused", ...about, error: refusal().toPublic() };
    if (apply) await replaceManifest({ project: { root }, bytes }, next);
  }
  const registration = apply ? await registerProject({ studioRoot, root }) : null;
  return { status: from === to && previousRoot === root ? "unchanged" : "changed", ...about, registration };
}
