import { useEffect, useSyncExternalStore } from "react";
import { asClientError, taskApi, type ClientError, type TasksView } from "./studio-client";

// How the tasks of the open folder stand (M4-ADR-0068), for the mark on the
// Studio button and for the tab. The page asks again and again, one request at a
// time and only while it can be seen: soon while something is at work, and with
// the tab closed only as long as anything can begin to wait by itself.

export interface Watched { view: TasksView | null; error: ClientError | null }
const NOTHING: Watched = { view: null, error: null };
const states = new Map<string, Watched>();
const listeners = new Set<() => void>();
function set(cwd: string, next: Watched) {
  states.set(cwd, next);
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** In milliseconds, or null when only the person can change anything. */
export function pauseAfter(view: TasksView | null, isShown: boolean): number | null {
  if (view?.isMoving) return isShown ? 3_000 : 10_000;
  // A question can run out of time, or be answered elsewhere.
  if (view && view.questions.length > 0) return isShown ? 5_000 : 30_000;
  if (view === null) return isShown ? 5_000 : null;
  return isShown ? 30_000 : null;
}

let turn = 0;
let asking: Promise<void> | null = null;
/** Asks how everything stands now. While a request is on its way there is no second one. */
export function refreshTasks(cwd: string, list = taskApi.list): Promise<void> {
  asking ??= (async () => {
    const mine = turn += 1;
    try {
      const view = await list(cwd);
      // What a person has done since came with a newer view.
      if (mine === turn) set(cwd, { view, error: null });
    } catch (cause) {
      if (mine === turn) set(cwd, { view: states.get(cwd)?.view ?? null, error: asClientError(cause) });
    } finally {
      asking = null;
    }
  })();
  return asking;
}
/** The view that came with the answer to what a person did. */
export function acceptTasks(cwd: string, view: TasksView): void {
  turn += 1;
  set(cwd, { view, error: null });
}

/** Another Studio: nothing that is known, or on its way, is about it. */
export function forgetTasks(): void {
  turn += 1;
  states.clear();
  for (const listener of listeners) listener();
}

export const useTasks = (cwd: string | null): Watched => useSyncExternalStore(subscribe, () => (cwd && states.get(cwd)) || NOTHING, () => NOTHING);

/** Whether this folder is a project whose tasks can be read: only then one can be written. */
export const useHasTasks = (cwd: string | null): boolean => useSyncExternalStore(subscribe, () => Boolean(cwd && states.get(cwd)?.view), () => false);

/** Looks now, whenever the person comes back to the page, and again after `pause()`, which is asked anew after every change that `subscribe` tells of. Nothing while the page cannot be seen. */
export function keepLooking(work: () => void, subscribeTo: typeof subscribe, pause: () => number | null, before: Promise<void> = Promise.resolve()): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isOver = false;
  const look = () => { if (!isOver && document.visibilityState === "visible") work(); };
  const unsubscribe = subscribeTo(() => {
    clearTimeout(timer);
    const next = pause();
    if (next !== null) timer = setTimeout(look, next);
  });
  void before.then(look);
  document.addEventListener("visibilitychange", look);
  window.addEventListener("focus", look);
  return () => {
    isOver = true;
    clearTimeout(timer);
    unsubscribe();
    document.removeEventListener("visibilitychange", look);
    window.removeEventListener("focus", look);
  };
}

/** Keeps looking, and says how many tasks of this folder wait for the person. */
export function useWaitingTasks(cwd: string | null, { isOn, isShown }: { isOn: boolean; isShown: boolean }): number {
  // After every answer, also one to what the person did, which can have set a thing going. What is on its way may be about the folder before.
  useEffect(() => (isOn && cwd ? keepLooking(() => void refreshTasks(cwd), subscribe, () => pauseAfter(states.get(cwd)?.view ?? null, isShown), asking ?? undefined) : undefined), [cwd, isOn, isShown]);
  return useSyncExternalStore(subscribe, () => (isOn && cwd ? states.get(cwd)?.view?.waits ?? 0 : 0), () => 0);
}
