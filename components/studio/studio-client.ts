import type { BindingChange, BindingOverview, BundleTrial, BundleWords, ConflictChoices, FileOperation, LocatedProject, NeededResource, ProjectOverview, ProjectPlan, SelectionTrial } from "@/packages/studio-core/src/project/index";
import type { PublicError, ReleaseRecord, ResourceManifest, TreeManifest } from "@/packages/studio-core/src/index";
import type { FoundResource, SearchReport } from "@/packages/studio-core/src/registry/index";
import type { Lifecycle, ResolveResult } from "@/packages/studio-core/src/resolver/index";
import type { NamedProject, OfferedTemplate } from "@/lib/studio-service";
import type { ProjectCount, SeenTask, TaskDetail, TaskDone, TaskFile, TaskMerge, TaskOrder, TaskPlan, TaskQuery, TasksView, TaskUpgrade } from "@/lib/studio-tasks-child";
import type { BackupJobView } from "@/lib/studio-backup-job";
import type { DoctorJobView } from "@/lib/studio-doctor-job";
import type { KeepDone, KeepFile, KeepFolder, KeepLook, KeepOrder, KeepQuery } from "@/lib/studio-keep";
import type { SetFinding, SetLook, SetOrder, SetQuery, SetView, SetWords } from "@/lib/studio-workflow";
import type { ContextAnswer, ContextEntry, NoteAnswer, NoteFarewell, NoteRequest, Trial, ViewOf } from "@/lib/studio-context-child";
import { fittingChoices, isChoiceError, type Choices } from "./studio-view";

// Every request of the Studio tab and its settings (docs/agents/studio.md).
// Types only from studio-core: its code belongs to the server.

export type { NamedProject, ProjectCount };
export type { KeepDone, KeepFile, KeepFolder, KeepLook, KeepOrder, ViewOf };
export type { Passage, PlannedTask, SeenTask, TaskCheck, TaskCommand, TaskDetail, TaskDone, TaskFile, TaskMerge, TaskOrder, TaskPlan, TaskQuestion, TaskRow, TasksView } from "@/lib/studio-tasks-child";
export type { SetFinding, SetLook, SetView, SetWords };
export type TaskContent = TaskDetail["content"];
export type { BindingOverview, BundleWords, FileOperation, FoundResource, NeededResource, OfferedTemplate, ProjectOverview, ProjectPlan, SearchReport };

export interface StudioSettingsView {
  enabled: boolean;
  studioRoot: string | null;
  solverPath: string | null;
  solver: { from: "settings" | "environment" | "checkout"; isFound: boolean };
  studio: { studioId: string; name: string } | null;
  studioError?: PublicError;
}
export interface StudioSettingsChange {
  enabled?: boolean;
  studioRoot?: string;
  create?: { name: string };
}

export type StudioProject =
  | (Extract<LocatedProject, { state: "none" }> & { /** That the folder could begin with. Only when there are any. */ templates?: OfferedTemplate[] })
  | Exclude<LocatedProject, { state: "elsewhere" | "ready" | "none" }>
  | ({ state: "elsewhere" | "ready"; projectId: string; name: string } & ProjectOverview);
export type ReadyProject = Extract<StudioProject, { bindings: unknown }>;

export interface ReleaseSummary {
  libraryId: string;
  resourceId: string;
  version: string;
  name: string;
  lifecycle: Lifecycle;
  license: ResourceManifest["license"];
  permissionsRequested: string[];
}
export interface StudioPreview {
  result: ResolveResult;
  /** By `<libraryId>/<resourceId>`. */
  slugs: Record<string, string>;
  problems: ProjectOverview["problems"];
  plan: ProjectPlan | null;
  releases: ReleaseSummary[];
}
/** What to do: bring in what is missing, or move these to their best release as well. */
export type PlanIntent = { mode: "install" } | { mode: "update"; targets: string[] };
export type PlanRequest = PlanIntent & { cwd: string; choices?: ConflictChoices };
export type ApplyRequest = PlanRequest & { digest: string };
export interface ApplyAnswer {
  status: "applied" | "unchanged";
  generationId: string;
  replaced: string | null;
  /** Whether a chat that starts now has other Skills from here than one that is open. */
  areSkillsChanged: boolean;
}

