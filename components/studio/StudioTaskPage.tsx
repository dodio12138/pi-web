import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { formatRelativeTime } from "@/lib/i18n/format";
import { ConfigButton } from "../SettingsUi";
import { MoreIcon, PencilIcon, SpinnerIcon } from "../SidebarIcons";
import { SidebarMenu, type SidebarMenuAnchor, type SidebarMenuItem } from "../SidebarMenu";
import { BackRow, Busy, ErrorText, Icon, Notice, Scroller, useTextDirection } from "./StudioParts";
import { Confirm, CopyLine, Disclosure, MomentIcon, OrderButton, PlayIcon, Use, useOrders, type Orders } from "./StudioTaskParts";
import { StudioQuestion } from "./StudioTaskQuestion";
import { Files, Checks } from "./StudioTaskResult";
import { isAboutModel, Names, ToModels } from "./StudioTaskStart";
import { FirstTasks, FromPassage, FromWorkflow, RunChats, lacksChat, type OpenChat, type OpenResource } from "./StudioTaskLinks";
import { TaskWords } from "./StudioTaskWords";
import { asClientError, taskApi, type ClientError, type TaskDetail, type TaskMerge, type TaskQuestion, type TaskRow } from "./studio-client";
import { keepWritten, writtenFor } from "./task-form";
import { amountsText, changeKey, endText, hasWork, isStopped, momentText, obstacleText, stepWord, timeText, tokenText, toneOf } from "./task-view";

// One task: how it stands and what there is to do about it first, then what was
// made, and what was agreed to at the end (M4-ADR-0067).

const CHAT_LOOK_MS = 3_000;
/** What the view does not have. It is asked for again when something about the task has changed. */
function useDetail(cwd: string, row: TaskRow) {
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const turn = useRef(0);
  const key = changeKey(row);
  const load = useCallback(() => {
    const mine = turn.current += 1;
    taskApi.task(cwd, row.id).then(
      (found) => { if (mine === turn.current) { setDetail(found); setError(null); } },
      (cause: unknown) => { if (mine === turn.current) setError(asClientError(cause)); },
    );
  }, [cwd, row.id]);
  useEffect(() => {
    load();
    return () => { turn.current += 1; };
  }, [load, key]);
  const isWaitingForChat = detail !== null && detail.id === row.id && lacksChat(row, detail);
  useEffect(() => {
    if (!isWaitingForChat) return;
    const timer = setTimeout(load, CHAT_LOOK_MS);
    return () => clearTimeout(timer);
  }, [isWaitingForChat, detail, load]);
  return { detail, error, load };
}

