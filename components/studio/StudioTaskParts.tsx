import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import type { Moment } from "@/lib/studio-task-moments";
import { ConfigButton } from "../SettingsUi";
import { CheckIcon, ChevronIcon, CopyIcon, SpinnerIcon } from "../SidebarIcons";
import { Icon, WarningIcon, useTextDirection } from "./StudioParts";
import { asClientError, type ClientError, type TaskCommand, type TaskDone, type TaskQuestion } from "./studio-client";
import { sendOrder, type NewOrder } from "./studio-orders";
import { timeText } from "./task-view";

// What the pages of the tasks share.

const PATHS: Partial<Record<Moment, ReactNode>> = {
  asking: <><path d="M4 5h16v11H10l-4 4v-4H4z" /><path d="M10 8.6a2 2 0 1 1 2.8 1.8c-.6.3-.8.6-.8 1.2M12 13.4v.1" /></>,
  result: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.8" /></>,
  again: <path d="M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5" />,
  merge: <><circle cx="6" cy="5" r="2.2" /><circle cx="6" cy="19" r="2.2" /><circle cx="18" cy="12" r="2.2" /><path d="M6 7.2v9.6M6 8c1 3.4 4.6 4 9.8 4" /></>,
  noRoom: <><path d="M5 18a8.5 8.5 0 1 1 14 0" /><path d="M12 13l5-4.5" /></>,
  queued: <path d="M5 7h14M5 12h10M5 17h6" />,
  paused: <path d="M8.5 5v14M15.5 5v14" />,
  ready: <path d="M7 4.5v15l12-7.5z" />,
  incomplete: <path d="M4 20h4L19 9l-4-4L4 16z" />,
  waitsFor: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3.5 2" /></>,
  accepted: <path d="M4.5 12.5l5 5 10-11" />,
  givenUp: <path d="M6 6l12 12M18 6L6 18" />,
};
/** Each moment by its shape; what is at work moves. The words stand beside it. */
export function MomentIcon({ moment, isWrong = false, size = 15 }: { moment: Moment; isWrong?: boolean; size?: number }) {
  if (["working", "checking", "stopping"].includes(moment)) return <SpinnerIcon size={size} className="sidebar-spin studio-moment is-moving" />;
  return <span className={`studio-moment is-${isWrong ? "wrong" : moment}`}>{isWrong || !PATHS[moment] ? <Icon size={size}><path d="M12 4l9 16H3zM12 10v4M12 17.2v.1" /></Icon> : <Icon size={size}>{PATHS[moment]}</Icon>}</span>;
}
export const EyeMark = ({ size = 14 }: { size?: number }) => <Icon size={size}>{PATHS.result}</Icon>;
export const PlayIcon = () => <Icon size={13}>{PATHS.ready}</Icon>;

export interface Orders {
  /** The one that is on its way, by the name that it was given. */
  busy: string | null;
  error: ClientError | null;
  /** Null when it was refused, or another one is on its way. */
  give(name: string, order: NewOrder): Promise<TaskDone | null>;
  clear(): void;
}
/** Sends what the person decides here, one after the other, and keeps what was said against it. */
export function useOrders(cwd: string): Orders {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const isBusy = useRef(false);
  const isThere = useRef(true);
  useEffect(() => { isThere.current = true; return () => { isThere.current = false; }; }, []);
  const clear = useCallback(() => setError(null), []);
  return {
    busy, error, clear,
    async give(name, order) {
      if (isBusy.current) return null;
      isBusy.current = true;
      setBusy(name);
      setError(null);
      try {
        return await sendOrder(cwd, order);
      } catch (cause) {
        if (isThere.current) setError(asClientError(cause));
        return null;
      } finally {
        isBusy.current = false;
        if (isThere.current) setBusy(null);
      }
    },
  };
}

/** A button that gives an order. It keeps its width and the focus while that is on its way. */
export function OrderButton({ orders, name, isDisabled = false, focus, variant = "secondary", size, onPress, children }: {
  orders: Orders; name: string; isDisabled?: boolean; focus?: string; variant?: "primary" | "secondary" | "danger" | "ghost"; size?: "small"; onPress: () => void; children: ReactNode;
}) {
  const isBusy = orders.busy === name;
  const isOff = isDisabled || orders.busy !== null;
  return (
    <ConfigButton variant={variant} size={size} className={isBusy ? "studio-order is-busy" : "studio-order"} data-studio-focus={focus} aria-disabled={isOff} aria-busy={isBusy || undefined} onClick={() => { if (!isOff) onPress(); }}>
      {isBusy && <SpinnerIcon className="sidebar-spin" />}<bdi>{children}</bdi>
    </ConfigButton>
  );
}

