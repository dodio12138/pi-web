"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { CheckIcon, PlusIcon, SpinnerIcon } from "../SidebarIcons";
import { newBundle, nextBundle } from "./bundle-form";
import { FOUND, draftName, isWorthKeeping, type KeepDraft } from "./keep-form";
import { StudioBundleForm } from "./StudioBundleForm";
import { StudioContext, type OpenChat } from "./StudioContext";
import { GateState } from "./StudioGate";
import { StudioKeepForm } from "./StudioKeepForm";
import { StudioKeepPick } from "./StudioKeepPick";
import { StudioLibrary } from "./StudioLibrary";
import { Scroller, StateMessage, WarningIcon } from "./StudioParts";
import { StudioPreviewView } from "./StudioPreview";
import { StudioProjectList } from "./StudioProjectList";
import { type OpenProject, ProjectSwitch, StudioProjects } from "./StudioProjects";
import { StudioResource } from "./StudioResource";
import { StudioSelection } from "./StudioSelection";
import { StudioWorkflowForm } from "./StudioWorkflowForm";
import type { OpenChat as OpenAnyChat } from "./StudioTaskLinks";
import { NEW_TASK, StudioTasks, TASK_LIST, type TaskPlace } from "./StudioTasks";
import { takeAsk, useStudioAsk } from "./studio-ask";
import { type KeepDone, type PlanIntent, type StudioPreview, type StudioRelease } from "./studio-client";
import { hasOthers, useCounted } from "./studio-projects";
import { forgetRun, resumeApply, startApply, useApplyRun } from "./studio-runs";
import { folderName, gateOf, isNextInLibrary, keyOf, someNames, waitingCount } from "./studio-view";
import { useStudioSettings } from "./studio-tab";
import { refreshTasks, useTasks } from "./studio-watch";
import { waitingKey } from "./task-view";
import { useKeeps, type KeepPlace } from "./useKeeps";
import { useBundle } from "./useBundle";
import { newWorkflow } from "./workflow-form";
import { NOT_READ, useSelection } from "./useSelection";
import { isReady, useStudioProject } from "./useStudioProject";
import "./studio.css";

// The Studio tab (fork only, docs/agents/studio.md): what the open chat's
// project has from the person's own collection, that collection, and what the
// chat itself is made of.

const VIEWS = { project: "studio.project", library: "studio.library", context: "studio.context", tasks: "studio.tasks" } as const;
type View = keyof typeof VIEWS;

/** Where a person comes back to in the middle of something, also after a reload: a task, what is to go into the library, or choosing there, in the list or on the page of what is chosen. */
type Place = { view: "tasks"; place: TaskPlace } | { view: "library"; place: KeepPlace | "choosing" | "chosen" };
const PLACE_KEY = "pi-web:studio-tasks";
function savedPlace(cwd: string): Place | null {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(PLACE_KEY) ?? "null") as { cwd: string } & Place | null;
    return saved?.cwd === cwd ? saved : null;
  } catch {
    return null;
  }
}
function savePlace(cwd: string, place: Place | null) {
  try {
    if (place) window.sessionStorage.setItem(PLACE_KEY, JSON.stringify({ cwd, ...place }));
    else window.sessionStorage.removeItem(PLACE_KEY);
  } catch { /* storage is optional */ }
}
/** A resource whose details are open, instead of the list it was picked from. */
export interface OpenedResource { key: string; version: string; /** The page that it was opened from, when that was another resource's. */ from?: OpenedResource }

interface Props {
  active: boolean;
  /** The open chat's folder. */
  cwd: string | null;
  /** The open chat, if it is one already. */
  sessionId: string | null;
  onSessionReloaded: () => void;
  onOpenSettings: () => void;
  onOpenModels: () => void;
  /** Another number after the person was in the settings. */
  modelsKey: number;
  /** Asks for a folder, and begins a chat there. */
  onOpenFolder: (opener: HTMLElement) => void;
  /** The open chat is that of a run: `cwd` is its project's, and it is no chat of that. */
  isRun?: boolean;
  onOpenChat: OpenAnyChat;
  onOpenProject: OpenProject;
  /** Something new waits in another project. */
  hasNews: boolean;
  chat: OpenChat;
}

