import { existsSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { Type, type Static, type TSchema } from "typebox";
import { Compile } from "typebox/compile";
import type { NoteKind, NoteState } from "@/packages/studio-core/src/context/index";
import type { StudioId } from "@/packages/studio-core/src/index";
import type { CatalogMemory } from "@/packages/studio-core/src/registry/index";
import type { AppliedSkills, BindingChange, BundleOptions, BundleTrial, PreviewApplyOptions, ProjectPreview, PublishBundleOptions, SelectionOptions, SelectionTrial } from "@/packages/studio-core/src/project/index";
import { getAllowedFileRoots } from "./file-access";
import { FileManageError, resolveManagedDirectory } from "./file-manage";
import { listAllSessions, readSessionHeader, resolveSessionPath } from "./session-reader";
import { isExistingPathWithinRoots } from "./path-security";
import { backupJob, dismissBackupJob, startBackupJob, stopBackupJob } from "./studio-backup-job";
import { runContext } from "./studio-context";
import { dismissDoctorJob, doctorJob, startDoctorJob, stopDoctorJob } from "./studio-doctor-job";
import { askStudioTasks, endStudioTasks } from "./studio-tasks";
import { forgetDamage, isDamageKnown } from "./studio-trouble";
import type { KeepOrder, KeepQuery } from "./studio-keep";
import type { SetOrder, SetQuery } from "./studio-workflow";
import type { TaskDetail, TaskOrder, TaskQuery } from "./studio-tasks-child";
import { StudioRequestError, studioErrorStatus, type StudioAnswer } from "./studio-http";
import { isStudioSolverFound, readStudioSettings, studioSolver, writeStudioSettings, type StudioSettings } from "./studio-settings";
import { normalizeWorkspacePath } from "./workspace-settings";

// What the routes below app/api/studio/ do (fork only, docs/agents/studio.md):
// each function reads one request and calls packages/studio-core for it. The
// Studio's path comes from the settings and never from a request, and no answer
// but the settings' own holds a path of this machine.

/** Studio's code, on first use: nothing may load it while Studio is off. */
async function loadCore() {
  const [protocol, registry, project, resolver] = await Promise.all([
    import("@/packages/studio-core/src/index"),
    import("@/packages/studio-core/src/registry/index"),
    import("@/packages/studio-core/src/project/index"),
    import("@/packages/studio-core/src/resolver/index"),
  ]);
  return { ...protocol, ...registry, ...project, ...resolver };
}
type Core = Awaited<ReturnType<typeof loadCore>>;

/** For every route but the settings: while Studio is off there is nothing here. */
export function studioIsOn(): StudioSettings {
  const settings = readStudioSettings();
  if (!settings?.enabled) throw new StudioRequestError(404, "NOT_FOUND_OR_DENIED", "Studio is off.");
  return settings;
}

// Requests

const strict = <T extends Record<string, TSchema>>(properties: T) => Type.Object(properties, { additionalProperties: false });
const Text = Type.String({ minLength: 1, maxLength: 4096 });
/** `<library>/<resource>`; what it has to look like is Studio's to say. */
const Key = Type.String({ minLength: 1, maxLength: 200 });
const Paths = Type.Optional(Type.Array(Text, { maxItems: 20_000 }));
const PLAN = {
  cwd: Text,
  mode: Type.Optional(Type.Union([Type.Literal("install"), Type.Literal("update"), Type.Literal("update-all"), Type.Literal("frozen")])),
  /** With `update`, and only then. */
  targets: Type.Optional(Type.Array(Key, { minItems: 1, maxItems: 1000 })),
  choices: Type.Optional(strict({ keep: Paths, replace: Paths, beside: Paths })),
};
const PreviewRequest = strict(PLAN);
/** Pi's ID of an entry or a session. */
const HostId = Type.String({ minLength: 1, maxLength: 128 });
const Target = strict({ entry: HostId, node: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })) });
const Targets = Type.Array(Target, { maxItems: 500 });
/** What a plan of the next request goes by. */
const TRIAL = { window: Type.Union([Type.Integer({ minimum: 1, maximum: 1e9 }), Type.Null()]), lock: Targets, exclude: Targets };
const VIEW = { leaf: Type.Union([HostId, Type.Null()]), open: Type.Optional(HostId), ...TRIAL };
/** What it has to look like is Studio's to say. */
const NoteId = Type.Unsafe<StudioId<"note">>(Type.String({ minLength: 1, maxLength: 64 }));
const NoteIds = Type.Array(NoteId, { maxItems: 100 });
const Relinking = Type.Optional(strict({ add: NoteIds, remove: NoteIds }));
const NOTE = { note: NoteId, apply: Type.Boolean(), view: Type.Optional(strict(VIEW)) };
/** What a person says in a note. The kinds and states that there are, too, only Studio knows. */
const Words = strict({
  text: Type.Optional(Type.String({ maxLength: 65_536 })), kind: Type.Optional(Type.Union([Type.Unsafe<NoteKind>(Type.String({ maxLength: 32 })), Type.Null()])), state: Type.Optional(Type.Unsafe<NoteState>(Type.String({ maxLength: 32 }))),
  followUp: Type.Optional(Type.Boolean()), supersedes: Relinking, contradicts: Relinking,
});
const Expected = Type.Integer({ minimum: 1 });
const Digest = Type.String({ pattern: "^sha256:[0-9a-f]{64}$" });
const Id = Type.String({ minLength: 1, maxLength: 64 });
const SELECTION = { cwd: Text, selected: Type.Array(strict({ resource: Key, features: Type.Optional(Type.Array(Text, { maxItems: 1000 })), mountPath: Type.Optional(Text) }), { minItems: 1, maxItems: 200 }) };
const FEATURED = strict({ resource: Key, features: Type.Optional(Type.Array(Text, { maxItems: 1000 })) });
/** `bundle`: the one to make a new version of. */
const BUNDLE = { cwd: Text, bundle: Type.Union([Key, Type.Null()]), selected: Type.Array(FEATURED, { minItems: 1, maxItems: 200 }) };
const Said = Type.Optional(Type.String({ minLength: 1, maxLength: 4000 }));
const task = <Action extends TaskQuery["action"], T extends Record<string, TSchema>>(action: Action, properties: T) => strict({ cwd: Text, action: Type.Literal(action), ...properties });
/** What a person decides about a task. `request` is an ID for just this, so that sending it again does it once. */
const order = <Action extends TaskOrder["action"], T extends Record<string, TSchema>>(action: Action, properties: T) => strict({ cwd: Text, request: Type.String({ pattern: "^[\\w-]{16,64}$" }), action: Type.Literal(action), ...properties });
/** As many as a workflow of the library can hold. */
const SEEN_TASKS = Type.Array(strict({ task: Id, revision: Expected }), { minItems: 1, maxItems: 100 });
const TASK_IDS = Type.Array(Id, { minItems: 1, maxItems: 100 });
const Picked = Type.Array(Text, { minItems: 1, maxItems: 1000 });
const FROM = { cwd: Text, attempt: Type.Optional(Id) };
/** What a release can say is Studio's to check. */
const KEEP_WORDS = strict({
  kind: Type.Union([Type.Literal("skill"), Type.Literal("knowledge"), Type.Literal("asset"), Type.Literal("template")]), name: Type.String({ maxLength: 256 }), slug: Type.String({ maxLength: 64 }), description: Type.String({ maxLength: 4096 }), version: Type.String({ maxLength: 256 }),
  entry: Type.String({ maxLength: 1024 }), license: Type.String({ maxLength: 256 }), licenseFile: Type.Union([Text, Type.Null()]),
});
/** `name`: one of the folders in it, and no way out of it. */
const FROM_BACKUP = { folder: Text, name: Type.Optional(Type.String({ pattern: "^[^/\\\\]+$", maxLength: 255 })) };
const Entries = Type.Unsafe<KeepOrder["entries"]>(Type.Array(Type.Union([
  strict({ type: Type.Literal("file"), path: Text, blobDigest: Digest, sizeBytes: Type.Integer({ minimum: 0 }), executable: Type.Boolean() }), strict({ type: Type.Literal("directory"), path: Text }),
]), { minItems: 1, maxItems: 20_000 }));
const REQUESTS = {
  settings: Compile(strict({
    enabled: Type.Optional(Type.Boolean()),
    /** A folder that is a Studio, or with `create` one that becomes one. */
    studioRoot: Type.Optional(Text),
    create: Type.Optional(strict({ name: Text })),
    /** Null goes back to the one that is found without it. */
    solverPath: Type.Optional(Type.Union([Text, Type.Null()])),
  })),
  project: Compile(Type.Union([
    strict({ cwd: Text, action: Type.Literal("create"), name: Text, template: Type.Optional(Key) }),
    strict({ cwd: Text, action: Type.Union([Type.Literal("register"), Type.Literal("recover")]) }),
  ])),
  projects: Compile(Type.Union([strict({ action: Type.Union([Type.Literal("counts"), Type.Literal("list")]) }), strict({ action: Type.Literal("open"), project: Id })])),
  // `apply` has to be said: a request that forgot it must not write.
  bind: Compile(strict({
    cwd: Text, resource: Key, apply: Type.Boolean(),
    range: Type.Optional(Text), isPinned: Type.Optional(Type.Boolean()), features: Type.Optional(Type.Array(Text, { maxItems: 1000 })), mountPath: Type.Optional(Text),
  })),
  unbind: Compile(strict({ cwd: Text, resource: Key, apply: Type.Boolean() })),
  select: Compile(Type.Union([strict({ ...SELECTION, apply: Type.Literal(false) }), strict({ ...SELECTION, apply: Type.Literal(true), digest: Digest })])),
  bundle: Compile(Type.Union([
    strict({ ...BUNDLE, apply: Type.Literal(false) }),
    strict({
      ...BUNDLE, apply: Type.Literal(true), resource: Id, words: strict({ name: Type.String({ maxLength: 256 }), description: Type.String({ maxLength: 4096 }), version: Type.String({ maxLength: 256 }) }),
      parts: Type.Array(strict({ resource: Key, range: Type.String({ minLength: 1, maxLength: 1024 }) }), { minItems: 1, maxItems: 1000 }),
    }),
  ])),
  preview: Compile(PreviewRequest),
  session: Compile(Type.Union([
    strict({ cwd: Text, session: HostId, action: Type.Literal("add"), apply: Type.Boolean(), move: Type.Optional(Type.Boolean()), restart: Type.Optional(Type.Boolean()) }),
    strict({ cwd: Text, session: HostId, action: Type.Literal("view"), ...VIEW }),
    strict({ cwd: Text, session: HostId, action: Type.Literal("entry"), leaf: HostId, entry: HostId, isPartly: Type.Boolean(), ...TRIAL }),
    strict({ cwd: Text, session: HostId, action: Type.Literal("addNote"), ...NOTE, on: Target, change: Words }),
    strict({ cwd: Text, session: HostId, action: Type.Literal("reviseNote"), ...NOTE, expected: Expected, change: Words }),
    strict({ cwd: Text, session: HostId, action: Type.Literal("deleteNote"), ...NOTE, expected: Expected }),
  ])),
  apply: Compile(strict({ ...PLAN, digest: Digest })),
  backup: Compile(Type.Union([
    strict({ action: Type.Literal("status") }), strict({ action: Type.Literal("backup"), to: Text }),
    strict({ action: Type.Literal("look"), ...FROM_BACKUP }), strict({ action: Type.Literal("restore"), ...FROM_BACKUP, into: Text, isPartly: Type.Boolean() }),
    strict({ action: Type.Union([Type.Literal("stop"), Type.Literal("dismiss")]), job: Id }),
  ])),
  doctor: Compile(Type.Union([strict({ action: Type.Union([Type.Literal("status"), Type.Literal("look")]) }), strict({ action: Type.Union([Type.Literal("stop"), Type.Literal("dismiss")]), job: Id })])),
  library: Compile(Type.Union([
    strict({ ...FROM, action: Type.Literal("folder"), folder: Type.String({ maxLength: 4096 }) }),
    strict({ ...FROM, action: Type.Literal("look"), paths: Picked, also: Type.Array(Text, { maxItems: 1000 }), resource: Type.Optional(Type.Union([Key, Type.Null()])) }),
    strict({ ...FROM, action: Type.Literal("file"), path: Text, last: Type.Optional(strict({ resource: Key, version: Type.String({ minLength: 1, maxLength: 256 }), path: Text })) }),
    strict({ ...FROM, action: Type.Literal("publish"), paths: Picked, also: Type.Array(Text, { maxItems: 1000 }), resource: Id, library: Type.Union([Id, Type.Null()]), isNew: Type.Boolean(), words: KEEP_WORDS, entries: Entries, basis: Digest, within: Type.Optional(Type.String({ maxLength: 1024 })) }),
  ])),
  workflow: Compile(Type.Union([
    strict({ cwd: Text, action: Type.Literal("look"), tasks: TASK_IDS, resource: Type.Optional(Type.Union([Key, Type.Null()])) }), strict({ cwd: Text, action: Type.Literal("read"), resource: Key, version: Type.String({ minLength: 1, maxLength: 256 }) }),
    strict({
      cwd: Text, action: Type.Literal("publish"), tasks: TASK_IDS, target: Type.Union([Key, Type.Null()]), resource: Id, tree: Digest, basis: Digest, leaveOut: Type.Boolean(),
      words: strict({ name: Type.String({ maxLength: 256 }), description: Type.String({ maxLength: 4096 }), version: Type.String({ maxLength: 256 }) }),
    }),
  ])),
  tasks: Compile(Type.Union([
    task("list", {}), task("task", { task: Id }), task("changes", { attempt: Id, path: Type.Optional(Text) }), task("output", { attempt: Id, criterion: Id }), task("merge", { attempt: Id }),
    task("plan", { tasks: SEEN_TASKS, model: Text }), task("upgrade", { apply: Type.Boolean() }),
    order("write", { task: Id, revision: Type.Union([Expected, Type.Null()]), content: Type.Unsafe<Extract<TaskOrder, { action: "write" }>["content"]>(Type.Record(Type.String({ maxLength: 32 }), Type.Unknown())), origin: Type.Optional(strict({ session: HostId, entry: Type.Union([HostId, Type.Null()]) })) }),
    order("start", { tasks: SEEN_TASKS, model: Text, digest: Digest }), order("use", { resource: Key, version: Type.String({ minLength: 1, maxLength: 256 }) }),
    order("answer", { question: Id, digest: Digest, answer: Type.Union([Type.Literal("once"), Type.Literal("run"), Type.Literal("no")]), note: Said }),
    order("judge", { attempt: Id, digest: Digest, criterion: Id, isPassed: Type.Boolean(), note: Said }),
    order("check", { attempt: Id, digest: Digest, revision: Expected, criterion: Id }), order("stopCheck", { attempt: Id }), order("accept", { attempt: Id, digest: Digest, revision: Expected }),
    order("sendBack", { attempt: Id, digest: Type.Optional(Digest), revision: Expected, note: Type.String({ minLength: 1, maxLength: 4000 }), goesOn: Type.Boolean() }),
    order("goOn", { workflow: Id, again: Type.Optional(strict({ task: Id, after: Type.Union([Id, Type.Null()]) })) }), order("pause", { workflow: Id }), order("cancel", { workflow: Id }), order("giveUp", { task: Id, revision: Expected }),
  ])),
};