export function StudioTaskPage({ cwd, row: known, rows, questions, isShown, onBack, onEdit, onStart, onKeep, onFocus, onGo, onOpenChat, onOpenResource, onOpenModels }: {
  cwd: string; row: TaskRow; /** All of the project's. */ rows: readonly TaskRow[]; questions: readonly TaskQuestion[]; isShown: boolean; onBack: () => void; onEdit: () => void; onStart: () => void; /** Something of what was accepted goes into the library. */ onKeep: (attempt: string) => void; onFocus: (name: string) => void; /** To another task. */ onGo: (task: string) => void; onOpenChat: OpenChat; onOpenResource: OpenResource; onOpenModels: () => void;
}) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const orders = useOrders(cwd);
  const { detail, error, load } = useDetail(cwd, known);
  // Its process ended without a word: only a closer look tells.
  const row: TaskRow = detail?.isGone && ["working", "checking", "queued"].includes(known.moment) ? { ...known, moment: "stalled", waits: true } : known;
  const { moment, workflow, attempt } = row;
  const [menu, setMenu] = useState<{ anchor: SidebarMenuAnchor; opener: HTMLElement } | null>(null);
  const [asked, setAsked] = useState<"stop" | "giveUp" | "sendBack" | null>(null);
  // What was asked about is not there any more.
  const isRunning = ["working", "checking", "asking"].includes(moment);
  const canSendBack = detail?.review != null && ((moment === "result" && detail.review.digest !== null && detail.review.attempt === attempt?.id) || (moment === "stuck" && known.why !== "place" && detail.state === "review"));
  const open = asked === "stop" && (!isRunning || row.isChecked) ? null : asked === "sendBack" && !canSendBack ? null : asked;

  // As long as an attempt has the task, Studio lets nobody change it or give it up.
  const isHeld = !detail || detail.state === "active" || isRunning || moment === "stopping" || moment === "stopUnknown";
  const items: SidebarMenuItem[] = [
    ...(isHeld || moment === "givenUp" ? [] : [{ type: "item" as const, id: "edit", label: t("studio.task.edit"), icon: <PencilIcon />, onSelect: onEdit }]),
    ...(isRunning && !row.isChecked && workflow && !workflow.isPaused ? [{ type: "item" as const, id: "pause", label: t("studio.task.pause"), icon: <Icon size={13}><path d="M8.5 5v14M15.5 5v14" /></Icon>, onSelect: () => void orders.give("pause", { action: "pause", workflow: workflow.id }) }] : []),
    ...(isHeld || moment === "accepted" || moment === "givenUp" ? [] : [{ type: "separator" as const, id: "line" }, { type: "item" as const, id: "giveUp", label: t("studio.task.giveUp"), icon: <Icon size={13}><path d="M6 6l12 12M18 6L6 18" /></Icon>, danger: true, onSelect: () => setAsked("giveUp") }]),
  ];
  const openMenu = (event: MouseEvent<HTMLButtonElement>) => setMenu({ anchor: { kind: "rect", rect: event.currentTarget.getBoundingClientRect(), align: "end" }, opener: event.currentTarget });
  const review = detail?.review ?? null;
  const isOver = moment === "accepted" || moment === "givenUp";
  const first = detail && detail.content.dependencies.length > 0 ? <FirstTasks dependencies={detail.content.dependencies} rows={rows} onGo={onGo} /> : null;
  const words = detail && (
    <TaskWords
      content={detail.words} commands={detail.commands} hasHeading first={moment === "waitsFor" ? null : first}
      from={detail.origin ? <FromPassage origin={detail.origin} isGone={detail.gone?.includes(detail.origin.session) === true} onOpen={onOpenChat} /> : detail.source && <FromWorkflow source={detail.source} onOpen={onOpenResource} />}
    />
  );

  return (
    <div className="studio-fill" hidden={!isShown}>
      <Scroller isShown={isShown}>
        <BackRow title={row.title} onBack={onBack}>
          {items.length > 0 && <button type="button" className="studio-icon-button studio-back-end" data-studio-focus="task-menu" title={t("sidebar.moreActions")} aria-label={t("sidebar.moreActions")} aria-haspopup="menu" aria-expanded={menu !== null} onClick={openMenu}><MoreIcon size={16} /></button>}
        </BackRow>
        {error && <Notice tone="error" action={<ConfigButton size="small" onClick={load}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice>}
        <Now row={row} detail={detail} orders={orders} isAsked={open === "stop"} onStop={(isOn) => { setAsked(isOn ? "stop" : null); if (!isOn) onFocus("stop"); }}>
          {moment === "waitsFor" && first}
          {moment === "stuck" && isAboutModel(row.why) && <ToModels onPress={onOpenModels} />}
          {detail && <RunChats detail={detail} row={row} onOpen={onOpenChat} />}
        </Now>
        {open === "giveUp" && (
          <Confirm orders={orders} name="giveUp" keep={t("sidebar.cancel")} go={t("studio.task.giveUp")} onKeep={() => { setAsked(null); onFocus("task-menu"); }} onGo={() => void orders.give("giveUp", { action: "giveUp", task: row.id, revision: row.revision }).then((done) => { if (done) { setAsked(null); onFocus("back"); } })} />
        )}
        {questions.map((question) => <StudioQuestion key={question.id} question={question} orders={orders} cwd={cwd} onAnswered={() => onFocus("back")} />)}
        {moment === "accepted" && review && <Merge cwd={cwd} attempt={review.attempt} isShown={isShown} />}
        {!detail && !error && <Busy label={t("studio.loading")} />}
        {review?.digest && !["ready", "working", "asking"].includes(moment) && (
          <div className="studio-result">
            <Checks key={`checks ${review.digest}`} cwd={cwd} review={review} orders={orders} revision={row.revision} canDecide={moment === "result"} />
            <Files key={`files ${review.digest}`} cwd={cwd} review={review} />
          </div>
        )}
        {detail && (hasWork(moment)
          ? <Disclosure label={t("studio.task.agreed")}>{words}</Disclosure>
          : words)}
      </Scroller>
      {open === "sendBack" && review ? <SendBack cwd={cwd} row={row} review={review} orders={orders} onClose={() => { setAsked(null); onFocus("send-back"); }} onSent={() => { setAsked(null); onFocus("back"); }} />
        : moment === "accepted" && review?.digest ? (
          <footer className="studio-footer"><div className="studio-width"><div className="studio-footer-buttons"><ConfigButton data-studio-focus="put-task" onClick={() => onKeep(review.attempt)}>{t("studio.put.keepOf")}</ConfigButton></div></div></footer>
        ) : !isOver && detail && <TaskFooter row={row} detail={detail} orders={orders} canSendBack={canSendBack} attempt={attempt} onEdit={onEdit} onStart={onStart} onSendBack={() => setAsked("sendBack")} onFocus={onFocus} />}
      <SidebarMenu open={menu !== null} anchor={menu?.anchor ?? null} sheet={isMobile} ariaLabel={t("sidebar.moreActions")} title={row.title} items={items} cancelLabel={t("sidebar.cancel")} onClose={() => setMenu(null)} returnFocusTo={menu?.opener ?? null} width={220} />
    </div>
  );
}