/** Each folder has a state of its own in each Studio, so nothing of one project can be shown for another, or done to it. */
export function StudioPanel(props: Props) {
  const [view, setView] = useState<View>(() => savedPlace(props.cwd ?? "")?.view ?? "project");
  const root = useStudioSettings()?.studioRoot ?? "";
  return <StudioFolder key={JSON.stringify([root, props.cwd])} {...props} view={view} onView={setView} />;
}

function StudioFolder({ active, cwd, sessionId, onSessionReloaded, onOpenSettings, onOpenModels, modelsKey, onOpenFolder, isRun = false, onOpenChat, onOpenProject, hasNews, chat, view, onView }: Props & { view: View; onView: (view: View) => void }) {
  const { t } = useI18n();
  const [saved] = useState(() => savedPlace(cwd ?? ""));
  const run = useApplyRun(cwd ?? "");
  const isApplying = run?.state === "running";
  const { project, error, preview, previewError, isLoading, reload } = useStudioProject(cwd, { active, isApplying });
  const [intent, setIntent] = useState<PlanIntent | null>(null);
  /** What the preview begins with, until it has its own answer. */
  const [known, setKnown] = useState<StudioPreview | null>(null);
  const [opened, setOpened] = useState<Record<View, OpenedResource | null>>({ project: null, library: null, context: null, tasks: null });
  const [wasLibraryShown, setLibraryShown] = useState(view === "library");
  const [learnt, setLearnt] = useState<ReadonlyMap<string, string>>(new Map());
  const [announcement, setAnnouncement] = useState("");

  // The list of all projects lies over the views, and each of them stays as it was.
  const [isListing, setListing] = useState(false);
  const front = isListing ? null : view;
  const here = project && "projectId" in project && (project.state === "ready" || project.state === "elsewhere") ? project : null;
  const canSwitch = hasOthers(useCounted(), here?.projectId ?? null);

  const gate = gateOf(cwd, project, error);
  const ready = gate === "ready" && isReady(project) ? project : null;
  const bindings = useMemo(() => ready?.bindings ?? NOT_READ, [ready]);
  const names = useMemo(() => new Map([
    ...Object.entries(preview?.slugs ?? {}),
    ...learnt,
    ...bindings.flatMap(({ target, name }) => (name === null ? [] : [[keyOf(target), name] as const])),
  ]), [preview, learnt, bindings]);
  const learn = useCallback((found: Iterable<readonly [string, string]>) => setLearnt((before) => new Map([...before, ...found])), []);
  const waiting = ready && !ready.isInterrupted ? waitingCount(preview, bindings) : 0;
  const isSolverMissing = preview?.result.status === "failed" && preview.result.solverFailure === "missing";
  const canPreview = ready !== null && !ready.isInterrupted && !isSolverMissing && (bindings.length > 0 || ready.hasLock);

  // Focus follows a step forward and a step back: to what is named here, once it is on the page.
  const rootRef = useRef<HTMLDivElement>(null);
  const focusNext = useRef<string | null>(null);
  const [, render] = useReducer((count: number) => count + 1, 0);
  const focusOn = useCallback((name: string | null) => {
    focusNext.current = name;
    render();
  }, []);
  useEffect(() => {
    if (!focusNext.current || !active) return;
    // The same resource can have a row in each view: the one on the screen is meant.
    const target = [...rootRef.current?.querySelectorAll<HTMLElement>(`[data-studio-focus=${JSON.stringify(focusNext.current)}]`) ?? []].find((found) => !found.closest("[hidden]"));
    if (!target) return;
    focusNext.current = null;
    target.focus();
  });

  useEffect(() => { if (cwd) resumeApply(cwd); }, [cwd]);
  const isDone = run?.state === "done";
  useEffect(() => {
    if (!isDone || !cwd) return;
    setIntent(null);
    focusOn("main");
    setAnnouncement(t("studio.applied"));
    // Only what a person may still need is kept: where their own files went, and that the open chat has other Skills.
    if (run.answer.replaced === null && !run.answer.areSkillsChanged) forgetRun(cwd);
  }, [isDone, run, cwd, focusOn, t]);

  const show = (next: View) => {
    if (next === "library") setLibraryShown(true);
    setListing(false);
    onView(next);
  };

  // Whoever opens the tab while something waits for them comes to the tasks, once for each thing.
  const { view: tasks } = useTasks(cwd);
  const [place, setPlace] = useState<TaskPlace>(() => (saved?.view === "tasks" ? saved.place : TASK_LIST));
  const waits = tasks?.waits ?? 0;
  // The folder has just become a project, and the page had asked before.
  const isProject = ready !== null;
  useEffect(() => { if (isProject && cwd) void refreshTasks(cwd); }, [isProject, cwd]);
  const waitingNow = waitingKey(tasks);
  const seen = useRef("");
  const wasActive = useRef(false);
  useEffect(() => {
    if (active && view === "tasks") seen.current = waitingNow;
    else if (active && !wasActive.current && waits > 0 && seen.current !== waitingNow) onView("tasks");
    // Before the first answer nobody knows, and then the tab still counts as just opened.
    wasActive.current = active && tasks !== null;
  }, [active, view, waits, waitingNow, tasks, onView]);

  // Something for the tasks, from the chat beside them. They take it.
  const ask = useStudioAsk(cwd ?? "");
  useEffect(() => {
    if (!ask) return;
    setListing(false);
    if (!("head" in ask)) onView("tasks");
    else if (takeAsk(ask)) focusOn("projects");
  }, [ask, onView, focusOn]);

  // What goes into the library. When it is there, its own page has the next step.
  const [libraryTurn, setLibraryTurn] = useState(0);
  const [isLibraryEmpty, setLibraryEmpty] = useState<boolean | null>(null);
  const keeps = useKeeps(cwd ?? "", saved?.view === "library" && typeof saved.place === "object" ? saved.place : null, (draft: KeepDraft, { resource, version }: KeepDone) => {
    setAnnouncement(t("studio.put.done", { name: draft.sent?.words.name ?? "", version }));
    setLibraryTurn((before) => before + 1);
    void reload();
    // They are in the bundle now, which is the next thing to add.
    if (draft.parts && draft.parts.every(([key]) => selection.chosen.has(key)) && draft.parts.length === selection.chosen.size) selection.clear();
    if (keeps.place?.id !== draft.id) return;
    keeps.go(null);
    setOpened((before) => ({ ...before, library: { key: resource, version } }));
    focusOn("add");
  });
  const { open: keeping, place: keepPlace } = keeps;
  // The parts of a bundle are picked in the list of the library itself.
  const isPickingParts = Boolean(keeping?.parts) && keepPlace?.page === "pick";
  const isKeepPage = keeping !== null && !isPickingParts;
  const bundle = useBundle(cwd ?? "", keeping?.parts ? keeping : null, active && view === "library", keeps.change);

  // Several resources at once. The page of what is chosen lies over the list, and under the details of one.
  const selection = useSelection(cwd ?? "", bindings, active && view === "library" && !keeping);
  const hasChosen = selection.chosen.size > 0;
  const [isOnChosen, setOnChosen] = useState(saved?.view === "library" && saved.place === "chosen");
  const isChosenShown = front === "library" && isOnChosen && hasChosen && !keeping && !opened.library;
  // The project may have the last of them by now, from here or from elsewhere.
  useEffect(() => { if (!hasChosen) setOnChosen(false); }, [hasChosen]);
  const goChosen = (next: boolean) => {
    focusOn(next ? "back" : "select-next");
    setOnChosen(next);
  };
  // Whoever has gone on to something else meanwhile stays there.
  const viewNow = useRef<View | null>(view);
  useEffect(() => {
    viewNow.current = view;
    return () => { viewNow.current = null; };
  }, [view]);
  const addChosen = async () => {
    const names = [...selection.chosen.values()].map(({ name }) => name);
    const isAdded = await selection.add();
    // Also when it is not: the project may be another one than this page knows.
    void reload();
    if (!isAdded) return;
    setAnnouncement(t("studio.addedAnnounce", { name: someNames(names) }));
    if (viewNow.current !== "library") return;
    show("project");
    // What was known is about the project without them.
    openPreview({ mode: "install" }, null);
  };

  const libraryPlace = keepPlace ?? (hasChosen ? (isOnChosen ? "chosen" : "choosing") : null);
  useEffect(() => { if (cwd && active) savePlace(cwd, view === "tasks" ? { view, place } : view === "library" && libraryPlace ? { view, place: libraryPlace } : null); }, [cwd, active, view, place, libraryPlace]);
  const beginKeep = (more: Partial<KeepDraft>, page: KeepPlace["page"]) => {
    setOpened((before) => ({ ...before, library: null }));
    show("library");
    keeps.begin(more, page);
    focusOn("back");
  };
  const goKeep = (next: KeepPlace | null) => {
    // A new bundle was begun on the page of what is chosen, which is there again.
    focusOn(next || (isOnChosen && hasChosen) ? "back" : keeping && isWorthKeeping(keeping) ? `put:${keeping.id}` : "put-new");
    // One in which nothing was picked is nothing to come back to.
    if (!next && keeping && !isWorthKeeping(keeping)) keeps.discard(keeping.id);
    else keeps.go(next);
  };
  /** From tasks one goes back to them, where the same are still ticked. */
  const leaveTasks = (isDropped: boolean) => {
    if (isDropped) keeps.discard(keeping!.id);
    // It was opened again in the library, or after a reload.
    if (!place.chosen?.length) return isDropped ? focusOn("put-new") : goKeep(null);
    if (!isDropped) goKeep(null);
    show("tasks");
    focusOn(place.page === "start" ? "keep-tasks" : "tasks-next");
  };
  const openFromTask = (key: string, version: string) => {
    keeps.go(null);
    setOpened((before) => ({ ...before, library: { key, version } }));
    show("library");
    focusOn("back");
  };
  /** The drafts that a workflow has just become, ticked: they can be changed one by one, or begun together. */
  const toDrafts = (made: string[] | null) => {
    if (made) setAnnouncement(t("studio.workflow.made", { count: made.length }));
    setPlace({ ...TASK_LIST, chosen: made ?? [] });
    show("tasks");
    focusOn(made ? `task:${made[0]}` : "new-task");
  };
  const beginVersion = (key: string, release: StudioRelease) => {
    const { manifest: { kind, provenance } } = release;
    if (kind === "bundle") return beginKeep(nextBundle(key, release, names), "pick");
    const isFromHere = ready !== null && provenance?.sourceProjectId === ready.projectId && (provenance.sourceFiles?.length ?? 0) > 0;
    beginKeep({ resource: key, paths: isFromHere ? provenance!.sourceFiles! : [] }, isFromHere ? "form" : "pick");
  };
  const open = (resource: OpenedResource | null) => {
    focusOn(resource ? "back" : opened[view] ? `row:${opened[view].key}` : null);
    setOpened((before) => ({ ...before, [view]: resource }));
  };
  const openPart = (resource: OpenedResource) => open({ ...resource, from: opened[view] ?? undefined });
  /** To the list, or to the resource that this one is a part of. */
  const closeOpened = () => {
    const from = opened[view]?.from;
    focusOn(opened[view] ? `row:${opened[view].key}` : null);
    setOpened((before) => ({ ...before, [view]: from ?? null }));
  };
  const openPreview = (next: PlanIntent | null, before = next?.mode === "install" && preview?.plan ? preview : null) => {
    focusOn(next ? "back" : "main");
    if (next && cwd) forgetRun(cwd);
    setOpened((before) => ({ ...before, project: null }));
    setKnown(before);
    setIntent(next);
  };
  // What was added in the library is not in the project's folder yet. How many there are is said by the number on the view's button.
  const isNextShown = front === "library" && canPreview && !isApplying && !keeping && isNextInLibrary({ waiting, opened: opened.library?.key ?? null, hasChosen, bindings });
  const toPreview = () => { show("project"); openPreview({ mode: "install" }); };
  const isPreviewShown = front === "project" && intent !== null && ready !== null;

  const list = (next: boolean) => {
    setListing(next);
    // Forward the list takes it, when it is there.
    if (!next) focusOn("projects");
  };
  const stepBack = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (isListing) list(false);
    else if (isPreviewShown) openPreview(null);
    else if (front === "library" && opened.library) closeOpened();
    else if (front === "library" && keeping?.tasks) leaveTasks(false);
    else if (front === "library" && keeping) goKeep(keepPlace!.page === "form" && !keeping.sent ? { id: keeping.id, page: "pick" } : null);
    else if (opened[view]) closeOpened();
    else if (isChosenShown) goChosen(false);
    else return;
    // Taken: this Escape is not the one that stops the agent.
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div ref={rootRef} className="studio-panel" onKeyDown={stepBack}>
      <header className="studio-header">
        {(canSwitch || isListing) && <div className="studio-width is-switch"><ProjectSwitch name={here?.name ?? (gate === "loading" && cwd ? folderName(cwd) : null)} hasNews={hasNews} isOpen={isListing} onToggle={() => list(!isListing)} /></div>}
        <div className="studio-width">
          <div role="group" aria-label={t("studio.view")} className="studio-segments">
            {(["project", "library", "context", "tasks"] as const).map((name) => {
              // In the project's own view the main button says it, and in that of the tasks the list does.
              const badge = name === "project" && front !== "project" && waiting > 0 ? waiting : name === "tasks" && front !== "tasks" && waits > 0 ? waits : null;
              return (
                <button key={name} type="button" aria-pressed={front === name} onClick={() => show(name)} aria-label={badge === null ? undefined : name === "tasks" ? `${t("studio.tasks")}: ${badge}` : t("studio.projectWaiting", { count: badge })}>
                  {t(VIEWS[name])}
                  {badge !== null && <span className="studio-badge" aria-hidden="true">{badge}</span>}
                </button>
              );
            })}
          </div>
          {front === "project" && canPreview && !isPreviewShown && (
            <MainButton waiting={waiting} isApplying={isApplying} isKnown={preview !== null || previewError !== null} isLoading={isLoading} isFailed={previewError !== null} onPreview={() => openPreview({ mode: "install" })} />
          )}
          {front === "library" && ready && !keeping && !opened.library && !isChosenShown && isLibraryEmpty === false && (
            <ConfigButton className="studio-main" data-studio-focus="put-new" title={t("studio.put.new")} aria-label={t("studio.put.new")} onClick={() => beginKeep({}, "pick")}><PlusIcon /><span className="studio-main-label">{t("studio.put.new")}</span></ConfigButton>
          )}
          {front === "tasks" && ready && place.task === null && place.page === "task" && tasks !== null && tasks.rows.length > 0 && (
            <ConfigButton className="studio-main" data-studio-focus="new-task" title={t("studio.task.new")} aria-label={t("studio.task.new")} onClick={() => setPlace((before) => ({ ...NEW_TASK, chosen: before.chosen }))}><PlusIcon /><span className="studio-main-label">{t("studio.task.new")}</span></ConfigButton>
          )}
        </div>
      </header>

      {isListing && <StudioProjects here={here?.projectId ?? null} isHome={here?.state === "ready"} cwd={cwd} isShown={active} onOpenProject={onOpenProject} onClose={() => setListing(false)} onFocus={focusOn} />}
      {!ready || !cwd ? (
        <Scroller isShown={active && !isListing}><GateState gate={gate} cwd={cwd} name={project && "name" in project ? project.name : null} error={error} templates={project?.state === "none" ? project.templates : undefined}
          onCreated={(hasTemplate) => { if (hasTemplate) toPreview(); }} onChanged={reload} onOpenSettings={onOpenSettings} onOpenFolder={onOpenFolder} /></Scroller>
      ) : (
        <>
          <Scroller isShown={active && front === "project" && !isPreviewShown && !opened.project}>
            <StudioProjectList
              cwd={cwd} project={ready} error={error} preview={preview} previewError={previewError} names={names} run={run} isLoading={isLoading} isSolverMissing={isSolverMissing}
              onChanged={reload} onLearn={learn} onOpen={open} onUpdate={(key) => openPreview({ mode: "update", targets: [key] })}
              onOpenSettings={onOpenSettings} onOpenLibrary={() => show("library")} onFocus={focusOn} sessionId={sessionId} isChatRunning={chat.isRunning} onSessionReloaded={onSessionReloaded}
            />
          </Scroller>
          {opened.project && !isPreviewShown && (
            <Scroller isShown={active && front === "project"}>
              <StudioResource key={opened.project.key} cwd={cwd} resource={opened.project} names={names} binding={bindings.find(({ target }) => keyOf(target) === opened.project?.key)} onNewVersion={beginVersion} onOpen={openPart} onBack={closeOpened} onChanged={reload} onLearn={learn} onAnnounce={setAnnouncement} onDrafts={toDrafts} />
            </Scroller>
          )}
          {intent && (
            <div className="studio-fill" hidden={!isPreviewShown}>
              <StudioPreviewView
                cwd={cwd} intent={intent} known={known} names={names} bindings={bindings} run={run} isShown={active && isPreviewShown}
                onBack={() => openPreview(null)} onApply={(request) => { void startApply(request); }} onStale={() => forgetRun(cwd)}
              />
            </div>
          )}
          {wasLibraryShown && (
            <StudioLibrary
              cwd={cwd} isShown={active && front === "library" && (!isKeepPage || opened.library !== null)} turn={libraryTurn} bindings={bindings} names={names} opened={opened.library}
              selection={selection} isCovered={isKeepPage || (isOnChosen && hasChosen && !keeping)} onNext={() => (keeping ? goKeep({ id: keeping.id, page: "form" }) : goChosen(true))}
              bundle={isPickingParts && bundle ? { name: draftName(keeping!), key: keeping!.resource, first: keeping!.first ?? [], selection: bundle, onBack: () => goKeep(null) } : null} onOpenPart={openPart} onCloseOpened={closeOpened}
              drafts={[...keeps.drafts.values()].filter(isWorthKeeping).map((draft) => ({ id: draft.id, name: draftName(draft), isSent: draft.sent !== null }))} onDraft={(id) => goKeep({ id, page: "form" })} onNew={() => beginKeep({}, "pick")} onNewVersion={beginVersion} onEmpty={setLibraryEmpty}
              onOpen={open} onChanged={reload} onLearn={learn} onAnnounce={setAnnouncement} onDrafts={toDrafts}
            />
          )}
          {isOnChosen && hasChosen && !keeping && (
            <StudioSelection
              selection={selection} isShown={active && isChosenShown} onBack={() => goChosen(false)} onClear={() => { focusOn("put-new"); selection.clear(); }}
              onOpen={open} onFocus={focusOn} onAdd={() => void addChosen()} onBundle={() => beginKeep(newBundle(selection.chosen), "form")} onOpenSettings={onOpenSettings}
            />
          )}
          {keeping && bundle && keepPlace?.page === "form" && (
            <StudioBundleForm
              key={`bundle ${keeping.id}`} draft={keeping} bundle={bundle} isShown={active && front === "library" && !opened.library} error={keeps.errors.get(keeping.id) ?? null}
              onChange={keeps.change} onBack={() => goKeep(keeping.sent ? null : { id: keeping.id, page: "pick" })} onDiscard={() => { focusOn(isOnChosen && hasChosen ? "back" : "put-new"); keeps.discard(keeping.id); }} onPublish={keeps.publish}
              onOpen={open} onFocus={focusOn} onOpenSettings={onOpenSettings}
            />
          )}
          {keeping?.tasks && (
            <StudioWorkflowForm
              key={`workflow ${keeping.id}`} cwd={cwd} draft={keeping} isShown={active && front === "library" && !opened.library} error={keeps.errors.get(keeping.id) ?? null}
              onChange={keeps.change} onBack={() => leaveTasks(false)} onDiscard={() => leaveTasks(true)} onPublish={keeps.publish}
            />
          )}
          {keeping && !keeping.parts && !keeping.tasks && keepPlace && (keepPlace.page === "pick" ? (
            <StudioKeepPick key={`pick ${keeping.id}`} cwd={cwd} draft={keeping} isShown={active && front === "library"} onChange={keeps.change} onBack={() => goKeep(null)} onNext={() => goKeep({ id: keeping.id, page: "form" })} />
          ) : (
            <StudioKeepForm
              key={`form ${keeping.id}`} cwd={cwd} project={ready.name} draft={keeping} names={names} isShown={active && front === "library"} error={keeps.errors.get(keeping.id) ?? null}
              onChange={keeps.change} onBack={() => goKeep(keeping.sent ? null : { id: keeping.id, page: "pick" })} onDiscard={() => { focusOn("put-new"); keeps.discard(keeping.id); }} onPublish={keeps.publish}
            />
          ))}
          {isNextShown && (
            <footer className="studio-footer"><div className="studio-width"><div className="studio-footer-buttons">
              <ConfigButton variant="primary" data-studio-focus="library-next" onClick={toPreview}>{t("studio.preview")}</ConfigButton>
            </div></div></footer>
          )}
          {/* What is tried out belongs to one chat, and ends with it. */}
          <StudioTasks cwd={cwd} project={ready.projectId} isLocked={bindings.some(({ lockedVersion }) => lockedVersion !== null)} onPreview={toPreview} place={place} isShown={active && front === "tasks"} onPlace={setPlace} onKeep={(attempt, title) => beginKeep({ from: { attempt, title }, first: null, resource: FOUND }, "pick")} onKeepTasks={(chosen) => beginKeep(newWorkflow(chosen, someNames(chosen.map(({ title }) => title))), "form")} onFocus={focusOn} onAnnounce={setAnnouncement} onOpenChat={onOpenChat} onOpenResource={openFromTask} onOpenProject={onOpenProject} onOpenModels={onOpenModels} modelsKey={modelsKey} />
          {sessionId === null
            ? <Scroller isShown={active && front === "context"}><StateMessage>{t(isRun ? "studio.context.run" : "studio.context.empty")}</StateMessage></Scroller>
            : <StudioContext key={sessionId} cwd={cwd} sessionId={sessionId} chat={chat} isShown={active && front === "context"} onAnnounce={setAnnouncement} />}
        </>
      )}
      <div role="status" className="sr-only">{announcement}</div>
    </div>
  );
}

