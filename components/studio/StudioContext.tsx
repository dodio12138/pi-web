import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ContextEntry, ContextPart, ContextRow, ContextView, Sign, Target } from "@/lib/studio-context-child";
import { useI18n } from "@/hooks/useI18n";
import type { MessageKey } from "@/lib/i18n/types";
import { formatCompactCount } from "@/lib/session-stats-format";
import { ConfigButton } from "../SettingsUi";
import { PencilIcon, RestoreIcon, SpinnerIcon } from "../SidebarIcons";
import {
  about, countDifferences, differenceOf, foremost, heightOf, isLater, messageOf, meterOf, modeOf, noteKey, pick, piKey, plain, reasonKey, relativesOf, roomOf, rowForKey, rowsInView, scrollFor, signKey, topOf,
  type Filter, type Layout, type Mode, type Trial,
} from "./context-view";
import { Flag, LATER, Later, NOTES, NoteSlot, heldOn, type NotesControl } from "./StudioNotes";
import { Batches, Busy, ErrorText, Icon, LineForm, Notice, Scroller, StateMessage, WarningIcon, useTextDirection } from "./StudioParts";
import { asClientError, studioApi, type ClientError } from "./studio-client";
import { isInAnotherProject } from "./studio-view";
import { isClean } from "./studio-notes";
import { useNotesControl } from "./useNotesControl";
import { useStudioContext } from "./useStudioContext";