export interface StudioRelease {
  record: ReleaseRecord;
  lifecycle: Lifecycle;
  manifest: ResourceManifest;
  tree: TreeManifest;
  needs: NeededResource[];
}
export interface BindRequest {
  cwd: string;
  resource: string;
  range?: string;
  isPinned?: boolean;
  features?: string[];
  mountPath?: string;
}

/** Several resources at once: what they come to, or adding exactly what a trial showed. */
export interface SelectRequest {
  cwd: string;
  selected: { resource: string; features?: string[]; mountPath?: string }[];
}
export interface SelectTrial extends Pick<SelectionTrial, "digest" | "present" | "refused" | "chosen" | "along" | "offered" | "names" | "problems"> {
  /** Of what is chosen and what comes along. */
  releases: ReleaseSummary[];
  failure: Extract<ResolveResult, { status: "failed" }> | null;
}

/** Several as one: what the bundle would be, or publishing exactly that. `bundle`: the one to make a new version of. */
export interface BundleRequest {
  cwd: string;
  bundle: string | null;
  selected: { resource: string; features?: string[] }[];
}
export interface BundleOrder extends Omit<BundleRequest, "cwd"> {
  action: "bundle";
  /** The ID of the bundle, which for a new one the page has made up. */
  resource: string;
  words: BundleWords;
  parts: { resource: string; range: string }[];
}
/** Tasks as a workflow: publishing exactly what a look has shown. */
export type WorkflowOrder = Omit<SetOrder, "action"> & { action: "workflow" };
export type BundleAnswer = SelectTrial & { bundle: Pick<BundleTrial, "parts" | "last" | "next"> };

/** `session`: Pi's ID of the open chat. */
interface ChatRequest { cwd: string; session: string }
/** What one action takes, apart from its name and from what every request here has. */
type Of<Action extends NoteRequest["action"], Said extends string = "apply"> = ChatRequest & Omit<Extract<NoteRequest, { action: Action }>, "action" | Said>;

/** Studio's own error, or one of the way there: `NETWORK` for no answer at all, `HTTP` for one that is not Studio's. */
export interface ClientError {
  code: PublicError["code"] | "NETWORK" | "HTTP";
  message: string;
  details?: object;
}
export class StudioCallError extends Error {
  constructor(readonly status: number, readonly error: ClientError, readonly body: unknown = null) {
    super(error.message);
  }
}
export const asClientError = (cause: unknown): ClientError => (cause instanceof StudioCallError ? cause.error : { code: "HTTP", message: cause instanceof Error ? cause.message : String(cause) });

async function call<T>(path: string, init?: { method: "POST" | "PUT"; body: object; signal?: AbortSignal }): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`/api/studio/${path}`, {
      cache: "no-store",
      ...(init ? { method: init.method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body), signal: init.signal } : {}),
    });
    text = await response.text();
  } catch (cause) {
    throw new StudioCallError(0, { code: "NETWORK", message: cause instanceof Error ? cause.message : String(cause) });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new StudioCallError(response.status, { code: "HTTP", message: `HTTP ${response.status}` });
  }
  if (response.ok) return body as T;
  const error = (body as { error?: ClientError | string } | null)?.error;
  throw new StudioCallError(response.status, typeof error === "object" ? error : { code: "HTTP", message: error ?? `HTTP ${response.status}` }, body);
}

const post = <T>(path: string, body: object, signal?: AbortSignal) => call<T>(path, { method: "POST", body, signal });
/** A trial that does not work out is an answer, too. */
const trial = <T extends SelectTrial>(path: string, body: object, signal: AbortSignal) => post<T>(path, { ...body, apply: false }, signal).catch((cause: unknown): T => {
  const answer = cause instanceof StudioCallError ? cause.body as Partial<T> | null : null;
  if (answer?.failure) return answer as T;
  throw cause;
});
const query = (values: Record<string, string>) => new URLSearchParams(values).toString();