function badRequest(message: string, pointer = "", rule = "request.invalid"): StudioRequestError {
  return new StudioRequestError(400, "INVALID_SCHEMA", message, { issues: [{ pointer: pointer.slice(0, 512), rule }] });
}

function parse<T>(validator: { Check(value: unknown): value is T; Errors(value: unknown): Iterable<{ instancePath: string }> }, body: unknown): T {
  if (validator.Check(body)) return body;
  const [first] = validator.Errors(body);
  throw badRequest("The request is not one that this route takes.", first?.instancePath);
}

/** The project's folder, without links, if it is one that Pi Web may change files in. */
async function projectFolder(cwd: string | null | undefined): Promise<string> {
  if (!cwd) throw badRequest("cwd required", "/cwd");
  if (!isAbsolute(cwd)) throw badRequest("cwd must be an absolute path", "/cwd");
  try {
    return resolveManagedDirectory(cwd, await getAllowedFileRoots());
  } catch (error) {
    if (!(error instanceof FileManageError)) throw error;
    if (error.status === 404) throw new StudioRequestError(404, "NOT_FOUND_OR_DENIED", error.message);
    if (error.status === 403) throw new StudioRequestError(403, "PERMISSION_DENIED", error.message, { reason: "policy" });
    throw badRequest(error.message, "/cwd");
  }
}

