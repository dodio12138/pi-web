import { useCallback, useEffect, useRef, useState } from "react";
import type { ContextAnswer, ContextEntry } from "@/lib/studio-context-child";
import { targetsOf, type Trial } from "./context-view";
import { asClientError, studioApi, type ClientError } from "./studio-client";

interface Asked { cwd: string; session: string; window: number | null; trial: Trial }
const bodyOf = ({ cwd, session, window, trial }: Asked) => ({ cwd, session, window, lock: targetsOf(trial, "lock"), exclude: targetsOf(trial, "exclude") });

/** Several clicks in a row are one question. */
const PAUSE_MS = 120;

/**
 * What Studio says of the open chat, and of the entry that is looked at closely.
 * It is asked when the view opens, and again when the chat has grown or something
 * else is tried. A plan takes seconds in a long chat, so what was known stays until
 * the next answer, and a question that nobody waits for any more is taken back.
 */
export function useStudioContext({ isShown, leaf, opened, ...asked }: Asked & { isShown: boolean; leaf: string | null | undefined; opened: string | null }) {
  const { cwd, session, window, trial } = asked;
  const [answer, setAnswer] = useState<ContextAnswer | null>(null);
  const [error, setError] = useState<ClientError | null>(null);
  const [isLoading, setLoading] = useState(false);
  const [turn, setTurn] = useState(0);
  const [entry, setEntry] = useState<{ of: ContextAnswer; entry: ContextEntry } | null>(null);
  const [entryError, setEntryError] = useState<ClientError | null>(null);
  const isKnown = useRef(false);
  const latest = useRef({ opened, asked });
  useEffect(() => { latest.current = { opened, asked }; });

  useEffect(() => {
    if (!isShown || leaf === undefined) return;
    const controller = new AbortController();
    setLoading(true);
    const timer = setTimeout(() => {
      const open = latest.current.opened;
      studioApi.viewContext({ ...bodyOf({ cwd, session, window, trial }), leaf, ...(open === null ? {} : { open }) }, controller.signal).then(
        (found) => {
          isKnown.current = true;
          setAnswer(found);
          if (found.state === "ready" && found.open) setEntry({ of: found, entry: found.open });
          setError(null);
          setLoading(false);
        },
        (cause: unknown) => {
          if (controller.signal.aborted) return;
          setError(asClientError(cause));
          setLoading(false);
        },
      );
    }, isKnown.current ? PAUSE_MS : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [isShown, cwd, session, leaf, window, trial, turn]);

  // One that was opened since: only that is asked for, unless a new plan is on its way and brings it.
  const known = entry !== null && entry.entry.id === opened ? entry : null;
  const isMissing = known === null || known.of !== answer;
  useEffect(() => {
    setEntryError(null);
    if (answer?.state !== "ready" || opened === null || !isMissing || isLoading) return;
    const row = answer.rows.find(({ id }) => id === opened);
    if (!row) return;
    const controller = new AbortController();
    const isPartly = row.sign !== undefined && (row.sign === "part" || row.why === undefined);
    studioApi.contextEntry({ ...bodyOf(latest.current.asked), leaf: answer.leaf, entry: opened, isPartly }, controller.signal).then(
      (found) => setEntry({ of: answer, entry: found }),
      (cause: unknown) => { if (!controller.signal.aborted) setEntryError(asClientError(cause)); },
    );
    return () => controller.abort();
  }, [answer, opened, isMissing, isLoading]);

  return { answer, error, isLoading, entry: known?.entry ?? null, entryError, reload: useCallback(() => setTurn((count) => count + 1), []) };
}
