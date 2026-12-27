import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { formatShortRelativeTime } from "@/lib/i18n/format";
import { ConfigButton } from "../SettingsUi";
import { PencilIcon, SpinnerIcon } from "../SidebarIcons";
import { Tick } from "./StudioKeepPick";
import { Busy, ErrorText, Icon, KindIcon, Notice, Scroller, StateMessage } from "./StudioParts";
import { neededText } from "./StudioSelection";
import { Confirm, Disclosure, MomentIcon, useOrders, type Orders } from "./StudioTaskParts";
import { StudioTaskForm } from "./StudioTaskForm";
import type { OpenChat, OpenResource } from "./StudioTaskLinks";
import { type OpenProject, TasksElsewhere } from "./StudioProjects";
import { StudioTaskPage } from "./StudioTaskPage";
import { StudioTaskStart } from "./StudioTaskStart";
import { asClientError, taskApi, type ClientError, type Passage, type TaskContent, type TaskRow } from "./studio-client";
import { takeAsk, useStudioAsk } from "./studio-ask";
import { resumeOrders } from "./studio-orders";
import { isElsewhereError } from "./studio-view";
import { refreshTasks, useTasks } from "./studio-watch";
import { draftOf, isDirty, keepMine, keepWritten, newTaskDraft, titleOf, writtenFor, type TaskDraft } from "./task-form";
import { MOST_TASKS, canChoose, choiceOf, flowsOf, isEnded, toggled, type Flow } from "./task-choice";
import { groupsOf, momentText, toneOf } from "./task-view";

// The tasks of the open folder (M4-ADR-0067): a list, and one page for each. How
// they stand comes from studio-watch.ts, which the whole page shares; what is
// being written lives in localStorage, so that no tab, page or failure takes it.

/** Which page is open. It comes back after a reload. */
export interface TaskPlace { task: string | null; page: "task" | "edit" | "start"; /** Those that are ticked in the list. With no `task`, `start` is the page of all of them. */ chosen?: string[] }
const NONE: string[] = [];
export const TASK_LIST: TaskPlace = { task: null, page: "task" };
/** Asks for a new one, which then gets an ID of its own. */
export const NEW_TASK: TaskPlace = { task: "new", page: "edit" };

