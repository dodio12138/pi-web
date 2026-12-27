import { useCallback, useEffect, useRef, useState } from "react";
import { asClientError, type ClientError, type KeepDone } from "./studio-client";
import { FOUND, OWN, dropDraft, keptDrafts, newKeepDraft, publishDraft, writeDraft, type AnyOrder, type KeepDraft } from "./keep-form";

// What is to go into the library from this folder: the drafts, which of them is
// open, and those that are on their way (M5-ADR-0072).

export interface KeepPlace { id: string; page: "pick" | "form" }
export interface Keeps {
  drafts: ReadonlyMap<string, KeepDraft>;
  place: KeepPlace | null;
  open: KeepDraft | null;
  errors: ReadonlyMap<string, ClientError>;
  begin(more: Partial<KeepDraft>, page: KeepPlace["page"]): void;
  go(place: KeepPlace | null): void;
  change(draft: KeepDraft): void;
  discard(id: string): void;
  publish(draft: KeepDraft, order: AnyOrder): void;
}

export function useKeeps(cwd: string, first: KeepPlace | null, onDone: (draft: KeepDraft, done: KeepDone) => void): Keeps {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, KeepDraft>>(() => keptDrafts(cwd));
  const [place, setPlace] = useState(first);
  const [errors, setErrors] = useState<ReadonlyMap<string, ClientError>>(new Map());
  const isThere = useRef(true);
  const done = useRef(onDone);
  useEffect(() => { done.current = onDone; });

  const put = useCallback((id: string, draft: KeepDraft | null) => setDrafts((before) => {
    const after = new Map(before);
    if (draft) after.set(id, draft);
    else after.delete(id);
    return after;
  }), []);
  const fail = useCallback((id: string, error: ClientError | null) => setErrors((before) => {
    const after = new Map(before);
    if (error) after.set(id, error);
    else after.delete(id);
    return after;
  }), []);
  const send = useCallback((draft: KeepDraft & { sent: AnyOrder }) => {
    put(draft.id, draft);
    fail(draft.id, null);
    publishDraft(cwd, draft).then((answer) => {
      if (!isThere.current) return;
      put(draft.id, null);
      done.current(draft, answer);
    }, (cause: unknown) => {
      if (!isThere.current) return;
      put(draft.id, { ...draft, sent: null });
      fail(draft.id, asClientError(cause));
    });
  }, [cwd, put, fail]);

  // What the page before a reload, or a tab that was closed, did not hear the end of.
  useEffect(() => {
    isThere.current = true;
    for (const draft of keptDrafts(cwd).values()) if (draft.sent) send({ ...draft, sent: draft.sent });
    return () => { isThere.current = false; };
  }, [cwd, send]);

  return {
    drafts, place, errors, open: place ? drafts.get(place.id) ?? null : null,
    begin(more, page) {
      const draft = newKeepDraft(more);
      // The same thing again goes on where it was left.
      const known = [...drafts.values()].find((one) => (draft.tasks ? [...one.tasks ?? []].sort().join() === [...draft.tasks].sort().join() : draft.from ? one.from?.attempt === draft.from.attempt : one.from === null && draft.resource !== FOUND && draft.resource !== OWN && one.resource === draft.resource));
      if (!known) put(draft.id, draft);
      setPlace({ id: known?.id ?? draft.id, page: known ? "form" : page });
    },
    go: setPlace,
    change(draft) {
      fail(draft.id, null);
      put(draft.id, draft);
      writeDraft(cwd, draft);
    },
    discard(id) {
      put(id, null);
      fail(id, null);
      dropDraft(cwd, id);
      setPlace(null);
    },
    publish: (draft, order) => send({ ...draft, sent: order }),
  };
}