export const studioApi = {
  settings: () => call<StudioSettingsView>("settings"),
  changeSettings: (body: StudioSettingsChange) => call<StudioSettingsView>("settings", { method: "PUT", body }),
  project: (cwd: string) => call<StudioProject>(`project?${query({ cwd })}`),
  createProject: (cwd: string, name: string, template: string | null) => post<object>("project", { cwd, action: "create", name, ...(template === null ? {} : { template }) }),
  registerProject: (cwd: string) => post<object>("project", { cwd, action: "register" }),
  recoverProject: (cwd: string) => post<{ status: string }>("project", { cwd, action: "recover" }),
  resources: (cwd: string, text: string) => call<SearchReport>(`resources?${query({ cwd, ...(text ? { q: text } : {}) })}`),
  release: (cwd: string, key: string, version: string) => call<StudioRelease>(`resources/${key}/${encodeURIComponent(version)}?${query({ cwd })}`),
  releaseFile: (cwd: string, key: string, version: string, file: string) => call<{ file: { path: string; text: string } }>(`resources/${key}/${encodeURIComponent(version)}?${query({ cwd, file })}`),
  bind: (body: BindRequest) => post<BindingChange>("bind", { ...body, apply: true }),
  unbind: (cwd: string, resource: string) => post<BindingChange>("unbind", { cwd, resource, apply: true }),
  trySelection: (body: SelectRequest, signal: AbortSignal) => trial<SelectTrial>("select", body, signal),
  tryBundle: (body: BundleRequest, signal: AbortSignal) => trial<BundleAnswer>("bundle", body, signal),
  addSelection: (body: SelectRequest & { digest: string }) => post<{ status: string }>("select", { ...body, apply: true }),
  preview: (body: PlanRequest) => post<StudioPreview>("preview", body),
  apply: (body: ApplyRequest) => post<ApplyAnswer>("apply", body),
  addChat: (body: ChatRequest & { move?: boolean; restart?: boolean }) => post<object>("session", { ...body, action: "add", apply: true }),
  viewContext: (body: ChatRequest & ViewOf, signal: AbortSignal) => post<ContextAnswer>("session", { ...body, action: "view" }, signal),
  contextEntry: (body: ChatRequest & Trial & { leaf: string; entry: string; isPartly: boolean }, signal: AbortSignal) => post<ContextEntry>("session", { ...body, action: "entry" }, signal),
  addNote: (body: Of<"addNote">) => post<NoteAnswer>("session", { ...body, action: "addNote", apply: true }),
  reviseNote: (body: Of<"reviseNote">) => post<NoteAnswer>("session", { ...body, action: "reviseNote", apply: true }),
  /** Without `apply` it only says what would go. */
  deleteNote: (body: Of<"deleteNote", never>) => post<NoteFarewell>("session", { ...body, action: "deleteNote" }),
};

const tasks = <T>(cwd: string, query: TaskQuery, signal?: AbortSignal) => post<T>("tasks", { cwd, ...query }, signal);
/** What a person decides about tasks goes through `sendOrder()` in studio-orders.ts. */
export const taskApi = {
  list: (cwd: string) => tasks<TasksView>(cwd, { action: "list" }),
  task: (cwd: string, task: string) => tasks<TaskDetail>(cwd, { action: "task", task }),
  changes: (cwd: string, attempt: string, path?: string) => tasks<{ digest: string; files: TaskFile[] }>(cwd, { action: "changes", attempt, ...(path === undefined ? {} : { path }) }),
  output: (cwd: string, attempt: string, criterion: string) => tasks<{ text: string }>(cwd, { action: "output", attempt, criterion }),
  merge: (cwd: string, attempt: string) => tasks<TaskMerge>(cwd, { action: "merge", attempt }),
  plan: (cwd: string, plan: { tasks: SeenTask[]; model: string }, signal: AbortSignal) => tasks<TaskPlan>(cwd, { action: "plan", ...plan }, signal),
  upgrade: (cwd: string) => tasks<TaskUpgrade>(cwd, { action: "upgrade", apply: true }),
  order: (cwd: string, order: TaskOrder) => post<TaskDone>("tasks", { cwd, ...order }),
};

/** All projects of the Studio. The folder of one is only told when the person goes there. */
export const projectsApi = {
  counts: () => post<ProjectCount[]>("projects", { action: "counts" }),
  list: () => post<NamedProject[]>("projects", { action: "list" }),
  open: (project: string) => post<{ cwd: string }>("projects", { action: "open", project }),
};