/** How it stands: the first thing on the page. */
export function Now({ row, detail, orders, isAsked, onStop, children }: { row: TaskRow; detail: TaskDetail | null; orders: Orders; isAsked: boolean; onStop: (isOn: boolean) => void; children: ReactNode }) {
  const { t, locale } = useI18n();
  const { moment, attempt, workflow } = row;
  const isRunning = ["working", "checking", "asking"].includes(moment);
  const command = moment === "stuck" ? detail?.command : null;
  // Since when Pi waits stands with its question.
  const began = moment === "working" || moment === "stopping" ? attempt?.since ?? null : null;
  const last = moment === "ready" && attempt?.end ? endText(attempt.end, t) : null;
  return (
    <section className={`studio-now is-${toneOf(row)}`}>
      <div className="studio-now-line">
        <MomentIcon moment={moment} isWrong={toneOf(row) === "wrong"} size={18} />
        <p role="status"><bdi>{moment === "waitsFor" && detail ? t("studio.task.is.waits") : momentText(row, t)}</bdi></p>
        {began && <time dateTime={began} title={new Date(began).toLocaleString(locale)}>{formatRelativeTime(began, locale)}</time>}
        {last && <span className="studio-dim">{t("studio.task.times", { count: attempt!.number })} · {last}</span>}
        {row.isChecked && attempt && <span className="studio-now-end"><OrderButton orders={orders} name="stopCheck" size="small" focus="stop" onPress={() => void orders.give("stopCheck", { action: "stopCheck", attempt: attempt.id })}>{t("studio.task.stop")}</OrderButton></span>}
        {isRunning && !row.isChecked && workflow && !isAsked && <span className="studio-now-end"><ConfigButton size="small" data-studio-focus="stop" onClick={() => onStop(true)}>{t("studio.task.stop")}</ConfigButton></span>}
      </div>
      {moment === "working" && attempt && <Step attempt={attempt} />}
      {moment === "working" && attempt?.since && (
        <div className="studio-uses">
          <Use label={t("studio.task.time")} used={attempt.use.minutes} max={attempt.use.ofMinutes} text={t("studio.task.of", { used: timeText(attempt.use.minutes, locale), max: timeText(attempt.use.ofMinutes, locale) })} />
          <Use label={t("studio.task.tokens")} used={attempt.use.tokens} max={attempt.use.ofTokens} text={t("studio.task.of", { used: `${tokenText(attempt.use.tokens)}${attempt.use.unknown > 0 ? " + ?" : ""}`, max: tokenText(attempt.use.ofTokens) })} note={attempt.use.unknown > 0 ? t("studio.task.unknownUse", { count: attempt.use.unknown }) : undefined} />
        </div>
      )}
      {isAsked && workflow && (
        <Confirm orders={orders} name="stop" text={workflow.left > 1 ? t("studio.task.stopOthers", { count: workflow.left }) : undefined} keep={t("studio.task.keepGoing")} go={t("studio.task.stopNow")} onKeep={() => onStop(false)} onGo={() => void orders.give("stop", { action: "cancel", workflow: workflow.id })} />
      )}
      {row.why === "sentBack" && detail?.lastNote && <blockquote dir="auto" aria-label={t("studio.task.youSaid")}>{detail.lastNote}</blockquote>}
      {moment === "merge" && workflow?.merge.map((line) => <CopyLine key={line} text={line} />)}
      {command && <div className="studio-aside"><p>{t("studio.task.commandLine")}</p><CopyLine text={command} /></div>}
      {children}
    </section>
  );
}

