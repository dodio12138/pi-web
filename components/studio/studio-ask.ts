import { useSyncExternalStore } from "react";
import type { Passage } from "./studio-client";

// What the rest of the page asks of the tab (M5-ADR-0074): to show a task, or to
// begin one with a passage of a chat; and what the list of the projects asks of
// the tab in the folder that it goes to (M5-ADR-0075). The tab may not be there yet, so it waits
// here until its view of the tasks takes it, once.

export type StudioAsk = { cwd: string } & ({ /** Null for the list of them. */ task: string | null } | { /** Only to have arrived. */ head: true } | { passage: Passage & { text: string } });

let asked: StudioAsk | null = null;
const listeners = new Set<() => void>();
function set(next: StudioAsk | null) {
  asked = next;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const askStudio = (next: StudioAsk): void => set(next);
export const useStudioAsk = (cwd: string): StudioAsk | null => useSyncExternalStore(subscribe, () => (asked?.cwd === cwd ? asked : null), () => null);
/** False when somebody has taken it already. */
export function takeAsk(ask: StudioAsk): boolean {
  if (asked !== ask) return false;
  set(null);
  return true;
}
