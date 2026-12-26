"use client";

import { useCallback, useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { CheckIcon, SpinnerIcon } from "../SidebarIcons";
import { StudioContext, type OpenChat } from "./StudioContext";
import { StudioLibrary } from "./StudioLibrary";
import { Busy, ErrorText, Scroller, StateMessage, WarningIcon } from "./StudioParts";
import { StudioPreviewView } from "./StudioPreview";
import { StudioProjectList } from "./StudioProjectList";
import { StudioResource } from "./StudioResource";
import { asClientError, studioApi, type ClientError, type PlanIntent } from "./studio-client";
import { forgetRun, resumeApply, startApply, useApplyRun } from "./studio-runs";
import { folderName, gateOf, keyOf, waitingCount, type Gate } from "./studio-view";
import { isReady, useStudioProject } from "./useStudioProject";
import "./studio.css";

// The Studio tab (fork only, docs/agents/studio.md): what the open chat's
// project has from the person's own collection, that collection, and what the
// chat itself is made of.

type View = "project" | "library" | "context";
const VIEWS = { project: "studio.project", library: "studio.library", context: "studio.context" } as const;
/** A resource whose details are open, instead of the list it was picked from. */
export interface OpenedResource { key: string; version: string }

interface Props {
  active: boolean;
  /** The open chat's folder. */
  cwd: string | null;
  /** The open chat, if it is one already. */
  sessionId: string | null;
  onSessionReloaded: () => void;
  onOpenSettings: () => void;
  chat: OpenChat;
}

/** Each folder has a state of its own, so nothing of one project can be shown for another, or done to it. */
export function StudioPanel(props: Props) {
  const [view, setView] = useState<View>("project");
  return <StudioFolder key={props.cwd ?? ""} {...props} view={view} onView={setView} />;
}

function StudioFolder({ active, cwd, sessionId, onSessionReloaded, onOpenSettings, chat, view, onView }: Props & { view: View; onView: (view: View) => void }) {
  const { t } = useI18n();
  const run = useApplyRun(cwd ?? "");
  const isApplying = run?.state === "running";
  const { project, error, preview, previewError, isLoading, reload } = useStudioProject(cwd, { active, isApplying });
  const [intent, setIntent] = useState<PlanIntent | null>(null);
  const [opened, setOpened] = useState<Record<View, OpenedResource | null>>({ project: null, library: null, context: null });
  const [wasLibraryShown, setLibraryShown] = useState(view === "library");
  const [learnt, setLearnt] = useState<ReadonlyMap<string, string>>(new Map());
  const [announcement, setAnnouncement] = useState("");

  const gate = gateOf(cwd, project, error);
  const ready = gate === "ready" && isReady(project) ? project : null;
  const bindings = useMemo(() => ready?.bindings ?? [], [ready]);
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
    onView(next);
  };
  const open = (resource: OpenedResource | null) => {
    focusOn(resource ? "back" : opened[view] ? `row:${opened[view].key}` : null);
    setOpened((before) => ({ ...before, [view]: resource }));
  };
  const openPreview = (next: PlanIntent | null) => {
    focusOn(next ? "back" : "main");
    if (next && cwd) forgetRun(cwd);
    setOpened((before) => ({ ...before, project: null }));
    setIntent(next);
  };
  const isPreviewShown = view === "project" && intent !== null && ready !== null;

  const stepBack = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (isPreviewShown) openPreview(null);
    else if (opened[view]) open(null);
    else return;
    // Taken: this Escape is not the one that stops the agent.
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div ref={rootRef} className="studio-panel" onKeyDown={stepBack}>
      <header className="studio-header">
        <div className="studio-width">
          <div role="group" aria-label={t("studio.view")} className="studio-segments">
            {(["project", "library", "context"] as const).map((name) => {
              // In the project's own view the main button says it.
              const badge = name === "project" && view !== "project" && waiting > 0 ? waiting : null;
              return (
                <button key={name} type="button" aria-pressed={view === name} onClick={() => show(name)} aria-label={badge === null ? undefined : t("studio.projectWaiting", { count: badge })}>
                  {t(VIEWS[name])}
                  {badge !== null && <span className="studio-badge" aria-hidden="true">{badge}</span>}
                </button>
              );
            })}
          </div>
          {view === "project" && canPreview && !isPreviewShown && (
            <MainButton waiting={waiting} isApplying={isApplying} isKnown={preview !== null || previewError !== null} isLoading={isLoading} isFailed={previewError !== null} onPreview={() => openPreview({ mode: "install" })} />
          )}
        </div>
      </header>

      {!ready || !cwd ? (
        <Scroller isShown={active}><GateState gate={gate} cwd={cwd} name={project && "name" in project ? project.name : null} error={error} onChanged={reload} onOpenSettings={onOpenSettings} /></Scroller>
      ) : (
        <>
          <Scroller isShown={active && view === "project" && !isPreviewShown && !opened.project}>
            <StudioProjectList
              cwd={cwd} project={ready} error={error} preview={preview} previewError={previewError} names={names} run={run} isLoading={isLoading} isSolverMissing={isSolverMissing}
              onChanged={reload} onLearn={learn} onOpen={open} onUpdate={(key) => openPreview({ mode: "update", targets: [key] })}
              onOpenSettings={onOpenSettings} onOpenLibrary={() => show("library")} onFocus={focusOn} sessionId={sessionId} onSessionReloaded={onSessionReloaded}
            />
          </Scroller>
          {opened.project && !isPreviewShown && (
            <Scroller isShown={active && view === "project"}>
              <StudioResource key={opened.project.key} cwd={cwd} resource={opened.project} names={names} binding={bindings.find(({ target }) => keyOf(target) === opened.project?.key)} onBack={() => open(null)} onChanged={reload} onLearn={learn} onAnnounce={setAnnouncement} />
            </Scroller>
          )}
          {intent && (
            <div className="studio-fill" hidden={!isPreviewShown}>
              <StudioPreviewView
                cwd={cwd} intent={intent} known={intent.mode === "install" && preview?.plan ? preview : null} names={names} bindings={bindings} run={run} isShown={active && isPreviewShown}
                onBack={() => openPreview(null)} onApply={(request) => { void startApply(request); }} onStale={() => forgetRun(cwd)}
              />
            </div>
          )}
          {wasLibraryShown && (
            <StudioLibrary
              cwd={cwd} isShown={active && view === "library"} bindings={bindings} names={names} opened={opened.library}
              onOpen={open} onChanged={reload} onLearn={learn} onAnnounce={setAnnouncement}
            />
          )}
          {/* What is tried out belongs to one chat, and ends with it. */}
          {sessionId === null
            ? <Scroller isShown={active && view === "context"}><StateMessage>{t("studio.context.empty")}</StateMessage></Scroller>
            : <StudioContext key={sessionId} cwd={cwd} sessionId={sessionId} chat={chat} isShown={active && view === "context"} onAnnounce={setAnnouncement} />}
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

/** In place of both views, while the folder is no project that can be shown. */
export function GateState({ gate, cwd, name, error, onChanged, onOpenSettings }: {
  gate: Gate; cwd: string | null; name: string | null; error: ClientError | null; onChanged: () => Promise<void>; onOpenSettings: () => void;
}) {
  const { t } = useI18n();
  const [isBusy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ClientError | null>(null);
  const act = async (work: () => Promise<unknown>) => {
    if (isBusy) return;
    setBusy(true);
    setFailure(null);
    try {
      await work();
      await onChanged();
    } catch (cause) {
      setFailure(asClientError(cause));
    } finally {
      setBusy(false);
    }
  };
  const button = (label: string, work: () => Promise<unknown>) => <ConfigButton variant="primary" aria-disabled={isBusy} aria-busy={isBusy || undefined} onClick={() => void act(work)}>{label}</ConfigButton>;
  const failed = failure && <p role="alert" className="studio-error"><ErrorText error={failure} /></p>;

  switch (gate) {
    case "loading": return <Busy label={t("studio.loading")} />;
    case "noFolder": return <StateMessage>{t("studio.noFolder")}</StateMessage>;
    case "none": return <StateMessage action={<>{button(t("studio.makeProject"), () => studioApi.createProject(cwd!, folderName(cwd!)))}{failed}</>}>{t("studio.notProject", { name: folderName(cwd!) })}</StateMessage>;
    case "unregistered": return <StateMessage action={<>{button(t("studio.register"), () => studioApi.registerProject(cwd!))}{failed}</>}>{t("studio.unregistered", { name: name ?? folderName(cwd!) })}</StateMessage>;
    case "otherStudio": return <StateMessage>{t("studio.otherStudio", { name: name ?? folderName(cwd!) })}</StateMessage>;
    case "studioGone": return <StateMessage action={<ConfigButton onClick={onOpenSettings}>{t("common.settings")}</ConfigButton>}>{t("studio.error.unreachable")}</StateMessage>;
    case "failed": return <StateMessage action={<ConfigButton onClick={() => void onChanged()}>{t("studio.retry")}</ConfigButton>}>{error && <ErrorText error={error} />}</StateMessage>;
    case "ready": return null;
  }
}
