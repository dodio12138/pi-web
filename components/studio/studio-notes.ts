import { useSyncExternalStore } from "react";
import { getBrowserStorage } from "@/lib/browser-storage";
import type { ContextAnswer, ContextMark, ContextNote, NoteSays, NoteWords, Relinking, Target } from "@/lib/studio-context-child";
import { NOTE_ORDER, keyOfTarget } from "./context-view";
import { asClientError, studioApi, type ClientError, type ViewOf } from "./studio-client";

// What a person is writing about a chat (UI-ADR-0045). It is kept outside the
// view, because neither a new plan nor another tab may take it away, and in
// localStorage, because leaving the page may not either. The first half is
// rules, the second what is on its way to Studio.

type NoteId = ContextNote["id"];
/** All that a note says. */
export type Words = Pick<ContextNote, "text" | "kind" | "state" | "followUp" | "supersedes" | "contradicts">;
export interface NoteDraft {
  id: NoteId;
  entry: string;
  /** What it stands on. Null for words that were picked by themselves, which only a note that is there can do. */
  target: Target | null;
  /** The revision that it began from, and 0 for a note that was not written yet. */
  base: number;
  from: Words;
  now: Words;
  /** What was sent, and may have been written though no answer came. */
  sent: Words[];
  isSaving: boolean;
  error: ClientError | null;
}
export type Drafts = ReadonlyMap<string, NoteDraft>;

const NOTHING: Words = { text: "", kind: null, state: "proposed", followUp: false, supersedes: [], contradicts: [] };
/** Each field in its place and links in order, so that two can be compared. */
export const wordsOf = ({ text, kind, state, followUp, supersedes, contradicts }: Words): Words => ({ text, kind, state, followUp, supersedes: [...supersedes].sort(), contradicts: [...contradicts].sort() });
const isSame = (one: Words, other: Words) => JSON.stringify(wordsOf(one)) === JSON.stringify(wordsOf(other));

const relinking = (from: NoteId[], now: NoteId[]): Relinking => ({ add: now.filter((id) => !from.includes(id)), remove: from.filter((id) => !now.includes(id)) });
/** Only what the person changed: what somebody else changed meanwhile is no concern of it. */
export function changeOf({ from, now }: Pick<NoteDraft, "from" | "now">): NoteWords {
  const change: NoteWords = {};
  if (now.text !== from.text) change.text = now.text;
  if (now.kind !== from.kind) change.kind = now.kind;
  if (now.state !== from.state) change.state = now.state;
  if (now.followUp !== from.followUp) change.followUp = now.followUp;
  for (const type of ["supersedes", "contradicts"] as const) {
    const links = relinking(from[type], now[type]);
    if (links.add.length + links.remove.length > 0) change[type] = links;
  }
  return change;
}
/** Nothing in it is waiting to be written. */
export const isClean = (draft: NoteDraft): boolean => draft.base > 0 && Object.keys(changeOf(draft)).length === 0;
function applied(words: Words, { supersedes, contradicts, ...change }: NoteWords): Words {
  const relinked = (ids: NoteId[], { add, remove }: Relinking = { add: [], remove: [] }) => [...new Set([...ids.filter((id) => !remove.includes(id)), ...add])];
  return wordsOf({ ...words, ...change, supersedes: relinked(words.supersedes, supersedes), contradicts: relinked(words.contradicts, contradicts) });
}

export type Meeting =
  /** Nothing is in the way. */
  | { state: "clear"; draft: NoteDraft }
  /** The note says all of it already. */
  | { state: "done" }
  /** Somebody changed the note since, or deleted it. The person decides. */
  | { state: "changed" | "deleted" };
/** What is written here against the note as it is now. */
export function meet(draft: NoteDraft, note: ContextNote | null): Meeting {
  if (!note) return draft.base === 0 ? { state: "clear", draft } : { state: "deleted" };
  // Its answer was lost, and here it is.
  const written = draft.sent.find((words) => isSame(note, words));
  const mine = written ? { ...draft, base: note.revision, from: written } : draft;
  if (isSame(applied(wordsOf(note), changeOf(mine)), note)) return { state: "done" };
  return note.revision === mine.base ? { state: "clear", draft: mine } : { state: "changed" };
}
/** The person has seen what it says now, and still wants what they changed. */
export const keepMine = (draft: NoteDraft, note: ContextNote): NoteDraft => ({ ...draft, base: note.revision, from: wordsOf(note), now: applied(wordsOf(note), changeOf(draft)), sent: [], error: null });

