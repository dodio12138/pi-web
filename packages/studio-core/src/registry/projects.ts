// The projects of this Studio on this machine (M1-ADR-0027):
//
//   .studio/local/projects/00000001.json     one registration
//
// What a project is and wants stands in its own project.yaml, which travels
// with it. Here is what holds for this machine only: where the project is, and
// the IDs under which grants know it. Its last registration says where it is.

import { dirname } from "node:path";
import { Type, type Static } from "typebox";
import { DEFAULT_DECODE_LIMITS } from "#protocol/decode.ts";
import { parseDocument } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { ActorIdSchema, EventIdSchema, ProjectIdSchema, ScopeIdSchema, createId, isId, type StudioId } from "#protocol/ids.ts";
import type { Binding, ProjectManifest } from "#protocol/project.ts";
import { UtcTimestampSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { LOG_FIELDS, numberedLog, type LogPlace } from "#registry/numbered-log.ts";
import { createFile, readDocumentFile, readStudio, yamlOf } from "#registry/studio.ts";

export const PROJECT_FILE = "project.yaml";
export const LOCK_FILE = "project.lock.yaml";
/** The policy a new project names (M2-ADR-0029). */
export const DEFAULT_POLICY = "default-project";

const ProjectEntrySchema = strictObject({
  ...LOG_FIELDS,
  registration: strictObject({
    eventId: EventIdSchema,
    recordedAt: UtcTimestampSchema,
    projectId: ProjectIdSchema,
    /** Absolute. No other file of the Studio or the project holds it. */
    root: Type.String({ pattern: "^/" }),
    /** What a grant opens, and to whom it is given. Fixed by the first registration. */
    scopeId: ScopeIdSchema,
    actorId: ActorIdSchema,
  }),
});
type ProjectEntry = Static<typeof ProjectEntrySchema>;

export interface Project {
  projectId: StudioId<"project">;
  root: string;
  scopeId: StudioId<"scope">;
  actorId: StudioId<"actor">;
  registeredAt: string;
}

const projectLog = numberedLog<ProjectEntry>({ subject: "record of the projects", documentType: "ProjectEntry", schema: ProjectEntrySchema });
const PROJECTS: LogPlace<ProjectEntry> = { path: ".studio/local/projects" };

/** In the order in which they were first registered. */
function projectsOf(entries: readonly ProjectEntry[]): Project[] {
  const projects = new Map<string, Project>();
  for (const { registration: { projectId, root, scopeId, actorId, recordedAt: registeredAt } } of entries) {
    // A project keeps its IDs, and no two have one in common: a grant would open the wrong one.
    if ([...projects.values()].some((other) => new Set([other.projectId === projectId, other.scopeId === scopeId, other.actorId === actorId]).size > 1)) throw projectLog.damaged();
    projects.set(projectId, { projectId, root, scopeId, actorId, registeredAt });
  }
  return [...projects.values()];
}

export async function readProjects(studioRoot: string): Promise<Project[]> {
  return projectsOf(await projectLog.readAll(studioRoot, PROJECTS));
}

/** Where a project is registered, and where it was before, the last place first. */
export async function rootsOf(studioRoot: string, projectId: string): Promise<string[]> {
  const entries = await projectLog.readAll(studioRoot, PROJECTS);
  return [...new Set(entries.flatMap(({ registration }) => (registration.projectId === projectId ? [registration.root] : [])).reverse())];
}

/**
 * Which Studio a folder is that has lost its studio.yaml: each of its projects
 * names it. Null when no project was ever registered there. Another ID would
 * shut all of them out, so when none of them can be asked, that is an error.
 */
export async function identityByProjects(studioRoot: string): Promise<StudioId<"studio"> | null> {
  const projects = await readProjects(studioRoot);
  const found = new Set<StudioId<"studio">>();
  for (const { root, projectId } of projects) {
    const manifest = await readDocumentFile("ProjectManifest", root, PROJECT_FILE, DEFAULT_DECODE_LIMITS.maxBytes, "").catch(() => null);
    if (manifest?.projectId === projectId) found.add(manifest.studioId);
  }
  const [studioId, ...others] = found;
  if (projects.length > 0 && (!studioId || others.length > 0)) {
    throw new StudioError("RECOVERY_REQUIRED", {}, { message: "This folder was a Studio, and has lost its studio.yaml. Its projects would say which one it was, but none of them can be found, or they name several. Bring one of them back to its place, or restore a backup. Nothing was written." });
  }
  return studioId ?? null;
}

/** The one with this ID. That it is not registered here is no secret: it says nothing about any library. */
export function projectIn(projects: readonly Project[], projectId: unknown): Project {
  if (!isId("project", projectId)) throw invalid([{ pointer: "/projectId", rule: "id.invalid" }], "ProjectId");
  const project = projects.find((known) => known.projectId === projectId);
  if (!project) throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "No project with this ID is registered in this Studio." });
  return project;
}
export const readProject = async (studioRoot: string, projectId: unknown): Promise<Project> => projectIn(await readProjects(studioRoot), projectId);