/** What it did last and how long ago, so that long work can be told from none. */
function Step({ attempt: { step, askedAt } }: { attempt: NonNullable<TaskRow["attempt"]> }) {
  const { t, locale } = useI18n();
  const at = step?.at ?? askedAt;
  if (!at) return null;
  const waits = askedAt && <span>{t("studio.task.step.waits")}</span>;
  return (
    <p className="studio-aside">
      {step ? <span><bdi>{stepWord(step.tool, t)}</bdi>{step.what && <> <code className="studio-inline-code" dir="ltr">{step.what}</code></>}</span> : waits}
      <time dateTime={at} title={new Date(at).toLocaleString(locale)}>{formatRelativeTime(at, locale)}</time>
      {step && waits}
    </p>
  );
}

/** The one thing to do now, always at the same place, and beside it why it cannot be done or what it may cost. */
export function TaskFooter({ row, detail, orders, canSendBack, attempt, onEdit, onStart, onSendBack, onFocus }: {
  row: TaskRow; detail: TaskDetail; orders: Orders; canSendBack: boolean; attempt: TaskRow["attempt"]; onEdit: () => void; onStart: () => void; onSendBack: () => void; onFocus: (name: string) => void;
}) {
  const { t, locale } = useI18n();
  const dir = useTextDirection();
  const { moment, workflow, next, result, id: task, revision } = row;
  const { review } = detail;
  const back = canSendBack && <ConfigButton data-studio-focus="send-back" onClick={onSendBack}><bdi>{t("studio.task.sendBack")}</bdi></ConfigButton>;
  const cost = workflow && next ? `${workflow.model} · ${t("studio.task.most")} ${amountsText({ minutes: next.minutes, tokens: next.tokens }, t, locale)}` : null;
  let status: string | null = null;
  let main = null;
  if (moment === "ready") main = <ConfigButton variant="primary" data-studio-focus="begin" onClick={onStart}><bdi>{t("studio.task.begin")}</bdi></ConfigButton>;
  else if (moment === "incomplete" || moment === "noRoom") {
    status = moment === "noRoom" && isStopped(row) ? t("studio.task.is.noRoom") : null;
    main = <ConfigButton variant="primary" data-studio-focus="begin" onClick={onEdit}>{t("studio.task.edit")}</ConfigButton>;
  }
  else if (moment === "result" && review?.digest) {
    status = obstacleText(review.checks, result?.obstacles ?? [], t);
    main = <OrderButton orders={orders} name="accept" variant="primary" focus="accept" isDisabled={status !== null} onPress={() => void orders.give("accept", { action: "accept", attempt: review.attempt, digest: review.digest!, revision }).then((done) => { if (done) onFocus("back"); })}>{t("studio.task.accept")}</OrderButton>;
  } else if (workflow && moment === "again") {
    status = cost;
    main = next ? <OrderButton orders={orders} name="again" variant="primary" focus="begin" onPress={() => void orders.give("again", { action: "goOn", workflow: workflow.id, again: { task, after: attempt?.id ?? null } })}><PlayIcon />{t("studio.task.again")}</OrderButton> : <ConfigButton variant="primary" onClick={onEdit}>{t("studio.task.edit")}</ConfigButton>;
  } else if (workflow && ["merge", "stalled", "stuck", "paused"].includes(moment)) {
    // Going on can begin the one attempt that was agreed to at the start.
    main = <OrderButton orders={orders} name="goOn" variant={moment === "stuck" ? "secondary" : "primary"} focus="begin" onPress={() => void orders.give("goOn", { action: "goOn", workflow: workflow.id })}>{t("studio.task.goOn")}</OrderButton>;
    status = attempt === null || attempt.end !== null && detail.state !== "review" ? cost : null;
  } else if (workflow && moment === "stopUnknown") main = <OrderButton orders={orders} name="stop" variant="primary" focus="begin" onPress={() => void orders.give("stop", { action: "cancel", workflow: workflow.id })}>{t("studio.task.stopAgain")}</OrderButton>;
  if (!main && !back && !orders.error) return null;
  return (
    <footer className="studio-footer">
      <div className="studio-width">
        <div className="studio-footer-status" role="status" dir={dir}>{orders.error ? <span className="studio-error"><ErrorText error={orders.error} /></span> : status}</div>
        {(back || main) && <div className="studio-footer-buttons">{back}{main}</div>}
      </div>
    </footer>
  );
}