export const draftOf = ({ id, target, revision, ...note }: ContextNote, entry: string): NoteDraft => ({ id, entry, target, base: revision, from: wordsOf(note), now: wordsOf(note), sent: [], isSaving: false, error: null });
/** A new note says that the thing is decided: that is what the person has just said by pressing the flag. */
export const newDraft = (target: Target, words: Words = { ...NOTHING, state: "confirmed" }): NoteDraft => ({ id: newNoteId(), entry: target.entry, target, base: 0, from: NOTHING, now: words, sent: [], isSaving: false, error: null });

function newNoteId(): NoteId {
  if (typeof crypto.randomUUID === "function") return `note_${crypto.randomUUID()}` as NoteId;
  // Without HTTPS there is only this.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return `note_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-")}` as NoteId;
}

/** What stands on one place: a note, one that is on its way there, or both. `says` is null as long as Studio has nothing of it. */
export interface Held { id: NoteId; says: NoteSays | null; isLater: boolean; draft: NoteDraft | null }
/** What the flag of a place stands for: of several notes the one that a person should know about first. */
export function heldAt(target: Target, marks: readonly ContextMark[], drafts: Drafts): Held | null {
  const key = keyOfTarget(target);
  const isHere = (one: Target | null) => one !== null && one.entry === target.entry && keyOfTarget(one) === key;
  const [mark] = marks.filter((one) => isHere(one.target)).sort((a, b) => NOTE_ORDER.indexOf(a.says) - NOTE_ORDER.indexOf(b.says));
  if (mark) return { id: mark.id, says: mark.says, isLater: mark.followUp, draft: drafts.get(mark.id) ?? null };
  const draft = [...drafts.values()].find((one) => isHere(one.target));
  return draft ? { id: draft.id, says: draft.base > 0 ? draft.from.state : null, isLater: draft.base > 0 && draft.from.followUp, draft } : null;
}

// On its way

export interface Chat { cwd: string; session: string }
/** How the last write ended. `asked`: what its `view` is an answer to. */
export interface Outcome { id: NoteId; /** What it says now. Null when it was deleted. */ state: Words["state"] | null; view: ContextAnswer | null; asked: ViewOf | undefined; error: ClientError | null }
export interface NotesState { drafts: Drafts; outcome: Outcome | null }

const PREFIX = "pi-web:studio-note:";
/** What nobody came back to for so long goes: its chat may have been deleted. */
export const KEPT_MS = 30 * 24 * 60 * 60 * 1000;
const states = new Map<string, NotesState>();
const listeners = new Set<() => void>();
const lines = new Map<string, Promise<void>>();
/** Those that the browser did not take. */
const unkept = new Set<string>();

function restored(session: string): Drafts {
  const drafts = new Map<string, NoteDraft>();
  const storage = getBrowserStorage();
  if (!storage) return drafts;
  try {
    for (const key of Object.keys(storage).filter((name) => name.startsWith(PREFIX))) {
      const { at, draft } = JSON.parse(storage.getItem(key) ?? "{}") as { at?: number; draft?: NoteDraft };
      if (!draft || typeof at !== "number" || Date.now() - at > KEPT_MS) storage.removeItem(key);
      else if (key === `${PREFIX}${session}:${draft.id}`) drafts.set(draft.id, { ...draft, isSaving: false, error: null });
    }
  } catch { /* storage is optional */ }
  return drafts;
}
function keep(session: string, id: string, draft: NoteDraft | null): void {
  const key = `${PREFIX}${session}:${id}`;
  unkept.delete(key);
  try {
    const storage = getBrowserStorage();
    if (!draft || isClean(draft)) storage?.removeItem(key);
    else if (storage) storage.setItem(key, JSON.stringify({ at: Date.now(), draft }));
    else unkept.add(key);
  } catch {
    if (draft) unkept.add(key);
  }
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("beforeunload", (event) => {
    if (unkept.size === 0) return;
    event.preventDefault();
    // Older Safari and Chrome ask only when returnValue is set.
    event.returnValue = "";
  });
}

