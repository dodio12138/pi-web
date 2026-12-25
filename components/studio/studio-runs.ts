import { useSyncExternalStore } from "react";
import { asClientError, studioApi, type ApplyAnswer, type ApplyRequest, type ClientError } from "./studio-client";
import { isBusyError } from "./studio-view";

// Applies that this page has sent, by project folder. They are kept outside the
// tab, because closing it stops nothing, and in sessionStorage, because
// reloading the page does not either: the request is then sent once more, and
// Studio answers `unchanged` when it was done meanwhile (UI-ADR-0035).

export type ApplyRun =
  | { state: "running"; request: ApplyRequest }
  | { state: "done"; request: ApplyRequest; answer: ApplyAnswer }
  | { state: "failed"; request: ApplyRequest; error: ClientError };

const STORAGE_KEY = "pi-web:studio-apply";
const AGAIN_MS = 2_000;
/** An apply takes minutes at worst; after this many tries something else holds the project. */
const MAX_TRIES = 100;
const MAX_UNANSWERED = 5;

const runs = new Map<string, ApplyRun>();
const listeners = new Set<() => void>();

function set(cwd: string, run: ApplyRun | null) {
  if (run) runs.set(cwd, run);
  else runs.delete(cwd);
  for (const listener of listeners) listener();
}

function remembered(): Record<string, ApplyRequest> {
  try {
    return JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "{}") as Record<string, ApplyRequest>;
  } catch {
    return {};
  }
}
function remember(cwd: string, request: ApplyRequest | null) {
  try {
    const all = { ...remembered(), [cwd]: request ?? undefined };
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch { /* storage is optional */ }
}

async function send(request: ApplyRequest, wasSent: boolean, apply: typeof studioApi.apply, wait: () => Promise<void>): Promise<ApplyAnswer> {
  let unanswered = 0;
  for (let tries = 1; ; tries += 1) {
    try {
      return await apply(request);
    } catch (cause) {
      const error = asClientError(cause);
      if (error.code === "NETWORK") unanswered += 1;
      // Busy after an earlier try is most likely that try, still at work.
      const isOurs = error.code === "NETWORK" ? unanswered < MAX_UNANSWERED : isBusyError(error) && (wasSent || unanswered > 0);
      if (!isOurs || tries >= MAX_TRIES) throw cause;
      await wait();
    }
  }
}

/** Starts an apply, unless one is running for this folder. It goes on whatever becomes of the tab. */
export async function startApply(request: ApplyRequest, { wasSent = false, apply = studioApi.apply, wait = () => new Promise<void>((resolve) => setTimeout(resolve, AGAIN_MS)) } = {}): Promise<void> {
  const { cwd } = request;
  if (runs.get(cwd)?.state === "running") return;
  set(cwd, { state: "running", request });
  remember(cwd, request);
  try {
    set(cwd, { state: "done", request, answer: await send(request, wasSent, apply, wait) });
  } catch (cause) {
    set(cwd, { state: "failed", request, error: asClientError(cause) });
  }
  remember(cwd, null);
}

/** After a reload: asks again for the answer that the page before did not wait for. */
export function resumeApply(cwd: string): void {
  const request = remembered()[cwd];
  if (request && !runs.has(cwd)) void startApply(request, { wasSent: true });
}

export const runOf = (cwd: string): ApplyRun | null => runs.get(cwd) ?? null;
/** The end of an apply was seen. */
export function forgetRun(cwd: string): void {
  if (runs.has(cwd) && runs.get(cwd)!.state !== "running") set(cwd, null);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const useApplyRun = (cwd: string): ApplyRun | null => useSyncExternalStore(subscribe, () => runOf(cwd), () => null);
