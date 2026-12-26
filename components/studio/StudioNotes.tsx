import { Fragment, useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { ContextMark, ContextNote, NoteSays, Target } from "@/lib/studio-context-child";
import { useI18n } from "@/hooks/useI18n";
import { ConfigButton } from "../SettingsUi";
import { MoreIcon, PencilIcon, RestoreIcon, SpinnerIcon, TrashIcon } from "../SidebarIcons";
import { NOTE_ORDER, noteKey, plain } from "./context-view";
import { Batches, ErrorText, Icon, WarningIcon, useTextDirection } from "./StudioParts";
import { asClientError, type ClientError } from "./studio-client";
import { draftOf, heldAt, isClean, meet, type Drafts, type Held, type Meeting, type NoteDraft, type Words } from "./studio-notes";

// What the person says about a part of the chat (UI-ADR-0045): one flag, which
// stands for the note, and one small form that opens where it stands.

const POLE = <path d="M5 21V4" />;
const FLAG = <path d="M5 21V4h14l-4 4.5 4 4.5H5" />;
/** All on one pole. Empty, half and full, as with the marks before the rows; the others tell themselves apart by their shape, without a colour. */
export const NOTES: Record<NoteSays | "none", ReactNode> = {
  none: FLAG,
  confirmed: <path d="M5 21V4h14l-4 4.5 4 4.5H5" fill="currentColor" />,
  proposed: <>{FLAG}<path d="M5 8.5h10L19 13H5z" fill="currentColor" stroke="none" /></>,
  disputed: <>{POLE}<path d="M11 7a4 4 0 1 1 5.6 3.7c-1.1.5-1.6 1.2-1.6 2.6M15 17.4v.1" /></>,
  superseded: <>{POLE}<path d="M9.5 9H20M15.5 4.5L20 9l-4.5 4.5" /></>,
  invalid: <>{POLE}<path d="M10.5 4.5l9 9M19.5 4.5l-9 9" /></>,
  conflict: <path d="M12 4l9 16H3zM12 10v4M12 17.2v.1" />,
};
export const LATER = <path d="M6 3.5h12V21l-6-4.5L6 21z" />;
/** Those that a person can say of a note. That it is superseded follows from another one. */
const STATES = ["confirmed", "proposed", "disputed", "invalid"] as const;
const KINDS = ["decision", "requirement", "constraint", "goal", "question", "answer", "proposal", "fact"] as const;

export function Later() {
  const { t } = useI18n();
  return <span className="studio-flag" title={t("studio.context.note.later")}><Icon size={12}>{LATER}</Icon><span className="sr-only">{t("studio.context.note.later")}</span></span>;
}

/** A finger or a key that stays down is one press. */
const isRepeated = (event: KeyboardEvent) => event.repeat && (event.key === "Enter" || event.key === " ");
const isComposing = (event: KeyboardEvent) => event.nativeEvent.isComposing || event.keyCode === 229;

/** Without a note, one press says that this is decided. With one, it opens what is said. */
export function Flag({ held, name, isOpen, tabIndex, onPress }: { held: Held | null; name: string; isOpen: boolean; tabIndex?: number; onPress: () => void }) {
  const { t } = useI18n();
  const says = held?.says ?? "none";
  const draft = held?.draft && (held.draft.isSaving || !isClean(held.draft)) ? held.draft : null;
  const label = draft?.isSaving ? t("studio.context.note.saving") : draft ? t("studio.context.note.unsaved") : says !== "none" ? t(noteKey(says)) : t("studio.context.note.decide");
  return (
    <button
      type="button" className={`studio-icon-button studio-flag is-${draft?.error ? "failed" : draft ? "draft" : says}${held ? " is-on" : ""}`} data-flag={held?.id} tabIndex={tabIndex}
      title={label} aria-label={`${label}: ${name}`} aria-expanded={held ? isOpen : undefined} aria-busy={draft?.isSaving || undefined}
      onKeyDown={(event) => { if (isRepeated(event)) event.preventDefault(); }} onClick={onPress}
    >
      {draft?.isSaving ? <SpinnerIcon size={13} className="sidebar-spin" /> : draft ? <PencilIcon size={13} /> : <Icon size={14}>{NOTES[says]}</Icon>}
    </button>
  );
}

/** What a note says beside its flag, or nothing when the flag says it all. `withState`: in words, too. `withQuote`: it does not stand beside what it is about. */
export function NoteText({ note, withState = false, withQuote = false }: { note: ContextNote; withState?: boolean; withQuote?: boolean }) {
  const { t } = useI18n();
  const says: NoteSays = note.conflictsWith.length > 0 ? "conflict" : note.says;
  const others = says === "conflict" ? note.conflictsWith : note.supersededBy;
  if (!withState && !note.text && !note.kind && others.length === 0) return null;
  return (
    <div className="studio-note-text">
      {(withState || note.kind) && <p className="studio-meta">{withState && <span>{t(noteKey(says))}</span>}{note.kind && <span>{t(`studio.context.kind.${note.kind}`)}</span>}</p>}
      {note.text && <p className={says === "superseded" || says === "invalid" ? "studio-text is-over" : "studio-text"} dir="auto">{note.text}</p>}
      {withQuote && note.quote && <blockquote dir="auto">{note.quote}</blockquote>}
      {others.length > 0 && <p className="studio-meta">{others.map((text, index) => <Fragment key={index}><span dir="auto">{says === "conflict" ? "≠" : "→"} {text}</span></Fragment>)}</p>}
    </div>
  );
}

export interface NoteFormProps {
  /** Null for one that is not written yet, or not any more. */
  note: ContextNote | null;
  draft: NoteDraft;
  meeting: Meeting;
  /** The other notes of this chat. */
  others: readonly ContextMark[];
  /** Whether it was just opened, and the words are what comes next. */
  takeFocus: () => boolean;
  onChange: (words: Words) => void;
  onSave: () => void;
  /** Closes it and loses nothing. */
  onClose: () => void;
  /** Null when there is nothing to throw away. */
  onDiscard: (() => void) | null;
  onKeepMine: () => void;
  askFarewell: () => Promise<{ revisions: number; referredBy: number }>;
  /** With as many revisions as were said to go. */
  onDelete: (revisions: number) => Promise<void>;
}

/** The words first; what else can be said of a note comes when it is asked for. */
export function NoteForm({ note, draft, meeting, others, takeFocus, onChange, onSave, onClose, onDiscard, onKeepMine, askFarewell, onDelete }: NoteFormProps) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const { now: words, error } = draft;
  const [isMore, setMore] = useState(words.kind !== null || words.supersedes.length + words.contradicts.length > 0);
  const text = useRef<HTMLTextAreaElement>(null);
  const isChanged = meeting.state === "changed";
  const canSave = !isChanged && (meeting.state !== "deleted" || draft.target !== null);
  useEffect(() => {
    if (!takeFocus()) return;
    const field = text.current!;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [takeFocus]);
  const link = (type: "supersedes" | "contradicts", id: ContextMark["id"]) => {
    const isOn = words[type].includes(id);
    // One takes the place of another or stands against it, not both.
    onChange({ ...words, supersedes: words.supersedes.filter((one) => one !== id), contradicts: words.contradicts.filter((one) => one !== id), [type]: isOn ? words[type].filter((one) => one !== id) : [...words[type], id] });
  };
  return (
    <form
      className="studio-note-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) onSave();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || isComposing(event)) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      {isChanged && note && (
        <div role="alert" className="studio-note-theirs">
          <p className="studio-room-problem" dir={dir}><WarningIcon />{t("studio.context.note.changed")}</p>
          <NoteText note={note} withState />
          <div className="studio-note-line">
            <ConfigButton size="small" onClick={onKeepMine}>{t("studio.keep")}</ConfigButton>
            {onDiscard && <ConfigButton size="small" onClick={onDiscard}>{t("studio.context.note.takeTheirs")}</ConfigButton>}
          </div>
        </div>
      )}
      {meeting.state === "deleted" && <p role="alert" className="studio-room-problem" dir={dir}><WarningIcon />{t("studio.context.note.gone")}</p>}
      <textarea
        ref={text} className="studio-input" dir="auto" rows={Math.min(8, words.text.split("\n").length)} value={words.text} placeholder={t("studio.context.note.words")} aria-label={t("studio.context.note.words")}
        onChange={(event) => onChange({ ...words, text: event.target.value })}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || isComposing(event)) return;
          event.preventDefault();
          if (!event.repeat) event.currentTarget.form?.requestSubmit();
        }}
      />
      <div className="studio-note-line">
        <span role="group" aria-label={t("studio.context.note.state")} className="studio-note-states">
          {STATES.map((state) => (
            <button key={state} type="button" className="studio-icon-button" aria-pressed={words.state === state} title={t(noteKey(state))} aria-label={t(noteKey(state))} onClick={() => onChange({ ...words, state })}><Icon size={14}>{NOTES[state]}</Icon></button>
          ))}
        </span>
        <span className="studio-note-state" aria-hidden="true">{t(noteKey(words.state))}</span>
        <button type="button" className="studio-icon-button" aria-pressed={words.followUp} title={t("studio.context.note.later")} aria-label={t("studio.context.note.later")} onClick={() => onChange({ ...words, followUp: !words.followUp })}><Icon size={14}>{LATER}</Icon></button>
        <button type="button" className="studio-icon-button" aria-expanded={isMore} title={t("studio.context.note.more")} aria-label={t("studio.context.note.more")} onClick={() => setMore(!isMore)}><MoreIcon size={14} /></button>
        {onDiscard && !isChanged && <button type="button" className="studio-icon-button" title={t("studio.context.note.discard")} aria-label={t("studio.context.note.discard")} onClick={onDiscard}><RestoreIcon size={14} /></button>}
        {canSave && <ConfigButton type="submit" size="small" variant="primary" className="studio-note-save">{t("studio.save")}</ConfigButton>}
      </div>
      {error && meeting.state === "clear" && <div role="alert" className="studio-error"><ErrorText error={error} /></div>}
      {isMore && (
        <>
          <label className="studio-note-kind">
            <span>{t("studio.kinds")}</span>
            <select className="studio-input" value={words.kind ?? ""} onChange={(event) => onChange({ ...words, kind: (event.target.value || null) as Words["kind"] })}>
              <option value="">—</option>
              {KINDS.map((kind) => <option key={kind} value={kind}>{t(`studio.context.kind.${kind}`)}</option>)}
            </select>
          </label>
          {others.length > 0 && <Others others={others} words={words} onLink={link} />}
          {note && <Farewell ask={askFarewell} onDelete={onDelete} />}
        </>
      )}
    </form>
  );
}

