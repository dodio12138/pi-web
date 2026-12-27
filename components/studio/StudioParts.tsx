import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { MessageKey } from "@/lib/i18n/types";
import { ConfigButton } from "../SettingsUi";
import { ChevronIcon, CloseIcon, SpinnerIcon } from "../SidebarIcons";
import type { ClientError } from "./studio-client";
import { errorText } from "./studio-view";

// What the views of the Studio tab share.

const line = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round" } as const;
export const Icon = ({ size = 15, children }: { size?: number; children: ReactNode }) => <svg width={size} height={size} viewBox="0 0 24 24" {...line} aria-hidden="true">{children}</svg>;
const KIND_PATHS: Record<string, ReactNode> = {
  skill: <path d="M13 3L5 14h6l-1 7 8-11h-6z" />,
  asset: <><rect x="3" y="4" width="18" height="16" rx="2" /><circle cx="9" cy="10" r="1.6" /><path d="M4 18l5-4 3 2 4-4 4 4" /></>,
  knowledge: <path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3zM5 17a3 3 0 0 1 3-3h11" />,
  template: <><rect x="4" y="3" width="16" height="18" rx="2" /><path d="M4 9h16M10 9v12" /></>,
  bundle: <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9" />,
  workflow: <><circle cx="6" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="M8.5 6H14a4 4 0 0 1 4 4v5.5" /></>,
};
export const kindLabel = (kind: string): MessageKey => `studio.kind.${kind}` as MessageKey;

/** What a resource is, as an icon with its name. Unknown for one that cannot be read. */
export function KindIcon({ kind }: { kind: string | null }) {
  const { t } = useI18n();
  const label = kind ? t(kindLabel(kind)) : undefined;
  return (
    <svg className="studio-kind" width="15" height="15" viewBox="0 0 24 24" {...line} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}>
      {label && <title>{label}</title>}
      {kind ? KIND_PATHS[kind] : <><circle cx="12" cy="12" r="9" /><path d="M6 18L18 6" /></>}
    </svg>
  );
}

