import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ContextEntry, ContextNote, ContextPart, ContextRow, ContextView, NoteSays, Sign, Target } from "@/lib/studio-context-child";
import { useI18n } from "@/hooks/useI18n";
import type { MessageKey } from "@/lib/i18n/types";
import { formatCompactCount } from "@/lib/session-stats-format";
import { ConfigButton } from "../SettingsUi";
import { PencilIcon, RestoreIcon, SpinnerIcon } from "../SidebarIcons";
import {
  about, countDifferences, differenceOf, foremost, heightOf, messageOf, meterOf, modeOf, noteKey, pick, piKey, plain, reasonKey, relativesOf, roomOf, rowForKey, rowsInView, scrollFor, signKey, topOf,
  type Difference, type Layout, type Mode, type Trial,
} from "./context-view";
import { Batches, Busy, ErrorText, LineForm, Notice, Scroller, StateMessage, WarningIcon, useTextDirection } from "./StudioParts";
import { asClientError, studioApi, type ClientError } from "./studio-client";
import { isInAnotherProject } from "./studio-view";
import { useStudioContext } from "./useStudioContext";

// What the open chat is made of, and what of it Studio would put into the next
// request (UI-ADR-0043). It only looks: Pi sends what it always did.

/** The open chat, as the page knows it. */
export interface OpenChat {
  /** The last entry that it shows. Undefined while it is being read. */
  leafId: string | null | undefined;
  contextWindow: number | null;
  isRunning: boolean;
  /** The panel lies over it, as on a phone. */
  isCovered: boolean;
  show: (entryId: string, onHandled: (found: boolean) => void) => void;
}

interface Props {
  cwd: string;
  sessionId: string;
  chat: OpenChat;
  isShown: boolean;
  onAnnounce: (text: string) => void;
}

const line = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;
const Icon = ({ size = 15, children }: { size?: number; children: ReactNode }) => <svg width={size} height={size} viewBox="0 0 24 24" {...line} aria-hidden="true">{children}</svg>;
const WHO: Record<ContextRow["who"], ReactNode> = {
  human: <><circle cx="12" cy="8" r="4" /><path d="M4 21c0-4.5 3.5-7 8-7s8 2.5 8 7" /></>,
  agent: <><rect x="4" y="8" width="16" height="12" rx="3" /><path d="M12 8V4M9 13v2M15 13v2" /></>,
  tool: <path d="M14.5 6a4.5 4.5 0 0 1 5.5 5.5L17 9l-2 2-2-2 2-2zM13 11l-8 8" />,
  summary: <path d="M5 5h14M5 10h14M9 15h6M11 20h2" />,
  system: <><circle cx="12" cy="12" r="3" /><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1" /></>,
  other: <><circle cx="12" cy="12" r="9" /><path d="M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .8-1 1.7M12 17v.1" /></>,
};
const MODES: Record<Mode, ReactNode> = {
  lock: <><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>,
  exclude: <><circle cx="12" cy="12" r="8.5" /><path d="M6 6l12 12" /></>,
};
/** A flag that a person put there: whole when it is settled, and open when it is not. */
const NOTES: Record<NoteSays, ReactNode> = {
  confirmed: <path d="M6 21V4h12l-3 4 3 4H6" fill="currentColor" />,
  proposed: <path d="M6 21V4h12l-3 4 3 4H6" />,
  disputed: <><path d="M6 21V4h12l-3 4 3 4H6" /><path d="M10 6.5v3" /></>,
  superseded: <><path d="M6 21V4h12l-3 4 3 4H6" /><path d="M3 17L21 3" /></>,
  invalid: <><path d="M6 21V4h12l-3 4 3 4H6" /><path d="M3 17L21 3" /></>,
  conflict: <path d="M12 4l9 16H3zM12 10v4M12 17.2v.1" />,
};