/** The one main button: loud with a number while something waits, and quiet when nothing does. */
function MainButton({ waiting, isApplying, isKnown, isLoading, isFailed, onPreview }: { waiting: number; isApplying: boolean; isKnown: boolean; isLoading: boolean; isFailed: boolean; onPreview: () => void }) {
  const { t } = useI18n();
  const common = { "data-studio-focus": "main", className: "studio-main", "aria-busy": isLoading || isApplying || undefined };
  // Looking again takes a moment, and shows where the mark is.
  const mark = isApplying || isLoading ? <SpinnerIcon className="sidebar-spin" /> : isFailed ? <WarningIcon /> : waiting === 0 ? <CheckIcon /> : null;
  if (isApplying) return <ConfigButton {...common} aria-disabled="true">{mark}{t("studio.applying")}</ConfigButton>;
  if (isKnown && waiting === 0 && !isFailed) return <ConfigButton {...common} variant="ghost" onClick={onPreview}>{mark}{t("studio.inPlace")}</ConfigButton>;
  return (
    <ConfigButton {...common} variant={isKnown || waiting > 0 ? "primary" : "secondary"} onClick={onPreview} aria-label={waiting > 0 ? t("studio.previewCount", { count: waiting }) : undefined}>
      {mark}
      {t("studio.preview")}
      {waiting > 0 && <span className="studio-count" aria-hidden="true">{waiting}</span>}
    </ConfigButton>
  );
}