export function StudioTasks({ cwd, project, isLocked, onPreview, place, isShown, onPlace, onKeep, onKeepTasks, onFocus, onAnnounce, onOpenChat, onOpenResource, onOpenProject, onOpenModels, modelsKey }: {
  cwd: string; project: string; isLocked: boolean; onPreview: () => void; place: TaskPlace; isShown: boolean; onPlace: (place: TaskPlace) => void; onKeep: (attempt: string, title: string) => void; /** These are to be kept as a workflow. */ onKeepTasks: (tasks: readonly TaskRow[]) => void; onFocus: (name: string | null) => void; onAnnounce: (text: string) => void; onOpenChat: OpenChat; onOpenResource: OpenResource; onOpenProject: OpenProject; onOpenModels: () => void; modelsKey: number;
}) {
  const { t } = useI18n();
  const { view, error } = useTasks(cwd);
  const orders = useOrders(cwd);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, TaskDraft>>(() => writtenFor<TaskDraft>("draft", cwd));
  /** What the task says by now, when a draft began from something else. */
  const [theirs, setTheirs] = useState<{ id: string; revision: number; content: TaskContent } | null>(null);
  const [lost, setLost] = useState<ClientError | null>(null);
  const [upgraded, setUpgraded] = useState<string | null>(null);
  const { task: id, page, chosen: ticked = NONE } = place;
  const row = view?.rows.find((one) => one.id === id);
  const draft = id === null ? undefined : drafts.get(id);

  const setDraft = useCallback((task: string, next: TaskDraft | null) => {
    keepWritten("draft", cwd, task, next && isDirty(next) ? next : null);
    setDrafts((before) => {
      const after = new Map(before);
      if (next) after.set(task, next);
      else after.delete(task);
      return after;
    });
  }, [cwd]);
  const go = (next: TaskPlace, focus: string | null) => {
    onFocus(focus);
    orders.clear();
    // What is ticked stays so until something was made of it.
    onPlace(ticked.length > 0 ? { chosen: ticked, ...next } : next);
  };
  const choice = useMemo(() => choiceOf(ticked, view?.rows ?? []), [ticked, view]);
  // What has begun, or cannot any more, would be ticked again by itself when it has ended. On the page before the start its row says why,
  // until all of them have begun or ended and there is nothing to begin there.
  const isOnSeveral = id === null && page === "start";
  const several = isOnSeveral && view ? withComers(ticked, view.rows) : [];
  const isSeveralShown = several.some((one) => one.workflow === null && !isEnded(one));
  const isStale = view !== null && !isSeveralShown && (isOnSeveral || ticked.length !== choice.chosen.size);
  useEffect(() => { if (isStale) onPlace(isOnSeveral ? TASK_LIST : { ...place, chosen: [...choice.chosen] }); });

  // Decisions whose answer the page before did not wait for.
  useEffect(() => resumeOrders(cwd, setLost), [cwd]);

  // A question is worth hearing about, wherever on this page the person is.
  const heard = useRef<string | null>(null);
  const [question] = view?.questions ?? [];
  useEffect(() => {
    if (question && heard.current !== question.id) onAnnounce(t("studio.task.is.asking"));
    heard.current = question?.id ?? null;
  }, [question, onAnnounce, t]);

  // Editing begins from what the task says now, and shows it when that is not what the draft began from.
  const isEditing = page === "edit" && id !== null;
  const base = draft?.base;
  const needsLook = isEditing && row !== undefined && (draft === undefined || base !== row.revision);
  const [editError, setEditError] = useState<ClientError | null>(null);
  useEffect(() => {
    if (!needsLook) return;
    let isOver = false;
    taskApi.task(cwd, id!).then((found) => {
      if (isOver) return;
      setEditError(null);
      const known = drafts.get(id!);
      if (!known || !isDirty(known)) setDraft(id!, draftOf(found));
      else setTheirs({ id: found.id, revision: found.revision, content: found.content });
    }, (cause: unknown) => { if (!isOver) setEditError(asClientError(cause)); });
    return () => { isOver = true; };
  }, [needsLook, row?.revision, cwd, id, drafts, setDraft]);

  const write = (passage?: Passage & { text: string }) => {
    const next = newTaskDraft(passage);
    setDraft(next.id, next);
    go({ task: next.id, page: "edit" }, "write");
  };
  const isNew = place.task === NEW_TASK.task;
  useEffect(() => { if (isNew) write(); });
  // From the chat. What is being written here already stays in the list, as whenever somebody goes on to something else.
  const ask = useStudioAsk(cwd);
  const hasView = view !== null;
  useEffect(() => {
    if (!ask || "head" in ask || !hasView || !takeAsk(ask)) return;
    if ("passage" in ask) write(ask.passage);
    else if (ask.task === null) {
      const [first] = groupsOf(view.rows).open;
      go(TASK_LIST, first ? `task:${first[0].id}` : "new-task");
    }
    // What is being written about it stays in front.
    else if (place.task === ask.task) onFocus("back");
    else go({ task: ask.task, page: "task" }, "back");
  });
  const placeNow = useRef(place);
  useEffect(() => { placeNow.current = place; });
  const save = async (content: TaskContent, begin: boolean) => {
    if (!draft) return;
    const done = await orders.give(begin ? "saveAndBegin" : "save", { action: "write", task: draft.id, revision: draft.base, content, ...(draft.base === null && draft.origin ? { origin: draft.origin } : {}) });
    if (!done) return;
    setDraft(draft.id, null);
    // The person may be at something else by now.
    if (placeNow.current.task !== draft.id) return;
    go({ task: draft.id, page: begin ? "start" : "task" }, begin ? "start" : "begin");
  };
  const discard = () => {
    if (!draft) return;
    setDraft(draft.id, null);
    setTheirs(null);
    go(row ? { task: draft.id, page: "task" } : TASK_LIST, row ? "begin" : "new-task");
  };
  const back = () => {
    if (isOnSeveral) return go(TASK_LIST, "tasks-next");
    if (id === null) return;
    // An empty one is nothing to come back to.
    if (draft && !isDirty(draft)) setDraft(id, null);
    if (page !== "task" && row) go({ task: id, page: "task" }, page === "start" ? "begin" : "task-menu");
    else go(TASK_LIST, row || draft ? `task:${id}` : "new-task");
  };
  const stepBack = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || (id === null && !isSeveralShown)) return;
    // Taken: this Escape is not the one that stops the agent.
    event.preventDefault();
    event.stopPropagation();
    back();
  };

  const isOlder = error?.code === "UNSUPPORTED_VERSION" && (error.details as { direction?: string } | undefined)?.direction === "older";
  if (isOlder) return <Scroller isShown={isShown}><Upgrade cwd={cwd} onDone={(backup) => { setUpgraded(backup); void refreshTasks(cwd); }} /></Scroller>;
  if (!view && error && isElsewhereError(error)) return <Scroller isShown={isShown}><TasksElsewhere project={project} error={error} onOpenProject={onOpenProject} /></Scroller>;
  if (!view) return <Scroller isShown={isShown}>{error ? <StateMessage action={<ConfigButton onClick={() => void refreshTasks(cwd)}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></StateMessage> : <Busy label={t("studio.loading")} />}</Scroller>;

  const isListShown = !isSeveralShown && (id === null || isNew || (!row && !draft));
  const unsaved = [...drafts.values()].filter((one) => one.base === null && isDirty(one) && !view.rows.some((known) => known.id === one.id));
  const { open, over } = groupsOf(view.rows);
  const flows = flowsOf(view.rows);
  // One alone is begun on its own page.
  const hasTicks = view.rows.length > 1;
  const line = (one: TaskRow) => <TaskLine key={one.id} row={one} tick={!hasTicks ? null : { state: choice.chosen.has(one.id) || (choice.along.has(one.id) && "mixed"), isDisabled: !canChoose(one, view.rows), neededBy: choice.along.get(one.id) }} onTick={() => onPlace({ ...place, chosen: toggled(ticked, one.id) })} hasDraft={drafts.has(one.id) && isDirty(drafts.get(one.id)!)} onOpen={() => go({ task: one.id, page: "task" }, "back")} />;
  return (
    <div className="studio-fill" hidden={!isShown} onKeyDown={stepBack}>
      <Scroller isShown={isShown && isListShown}>
        {error && <Notice tone="error" action={<ConfigButton size="small" onClick={() => void refreshTasks(cwd)}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice>}
        {lost && <Notice tone="error" onClose={() => setLost(null)}><ErrorText error={lost} /></Notice>}
        {upgraded !== null && <Notice onClose={() => setUpgraded(null)}>{t("studio.task.upgraded")} <code className="studio-inline-code" dir="ltr">{upgraded}</code></Notice>}
        {view.rows.length + unsaved.length === 0 ? <StateMessage action={<ConfigButton variant="primary" data-studio-focus="new-task" onClick={() => write()}>{t("studio.task.new")}</ConfigButton>}>{t("studio.task.empty")}</StateMessage> : (
          <div className="studio-task-groups">
            {flows.map((flow) => <FlowLine key={flow.id} flow={flow} orders={orders} onFocus={onFocus} />)}
            {unsaved.length > 0 && (
              <ul className="studio-list">{unsaved.map((one) => (
                <li key={one.id} className="studio-row">{hasTicks && <span className="studio-tick" aria-hidden="true" />}<button type="button" className="studio-row-main" data-studio-focus={`task:${one.id}`} onClick={() => go({ task: one.id, page: "edit" }, "write")}>
                  <span className="studio-moment"><PencilIcon size={15} /></span>
                  <span className="studio-row-text"><span className="studio-name" dir="auto">{titleOf(one.form.objective) || t("studio.task.new")}</span><span className="studio-meta">{t("studio.task.unsaved")}</span></span>
                </button></li>
              ))}</ul>
            )}
            {open.map((group, index) => <ul key={index} className="studio-list">{group.map(line)}</ul>)}
            {over.length > 0 && <Disclosure label={t("studio.task.ended", { count: over.length })} defaultOpen={open.length + unsaved.length === 0}><ul className="studio-list">{over.map(line)}</ul></Disclosure>}
          </div>
        )}
      </Scroller>
      {isListShown && choice.tasks.length > 0 && (
        <footer className="studio-footer"><div className="studio-width">
          <div className="studio-footer-status studio-verdict" role="status">{choice.tasks.length > MOST_TASKS ? <span className="studio-error">{t("studio.error.tooLarge")}</span> : <><span>{t("studio.put.chosen", { count: choice.chosen.size })}</span>{choice.along.size > 0 && <span>{t("studio.select.alongCount", { count: choice.along.size })}</span>}</>}</div>
          <div className="studio-footer-buttons">
            <ConfigButton variant="primary" data-studio-focus="tasks-next" aria-disabled={choice.tasks.length > MOST_TASKS} onClick={() => {
              if (choice.tasks.length > MOST_TASKS) return;
              if (choice.canBegin) go({ task: null, page: "start", chosen: ticked }, "back");
              else onKeepTasks(choice.tasks);
            }}>{t(choice.canBegin ? "studio.put.next" : "studio.workflow.keep")}</ConfigButton>
          </div>
        </div></footer>
      )}
      {isSeveralShown && (
        <StudioTaskStart
          key="several" cwd={cwd} isLocked={isLocked} onPreview={onPreview} tasks={several} modelsKey={modelsKey} onOpenModels={onOpenModels} orders={orders} isShown={isShown} onBack={back}
          onBegun={() => go({ ...TASK_LIST, chosen: [] }, `task:${several[0].id}`)}
          several={{
            along: choice.along, onGo: (task) => go({ task, page: "task" }, "back"), onEdit: (task) => go({ task, page: "edit" }, "write"), onKeep: () => onKeepTasks(several),
            onTakeOut: (task) => { const rest = ticked.filter((one) => one !== task); onFocus(rest[0] ? `out:${rest[0]}` : "back"); orders.clear(); onPlace({ ...place, chosen: rest }); },
          }}
        />
      )}
      {!isListShown && isEditing && (draft ? (
        <StudioTaskForm
          key={`${draft.id} ${draft.base}`} draft={draft} theirs={theirs?.id === draft.id && theirs.revision !== draft.base ? theirs : null} orders={orders} isShown={isShown} rows={view.rows} onFocus={onFocus}
          onChange={(form) => setDraft(draft.id, { ...draft, form })} onBack={back} onDiscard={discard} onKeepMine={() => { if (theirs) setDraft(draft.id, keepMine(draft, theirs)); setTheirs(null); orders.clear(); }} onSave={(content, begin) => void save(content, begin)}
        />
      ) : <Scroller isShown={isShown}>{editError ? <Notice tone="error"><ErrorText error={editError} /></Notice> : <Busy label={t("studio.loading")} />}</Scroller>)}
      {!isListShown && !isEditing && row && (page === "start" && row.moment === "ready"
        ? <StudioTaskStart key={`${row.id} ${row.revision}`} cwd={cwd} isLocked={isLocked} onPreview={onPreview} tasks={[row]} modelsKey={modelsKey} onOpenModels={onOpenModels} orders={orders} isShown={isShown} onBack={back} onBegun={() => go({ task: row.id, page: "task" }, "back")} />
        : <StudioTaskPage key={row.id} cwd={cwd} row={row} rows={view.rows} onGo={(task) => go({ task, page: "task" }, "back")} onOpenChat={onOpenChat} onOpenResource={onOpenResource} onOpenModels={onOpenModels} questions={view.questions.filter(({ task }) => task === row.id)} isShown={isShown} onBack={back} onKeep={(attempt) => onKeep(attempt, row.title)} onFocus={onFocus} onEdit={() => go({ task: row.id, page: "edit" }, "write")} onStart={() => go({ task: row.id, page: "start" }, "start")} />)}
    </div>
  );
}

/** What was ticked and what comes along, whatever has become of it since. */
function withComers(ids: readonly string[], rows: readonly TaskRow[]): TaskRow[] {
  const wanted = new Set(ids);
  for (const id of wanted) for (const { id: first } of rows.find((row) => row.id === id)?.waitsFor ?? []) wanted.add(first);
  return rows.filter(({ id }) => wanted.has(id));
}

/** All that were begun together: how many are left, and what holds up or ends the lot. How each one stands is said at its row. */
function FlowLine({ flow: { id, left, isPaused, canPause, canStop }, orders, onFocus }: { flow: Flow; orders: Orders; onFocus: (name: string) => void }) {
  const { t } = useI18n();
  const [isAsked, setAsked] = useState(false);
  const button = (name: "pause" | "goOn", path: ReactNode) => {
    const label = t(`studio.task.${name}`);
    const isBusy = orders.busy === `${name} ${id}`;
    return <button type="button" className="studio-icon-button" data-studio-focus={`hold:${id}`} title={label} aria-label={label} aria-disabled={orders.busy !== null} aria-busy={isBusy || undefined} onClick={() => { if (orders.busy === null) void orders.give(`${name} ${id}`, { action: name, workflow: id }); }}>{isBusy ? <SpinnerIcon size={15} className="sidebar-spin" /> : <Icon size={15}>{path}</Icon>}</button>;
  };
  return (
    <section className="studio-flow" aria-label={t("studio.kind.workflow")}>
      <div className="studio-flow-line">
        <KindIcon kind="workflow" /><p>{t("studio.task.flow", { count: left })}</p>
        {canPause && button("pause", <path d="M8.5 5v14M15.5 5v14" />)}
        {isPaused && button("goOn", <path d="M7 4.5v15l12-7.5z" />)}
        {canStop && !isAsked && <button type="button" className="studio-icon-button" data-studio-focus={`stop:${id}`} title={t("studio.task.stop")} aria-label={t("studio.task.stop")} onClick={() => setAsked(true)}><Icon size={15}><rect x="6" y="6" width="12" height="12" rx="1" /></Icon></button>}
      </div>
      {isAsked && canStop && <Confirm orders={orders} name={`stop ${id}`} text={left > 1 ? t("studio.task.stopOthers", { count: left }) : undefined} keep={t("studio.task.keepGoing")} go={t("studio.task.stopNow")} onKeep={() => { setAsked(false); onFocus(`stop:${id}`); }} onGo={() => void orders.give(`stop ${id}`, { action: "cancel", workflow: id })} />}
      {orders.error && <p role="alert" className="studio-error"><ErrorText error={orders.error} /></p>}
    </section>
  );
}

interface TickState { state: boolean | "mixed"; isDisabled: boolean; /** The titles of the ticked ones that wait for it. */ neededBy: readonly string[] | undefined }
function TaskLine({ row, tick, hasDraft, onTick, onOpen }: { row: TaskRow; tick: TickState | null; hasDraft: boolean; onTick: () => void; onOpen: () => void }) {
  const { t, locale } = useI18n();
  const { id, title, moment, attempt } = row;
  const tone = toneOf(row);
  return (
    <li className="studio-row">
      {tick && <Tick label={title} state={tick.state} isDisabled={tick.isDisabled} focus={`tick:${id}`} onChange={onTick} />}
      <button type="button" className={`studio-row-main studio-task is-${tone}`} data-studio-focus={`task:${id}`} data-moment={moment} onClick={onOpen}>
        <MomentIcon moment={moment} isWrong={tone === "wrong"} />
        <span className="studio-row-text"><span className="studio-name" dir="auto">{title}</span><span className="studio-meta"><bdi>{tick?.neededBy ? neededText(tick.neededBy, t) : momentText(row, t)}</bdi>{hasDraft && <span>{t("studio.task.unsaved")}</span>}</span></span>
        {["working", "asking"].includes(moment) && attempt?.since && <time className="studio-fold-note" dateTime={attempt.since}>{formatShortRelativeTime(attempt.since, locale)}</time>}
      </button>
    </li>
  );
}

function Upgrade({ cwd, onDone }: { cwd: string; onDone: (backup: string) => void }) {
  const { t } = useI18n();
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<ClientError | null>(null);
  const upgrade = async () => {
    if (isBusy) return;
    setBusy(true);
    setError(null);
    try {
      onDone((await taskApi.upgrade(cwd)).backup ?? "");
    } catch (cause) {
      setError(asClientError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <StateMessage action={<><ConfigButton variant="primary" aria-disabled={isBusy} aria-busy={isBusy || undefined} onClick={() => void upgrade()}>{isBusy && <SpinnerIcon className="sidebar-spin" />}{t("studio.task.upgrade", { folder: "backups/" })}</ConfigButton>{error && <p role="alert" className="studio-error"><ErrorText error={error} /></p>}</>}>{t("studio.task.older")}</StateMessage>
  );
}