/** Two steps for what cannot be taken back, the second one at another place. It begins on the way out, and Enter is not enough. */
export function Confirm({ orders, name, text, keep, go, onKeep, onGo }: { orders: Orders; name: string; text?: ReactNode; keep: string; go: string; onKeep: () => void; onGo: () => void }) {
  const first = useRef<HTMLButtonElement>(null);
  const dir = useTextDirection();
  useEffect(() => { first.current?.focus(); }, []);
  return (
    <div className="studio-confirm" role="group" aria-label={go}>
      {text && <p dir={dir}>{text}</p>}
      <ConfigButton ref={first} onClick={onKeep}>{keep}</ConfigButton>
      <ConfigButton variant="danger" aria-disabled={orders.busy !== null} aria-busy={orders.busy === name || undefined} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} onClick={(event) => { if (event.detail < 2 && orders.busy === null) onGo(); }}>
        {orders.busy === name && <SpinnerIcon className="sidebar-spin" />}{go}
      </ConfigButton>
    </div>
  );
}

/** A line for the person's own shell, whole, with a button that takes it along. */
export function CopyLine({ text }: { text: string }) {
  const { t } = useI18n();
  const [isCopied, setCopied] = useState(false);
  useEffect(() => {
    if (!isCopied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [isCopied]);
  const label = t(isCopied ? "i18n.copied" : "i18n.copy");
  return (
    <div className="studio-copy">
      <code dir="ltr">{text}</code>
      <button type="button" className={isCopied ? "studio-icon-button is-done" : "studio-icon-button"} title={label} aria-label={`${label}: ${text}`} onClick={() => { copyText(text).then(() => setCopied(true), () => {}); }}>{isCopied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}</button>
      <span role="status" className="sr-only">{isCopied ? label : ""}</span>
    </div>
  );
}

const MARK_PATHS: Record<TaskQuestion["marks"][number], ReactNode> = {
  network: <><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17" /></>,
  publish: <path d="M12 16V4M7 9l5-5 5 5M5 20h14" />,
  privilege: <><circle cx="8" cy="15" r="4" /><path d="M11 12l8-8M16 7l3 3" /></>,
  outside: <path d="M13 5h6v6M19 5l-8 8M10 6H5v13h13v-5" />,
  repository: <><circle cx="7" cy="6" r="2" /><circle cx="7" cy="18" r="2" /><circle cx="17" cy="9" r="2" /><path d="M7 8v8M17 11c0 3-10 2-10 5" /></>,
};
export function Marks({ marks }: { marks: TaskQuestion["marks"] }) {
  const { t } = useI18n();
  if (marks.length === 0) return null;
  return <ul className="studio-marks">{marks.map((mark) => <li key={mark}><Icon size={14}>{MARK_PATHS[mark]}</Icon>{t(`studio.task.mark.${mark}`)}</li>)}</ul>;
}

/** Exactly what would be run. A line that does not fit is broken and never cut; the numbers of the lines are not a part of it. */
export function CommandText({ text }: { text: TaskCommand["text"] }) {
  return <pre className="studio-command" dir="ltr" tabIndex={0}>{text.lines.map((line, index) => <span key={index}>{line}</span>)}</pre>;
}

/** Commands as they are agreed to: their folder and time beside them. */
export function Commands({ commands, isAsked = false }: { commands: readonly TaskCommand[]; isAsked?: boolean }) {
  const { t, locale } = useI18n();
  return (
    <ul className="studio-commands">
      {commands.map(({ id, text, directory, seconds, marks }) => (
        <li key={id}>
          <CommandText text={text} />
          <p className="studio-meta">{directory && <span dir="ltr">{directory}/</span>}<span>{t("studio.task.upTo", { time: timeText(seconds / 60, locale) })}</span>{isAsked && marks.length > 0 && <span>{t("studio.task.asksEachTime")}</span>}</p>
          <Marks marks={marks} />
        </li>
      ))}
    </ul>
  );
}

/** How much of what was set aside is used. */
export function Use({ label, used, max, text, note }: { label: string; used: number; max: number; text: string; note?: string }) {
  const share = max > 0 ? Math.min(1, used / max) : 0;
  return (
    <div className="studio-use" title={note}>
      <span>{label}</span><bdi className="studio-number">{text}</bdi>
      <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(used, max)} aria-valuetext={note ? `${text}, ${note}` : text}><span style={{ width: `${share * 100}%` }} className={share > 0.9 ? "is-near" : undefined} /></div>
    </div>
  );
}

/** A heading that opens what is under it, with what matters of it beside it. */
export function Disclosure({ label, note, defaultOpen = false, children }: { label: string; note?: ReactNode; defaultOpen?: boolean; children: ReactNode }) {
  const [isOpen, setOpen] = useState(defaultOpen);
  const id = useId();
  return (
    <section className="studio-disclosure">
      <button type="button" className="studio-fold-head" aria-expanded={isOpen} aria-controls={id} onClick={() => setOpen(!isOpen)}>
        <ChevronIcon size={12} className="studio-chevron" /><span>{label}</span>{note && <span className="studio-fold-note">{note}</span>}
      </button>
      <div id={id} hidden={!isOpen}>{isOpen && children}</div>
    </section>
  );
}
export const Warned = ({ children }: { children: ReactNode }) => <p className="studio-warned" dir={useTextDirection()}><WarningIcon />{children}</p>;
