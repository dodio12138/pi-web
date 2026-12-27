import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { asClientError, studioApi, StudioCallError, type BindingOverview, type ClientError, type SelectTrial } from "./studio-client";
import { changeChosen, foldersOf, keepSelection, keptSelection, NOTHING_CHOSEN, requestOf, toggleChosen, verdictOf, withoutBound, type Chosen, type Selection } from "./selection";
import { isStaleError } from "./studio-view";

// What is chosen in the library for this project, and what Studio says it comes
// to (M5-ADR-0073). A trial writes nothing; only one runs at a time, and one
// that is not about the present choice any more is given up.

const SETTLE_MS = 200;

export interface SelectionState {
  chosen: Selection;
  folders: ReadonlyMap<string, string>;
  /** The last answer. While `isPending` it is about the choice before this one. */
  trial: SelectTrial | null;
  isPending: boolean;
  /** There was no answer about this choice. */
  error: ClientError | null;
  isAdding: boolean;
  addFailure: { error: ClientError; yaml?: string } | null;
  /** Something else than what was shown would have been added, so nothing was. */
  hasChanged: boolean;
  canAdd: boolean;
  toggle: (key: string, resource: Pick<Chosen, "name" | "kind" | "slug">) => void;
  change: (key: string, change: Partial<Chosen>) => void;
  clear: () => void;
  retry: () => void;
  /** Whether they are all in the project now. */
  add: () => Promise<boolean>;
}

export function useSelection(cwd: string, bindings: readonly BindingOverview[], isShown: boolean): SelectionState {
  const [chosen, setChosen] = useState<Selection>(() => keptSelection(cwd));
  const [answer, setAnswer] = useState<{ id: string; trial: SelectTrial | null; error: ClientError | null } | null>(null);
  const [turn, setTurn] = useState(0);
  const [isAdding, setAdding] = useState(false);
  const [addFailure, setAddFailure] = useState<SelectionState["addFailure"]>(null);
  const [hasChanged, setChanged] = useState(false);
  const isBusy = useRef(false);

  useEffect(() => { keepSelection(cwd, chosen); }, [cwd, chosen]);
  // What the project has by now is chosen no longer.
  useEffect(() => { setChosen((before) => withoutBound(before, bindings)); }, [bindings]);

  const folders = useMemo(() => foldersOf(chosen, bindings), [chosen, bindings]);
  /** All that the answer depends on and this page knows of. */
  const selected = JSON.stringify(requestOf(chosen, folders));
  const id = `${selected} ${JSON.stringify(bindings.map(({ target, range, features, updateMode, lockedVersion }) => [target, range, features, updateMode, lockedVersion]))}`;
  const isEmpty = chosen.size === 0;

  useEffect(() => {
    if (!isShown || isEmpty || isAdding) return;
    const own = new AbortController();
    const timer = setTimeout(() => {
      studioApi.trySelection({ cwd, selected: JSON.parse(selected) }, own.signal).then(
        (trial) => { if (!own.signal.aborted) setAnswer({ id, trial, error: null }); },
        (cause: unknown) => { if (!own.signal.aborted) setAnswer({ id, trial: null, error: asClientError(cause) }); },
      );
    }, SETTLE_MS);
    // Something may have come into the library meanwhile, or gone.
    const onReturn = () => setTurn((before) => before + 1);
    window.addEventListener("focus", onReturn);
    return () => {
      clearTimeout(timer);
      own.abort();
      window.removeEventListener("focus", onReturn);
    };
  }, [cwd, id, selected, isShown, isEmpty, isAdding, turn]);

  const write = useCallback((next: (before: Selection) => Selection) => {
    if (isBusy.current) return;
    setAddFailure(null);
    setChanged(false);
    setChosen(next);
  }, []);
  const retry = useCallback(() => {
    setAnswer(null);
    setTurn((before) => before + 1);
  }, []);

  const trial = isEmpty ? null : answer?.trial ?? null;
  const isPending = !isEmpty && answer?.id !== id;
  const digest = trial && !isPending && verdictOf(trial).state === "fits" ? trial.digest : null;
  const add = async () => {
    if (digest === null || isBusy.current) return false;
    isBusy.current = true;
    setAdding(true);
    setAddFailure(null);
    setChanged(false);
    try {
      await studioApi.addSelection({ cwd, selected: JSON.parse(selected), digest });
      setChosen(NOTHING_CHOSEN);
      return true;
    } catch (cause) {
      const error = asClientError(cause);
      if (isStaleError(error)) {
        setChanged(true);
        retry();
      } else setAddFailure({ error, yaml: cause instanceof StudioCallError ? (cause.body as { change?: { yaml?: string } } | null)?.change?.yaml : undefined });
      return false;
    } finally {
      isBusy.current = false;
      setAdding(false);
    }
  };

  return {
    chosen, folders, trial, isPending, error: isEmpty || isPending ? null : answer?.error ?? null, isAdding, addFailure, hasChanged, canAdd: digest !== null && !isAdding,
    toggle: useCallback((key, resource) => write((before) => toggleChosen(before, key, resource)), [write]),
    change: useCallback((key, change) => write((before) => changeChosen(before, key, change)), [write]),
    clear: useCallback(() => write(() => NOTHING_CHOSEN), [write]),
    retry, add,
  };
}