/** Studio's code and the Studio of the settings, once that is known to be one: everything below a wrong path would be made as if it were new. */
async function openStudio({ studioRoot }: StudioSettings) {
  const core = await loadCore();
  const studio = await core.readStudio(studioRoot).catch((cause: unknown) => {
    if (core.toStudioError(cause).code !== "NOT_FOUND_OR_DENIED") throw cause;
    throw new core.StudioError("SOURCE_UNAVAILABLE", { reason: "unreachable" }, { message: "The Studio's folder is not there, or is no Studio any more. Choose it again in the settings.", cause });
  });
  return { core, studio, catalog: { studioRoot, store: core.openDiskStore(studioRoot) } };
}

/** The same with the project in `cwd`, which has to be one of this Studio. */
async function openProject(settings: StudioSettings, cwd: string | null | undefined) {
  const directory = await projectFolder(cwd);
  const { core, catalog } = await openStudio(settings);
  const located = await core.locateProject({ studioRoot: settings.studioRoot, directory });
  if (located.state === "otherStudio") throw new core.StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This project belongs to another Studio." });
  if (located.state === "none" || located.state === "unregistered") {
    throw new core.StudioError("NOT_FOUND_OR_DENIED", {}, { message: located.state === "none" ? "This folder is not a project." : "This project is not registered in this Studio." });
  }
  // Always the folder that was asked for: the registered one may be another, which nobody allowed here.
  return { core, state: located.state, place: { ...catalog, projectId: located.projectId, at: directory } };
}

