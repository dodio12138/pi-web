import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ContextAnswer, ContextMark } from "@/lib/studio-context-child";
import { useI18n } from "@/hooks/useI18n";
import { marksByEntry, noteKey } from "./context-view";
import type { NotesControl } from "./StudioNotes";
import { studioApi, type ViewOf } from "./studio-client";
import { dropClean, forgetNote, keepMine, newDraft, resumeNotes, saveNote, setDraft, useNotes, type NoteDraft, type Words } from "./studio-notes";

const NO_MARKS: ContextMark[] = [];

/** The notes of the open chat, as the view shows and changes them. What is being written is in `studio-notes.ts`; here is only which form is open. */
export function useNotesControl({ cwd, sessionId, marks: all = NO_MARKS, opened, isCovered, root, question, accept, reload, onOpen, onAnnounce }: {
  cwd: string; sessionId: string; marks: ContextMark[] | undefined; opened: string | null; isCovered: boolean; root: RefObject<HTMLElement | null>;
  question: () => ViewOf | undefined; accept: (found: ContextAnswer, to: ViewOf | undefined) => void; reload: () => void; onOpen: (entry: string) => void; onAnnounce: (text: string) => void;
}): NotesControl & { show: (id: string) => void } {
  const { t } = useI18n();
  const { drafts, outcome } = useNotes(sessionId);
  const marks = useMemo(() => marksByEntry(all), [all]);
  const [editing, setEditing] = useState<string | null>(null);
  /** The form that takes the focus when it is there. */
  const focused = useRef<string | null>(null);
  const chat = useMemo(() => ({ cwd, session: sessionId }), [cwd, sessionId]);

  // Each end of a write once, and none that was there before this view.
  const seen = useRef(outcome);
  useLayoutEffect(() => {
    if (outcome === seen.current || !outcome) return;
    seen.current = outcome;
    if (outcome.view) accept(outcome.view, outcome.asked);
    // Without an answer nothing is known to be different.
    else if (outcome.error?.code !== "NETWORK") reload();
    if (!outcome.error) onAnnounce(t(outcome.state ? noteKey(outcome.state) : "studio.context.note.deleted"));
  }, [outcome, accept, reload, onAnnounce, t]);
  const isKnown = all !== NO_MARKS;
  useEffect(() => { if (isKnown) resumeNotes(chat, question); }, [isKnown, chat, question]);
  useEffect(() => { if (isKnown) dropClean(sessionId, editing); }, [isKnown, all, sessionId, editing]);

  /** To the flag that the form belongs to, which stays where it is. */
  const close = (id: string) => {
    const shown = [...root.current?.querySelectorAll<HTMLElement>(`[data-flag="${id}"], [data-row=${JSON.stringify(opened)}]`) ?? []].filter((element) => element.getClientRects().length > 0);
    (shown.find((element) => element.dataset.flag) ?? shown[0])?.focus();
    setEditing(null);
  };
  const show = (id: string) => {
    // On a phone the keyboard would cover what can be chosen.
    focused.current = isCovered ? null : id;
    setEditing(id);
  };
  const toggle: NotesControl["toggle"] = ({ id }, entry) => {
    if (editing === id && opened === entry) return close(id);
    show(id);
    if (opened !== entry) onOpen(entry);
  };
  const send = (draft: NoteDraft) => {
    setDraft(sessionId, draft.id, draft);
    void saveNote(chat, draft.id, question);
  };
  /** Without those that were deleted since they were picked. */
  const linked = ({ from, now }: NoteDraft): Words => {
    const isThere = (type: "supersedes" | "contradicts") => now[type].filter((id) => from[type].includes(id) || all.some((mark) => mark.id === id));
    return { ...now, supersedes: isThere("supersedes"), contradicts: isThere("contradicts") };
  };
  return {
    marks, all, drafts, editing, close, show, toggle,
    press: (target, held) => (held ? toggle(held, target.entry) : send(newDraft(target))),
    takeFocus: (id) => {
      if (focused.current !== id) return false;
      focused.current = null;
      return true;
    },
    change: (draft, words) => setDraft(sessionId, draft.id, { ...draft, now: words }),
    save: (draft, meeting) => {
      close(draft.id);
      if (meeting.state === "deleted" && draft.target) {
        setDraft(sessionId, draft.id, null);
        send(newDraft(draft.target, linked(draft)));
      } else if (drafts.has(draft.id)) send({ ...(meeting.state === "clear" ? meeting.draft : draft), now: linked(draft) });
    },
    discard: (id) => {
      setDraft(sessionId, id, null);
      close(id);
    },
    keepMine: (draft, note) => {
      close(draft.id);
      const mine = keepMine(draft, note);
      send({ ...mine, now: linked(mine) });
    },
    ask: async (note) => await studioApi.deleteNote({ ...chat, note: note.id, expected: note.revision, apply: false }) as { revisions: number; referredBy: number },
    remove: async (note, revisions) => {
      await forgetNote(chat, note.id, revisions, question);
      setEditing(null);
      root.current?.querySelector<HTMLElement>(`[data-row=${JSON.stringify(opened)}]`)?.focus();
    },
  };
}