export type { BackupJobView };
export interface BackupView { job: BackupJobView | null; last: { folder: string; startedAt: string; sizeBytes: number } | null }
/** `name`: one of several backups in the picked folder. */
export type BackupAsk =
  | { action: "status" } | { action: "backup"; to: string } | { action: "look"; folder: string; name?: string }
  | { action: "restore"; folder: string; name?: string; into: string; isPartly: boolean } | { action: "stop" | "dismiss"; job: string };
/** The whole Studio (M6-ADR-0077). Also while Studio is off, but for `backup`. */
export const askBackup = (body: BackupAsk) => post<BackupView>("backup", body);

export type { DoctorJobView };
/** `isDoubtful`: something damaged was met. `isEmpty`: nothing was ever written there, or all of it is gone. */
export interface DoctorView { job: DoctorJobView | null; isDoubtful: boolean; isEmpty: boolean }
export type DoctorAsk = { action: "status" | "look" } | { action: "stop" | "dismiss"; job: string };
/** Whether the whole Studio is sound (M6-ADR-0080). */
export const askDoctor = (body: DoctorAsk) => post<DoctorView>("doctor", body);

const workflow = <T>(cwd: string, query: SetQuery, signal: AbortSignal) => post<T>("workflow", { cwd, ...query }, signal);
/** Tasks as a workflow of the library, and what one holds. Making drafts of one is an order of the tasks. */
export const workflowApi = {
  look: (cwd: string, query: Omit<Extract<SetQuery, { action: "look" }>, "action">, signal: AbortSignal) => workflow<SetLook>(cwd, { action: "look", ...query }, signal),
  read: (cwd: string, resource: string, version: string, signal: AbortSignal) => workflow<SetView>(cwd, { action: "read", resource, version }, signal),
};

const library = <T>(cwd: string, body: KeepQuery | KeepOrder, signal?: AbortSignal) => post<T>("library", { cwd, ...body }, signal);
/** From the project into the library. `attempt`: of its accepted result, instead of the folder. */
export const keepApi = {
  folder: (cwd: string, attempt: string | undefined, folder: string, signal: AbortSignal) => library<KeepFolder>(cwd, { action: "folder", attempt, folder }, signal),
  look: (cwd: string, query: Omit<Extract<KeepQuery, { action: "look" }>, "action">, signal: AbortSignal) => library<KeepLook>(cwd, { action: "look", ...query }, signal),
  file: (cwd: string, query: Omit<Extract<KeepQuery, { action: "file" }>, "action">) => library<KeepFile>(cwd, { action: "file", ...query }),
  publish(cwd: string, order: KeepOrder | BundleOrder | WorkflowOrder): Promise<KeepDone> {
    if (order.action === "workflow") return post<KeepDone>("workflow", { cwd, ...order, action: "publish" });
    if (order.action === "publish") return library<KeepDone>(cwd, order);
    return post<KeepDone>("bundle", { cwd, ...order, action: undefined, apply: true });
  },
};

const choicesBody = (choices: Choices): { choices?: ConflictChoices } => {
  if (choices.size === 0) return {};
  const paths = (wanted: string) => [...choices].filter(([, choice]) => choice === wanted).map(([path]) => path);
  return { choices: { keep: paths("keep"), replace: paths("replace"), beside: paths("beside") } };
};
export const planRequest = (cwd: string, intent: PlanIntent, choices: Choices): PlanRequest => ({ cwd, ...intent, ...choicesBody(choices) });

/**
 * A preview with these choices, or with those of them that still fit: a choice
 * about a file that is no longer in conflict is an error to Studio, and one
 * that somebody made an hour ago should not stand in the way of the rest.
 */
export async function previewWithChoices(cwd: string, intent: PlanIntent, choices: Choices, preview = studioApi.preview): Promise<{ preview: StudioPreview; choices: Choices }> {
  const ask = async (given: Choices) => ({ preview: await preview(planRequest(cwd, intent, given)), choices: given });
  if (choices.size === 0) return ask(choices);
  try {
    return await ask(choices);
  } catch (cause) {
    if (!isChoiceError(asClientError(cause))) throw cause;
  }
  const bare = await ask(new Map());
  const kept = fittingChoices(choices, bare.preview.plan);
  if (kept.size === 0) return bare;
  return ask(kept).catch((cause: unknown) => {
    if (isChoiceError(asClientError(cause))) return bare;
    throw cause;
  });
}