// Settings

/** The one answer with paths of this machine: those that the person typed. */
export async function studioSettingsView() {
  const settings = readStudioSettings();
  const solver = studioSolver(settings);
  const view = {
    enabled: settings?.enabled ?? false, studioRoot: settings?.studioRoot ?? null, solverPath: settings?.solverPath ?? null,
    solver: { from: solver.from, isFound: isStudioSolverFound(solver) },
  };
  if (!settings?.enabled) return { ...view, studio: null };
  try {
    const { studio: { studioId, name } } = await openStudio(settings);
    return { ...view, studio: { studioId, name } };
  } catch (error) {
    const { toStudioError } = await loadCore();
    return { ...view, studio: null, studioError: toStudioError(error).toPublic() };
  }
}

export async function changeStudioSettings(body: unknown) {
  const request = parse(REQUESTS.settings, body);
  const before = readStudioSettings();
  const folder = (text: string, pointer: string) => {
    const path = normalizeWorkspacePath(text);
    if (!path) throw badRequest("The path must be absolute.", pointer);
    return path;
  };
  const changes: Partial<StudioSettings> = {};
  if (request.enabled !== undefined) changes.enabled = request.enabled;
  if (request.studioRoot !== undefined) changes.studioRoot = folder(request.studioRoot, "/studioRoot");
  if (request.solverPath !== undefined) changes.solverPath = request.solverPath === null ? undefined : folder(request.solverPath, "/solverPath");
  if (request.create && !changes.studioRoot) throw badRequest("A new Studio needs a folder.", "/studioRoot");
  const studioRoot = changes.studioRoot ?? before?.studioRoot;
  // Nothing was chosen, so there is nothing to keep.
  if (!studioRoot && !request.enabled && !changes.solverPath) return studioSettingsView();
  if (!studioRoot) throw badRequest("Choose the Studio's folder first.", "/studioRoot");

  // Switching off, or naming a solver, works whatever has become of the folder.
  if (request.create) await (await loadCore()).initStudio({ path: studioRoot, name: request.create.name });
  else if (changes.studioRoot || (request.enabled && !before?.enabled)) await (await loadCore()).readStudio(studioRoot);
  // Read again: another request may have changed the rest meanwhile.
  writeStudioSettings({ enabled: false, studioRoot, ...readStudioSettings(), ...changes });
  if (request.enabled === false || changes.studioRoot) endStudioTasks();
  if (changes.studioRoot) {
    // What was found in the one before says nothing about this one.
    forgetDamage();
    const looked = doctorJob()?.id;
    if (looked) { stopDoctorJob(looked); dismissDoctorJob(looked); }
  }
  return studioSettingsView();
}