/** The same for what is hidden and what does not exist. */
export const hidden = () => new StudioError("NOT_FOUND_OR_DENIED", {});

/** Left out by mistake, a project must not mean the owner. One that is not registered gets the answer that everybody gets for what they may not see. */
export async function assertReader(studioRoot: string, projectId: StudioId<"project"> | null): Promise<void> {
  if (projectId !== null) await readProject(studioRoot, projectId).catch((error: unknown) => { throw error instanceof StudioError && error.code === "NOT_FOUND_OR_DENIED" ? hidden() : error; });
}

export interface RegisterOptions {
  studioRoot: string;
  /** The project's directory. */
  root: string;
}
export interface Registration {
  /** `unchanged`: it was registered there already, and nothing was written. */
  status: "changed" | "unchanged";
  project: Project;
  /** Where it was registered before; null if nowhere. */
  previousRoot: string | null;
}

async function register(studioRoot: string, projectId: StudioId<"project">, root: string): Promise<Registration> {
  let previousRoot: string | null = null;
  const { isChanged, entries } = await projectLog.change(studioRoot, PROJECTS, (before) => {
    const known = projectsOf(before).find((project) => project.projectId === projectId);
    previousRoot = known?.root ?? null;
    if (previousRoot === root) return null;
    const { scopeId, actorId } = known ?? { scopeId: createId("scope"), actorId: createId("actor") };
    return { registration: { eventId: createId("event"), recordedAt: new Date().toISOString(), projectId, root, scopeId, actorId } };
  });
  return { status: isChanged ? "changed" : "unchanged", project: projectIn(projectsOf(entries), projectId), previousRoot };
}

/** The directory's own path, without links, so that it is known by one name only. */
export const realRoot = async (root: string) => dirname((await resolveInsideRoot(root, PROJECT_FILE)).absolutePath);

/**
 * Makes a project of an existing directory: writes project.yaml, touches
 * nothing else there, and registers it. If it is stopped in between,
 * `registerProject` does the rest.
 */
export async function createProject({ studioRoot, root, name, bindingsFor }: RegisterOptions & { name: string; /** What it wants from the beginning. */ bindingsFor?: (manifest: ProjectManifest) => Promise<Binding[]> }): Promise<Registration & { manifest: ProjectManifest }> {
  const { studioId } = await readStudio(studioRoot);
  // A damaged log stops this before there is a project.yaml.
  await readProjects(studioRoot);
  const empty = parseDocument("ProjectManifest", {
    // The two references are the specification's example (section 9.1). Nothing reads the second yet.
    schemaVersion: 1, projectId: createId("project"), studioId, name, bindings: [], environment: {}, policyRef: DEFAULT_POLICY, runtimeProfileRef: "pi-local",
  });
  const manifest = bindingsFor ? parseDocument("ProjectManifest", { ...empty, bindings: await bindingsFor(empty) }) : empty;
  await createFile(root, PROJECT_FILE, yamlOf("ProjectManifest", manifest));
  return { manifest, ...await register(studioRoot, manifest.projectId, await realRoot(root)) };
}

export function assertOfStudio(manifest: ProjectManifest, studioId: StudioId<"studio">): void {
  if (manifest.studioId !== studioId) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This project belongs to another Studio." });
}

/** Registers a directory whose project.yaml names this Studio, as after cloning it. Safe to repeat. */
export async function registerProject({ studioRoot, root }: RegisterOptions): Promise<Registration & { manifest: ProjectManifest }> {
  const { studioId } = await readStudio(studioRoot);
  const manifest = await readDocumentFile("ProjectManifest", root, PROJECT_FILE, DEFAULT_DECODE_LIMITS.maxBytes, "This is not a project: there is no readable project.yaml.");
  assertOfStudio(manifest, studioId);
  return { manifest, ...await register(studioRoot, manifest.projectId, await realRoot(root)) };
}