export function notesState(session: string): NotesState {
  if (!states.has(session)) states.set(session, { drafts: restored(session), outcome: null });
  return states.get(session)!;
}
function change(session: string, next: Partial<NotesState>) {
  states.set(session, { ...notesState(session), ...next });
  for (const listener of listeners) listener();
}
/** Puts a draft in the place of the one with its ID, or takes it away. */
export function setDraft(session: string, id: NoteId, draft: NoteDraft | null, outcome?: Outcome): void {
  const drafts = new Map(notesState(session).drafts);
  if (draft) drafts.set(id, draft);
  else drafts.delete(id);
  keep(session, id, draft);
  change(session, { drafts, ...(outcome ? { outcome } : {}) });
}

/** One after the other for each chat, so that a second change of a note knows what became of the first. */
function inLine(session: string, work: () => Promise<void>): Promise<void> {
  const line = (lines.get(session) ?? Promise.resolve()).then(work);
  lines.set(session, line.catch(() => {}));
  return line;
}

type Api = Pick<typeof studioApi, "addNote" | "reviseNote" | "deleteNote">;
/**
 * Writes what a draft says. It goes on whatever becomes of the view, and what
 * fails keeps every word. `question` is asked when its turn comes.
 */
export function saveNote({ cwd, session }: Chat, id: NoteId, question: () => ViewOf | undefined, api: Api = studioApi): Promise<void> {
  const latest = () => notesState(session).drafts.get(id);
  const first = latest();
  if (!first) return Promise.resolve();
  setDraft(session, id, { ...first, isSaving: true, error: null });
  return inLine(session, async () => {
    const draft = latest();
    if (!draft) return;
    const words = changeOf(draft);
    // Written by the one before in the line.
    if (isClean(draft)) return setDraft(session, id, { ...draft, isSaving: false });
    setDraft(session, id, { ...draft, isSaving: true, sent: [...draft.sent, draft.now] });
    const view = question();
    const body = { cwd, session, note: id, change: words, view };
    try {
      const answer = draft.base === 0 ? await api.addNote({ ...body, on: draft.target! }) : await api.reviseNote({ ...body, expected: draft.base });
      // Whoever went on writing meanwhile goes on from here. Else it is clean, and stands for the note until a view has that.
      setDraft(session, id, { ...latest() ?? draft, base: answer.revision, from: draft.now, sent: [], isSaving: false }, { id, state: draft.now.state, view: answer.view ?? null, asked: view, error: null });
    } catch (cause) {
      const error = asClientError(cause);
      const now = latest();
      const outcome = { id, state: null, view: null, asked: view, error };
      if (now) setDraft(session, id, { ...now, isSaving: false, error }, outcome);
      else change(session, { outcome });
    }
  });
}

/** After a reload: asks again for the answers that the page before did not wait for. Studio writes nothing twice. */
export function resumeNotes(chat: Chat, question: () => ViewOf | undefined, api: Api = studioApi): void {
  for (const { id, sent, now, isSaving, error } of notesState(chat.session).drafts.values()) {
    if (!isSaving && !error && sent.length > 0 && isSame(sent.at(-1)!, now)) void saveNote(chat, id, question, api);
  }
}

/** Once a view has them, notes that were written speak for themselves. `but`: one that is still looked at. */
export function dropClean(session: string, but: string | null): void {
  for (const draft of notesState(session).drafts.values()) if (isClean(draft) && !draft.isSaving && draft.id !== but) setDraft(session, draft.id, null);
}

/** Deletes a note for good, with whatever was being written on it. */
export function forgetNote({ cwd, session }: Chat, id: NoteId, expected: number, question: () => ViewOf | undefined, api: Api = studioApi): Promise<void> {
  return inLine(session, async () => {
    const view = question();
    let answer: { view?: ContextAnswer | null } = {};
    try {
      answer = await api.deleteNote({ cwd, session, note: id, expected, apply: true, view }) as typeof answer;
    } catch (cause) {
      // It was gone already: by this request, when its answer was lost.
      if (asClientError(cause).code !== "NOT_FOUND_OR_DENIED") throw cause;
    }
    setDraft(session, id, null, { id, state: null, view: answer.view ?? null, asked: view, error: null });
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const NONE: NotesState = { drafts: new Map(), outcome: null };
export const useNotes = (session: string): NotesState => useSyncExternalStore(subscribe, () => notesState(session), () => NONE);