// What the open chat is made of, and what of it Studio would put into the next
// request (UI-ADR-0043). Pi sends what it always did. All that is written here
// is what the person says about it (UI-ADR-0045).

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
/** Full, half or empty: how much of it would go in. */
function SignMark({ sign }: { sign?: Sign }) {
  return (
    <svg className={`studio-sign-mark${sign ? ` is-${sign}` : ""}`} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
      {sign && <circle cx="5" cy="5" r="4" fill={sign === "in" ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.5" />}
      {sign === "part" && <path d="M5 1a4 4 0 0 0 0 8z" fill="currentColor" />}
    </svg>
  );
}

/** What can be done with an entry or a part. `isQuotable`: a note can stand on it. */
function Picks({ name, target, isQuotable, trial, notes, onPick, tabIndex }: { name: string; target: Target; isQuotable: boolean; trial: Trial; notes: NotesControl; onPick: (target: Target, mode: Mode) => void; tabIndex?: number }) {
  const { t } = useI18n();
  const set = modeOf(trial, target);
  const held = heldOn(notes, target);
  return (
    <span className="studio-picks">
      {(["lock", "exclude"] as const).map((mode) => {
        const label = t(mode === "lock" ? "studio.context.lock" : "studio.context.exclude");
        return <button key={mode} type="button" className={`studio-icon-button${set === mode ? " is-on" : ""}`} tabIndex={tabIndex} aria-pressed={set === mode} title={label} aria-label={`${label}: ${name}`} onClick={() => onPick(target, mode)}><Icon size={14}>{MODES[mode]}</Icon></button>;
      })}
      {held?.isLater && <Later />}
      {(isQuotable || held) && <Flag held={held} name={name} isOpen={held !== null && notes.editing === held.id} tabIndex={tabIndex} onPress={() => notes.press(target, held)} />}
    </span>
  );
}

export function StudioContext({ cwd, sessionId, chat, isShown, onAnnounce }: Props) {
  const { t } = useI18n();
  const [trial, setTrial] = useState<Trial>(new Map());
  /** Typed by the person, instead of what the chat's model takes. */
  const [room, setRoom] = useState<number | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [only, setOnly] = useState<Filter | null>(null);
  const [lost, setLost] = useState<string | null>(null);
  const window = room ?? chat.contextWindow;
  /** The row to go to. An object, so that the same one can be asked for again. */
  const [wanted, setWanted] = useState<{ id: string } | null>(null);
  const { answer, error, isLoading, entry, entryError, reload, question, accept } = useStudioContext({ cwd, session: sessionId, window, trial, isShown, leaf: chat.leafId, opened });
  const view = answer?.state === "ready" ? answer : null;
  const marks = view?.notes;
  const rootRef = useRef<HTMLDivElement>(null);
  const open = (id: string | null) => {
    setOpened(id);
    setLost(null);
    // Beside the chat, one click leads to the words. Over it, that is a button of its own.
    if (id !== null && !chat.isCovered) show(id);
  };
  const notes = useNotesControl({ cwd, sessionId, marks, opened, isCovered: chat.isCovered, root: rootRef, question, accept, reload, onOpen: open, onAnnounce });

  if (!view) {
    const failed = error && <StateMessage action={<ConfigButton onClick={reload}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></StateMessage>;
    return <Scroller isShown={isShown}>{failed || (!answer || answer.state === "ready" ? <Busy label={t("studio.loading")} /> : <ChatState cwd={cwd} sessionId={sessionId} state={answer.state} onChanged={reload} />)}</Scroller>;
  }

  const set = (target: Target, mode: Mode) => setTrial(pick(trial, target, mode, target.node === undefined ? [] : relativesOf(entry?.parts ?? [], target.node)));
  function show(id: string) {
    const message = messageOf(view?.rows ?? [], id);
    setLost(message === null ? id : null);
    if (message !== null) chat.show(message, (found) => {
      setLost(found ? null : id);
      if (!found) onAnnounce(t("studio.context.notInChat"));
    });
  }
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
  // Said where it can be seen, as long as its form is not on the screen.
  const unsaved = [...notes.drafts.values()].find(({ id, entry: of, error: reason }) => reason !== null && !(notes.editing === id && opened === of) && view.rows.some((row) => row.id === of));
  return (
    <div ref={rootRef} className="studio-fill" hidden={!isShown} onKeyDown={stepBack}>
      <Room view={view} isLoading={isLoading} isChanged={trial.size > 0 || room !== null} only={only} onOnly={setOnly} onRoom={setRoom} onReset={reset} onConflict={(id) => { setOnly(null); open(id); goTo(id); }} />
      {/* Not in the list, which begins at its end: what is on the screen is not what was asked for. */}
      {error && <div className="studio-room-error"><div className="studio-width"><Notice tone="error" action={<ConfigButton size="small" onClick={reload}>{t("studio.retry")}</ConfigButton>}><ErrorText error={error} /></Notice></div></div>}
      {unsaved?.error && (
        <div className="studio-room-error"><div className="studio-width">
          <Notice tone="error" action={<ConfigButton size="small" onClick={() => { setOnly(null); if (opened !== unsaved.entry) open(unsaved.entry); setWanted({ id: unsaved.entry }); notes.show(unsaved.id); }}>{t("studio.context.note.open")}</ConfigButton>}>{t("studio.context.note.notSaved")} <ErrorText error={unsaved.error} /></Notice>
        </div></div>
      )}
      <ContextList view={view} only={only} opened={opened} trial={trial} wanted={wanted} isShown={isShown} notes={notes} onOpen={open} onPick={set} foot={chat.isRunning ? t("studio.context.running") : null}>
        {(row) => (
          <EntryDetail
            row={row} isLoading={isLoading} conflict={view.conflicts.find(({ entry }) => entry === row.id)} view={view} entry={entry} error={entryError} trial={trial} notes={notes} isLost={lost === row.id}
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
export function Room({ view: { budget, status, rows, notes, damaged, conflicts }, isLoading, isChanged, only, onOnly, onRoom, onReset, onConflict }: {
  view: ContextView; isLoading: boolean; isChanged: boolean; only: Filter | null; onOnly: (only: Filter | null) => void; onRoom: (room: number) => void; onReset: () => void; onConflict: (id: string) => void;
}) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const [isAsking, setAsking] = useState(false);
  const [isWrong, setWrong] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const meter = meterOf(budget);
  const size = budget.window === null ? "?" : formatCompactCount(budget.window);
  const count = useMemo(() => countDifferences(rows), [rows]);
  // Rows, as in the other two: that is what will be listed.
  const later = useMemo(() => new Set(notes.filter(({ followUp }) => followUp).map(({ entry }) => entry)).size, [notes]);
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
          <span className="studio-filters">
            {(later > 0 || only === "later") && (
              <button type="button" className="studio-icon-button studio-filter" aria-pressed={only === "later"} title={t("studio.context.note.later")} aria-label={`${t("studio.context.note.later")}: ${later}`} onClick={() => onOnly(only === "later" ? null : "later")}>
                <Icon size={12}>{LATER}</Icon><span className="studio-number">{later}</span>
              </button>
            )}
            <span role="group" aria-label={t("studio.context.differs")} className="studio-differences">
              {(["onlyPi", "onlyPlan"] as const).filter((name) => count[name] > 0 || only === name).map((name) => (
                <button key={name} type="button" className="studio-icon-button studio-filter" aria-pressed={only === name} onClick={() => onOnly(only === name ? null : name)}>{t(`studio.context.${name}`)} <span className="studio-number">{count[name]}</span></button>
              ))}
            </span>
          </span>
        </div>
        {damaged > 0 && <p className="studio-problem">{t("studio.context.damaged", { count: damaged })}</p>}
      </div>
    </div>
  );
}

const rowName = (row: ContextRow, t: ReturnType<typeof useI18n>["t"]): string => (row.title === undefined ? null : plain(row.title)) ?? (row.tools ? row.tools.join(", ") : t(`studio.context.who.${row.who}`));

/** All entries in the order of the chat. Only those on the screen are drawn: a chat can have 20,000. */
function ContextList({ view, only, opened, trial, wanted, isShown, notes, onOpen, onPick, foot, children }: {
  view: ContextView; only: Filter | null; notes: NotesControl; opened: string | null; trial: Trial; wanted: { id: string } | null; isShown: boolean; onOpen: (id: string | null) => void; onPick: (target: Target, mode: Mode) => void;
  foot: string | null; children: (row: ContextRow) => ReactNode;
}) {
  const { t } = useI18n();
  const { marks } = notes;
  const rows = useMemo(() => (only === null ? view.rows : view.rows.filter((row) => (only === "later" ? isLater(marks.get(row.id)) : differenceOf(row) === only))), [view, only, marks]);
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
      {rows.length === 0 && <StateMessage>{t(only === "later" ? "studio.context.note.noneLater" : "studio.context.same")}</StateMessage>}
      <ul ref={listRef} className="studio-context-list" style={{ height }} onKeyDown={onKeyDown}>
        {rowsInView(layout, place.top, place.height, activeIndex).map((index) => {
          const row = rows[index];
          const isOpen = row.id === opened;
          const isBlocked = view.conflicts.some(({ entry }) => entry === row.id);
          const name = rowName(row, t);
          const target = { entry: row.id };
          const held = heldOn(notes, target);
          // The flag stands for the note on the whole entry, and this for those on its parts.
          const within = (marks.get(row.id) ?? []).filter(({ id }) => id !== held?.id);
          const inside = within.map(({ says }) => says);
          const isWaiting = !isOpen && [...notes.drafts.values()].some((draft) => draft.entry === row.id && draft.id !== held?.id && !draft.isSaving && !isClean(draft));
          return (
            <li key={row.id} aria-setsize={rows.length} aria-posinset={index + 1} style={{ top: topOf(layout, index) }} className={`${isOpen ? "is-open" : ""}${row.sign === "out" ? " is-left-out" : ""}`} onFocus={() => setActive(row.id)}>
              <div className="studio-context-row">
                <button type="button" className="studio-row-main" data-row={row.id} tabIndex={index === activeIndex ? 0 : -1} aria-expanded={isOpen} onClick={() => onOpen(isOpen ? null : row.id)}>
                  {isBlocked ? <span className="studio-blocked"><WarningIcon /></span> : <SignMark sign={row.sign} />}
                  <span className="studio-kind" title={t(`studio.context.who.${row.who}`)}><Icon>{WHO[row.who]}</Icon></span>
                  {name !== t(`studio.context.who.${row.who}`) && <span className="sr-only">{t(`studio.context.who.${row.who}`)}: </span>}
                  {row.who === "tool" && row.tools && <span className="studio-tool" dir="ltr">{row.tools[0]}</span>}
                  <span className="studio-name" dir="auto">{row.who === "tool" ? row.title : name}</span>
                  {isWaiting && <span className="studio-flag" title={t("studio.context.note.unsaved")}><PencilIcon size={12} /><span className="sr-only">{t("studio.context.note.unsaved")}</span></span>}
                  {isLater(within) && <Later />}
                  {inside.length > 0 && <span className={`studio-flag is-${foremost(inside)}`} title={t(noteKey(foremost(inside)))}><Icon size={13}>{NOTES[foremost(inside)]}</Icon><span className="sr-only">{t(noteKey(foremost(inside)))}</span></span>}
                  <span className="sr-only">{isBlocked ? t("studio.context.conflict") : row.sign ? t(signKey(row.sign)) : ""}</span>
                </button>
                {row.who !== "system" && <span className={`studio-row-picks${modeOf(trial, target) || held ? " is-set" : ""}`}><Picks name={name} target={target} isQuotable={row.isQuotable} trial={trial} notes={notes} onPick={onPick} tabIndex={index === activeIndex ? 0 : -1} /></span>}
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
export function EntryDetail({ row, isLoading, conflict, view, entry, error, trial, notes, isLost, onPick, onShow }: {
  row: ContextRow; isLoading: boolean; conflict?: ContextView["conflicts"][number]; view: ContextView; entry: ContextEntry | null; error: ClientError | null; trial: Trial; notes: NotesControl; isLost: boolean;
  onPick: (target: Target, mode: Mode) => void; onShow: (() => void) | null;
}) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const whole = heldOn(notes, { entry: row.id });
  const { parts = [] } = entry ?? {};
  // A single part is the entry itself.
  const isInParts = parts.length > 1;
  const onParts = isInParts ? parts.map((part) => heldOn(notes, { entry: row.id, node: part.id })) : [];
  const placed = new Set([whole, ...onParts].map((held) => held?.id));
  /** On words that were picked by themselves, or second ones on the same place. */
  const marks = notes.marks.get(row.id) ?? [];
  const rest = [
    ...marks.map(({ id, says, followUp }) => ({ id, says, isLater: followUp, draft: notes.drafts.get(id) ?? null })),
    // Of a note that somebody else deleted, or for a place where there is one by now.
    ...[...notes.drafts.values()].filter(({ entry: of, id }) => entry !== null && of === row.id && !marks.some((mark) => mark.id === id)).map((draft) => ({ id: draft.id, says: null, isLater: false, draft })),
  ].filter(({ id }) => !placed.has(id));
  const by = conflict?.by && conflict.by !== row.id ? view.rows.find(({ id }) => id === conflict.by) : undefined;
  return (
    <>
      <div className="studio-detail-head">
        <p dir={dir}>
          {conflict ? <span className="studio-room-problem">{t("studio.context.mustGoIn")} {t(reasonKey(conflict.by === row.id ? "excluded" : conflict.why))}{by && <> <q dir="auto">{rowName(by, t)}</q></>}</span> : row.sign && <>{t(row.why ? reasonKey(row.why) : signKey(row.sign))}</>}
          {row.pi && <span className="studio-pi">{t(piKey(row.pi))}</span>}
          {row.upTo !== undefined && <span className="studio-number">{about(row.upTo)}</span>}
        </p>
        <span className="studio-detail-picks">{row.who !== "system" && <Picks name={rowName(row, t)} target={{ entry: row.id }} isQuotable={row.isQuotable} trial={trial} notes={notes} onPick={onPick} />}</span>
        {onShow && <button type="button" className="studio-icon-button" title={t("studio.context.show")} aria-label={t("studio.context.show")} onClick={onShow}><Icon size={14}><path d="M4 5h16v11H11l-5 4v-4H4zM9 10.5h6M12.5 8l2.5 2.5-2.5 2.5" /></Icon></button>}
      </div>
      {isLost && <p className="studio-problem" dir={dir}>{t("studio.context.notInChat")}</p>}
      {error ? <div role="alert" className="studio-error"><ErrorText error={error} /></div> : !entry && !isLoading && <SpinnerIcon className="sidebar-spin" />}
      {whole && <NoteSlot held={whole} entry={row.id} notes={entry?.notes ?? null} control={notes} />}
      {rest.length > 0 && (
        <ul className="studio-context-notes">
          {rest.map((held) => (
            <li key={held.id}>
              <Flag held={held} name={marks.find(({ id }) => id === held.id)?.title ?? held.draft?.now.text ?? ""} isOpen={notes.editing === held.id} onPress={() => notes.toggle(held, row.id)} />
              {held.isLater && <Later />}
              <NoteSlot held={held} entry={row.id} notes={entry?.notes ?? null} control={notes} isApart />
            </li>
          ))}
        </ul>
      )}
      {entry && isInParts && (
        <ul className="studio-parts">
          <Batches items={parts}>{(part) => <PartLine key={part.id} part={part} entry={entry} sign={part.sign ?? row.sign} trial={trial} notes={notes} onPick={onPick} />}</Batches>
          {entry.more > 0 && <li className="studio-meta">+{entry.more}</li>}
        </ul>
      )}
    </>
  );
}

function PartLine({ part, entry, sign, trial, notes, onPick }: { part: ContextPart; entry: ContextEntry; sign?: Sign; trial: Trial; notes: NotesControl; onPick: (target: Target, mode: Mode) => void }) {
  const { t } = useI18n();
  const name = part.title !== null ? plain(part.title) : t(part.shape === "thinking" ? "studio.context.thinking" : part.shape === "image" ? "studio.context.image" : "studio.context.who.other");
  const target = { entry: entry.id, node: part.id };
  const held = heldOn(notes, target);
  return (
    <li className={sign === "out" ? "is-left-out" : ""} style={{ paddingInlineStart: Math.min(part.depth, 6) * 14 }}>
      <div className="studio-part">
        <SignMark sign={sign} />
        {sign && <span className="sr-only">{t(signKey(sign))}</span>}
        <span className={part.shape === "toolCall" ? "studio-tool" : "studio-name"} dir="auto" title={part.why ? t(reasonKey(part.why)) : undefined}>{name}</span>
        {part.isText && <span className={`studio-row-picks${modeOf(trial, target) || held ? " is-set" : ""}`}><Picks name={name} target={target} isQuotable trial={trial} notes={notes} onPick={onPick} /></span>}
      </div>
      {held && <NoteSlot held={held} entry={entry.id} notes={entry.notes} control={notes} />}
    </li>
  );
}