/** What is missing, in the person's words. Whether that begins another attempt, and what it may cost, is said on the button and above it. */
function SendBack({ cwd, row, review, orders, onClose, onSent }: { cwd: string; row: TaskRow; review: NonNullable<TaskDetail["review"]>; orders: Orders; onClose: () => void; onSent: () => void }) {
  const { t, locale } = useI18n();
  const [note, setNote] = useState(() => writtenFor<string>("note", cwd).get(review.attempt) ?? "");
  const [goesOn, setGoesOn] = useState(review.digest !== null);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { field.current?.focus(); }, []);
  const write = (text: string) => {
    setNote(text);
    keepWritten("note", cwd, review.attempt, text || null);
  };
  const { workflow, next } = row;
  const canGoOn = workflow !== null && next !== null && review.hasRoom;
  const isEmpty = note.trim() === "";
  const send = async (again: boolean) => {
    const done = await orders.give(again ? "backAndAgain" : "back", { action: "sendBack", attempt: review.attempt, ...(review.digest ? { digest: review.digest } : {}), revision: row.revision, note: note.trim(), goesOn });
    if (!done) return;
    keepWritten("note", cwd, review.attempt, null);
    onSent();
    if (again && workflow) await orders.give("backAndAgain", { action: "goOn", workflow: workflow.id, again: { task: row.id, after: review.attempt } });
  };
  return (
    <footer className="studio-footer is-form" onKeyDown={(event) => { if (event.key !== "Escape" || event.nativeEvent.isComposing) return; event.preventDefault(); event.stopPropagation(); onClose(); }}>
      <div className="studio-width">
        <textarea ref={field} className="studio-input is-wide" dir="auto" rows={3} maxLength={4000} value={note} readOnly={orders.busy !== null} placeholder={t("studio.task.missing")} aria-label={t("studio.task.missing")} onChange={(event) => write(event.target.value)} />
        {review.digest && (
          <div role="group" aria-label={t("studio.task.sendBack")} className="studio-choices is-start">
            {[true, false].map((one) => <button key={String(one)} type="button" aria-pressed={goesOn === one} onClick={() => setGoesOn(one)}>{t(one ? "studio.task.goesOn" : "studio.task.startOver")}</button>)}
          </div>
        )}
        {orders.error && <p role="alert" className="studio-error"><ErrorText error={orders.error} /></p>}
        <p className="studio-aside">{canGoOn ? `${workflow.model} · ${t("studio.task.most")} ${amountsText({ minutes: next.minutes, tokens: next.tokens }, t, locale)}` : next === null ? t("studio.task.is.noRoom") : null}</p>
        <div className="studio-footer-buttons">
          <ConfigButton variant="ghost" onClick={onClose}>{t("sidebar.cancel")}</ConfigButton>
          <OrderButton orders={orders} name="back" isDisabled={isEmpty} variant={canGoOn ? "secondary" : "primary"} onPress={() => void send(false)}>{t("studio.task.onlyBack")}</OrderButton>
          {canGoOn && <OrderButton orders={orders} name="backAndAgain" isDisabled={isEmpty} variant="primary" onPress={() => void send(true)}>{t("studio.task.backAndAgain")}</OrderButton>}
        </div>
      </div>
    </footer>
  );
}

/** What was accepted is not merged by that. Studio says how, and the person does it. */
function Merge({ cwd, attempt, isShown }: { cwd: string; attempt: string; isShown: boolean }) {
  const { t } = useI18n();
  const [merge, setMerge] = useState<TaskMerge | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const load = useCallback(() => { taskApi.merge(cwd, attempt).then((found) => { setMerge(found); setError(null); }, (cause: unknown) => setError(asClientError(cause))); }, [cwd, attempt]);
  useEffect(() => {
    if (!isShown) return;
    load();
    // It is done in another window, and then it is seen here.
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [isShown, load]);
  if (error) return <Notice tone="error" action={<ConfigButton size="small" onClick={load}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice>;
  if (!merge) return <p className="studio-aside"><SpinnerIcon className="sidebar-spin" /><span className="sr-only">{t("studio.loading")}</span></p>;
  const { status, branch, conflicts, inTheWay, isResultTree, command } = merge;
  return (
    <section className="studio-merge">
      <p className={status === "conflicts" ? "studio-warned" : undefined}>{status === "conflicts" && <MomentIcon moment="stuck" size={13} />}{t(`studio.task.merge.${status}`, { branch: branch ?? t("studio.task.merge.here") })}</p>
      {conflicts.length > 0 && <Names names={conflicts} />}
      {inTheWay.length > 0 && <><p className="studio-aside">{t("studio.task.merge.inTheWay")}</p><Names names={inTheWay} /></>}
      {command && <CopyLine text={command} />}
      {status === "clean" && !isResultTree && <p className="studio-aside">{t("studio.task.merge.unchecked")}</p>}
    </section>
  );
}