// Projects

export interface OfferedTemplate { key: string; name: string; description: string }

export async function studioProject(settings: StudioSettings, cwd: string | null): Promise<object> {
  const directory = await projectFolder(cwd);
  const { core, catalog } = await openStudio(settings);
  const located = await core.locateProject({ ...catalog, directory });
  if (located.state === "none") {
    // What it could begin with, for the page that offers to make it one. A library that cannot be read is no reason not to.
    const templates = (await core.listTemplates(catalog).catch(() => [])).map(({ libraryId, resourceId, name, description }): OfferedTemplate => ({ key: core.formatResourceKey({ libraryId, resourceId }), name, description }));
    return { ...located, ...(templates.length > 0 ? { templates } : {}) };
  }
  if (located.state !== "ready" && located.state !== "elsewhere") return located;
  return { ...located, ...await core.readProjectOverview({ ...catalog, projectId: located.projectId, directory }) };
}

export async function changeStudioProject(settings: StudioSettings, body: unknown): Promise<object> {
  const request = parse(REQUESTS.project, body);
  if (request.action === "recover") {
    const { core, place } = await openProject(settings, request.cwd);
    return core.recoverProject(place);
  }
  const root = await projectFolder(request.cwd);
  const { core, catalog } = await openStudio(settings);
  const { studioRoot } = catalog;
  const create = ({ name, template }: { name: string; template?: string }) => (template === undefined ? core.createProject({ studioRoot, root, name }) : core.createProjectFrom({ ...catalog, root, name, template: core.parseResourceKey(template) }));
  const { status, project: { projectId }, previousRoot } = await (request.action === "create" ? create(request) : core.registerProject({ studioRoot, root }));
  // Where it was before is a path, so only whether it was.
  return { status, projectId, wasElsewhere: previousRoot !== null && status === "changed" };
}

/** `new`: Pi Web may not look into its folder until the person opens it. */
export interface NamedProject { id: string; name: string; state: "ready" | "new" | "gone" | "unreadable" }

/** All projects of this Studio (M5-ADR-0075), which no route for one of them tells of. */
export async function studioProjects(settings: StudioSettings, body: unknown): Promise<StudioAnswer> {
  const request = parse(REQUESTS.projects, body);
  const { core, catalog: { studioRoot } } = await openStudio(settings);
  if (request.action === "counts") return { body: await askStudioTasks({ counts: true, studioRoot }) };
  const projects = await core.listProjects(studioRoot);
  if (request.action === "open") {
    const found = projects.find(({ projectId }) => projectId === request.project);
    if (!found || found.state === "gone") throw new core.StudioError("NOT_FOUND_OR_DENIED", {});
    return { body: { cwd: await folderAsKnown(found.root) } };
  }
  const allowed = await getAllowedFileRoots();
  return { body: projects.map(({ projectId: id, name, root, state }): NamedProject => (
    // One that does not say its name is known by that of its folder.
    { id, name: name ?? basename(root), state: state === "there" ? isExistingPathWithinRoots(root, allowed) ? "ready" : "new" : state }
  )) };
}
/** As the chats that ran there spell it: with another spelling Pi Web would take it for another folder. */
async function folderAsKnown(root: string): Promise<string> {
  const known = new Set((await listAllSessions()).map(({ cwd }) => cwd));
  return known.has(root) ? root : [...known].find((cwd) => orNull(() => realpathSync(cwd)) === root) ?? root;
}

// Resources

export async function studioResources(settings: StudioSettings, query: URLSearchParams): Promise<object> {
  const { core, place: { studioRoot, store, projectId } } = await openProject(settings, query.get("cwd"));
  const kind = core.RESOURCE_KINDS.find((known) => known === query.get("kind"));
  if (query.get("kind") && !kind) throw badRequest("There is no such kind of resource.", "/kind");
  return core.searchRegistry({ studioRoot, store, projectId, text: query.get("q")?.trim() || undefined, kind });
}

const MAX_TEXT_BYTES = 256 * 1024;

export async function studioRelease(settings: StudioSettings, name: { library: string; resource: string; version: string }, query: URLSearchParams): Promise<object> {
  const { core, place: { studioRoot, store, projectId, at: directory } } = await openProject(settings, query.get("cwd"));
  const release = { ...core.parseResourceKey(`${name.library}/${name.resource}`), version: name.version };
  const { record, lifecycle, source, manifest, tree, read } = await core.openRelease({ studioRoot, store, projectId, release });
  const path = query.get("file");
  if (path === null) return { record, lifecycle, source, manifest, tree, needs: await core.readNeeds({ studioRoot, store, projectId, directory, memory: lastCatalog }, manifest) };

  const entry = tree.entries.find((known) => known.path === path);
  if (entry?.type !== "file") throw new core.StudioError("NOT_FOUND_OR_DENIED", {});
  if (entry.sizeBytes > MAX_TEXT_BYTES) throw new core.StudioError("BUDGET_EXCEEDED", { dimension: "file.sizeBytes" }, { message: "This file is too large to show here." });
  const chunks: Uint8Array[] = [];
  for await (const chunk of read(path)) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  try {
    if (bytes.includes(0)) throw new TypeError("binary");
    return { file: { path, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) } };
  } catch (cause) {
    throw new core.StudioError("UNSUPPORTED_CAPABILITY", { capability: "file.text" }, { message: "This file is not text.", cause });
  }
}