/** The other notes by their words, those that hold before those that do not. */
function Others({ others, words, onLink }: { others: readonly ContextMark[]; words: Words; onLink: (type: "supersedes" | "contradicts", id: ContextMark["id"]) => void }) {
  const { t } = useI18n();
  const isOver = ({ says }: ContextMark) => NOTE_ORDER.indexOf(says) >= NOTE_ORDER.indexOf("superseded");
  const sorted = [...others.filter((mark) => !isOver(mark)), ...others.filter(isOver)];
  return (
    <ul className="studio-note-others" aria-label={t("studio.context.note.others")}>
      <Batches items={sorted}>{(mark) => (
        <li key={mark.id}>
          <span className={`studio-flag is-${mark.says}`} title={t(noteKey(mark.says))}><Icon size={13}>{NOTES[mark.says]}</Icon><span className="sr-only">{t(noteKey(mark.says))}</span></span>
          <span className="studio-name" dir="auto" title={mark.title}>{plain(mark.title)}</span>
          {(["supersedes", "contradicts"] as const).map((type) => {
            const label = t(`studio.context.note.${type}`);
            return (
              <button key={type} type="button" className="studio-icon-button" aria-pressed={words[type].includes(mark.id)} title={label} aria-label={`${label}: ${plain(mark.title)}`} onClick={() => onLink(type, mark.id)}>
                <Icon size={14}>{type === "supersedes" ? <path d="M4 7h10a5 5 0 0 1 0 10H6M10 13l-4 4 4 4" /> : <path d="M5 9h14M5 15h14M16 4L8 20" />}</Icon>
              </button>
            );
          })}
        </li>
      )}</Batches>
    </ul>
  );
}