/** Full, half or empty: how much of it would go in. */
function SignMark({ sign }: { sign?: Sign }) {
  return (
    <svg className={`studio-sign-mark${sign ? ` is-${sign}` : ""}`} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      {sign && <circle cx="5" cy="5" r="4" fill={sign === "in" ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5" />}
      {sign === "part" && <path d="M5 1a4 4 0 0 0 0 8z" fill="currentColor" />}
    </svg>
  );
}

function Picks({ name, target, trial, onPick, tabIndex }: { name: string; target: Target; trial: Trial; onPick: (target: Target, mode: Mode) => void; tabIndex?: number }) {
  const { t } = useI18n();
  const set = modeOf(trial, target);
  return (
    <span className="studio-picks">
      {(["lock", "exclude"] as const).map((mode) => {
        const label = t(mode === "lock" ? "studio.context.lock" : "studio.context.exclude");
        return <button key={mode} type="button" className="studio-icon-button" tabIndex={tabIndex} aria-pressed={set === mode} title={label} aria-label={`${label}: ${name}`} onClick={() => onPick(target, mode)}><Icon size={14}>{MODES[mode]}</Icon></button>;
      })}
    </span>
  );
}

export function StudioContext({ cwd, sessionId, chat, isShown, onAnnounce }: Props) {
  const { t } = useI18n();
  const [trial, setTrial] = useState<Trial>(new Map());
  /** Typed by the person, instead of what the chat's model takes. */
  const [room, setRoom] = useState<number | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [only, setOnly] = useState<Difference | null>(null);
  const [lost, setLost] = useState<string | null>(null);
  const window = room ?? chat.contextWindow;
  /** The row to go to. An object, so that the same one can be asked for again. */
  const [wanted, setWanted] = useState<{ id: string } | null>(null);
  const { answer, error, isLoading, entry, entryError, reload } = useStudioContext({ cwd, session: sessionId, window, trial, isShown, leaf: chat.leafId, opened });
  const view = answer?.state === "ready" ? answer : null;

  if (!view) {
    const failed = error && <StateMessage action={<ConfigButton onClick={reload}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></StateMessage>;
    return <Scroller isShown={isShown}>{failed || (!answer || answer.state === "ready" ? <Busy label={t("studio.loading")} /> : <ChatState cwd={cwd} sessionId={sessionId} state={answer.state} onChanged={reload} />)}</Scroller>;
  }

  const set = (target: Target, mode: Mode) => setTrial(pick(trial, target, mode, target.node === undefined ? [] : relativesOf(entry?.parts ?? [], target.node)));
  const show = (id: string) => {
    const message = messageOf(view.rows, id);
    setLost(message === null ? id : null);
    if (message !== null) chat.show(message, (found) => {
      setLost(found ? null : id);
      if (!found) onAnnounce(t("studio.context.notInChat"));
    });
  };
  const open = (id: string | null) => {
    setOpened(id);
    setLost(null);
    // Beside the chat, one click leads to the words. Over it, that is a button of its own.
    if (id !== null && !chat.isCovered) show(id);
  };
  const goTo = (id: string) => setWanted({ id });
  const stepBack = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || opened === null) return;
    // Taken: this Escape is not the one that stops the agent.
    event.preventDefault();
    event.stopPropagation();
    goTo(opened);
    open(null);
  };
  const reset = () => {
    setTrial(new Map());
    setRoom(null);
  };
  return (
    <div className="studio-fill" hidden={!isShown} onKeyDown={stepBack}>
      <Room view={view} isLoading={isLoading} isChanged={trial.size > 0 || room !== null} only={only} onOnly={setOnly} onRoom={setRoom} onReset={reset} onConflict={(id) => { setOnly(null); open(id); goTo(id); }} />
      {/* Not in the list, which begins at its end: what is on the screen is not what was asked for. */}
      {error && <div className="studio-room-error"><div className="studio-width"><Notice tone="error" action={<ConfigButton size="small" onClick={reload}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice></div></div>}
      <ContextList view={view} only={only} opened={opened} trial={trial} wanted={wanted} isShown={isShown} onOpen={open} onPick={set} foot={chat.isRunning ? t("studio.context.running") : null}>
        {(row) => (
          <EntryDetail
            row={row} isLoading={isLoading} conflict={view.conflicts.find(({ entry }) => entry === row.id)} view={view} entry={entry} error={entryError} trial={trial} isLost={lost === row.id}
            onPick={set} onShow={chat.isCovered && messageOf(view.rows, row.id) !== null ? () => show(row.id) : null}
          />
        )}
      </ContextList>
    </div>
  );
}

const STATES: Record<Exclude<NonNullable<ReturnType<typeof useStudioContext>["answer"]>["state"], "ready">, { text: MessageKey | null; action: MessageKey | null }> = {
  absent: { text: null, action: "studio.context.add" },
  moved: { text: "studio.context.moved", action: "studio.context.useMoved" },
  changed: { text: "studio.context.changed", action: "studio.context.restart" },
  missing: { text: "studio.context.missing", action: null },
  empty: { text: "studio.context.empty", action: null },
};

/** In place of the view, while there is nothing to look at. */
export function ChatState({ cwd, sessionId, state, onChanged }: { cwd: string; sessionId: string; state: keyof typeof STATES; onChanged: () => void }) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const [isBusy, setBusy] = useState(false);
  const [isElsewhere, setElsewhere] = useState(false);
  const [failure, setFailure] = useState<ClientError | null>(null);
  const { text, action } = isElsewhere ? { text: "studio.context.inAnother", action: "studio.context.move" } as const : STATES[state];
  const act = async () => {
    if (isBusy) return;
    setBusy(true);
    setFailure(null);
    try {
      await studioApi.addChat({ cwd, session: sessionId, ...(isElsewhere ? { move: true } : {}), ...(state === "changed" ? { restart: true } : {}) });
      onChanged();
    } catch (cause) {
      const error = asClientError(cause);
      if (isInAnotherProject(error)) setElsewhere(true);
      else setFailure(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="studio-state">
      {text && <p dir={dir}>{t(text)}</p>}
      {action && <ConfigButton variant="primary" data-studio-focus="chat" aria-disabled={isBusy} aria-busy={isBusy || undefined} onClick={() => void act()}>{t(action)}</ConfigButton>}
      {failure && <p role="alert" className="studio-error"><ErrorText error={failure} /></p>}
    </div>
  );
}

/** How much would go in, and what is free. Hatched and with a "~": it is planned, and nobody measured it. */
export function Room({ view: { budget, status, rows, damaged, conflicts }, isLoading, isChanged, only, onOnly, onRoom, onReset, onConflict }: {
  view: ContextView; isLoading: boolean; isChanged: boolean; only: Difference | null; onOnly: (only: Difference | null) => void; onRoom: (room: number) => void; onReset: () => void; onConflict: (id: string) => void;
}) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const [isAsking, setAsking] = useState(false);
  const [isWrong, setWrong] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const meter = meterOf(budget);
  const size = budget.window === null ? "?" : formatCompactCount(budget.window);
  const count = useMemo(() => countDifferences(rows), [rows]);
  const close = () => {
    setAsking(false);
    setWrong(false);
    button.current?.focus();
  };
  const segments = meter ? [["fixed", meter.fixed, budget.fixed.tokens], ["used", meter.used, budget.used], ["free", meter.free, meter.freeTokens], ["reserve", meter.reserve, budget.reserve.tokens]] as const : [];
  const labelOf = (name: (typeof segments)[number][0], tokens: number) => `${t(`studio.context.room.${name}`)} ${about(tokens)}`;
  return (
    <div className="studio-toolbar studio-room">
      <div className="studio-width">
        <div className="studio-room-line">
          <span className="studio-trial" dir={dir}>{t("studio.context.trial")}</span>
          {isChanged && <button type="button" className="studio-icon-button" title={t("studio.context.reset")} aria-label={t("studio.context.reset")} onClick={onReset}><RestoreIcon size={14} /></button>}
          <button ref={button} type="button" className="studio-icon-button studio-room-size" aria-expanded={isAsking} title={t("studio.context.roomLabel")} aria-label={`${t("studio.context.roomLabel")}: ${size}`} onClick={() => (isAsking ? close() : setAsking(true))}>
            {size}<PencilIcon size={12} />
          </button>
        </div>
        {isAsking && (
          <LineForm
            id="studio-room" label={t("studio.context.roomLabel")} submitLabel={t("studio.save")} initial={String(budget.window ?? "")} isBusy={false} error={isWrong && t("studio.context.roomWrong")} onCancel={close}
            onSubmit={(text) => {
              const next = roomOf(text);
              setWrong(next === null);
              if (next === null) return;
              onRoom(next);
              close();
            }}
          />
        )}
        {meter && (
          <div className={`studio-meter${status === "planned" ? "" : " is-wrong"}`} role="img" aria-label={segments.map(([name, , tokens]) => labelOf(name, tokens)).join(", ")}>
            {segments.map(([name, share, tokens]) => <span key={name} className={`is-${name}`} style={{ width: `${share}%` }} title={labelOf(name, tokens)} />)}
          </div>
        )}
        <div className="studio-room-line" aria-busy={isLoading || undefined}>
          {status === "conflict" ? <button type="button" className="studio-icon-button studio-room-problem" onClick={() => onConflict(conflicts[0].entry)}><WarningIcon />{t("studio.context.conflict")}</button>
            : status === "tooSmall" ? <span className="studio-room-problem"><WarningIcon />{t("studio.context.tooSmall", { needed: about(budget.used), short: about(budget.shortBy) })}</span>
            : <span dir={dir}>{t("studio.context.goesIn", { tokens: about(budget.used) })}{meter && <> · {t("studio.context.free", { tokens: about(meter.freeTokens) })}</>}</span>}
          {isLoading && <SpinnerIcon className="sidebar-spin" />}
          <span role="group" aria-label={t("studio.context.differs")} className="studio-differences">
            {(["onlyPi", "onlyPlan"] as const).filter((name) => count[name] > 0 || only === name).map((name) => (
              <button key={name} type="button" className="studio-icon-button" aria-pressed={only === name} onClick={() => onOnly(only === name ? null : name)}>{t(`studio.context.${name}`)} <span className="studio-number">{count[name]}</span></button>
            ))}
          </span>
        </div>
        {damaged > 0 && <p className="studio-problem">{t("studio.context.damaged", { count: damaged })}</p>}
      </div>
    </div>
  );
}

const rowName = (row: ContextRow, t: ReturnType<typeof useI18n>["t"]): string => (row.title === undefined ? null : plain(row.title)) ?? (row.tools ? row.tools.join(", ") : t(`studio.context.who.${row.who}`));

/** All entries in the order of the chat. Only those on the screen are drawn: a chat can have 20,000. */
function ContextList({ view, only, opened, trial, wanted, isShown, onOpen, onPick, foot, children }: {
  view: ContextView; only: Difference | null; opened: string | null; trial: Trial; wanted: { id: string } | null; isShown: boolean; onOpen: (id: string | null) => void; onPick: (target: Target, mode: Mode) => void;
  foot: string | null; children: (row: ContextRow) => ReactNode;
}) {
  const { t } = useI18n();
  const rows = useMemo(() => (only === null ? view.rows : view.rows.filter((row) => differenceOf(row) === only)), [view, only]);
  const indexes = useMemo(() => new Map(rows.map(({ id }, index) => [id, index])), [rows]);
  const [active, setActive] = useState<string | null>(null);
  const [place, setPlace] = useState({ top: 0, height: 800, row: 36 });
  const [detailHeight, setDetailHeight] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  /** The row that gets the focus, once it is drawn. An object, so that the same one can get it again. */
  const [focused, setFocused] = useState<{ id: string } | null>(null);
  /** At the newest entry, as a chat is: there it stays while the chat grows. */
  const isAtEnd = useRef(true);
  const scroller = () => listRef.current?.closest<HTMLElement>(".studio-scroll") ?? null;

  const openedIndex = opened === null ? undefined : indexes.get(opened);
  const layout: Layout = { count: rows.length, row: place.row, opened: openedIndex === undefined ? null : { index: openedIndex, height: detailHeight } };
  const activeIndex = (active === null ? undefined : indexes.get(active)) ?? openedIndex ?? rows.length - 1;
  const height = heightOf(layout);

  const measure = useCallback(() => {
    const [list, box] = [listRef.current, listRef.current?.closest<HTMLElement>(".studio-scroll")];
    if (!list || !box || box.clientHeight === 0) return;
    const next = { top: box.scrollTop - list.offsetTop, height: box.clientHeight, row: parseFloat(getComputedStyle(list).getPropertyValue("--studio-row")) || 36 };
    isAtEnd.current = box.scrollTop + box.clientHeight >= box.scrollHeight - next.row;
    setPlace((before) => (before.top === next.top && before.height === next.height && before.row === next.row ? before : next));
  }, []);
  useEffect(() => {
    const box = scroller();
    if (!box || !isShown) return;
    const sizes = new ResizeObserver(measure);
    sizes.observe(box);
    box.addEventListener("scroll", measure, { passive: true });
    return () => {
      sizes.disconnect();
      box.removeEventListener("scroll", measure);
    };
  }, [isShown, measure]);
  useLayoutEffect(() => {
    const box = scroller();
    if (box && isAtEnd.current && opened === null) box.scrollTop = box.scrollHeight;
    measure();
  }, [rows, place.row, opened, isShown, measure]);
  useLayoutEffect(() => {
    const element = detailRef.current;
    if (!element) return;
    const read = () => setDetailHeight(element.offsetHeight);
    read();
    const sizes = new ResizeObserver(read);
    sizes.observe(element);
    return () => sizes.disconnect();
  }, [opened, openedIndex]);
  /** What was opened comes into view as it fills, the row at the top at most, until the person scrolls. */
  const shownAt = useRef<{ id: string | null; top: number } | null>(null);
  useLayoutEffect(() => {
    const [item, box] = [detailRef.current?.closest("li"), scroller()];
    if (!item || !box || (shownAt.current?.id === opened && Math.abs(box.scrollTop - shownAt.current.top) > 1)) return;
    const [row, view] = [item.getBoundingClientRect(), box.getBoundingClientRect()];
    if (row.bottom > view.bottom) box.scrollTop += Math.max(0, Math.min(row.bottom - view.bottom, row.top - view.top));
    shownAt.current = { id: opened, top: box.scrollTop };
  }, [opened, detailHeight]);
  useEffect(() => {
    if (focused) listRef.current?.querySelector<HTMLElement>(`[data-row=${JSON.stringify(focused.id)}]`)?.focus({ preventScroll: true });
  }, [focused]);

  const goTo = (index: number) => {
    setActive(rows[index].id);
    setFocused({ id: rows[index].id });
    const box = scroller();
    if (box && listRef.current) box.scrollTop = listRef.current.offsetTop + scrollFor(layout, index, place.top, place.height);
  };
  const latestGoTo = useRef(goTo);
  useEffect(() => { latestGoTo.current = goTo; });
  useEffect(() => {
    const index = wanted ? indexes.get(wanted.id) : undefined;
    if (index !== undefined) latestGoTo.current(index);
    // Once for each time it is asked for, and not again when the rows change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted]);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !(event.target as HTMLElement).dataset.row) return;
    const next = rowForKey(event.key, activeIndex, rows.length, Math.max(1, Math.floor(place.height / place.row) - 1));
    if (next === null) return;
    event.preventDefault();
    goTo(next);
  };

  return (
    <Scroller isShown={isShown}>
      {rows.length === 0 && <StateMessage>{t("studio.context.same")}</StateMessage>}
      <ul ref={listRef} className="studio-context-list" style={{ height }} onKeyDown={onKeyDown}>
        {rowsInView(layout, place.top, place.height, activeIndex).map((index) => {
          const row = rows[index];
          const isOpen = row.id === opened;
          const isBlocked = view.conflicts.some(({ entry }) => entry === row.id);
          const name = rowName(row, t);
          const picked = modeOf(trial, { entry: row.id });
          return (
            <li key={row.id} aria-setsize={rows.length} aria-posinset={index + 1} style={{ top: topOf(layout, index) }} className={`${isOpen ? "is-open" : ""}${row.sign === "out" ? " is-left-out" : ""}`} onFocus={() => setActive(row.id)}>
              <div className="studio-context-row">
                <button type="button" className="studio-row-main" data-row={row.id} tabIndex={index === activeIndex ? 0 : -1} aria-expanded={isOpen} onClick={() => onOpen(isOpen ? null : row.id)}>
                  {isBlocked ? <span className="studio-blocked"><WarningIcon /></span> : <SignMark sign={row.sign} />}
                  <span className="studio-kind" title={t(`studio.context.who.${row.who}`)}><Icon>{WHO[row.who]}</Icon></span>
                  {name !== t(`studio.context.who.${row.who}`) && <span className="sr-only">{t(`studio.context.who.${row.who}`)}: </span>}
                  {row.who === "tool" && row.tools && <span className="studio-tool" dir="ltr">{row.tools[0]}</span>}
                  <span className="studio-name" dir="auto">{row.who === "tool" ? row.title : name}</span>
                  {row.notes && <span className={`studio-flag is-${foremost(row.notes)}`} title={t(noteKey(foremost(row.notes)))}><Icon size={13}>{NOTES[foremost(row.notes)]}</Icon><span className="sr-only">{t(noteKey(foremost(row.notes)))}</span></span>}
                  <span className="sr-only">{isBlocked ? t("studio.context.conflict") : row.sign ? t(signKey(row.sign)) : ""}</span>
                </button>
                {row.who !== "system" && <span className={`studio-row-picks${picked ? " is-set" : ""}`}><Picks name={name} target={{ entry: row.id }} trial={trial} onPick={onPick} tabIndex={index === activeIndex ? 0 : -1} /></span>}
              </div>
              {isOpen && <div ref={detailRef} className="studio-detail">{children(row)}</div>}
            </li>
          );
        })}
      </ul>
      {foot && <p className="studio-context-foot" dir="auto"><SpinnerIcon className="sidebar-spin" />{foot}</p>}
    </Scroller>
  );
}

/** Why it is in or out, what Pi does with it, its parts, and what the person said about it. */
export function EntryDetail({ row, isLoading, conflict, view, entry, error, trial, isLost, onPick, onShow }: {
  row: ContextRow; isLoading: boolean; conflict?: ContextView["conflicts"][number]; view: ContextView; entry: ContextEntry | null; error: ClientError | null; trial: Trial; isLost: boolean;
  onPick: (target: Target, mode: Mode) => void; onShow: (() => void) | null;
}) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const by = conflict?.by && conflict.by !== row.id ? view.rows.find(({ id }) => id === conflict.by) : undefined;
  return (
    <>
      <div className="studio-detail-head">
        <p dir={dir}>
          {conflict ? <span className="studio-room-problem">{t("studio.context.mustGoIn")} {t(reasonKey(conflict.by === row.id ? "excluded" : conflict.why))}{by && <> <q dir="auto">{rowName(by, t)}</q></>}</span> : row.sign && <>{t(row.why ? reasonKey(row.why) : signKey(row.sign))}</>}
          {row.pi && <span className="studio-pi">{t(piKey(row.pi))}</span>}
          {row.upTo !== undefined && <span className="studio-number">{about(row.upTo)}</span>}
        </p>
        <span className="studio-detail-picks">{row.who !== "system" && <Picks name={rowName(row, t)} target={{ entry: row.id }} trial={trial} onPick={onPick} />}</span>
        {onShow && <button type="button" className="studio-icon-button" title={t("studio.context.show")} aria-label={t("studio.context.show")} onClick={onShow}><Icon size={14}><path d="M4 5h16v11H11l-5 4v-4H4zM9 10.5h6M12.5 8l2.5 2.5-2.5 2.5" /></Icon></button>}
      </div>
      {isLost && <p className="studio-problem" dir={dir}>{t("studio.context.notInChat")}</p>}
      {error ? <div role="alert" className="studio-error"><ErrorText error={error} /></div> : !entry && !isLoading && <SpinnerIcon className="sidebar-spin" />}
      {entry && entry.notes.length > 0 && <ul className="studio-context-notes">{entry.notes.map((note) => <NoteLine key={note.id} note={note} />)}</ul>}
      {/* A single part is the entry itself. */}
      {entry && entry.parts.length > 1 && (
        <ul className="studio-parts">
          <Batches items={entry.parts}>{(part) => <PartLine key={part.id} part={part} entry={row.id} sign={part.sign ?? row.sign} trial={trial} onPick={onPick} />}</Batches>
          {entry.more > 0 && <li className="studio-meta">+{entry.more}</li>}
        </ul>
      )}
    </>
  );
}

function PartLine({ part, entry, sign, trial, onPick }: { part: ContextPart; entry: string; sign?: Sign; trial: Trial; onPick: (target: Target, mode: Mode) => void }) {
  const { t } = useI18n();
  const name = part.title !== null ? plain(part.title) : t(part.shape === "thinking" ? "studio.context.thinking" : part.shape === "image" ? "studio.context.image" : "studio.context.who.other");
  const target = { entry, node: part.id };
  return (
    <li className={sign === "out" ? "is-left-out" : ""} style={{ paddingInlineStart: Math.min(part.depth, 6) * 14 }}>
      <SignMark sign={sign} />
      {sign && <span className="sr-only">{t(signKey(sign))}</span>}
      <span className={part.shape === "toolCall" ? "studio-tool" : "studio-name"} dir="auto" title={part.why ? t(reasonKey(part.why)) : undefined}>{name}</span>
      {part.isText && <span className={`studio-row-picks${modeOf(trial, target) ? " is-set" : ""}`}><Picks name={name} target={target} trial={trial} onPick={onPick} /></span>}
    </li>
  );
}

function NoteLine({ note }: { note: ContextNote }) {
  const { t } = useI18n();
  const says: NoteSays = note.conflictsWith.length > 0 ? "conflict" : note.says;
  const others = says === "conflict" ? note.conflictsWith : note.supersededBy;
  return (
    <li>
      <span className={`studio-flag is-${says}`}><Icon size={13}>{NOTES[says]}</Icon></span>
      <div>
        <p className="studio-meta"><span>{t(noteKey(says))}</span>{note.kind && <span>{t(`studio.context.kind.${note.kind}`)}</span>}</p>
        {note.text && <p className={says === "superseded" || says === "invalid" ? "studio-text is-over" : "studio-text"} dir="auto">{note.text}</p>}
        {note.quote && <blockquote dir="auto">{note.quote}</blockquote>}
        {others.length > 0 && <p className="studio-meta">{others.map((text, index) => <Fragment key={index}><span dir="auto">{says === "conflict" ? "≠" : "→"} {text}</span></Fragment>)}</p>}
      </div>
    </li>
  );
}