// Bindings

/** A change that Studio would have to guess at is refused with 409, and with the YAML for a person to put in. */
const bindingAnswer = ({ error, ...change }: BindingChange & { slug?: string; kind?: string }): StudioAnswer => (error ? { status: studioErrorStatus(error), body: { error, change } } : { body: change });

export async function bindStudioResource(settings: StudioSettings, body: unknown): Promise<StudioAnswer> {
  const { cwd, resource, ...given } = parse(REQUESTS.bind, body);
  const { core, place } = await openProject(settings, cwd);
  return bindingAnswer(await core.bindResource({ ...place, ...given, target: core.parseResourceKey(resource) }));
}

export async function unbindStudioResource(settings: StudioSettings, body: unknown): Promise<StudioAnswer> {
  const { cwd, resource, apply } = parse(REQUESTS.unbind, body);
  const { core, place } = await openProject(settings, cwd);
  return bindingAnswer(await core.unbindResource({ ...place, apply, target: core.parseResourceKey(resource) }));
}

/** Trials come one after the other, and each would read the whole catalog again. */
const lastCatalog: CatalogMemory = {};

/** What a trial says, without the lock that it came to: of what is chosen and comes along, also what a person should see before having it. */
const trialBody = ({ digest, present, refused, chosen, along, offered, names, problems, releases, result }: SelectionTrial) => {
  const told = new Set([...chosen, ...along].map(({ resource: { libraryId, resourceId } }) => `${libraryId}/${resourceId}`));
  return {
    digest, present, refused, chosen, along, offered, names, problems, releases: summariesOf(releases).filter(({ libraryId, resourceId }) => told.has(`${libraryId}/${resourceId}`)),
    failure: result.status === "failed" ? result : null,
  };
};

/**
 * Several resources at once (M5-ADR-0073): what they come to, which ends with
 * the request, or binding all of them, which does not. Whoever does not get the
 * answer to that sends the same again: once they are bound it is `unchanged`.
 */
export async function selectStudioResources(settings: StudioSettings, body: unknown, signal: AbortSignal): Promise<StudioAnswer> {
  const { cwd, selected, ...request } = parse(REQUESTS.select, body);
  const { core, place } = await openProject(settings, cwd);
  const options: SelectionOptions = {
    ...place, memory: lastCatalog, solver: core.processSolver({ command: studioSolver(settings).path }),
    selected: selected.map(({ resource, ...given }) => ({ ...given, target: core.parseResourceKey(resource) })),
  };
  if (!request.apply) {
    const trial = trialBody(await core.trySelection({ ...options, signal }));
    return trial.failure ? { status: 422, body: { error: trial.failure.error, ...trial } } : { body: trial };
  }
  const { status, error, yaml } = await core.addSelection({ ...options, digest: request.digest });
  return error ? { status: studioErrorStatus(error), body: { error, change: { status, yaml } } } : { body: { status } };
}

/**
 * Several resources as one (M6-ADR-0078): what the bundle would be, which ends
 * with the request, or publishing it, which does not and may be sent again:
 * the ID of the resource and its version make it one of a kind.
 */
export async function bundleStudioResources(settings: StudioSettings, body: unknown, signal: AbortSignal): Promise<StudioAnswer> {
  const { cwd, bundle, selected, ...request } = parse(REQUESTS.bundle, body);
  const { core, place } = await openProject(settings, cwd);
  const options: BundleOptions = {
    ...place, memory: lastCatalog, solver: core.processSolver({ command: studioSolver(settings).path }), bundle: bundle === null ? null : core.parseResourceKey(bundle),
    selected: selected.map(({ resource, features }) => ({ target: core.parseResourceKey(resource), features })),
  };
  if (!request.apply) {
    const trial = await core.tryBundle({ ...options, signal });
    const answer = { ...trialBody(trial), bundle: bundleBody(trial) };
    return answer.failure ? { status: 422, body: { error: answer.failure.error, ...answer } } : { body: answer };
  }
  const parts = request.parts.map(({ resource, range }) => ({ resource: core.parseResourceKey(resource), range }));
  const { status, record } = await core.publishBundle({ ...options, parts, words: request.words, resourceId: request.resource as PublishBundleOptions["resourceId"] });
  return { body: { status, resource: core.formatResourceKey(record), version: record.version } };
}
const bundleBody = ({ parts, last, next }: BundleTrial) => ({ parts, last, next });

// Plans

async function planOptions(settings: StudioSettings, { cwd, mode = "install", targets, choices }: Static<typeof PreviewRequest>) {
  if ((mode === "update") !== (targets !== undefined)) throw badRequest("The mode update needs targets, and no other mode takes any.", "/targets");
  const { core, place } = await openProject(settings, cwd);
  const options: PreviewApplyOptions = {
    ...place, choices, solver: core.processSolver({ command: studioSolver(settings).path }),
    mode: mode === "update" ? { type: mode, targets: targets!.map((key) => core.parseResourceKey(key)) } : { type: mode === "update-all" ? "updateAll" : mode },
  };
  return { core, options };
}