/** Two steps at two places. The second begins on the button that keeps the note, and Enter never deletes. */
function Farewell({ ask, onDelete }: { ask: NoteFormProps["askFarewell"]; onDelete: NoteFormProps["onDelete"] }) {
  const { t } = useI18n();
  const dir = useTextDirection();
  const [what, setWhat] = useState<{ revisions: number; referredBy: number } | null>(null);
  const [isBusy, setBusy] = useState(false);
  const [error, setError] = useState<ClientError | null>(null);
  const first = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (what) keep.current?.focus(); }, [what]);
  const run = async (work: () => Promise<void>) => {
    if (isBusy) return;
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (cause) {
      setError(asClientError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="studio-note-farewell">
      <button ref={first} type="button" className="studio-icon-button" aria-expanded={what !== null} aria-disabled={isBusy || what !== null} aria-busy={isBusy || undefined} title={t("studio.context.note.delete")} aria-label={t("studio.context.note.delete")} onClick={() => { if (!what) void run(async () => setWhat(await ask())); }}>
        {isBusy ? <SpinnerIcon size={14} className="sidebar-spin" /> : <TrashIcon size={14} />}
      </button>
      {what && (
        <div role="group" aria-label={t("studio.context.note.delete")}>
          <p dir={dir}>{t("studio.context.note.farewell", { count: what.revisions })}{what.referredBy > 0 && <> {t("studio.context.note.unlinked", { count: what.referredBy })}</>}</p>
          <div className="studio-note-line">
            <ConfigButton ref={keep} size="small" onClick={() => { setWhat(null); first.current?.focus(); }}>{t("sidebar.cancel")}</ConfigButton>
            <ConfigButton size="small" variant="danger" aria-disabled={isBusy} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }} onClick={(event) => { if (event.detail < 2) void run(() => onDelete(what.revisions)); }}>{t("studio.context.note.delete")}</ConfigButton>
          </div>
        </div>
      )}
      {error && <div role="alert" className="studio-error"><ErrorText error={error} /></div>}
    </div>
  );
}