export function WarningIcon() {
  return <svg width="12" height="12" viewBox="0 0 24 24" {...line} aria-hidden="true"><path d="M12 4l9 16H3zM12 10v4M12 17.2v.1" /></svg>;
}
export function UpIcon({ size = 14 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" {...line} aria-hidden="true"><path d="M12 20V5M6 11l6-6 6 6" /></svg>;
}
export function BackIcon() {
  return <svg className="studio-back-icon" width="16" height="16" viewBox="0 0 24 24" {...line} aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>;
}

/** The one place of a view that scrolls. It keeps its position while another view is in front, which not every browser does by itself. */
export function Scroller({ isShown, children }: { isShown: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const top = useRef(0);
  useLayoutEffect(() => {
    if (isShown && ref.current) ref.current.scrollTop = top.current;
  }, [isShown]);
  return (
    <div ref={ref} className="studio-scroll" hidden={!isShown} onScroll={(event) => { top.current = event.currentTarget.scrollTop; }}>
      <div className="studio-width">{children}</div>
    </div>
  );
}

/**
 * The direction of a sentence of ours. Not `dir="auto"`, which goes by the first
 * word: an Arabic sentence that begins with a resource's name would be turned round.
 */
export const useTextDirection = (): "rtl" | "ltr" => (useI18n().locale === "ar" ? "rtl" : "ltr");

export function Busy({ label }: { label: string }) {
  return <div className="studio-state" role="status"><SpinnerIcon className="sidebar-spin" size={16} /><span className="sr-only">{label}</span></div>;
}

/** One sentence and what can be done about it, in the place of a list that is not there. */
export function StateMessage({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return <div className="studio-state"><p dir={useTextDirection()}>{children}</p>{action}</div>;
}

export function ErrorText({ error, yaml }: { error: ClientError; yaml?: string }) {
  const { t } = useI18n();
  const { text, detail } = errorText(error, t);
  const dir = useTextDirection();
  return (
    <>
      <span dir={dir}>{text}</span>
      {detail && <span className="studio-error-detail" dir="auto">{detail}</span>}
      {yaml && <pre className="studio-code" dir="ltr" tabIndex={0}>{yaml}</pre>}
    </>
  );
}

/** A line above a list: something to know, with the one thing to do about it. */
export function Notice({ tone = "plain", action, onClose, children }: { tone?: "plain" | "warning" | "error"; action?: ReactNode; onClose?: () => void; children: ReactNode }) {
  const { t } = useI18n();
  const dir = useTextDirection();
  return (
    <div className={`studio-notice is-${tone}`} role={tone === "error" ? "alert" : "status"}>
      {tone !== "plain" && <WarningIcon />}
      <div className="studio-notice-text" dir={dir}>{children}</div>
      {action}
      {onClose && <button type="button" className="studio-icon-button" title={t("i18n.close")} aria-label={t("i18n.close")} onClick={onClose}><CloseIcon size={12} /></button>}
    </div>
  );
}

/** The row under the header that says where one is, and leads back. */
export function BackRow({ title, dir = "auto", onBack, children }: { title: string; dir?: "auto" | "rtl" | "ltr"; onBack: () => void; children?: ReactNode }) {
  const { t } = useI18n();
  return (
    <div className="studio-back-row">
      <button type="button" className="studio-icon-button" data-studio-focus="back" title={t("studio.back")} aria-label={t("studio.back")} onClick={onBack}><BackIcon /></button>
      <h3 dir={dir}>{title}</h3>
      {children}
    </div>
  );
}

const BATCH = 100;
/** Draws the first hundred, and the next on demand: a pack of a thousand files is no reason to wait. */
export function Batches<T>({ items, children }: { items: readonly T[]; children: (item: T) => ReactNode }) {
  const { t } = useI18n();
  const [shown, setShown] = useState(BATCH);
  return (
    <>
      {items.slice(0, shown).map(children)}
      {items.length > shown && (
        <li className="studio-more"><ConfigButton size="small" variant="ghost" onClick={() => setShown(shown + BATCH)}>{t("studio.more", { count: items.length - shown })}</ConfigButton></li>
      )}
    </>
  );
}

/** A heading that opens and closes what is under it. */
export function Fold({ label, note, defaultOpen, children }: { label: string; note?: ReactNode; defaultOpen: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <li className="studio-fold">
      <button type="button" className="studio-fold-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronIcon size={12} className="studio-chevron" />
        <span className="studio-path" dir="ltr">{label}</span>
        {note && <span className="studio-fold-note">{note}</span>}
      </button>
      {open && children}
    </li>
  );
}

/** What a person should know of a template before they have it. */
export function TemplateOnce({ className = "" }: { className?: string }) {
  return <p className={`studio-aside ${className}`} dir={useTextDirection()}>{useI18n().t("studio.template.once")}</p>;
}

/** One line of text to change in place: Enter or the button saves, Escape gives up. */
export function LineForm({ id, label, submitLabel, initial, isBusy, error, mono = true, empty, onSubmit, onCancel }: {
  id: string; label: string; submitLabel: string; initial: string; isBusy: boolean; error?: ReactNode; mono?: boolean; /** What it means to write nothing. Without it something has to be written. */ empty?: string; onSubmit: (value: string) => void; onCancel?: () => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initial);
  const text = value.trim();
  const canSubmit = !isBusy && (text !== "" || empty !== undefined);
  return (
    <form
      className="studio-line-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit) onSubmit(text);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || !onCancel) return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
    >
      <label htmlFor={id}>{label}</label>
      <div className="studio-line-form-row">
        <input
          id={id} value={value} placeholder={empty} autoFocus spellCheck={false} autoCapitalize="off" autoCorrect="off" dir={mono ? "ltr" : "auto"}
          className={mono ? "studio-input is-mono" : "studio-input"} aria-describedby={error ? `${id}-error` : undefined} aria-invalid={error ? true : undefined}
          onChange={(event) => setValue(event.target.value)} onFocus={(event) => event.target.select()}
        />
        <ConfigButton type="submit" variant="primary" aria-disabled={!canSubmit}>{submitLabel}</ConfigButton>
        {onCancel && <ConfigButton variant="ghost" onClick={onCancel}>{t("sidebar.cancel")}</ConfigButton>}
      </div>
      {error && <div id={`${id}-error`} role="alert" className="studio-error">{error}</div>}
    </form>
  );
}