/** As `studio resolve --preview --json`, and of each chosen release what a person should see before using it. */
const previewBody = ({ result, slugs, problems, plan, releases }: ProjectPreview) => ({ result, slugs, problems, plan, releases: summariesOf(releases) });
function summariesOf(releases: ProjectPreview["releases"]) {
  return releases.map(({ lifecycle, manifest: { identity: { libraryId, resourceId }, version, metadata: { name }, license, permissionsRequested } }) => ({ libraryId, resourceId, version, name, lifecycle, license, permissionsRequested }));
}

export async function previewStudioPlan(settings: StudioSettings, body: unknown): Promise<StudioAnswer> {
  const { core, options } = await planOptions(settings, parse(REQUESTS.preview, body));
  const preview = await core.previewApply(options);
  const { result } = preview;
  // Whatever the code: a policy that says no to a release is no refusal of this request.
  return result.status === "failed" ? { status: 422, body: { error: result.error, ...previewBody(preview) } } : { body: previewBody(preview) };
}

/**
 * Does what a preview showed. The request's signal is not passed on, so an
 * apply whose page has gone away ends as any other. Whoever does not get the
 * answer sends the same again: a plan that was applied is `unchanged`.
 */
export async function applyStudioPlan(settings: StudioSettings, body: unknown): Promise<StudioAnswer> {
  const { digest, ...request } = parse(REQUESTS.apply, body);
  const { core, options } = await planOptions(settings, request);
  const { status, recovery, replaced, generationId, preview } = await core.applyPlan({ ...options, planDigest: digest });
  const areSkillsChanged = status === "applied" && await changesSkills(core, options, preview);
  return { body: { status, recovery, replaced, generationId, areSkillsChanged, ...previewBody(preview) } };
}

/** Whether what was applied gives an agent other Skills than before (`readStudioSkills`). */
async function changesSkills(core: Core, { studioRoot, store }: PreviewApplyOptions, { result, plan, releases }: ProjectPreview): Promise<boolean> {
  if (result.status !== "resolved" || !plan) return false;
  const made = new Set(plan.directories.filter(({ state }) => state !== "sound").map(({ instanceId }) => instanceId));
  const skills = new Set(releases.filter(({ manifest }) => manifest.kind === "skill").map(({ manifest }) => core.formatResourceKey(manifest.identity)));
  if (result.lock.instances.some((instance) => made.has(instance.instanceId) && skills.has(core.formatResourceKey(instance)))) return true;
  for (const { resource, change, from } of result.changes) {
    if (change !== "removed" || !from) continue;
    // As the Studio's owner, since the project may have lost the right to read it. Only its kind is used.
    const kind = await core.openRelease({ studioRoot, store, projectId: null, release: { ...resource, version: from } }).then(({ manifest }) => manifest.kind, () => null);
    if (kind === "skill") return true;
  }
  return false;
}

// Sessions

const orNull = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};
/** The file of a chat that ran in this folder. Null when it is not there any more, or cannot be read. */
async function sessionFile(session: string, directory: string): Promise<string | null> {
  const path = await resolveSessionPath(session);
  const header = path === null ? null : orNull(() => readSessionHeader(path));
  if (path === null || !header) return null;
  if (orNull(() => realpathSync(header.cwd)) !== directory) throw new StudioRequestError(404, "NOT_FOUND_OR_DENIED", "Not found, or access is not allowed.");
  return path;
}

/**
 * What Studio knows of an open chat, always asked for the project in its
 * folder. The work is done in a process of its own (`lib/studio-context.ts`),
 * which ends with the request, unless a person's change is being written.
 */
export async function studioSession(settings: StudioSettings, body: unknown, signal: AbortSignal): Promise<StudioAnswer> {
  const { cwd, session: hostSessionId, ...request } = parse(REQUESTS.session, body);
  const { place: { studioRoot, projectId, at } } = await openProject(settings, cwd);
  const path = await sessionFile(hostSessionId, at);
  return { body: await runContext({ ...request, studioRoot, projectId, hostSessionId, path }, request.action === "view" || request.action === "entry" ? signal : undefined) };
}

// Tasks

/** The folder from which npm starts Studio's command line. */
const commandLineHome = () => join(process.cwd(), "packages", "studio-core");
const elsewhere = () => new StudioRequestError(409, "DIRTY_CONFLICT", "The tasks of this project belong to the folder in which it is registered.", { issues: [{ pointer: "", rule: "project.elsewhere" }] });

/**
 * The tasks of the project in this folder, and what a person decides about
 * them. All of it is done in a process of its own (`lib/studio-tasks.ts`).
 */
export async function studioTasks(settings: StudioSettings, body: unknown): Promise<StudioAnswer> {
  const { cwd, ...request } = parse(REQUESTS.tasks, body);
  const { state, place: { studioRoot, projectId, at } } = await openProject(settings, cwd);
  // An attempt begins from the folder where the project is registered, and nobody may have allowed that one here.
  if (state === "elsewhere") throw elsewhere();
  // A chat of another folder is not named in a task of this one. One that is gone meanwhile is.
  if (request.action === "write" && request.origin) await sessionFile(request.origin.session, at);
  const answer = await askStudioTasks({ ...request, studioRoot, projectId, root: at, ...(request.action === "task" ? { home: commandLineHome() } : {}) });
  if (request.action !== "task") return { body: answer };
  const detail = JSON.parse(answer) as TaskDetail;
  const chats = new Set([...detail.chats.map(({ session }) => session), ...(detail.origin ? [detail.origin.session] : [])]);
  const gone: string[] = [];
  for (const session of chats) if (!await isChatThere(session)) gone.push(session);
  return { body: { ...detail, gone } };
}
/** The place that is known may be that of a file which was deleted elsewhere. */
async function isChatThere(session: string): Promise<boolean> {
  const path = await resolveSessionPath(session);
  return path !== null && existsSync(path);
}