/** What the view does with notes, for every place that a note can stand on. */
export interface NotesControl {
  marks: ReadonlyMap<string, readonly ContextMark[]>;
  all: readonly ContextMark[];
  drafts: Drafts;
  /** The note whose form is open. */
  editing: string | null;
  press: (target: Target, held: Held | null) => void;
  toggle: (held: Held, entry: string) => void;
  takeFocus: (id: string) => boolean;
  change: (draft: NoteDraft, words: Words) => void;
  save: (draft: NoteDraft, meeting: Meeting) => void;
  close: (id: string) => void;
  discard: (id: NoteDraft["id"]) => void;
  keepMine: (draft: NoteDraft, note: ContextNote) => void;
  ask: (note: ContextNote) => ReturnType<NoteFormProps["askFarewell"]>;
  remove: (note: ContextNote, revisions: number) => Promise<void>;
}
export const heldOn = ({ marks, drafts }: NotesControl, target: Target): Held | null => heldAt(target, marks.get(target.entry) ?? [], drafts);

/** Beside or under a flag: what the note says, or its form. `isApart`: not where the text is that it is about. `notes`: those of the entry, or null while they are read. */
export function NoteSlot({ held, entry, notes, control, isApart = false }: { held: Held; entry: string; notes: readonly ContextNote[] | null; control: NotesControl; isApart?: boolean }) {
  const { id } = held;
  const note = notes?.find((one) => one.id === id) ?? null;
  const takeFocus = useCallback(() => control.takeFocus(id), [control, id]);
  if (control.editing !== id) return note && <NoteText note={note} withState={isApart} withQuote={isApart} />;
  const draft = held.draft && (!note || !isClean(held.draft)) ? held.draft : note && draftOf(note, entry);
  if (!draft) return <SpinnerIcon className="sidebar-spin" />;
  // Listed, and only not read yet.
  const isThere = notes === null || (!note && control.all.some((mark) => mark.id === id));
  const meeting: Meeting = isThere || isClean(draft) ? { state: "clear", draft } : meet(draft, note);
  return (
    <NoteForm
      key={id} note={note} draft={draft} meeting={meeting} others={control.all.filter((mark) => mark.id !== id)} takeFocus={takeFocus}
      onChange={(words) => control.change(meeting.state === "clear" ? meeting.draft : draft, words)} onSave={() => control.save(draft, meeting)} onClose={() => control.close(id)}
      onDiscard={isClean(draft) || draft.isSaving ? null : () => control.discard(id)} onKeepMine={() => { if (note) control.keepMine(draft, note); }}
      askFarewell={() => control.ask(note!)} onDelete={(revisions) => control.remove(note!, revisions)}
    />
  );
}