// From a project into the library

/**
 * Files of the project in this folder, or of a result of it that a person has
 * accepted, and publishing them (M5-ADR-0070). It is done beside the server.
 * Looking ends with the request; publishing goes on, and may be sent again.
 */
export async function studioKeep(settings: StudioSettings, body: unknown, signal: AbortSignal): Promise<StudioAnswer> {
  const { cwd, ...keep } = parse(REQUESTS.library, body) as (KeepQuery | KeepOrder) & { cwd: string };
  const { state, place: { studioRoot, projectId, at } } = await openProject(settings, cwd);
  if (keep.attempt !== undefined && state === "elsewhere") throw elsewhere();
  return { body: await askStudioTasks({ keep, studioRoot, projectId, root: at }, undefined, keep.action === "publish" ? undefined : signal) };
}

/**
 * Tasks of the project in this folder as a workflow of the library, and what
 * one holds (M6-ADR-0079). It is done beside the server, as what goes from the
 * project into the library: publishing goes on, and may be sent again.
 */
export async function studioWorkflow(settings: StudioSettings, body: unknown, signal: AbortSignal): Promise<StudioAnswer> {
  const { cwd, ...set } = parse(REQUESTS.workflow, body) as (SetQuery | SetOrder) & { cwd: string };
  const { state, place: { studioRoot, projectId, at } } = await openProject(settings, cwd);
  if (set.action !== "read" && state === "elsewhere") throw elsewhere();
  return { body: await askStudioTasks({ set, studioRoot, projectId, root: at }, undefined, set.action === "publish" ? undefined : signal) };
}

// The whole Studio

/** Backing it up and putting it back. Only `backup` needs a Studio that is switched on. */
export async function studioBackup(body: unknown): Promise<StudioAnswer> {
  const request = parse(REQUESTS.backup, body);
  const settings = readStudioSettings();
  const folder = (text: string, pointer: string) => {
    const path = normalizeWorkspacePath(text);
    if (!path) throw badRequest("The path must be absolute.", pointer);
    return path;
  };
  switch (request.action) {
    case "status": break;
    case "backup": {
      const { studioRoot } = studioIsOn();
      startBackupJob({ job: "backup", studioRoot, to: folder(request.to, "/to") });
      break;
    }
    case "look":
    case "restore": {
      const from = { studioRoot: settings?.studioRoot ?? null, folder: folder(request.folder, "/folder"), ...(request.name === undefined ? {} : { name: request.name }) };
      startBackupJob(request.action === "look" ? { job: "look", ...from } : { job: "restore", ...from, into: folder(request.into, "/into"), isPartly: request.isPartly });
      break;
    }
    case "stop": stopBackupJob(request.job); break;
    case "dismiss": dismissBackupJob(request.job); break;
  }
  return { body: { job: backupJob(), last: settings?.enabled ? await lastBackupOf(settings.studioRoot) : null } };
}

/** Looks at all of it, when the person asks for it. */
export function studioDoctor(settings: StudioSettings, body: unknown): StudioAnswer {
  const request = parse(REQUESTS.doctor, body);
  if (request.action === "look") startDoctorJob({ job: "doctor", studioRoot: settings.studioRoot, solverPath: studioSolver(settings).path, verify: true, home: commandLineHome() });
  if (request.action === "stop") stopDoctorJob(request.job);
  if (request.action === "dismiss") dismissDoctorJob(request.job);
  // Nothing was ever written there, or all of it is gone: nobody can tell, so the settings say just that.
  return { body: { job: doctorJob(), isDoubtful: isDamageKnown(settings.studioRoot), isEmpty: existsSync(join(settings.studioRoot, "studio.yaml")) && !existsSync(join(settings.studioRoot, ".studio")) } };
}

/** Null also when it cannot be read: that is no reason not to make another. */
async function lastBackupOf(studioRoot: string) {
  await loadCore();
  // Not all of `backup/`, which would bring the databases of the chats and tasks into this process.
  const { lastBackup } = await import("@/packages/studio-core/src/backup/record");
  const last = await lastBackup(studioRoot).catch(() => null);
  return last && { folder: last.folder, startedAt: last.startedAt, sizeBytes: last.sizeBytes };
}

// Skills

/** The Skills that are applied in a session's folder (`lib/studio-skills.ts`). Null when it is no project of this Studio. */
export async function readStudioSkills(settings: StudioSettings, cwd: string, signal: AbortSignal): Promise<AppliedSkills | null> {
  const { core, catalog } = await openStudio(settings);
  const located = await core.locateProject({ ...catalog, directory: cwd });
  if (located.state !== "ready" && located.state !== "elsewhere") return null;
  return core.readAppliedSkills({ ...catalog, projectId: located.projectId, directory: cwd, signal });
}
