import { useEffect, useSyncExternalStore } from "react";
import { waitingMark } from "@/lib/studio-task-moments";
import { asClientError, projectsApi, type ClientError, type NamedProject, type ProjectCount } from "./studio-client";
import { keepLooking, useTasks } from "./studio-watch";

// How much waits in the other projects of the Studio (M5-ADR-0075), for the mark
// on the Studio button and for the list of them. A part of the first load of the
// page, like studio-watch.ts. What each project counts is said by the server, by
// the rules that it is shown by itself.

export interface Counted { projects: ProjectCount[] | null; error: ClientError | null }
const NOTHING: Counted = { projects: null, error: null };
let counted = NOTHING;
const listeners = new Set<() => void>();
const tell = () => { for (const listener of listeners) listener(); };
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

let asking: Promise<void> | null = null;
/** Counts again. While a request is on its way there is no second one. */
export function refreshProjects(count = projectsApi.counts): Promise<void> {
  asking ??= count().then((projects) => { counted = { projects, error: null }; }, (cause: unknown) => { counted = { ...counted, error: asClientError(cause) }; }).finally(() => { asking = null; tell(); });
  return asking;
}
export const countedNow = (): Counted => counted;

/** In milliseconds, or null while nothing changes there by itself. Of the open project (`here`) studio-watch.ts knows already. */
export function pauseBetween(projects: readonly ProjectCount[] | null, here: string | null, isListed: boolean): number | null {
  if (projects === null) return isListed ? 5_000 : null;
  const others = isListed ? projects : projects.filter(({ id }) => id !== here);
  if (others.some(({ atWork }) => atWork > 0)) return isListed ? 3_000 : 10_000;
  return isListed || others.some(({ asking: count }) => count > 0) ? 30_000 : null;
}

// What the person has been told already, by project

const SEEN_KEY = "pi-web:studio-seen";
type Seen = Readonly<Record<string, readonly string[]>>;
function savedSeen(): Seen {
  try {
    return JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? "{}") as Seen;
  } catch {
    return {};
  }
}
let seen: Seen | null = null;
/** From now on only what comes in addition is new. */
export function noteSeen(marks: Seen): void {
  const before = savedSeen();
  // Of a project where nothing waits there is nothing to keep.
  const next = Object.fromEntries(Object.entries({ ...before, ...marks }).filter(([, own]) => own.length > 0));
  seen = next;
  if (JSON.stringify(next) === JSON.stringify(before)) return;
  try {
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(next));
  } catch { /* storage is optional */ }
  tell();
}

/** Whether to say that something waits in another project: until it is answered when Pi has stopped to ask, and for anything else until the person has seen it. */
export const isNewElsewhere = (projects: readonly ProjectCount[] | null, here: string | null, told: Seen): boolean =>
  (projects ?? []).some(({ id, waiting, asking: count }) => id !== here && (count > 0 || waiting?.some((mark) => !told[id]?.includes(mark)) === true));

/** Whether there is another project to go to. With an error nobody knows, and the list can say what it is. */
export const hasOthers = ({ projects, error }: Counted, here: string | null): boolean => (projects ? projects.some(({ id }) => id !== here) : error !== null);

export const useCounted = (): Counted => useSyncExternalStore(subscribe, countedNow, () => NOTHING);

/** Keeps counting while the list of the projects is open, and whatever it shows is seen. */
export function useListedProjects(): Counted {
  const now = useCounted();
  useEffect(() => keepLooking(() => void refreshProjects(), subscribe, () => pauseBetween(counted.projects, null, true)), []);
  useEffect(() => { if (now.projects) noteSeen(Object.fromEntries(now.projects.map(({ id, waiting }) => [id, waiting ?? []]))); }, [now]);
  return now;
}

/** Keeps counting for the button, and says whether something new waits in a project that is not the open one. */
export function useNewElsewhere(cwd: string | null, isOn: boolean): boolean {
  const { view, error } = useTasks(cwd);
  const here = view?.project ?? null;
  // Which project is open is known with its first answer, or that it is none.
  const isKnown = isOn && (cwd === null || view !== null || error !== null);
  useEffect(() => (isKnown ? keepLooking(() => void refreshProjects(), subscribe, () => pauseBetween(counted.projects, here, false)) : undefined), [isKnown, here]);
  // The number on the button tells of these.
  useEffect(() => { if (view) noteSeen({ [view.project]: view.rows.filter(({ waits }) => waits).map(waitingMark) }); }, [view]);
  return useSyncExternalStore(subscribe, () => isKnown && isNewElsewhere(counted.projects, here, seen ??= savedSeen()), () => false);
}

/** What waits comes first, then what is at work, then the rest, each by name. */
export function inOrder(named: readonly NamedProject[], projects: readonly ProjectCount[] | null, locale: string): NamedProject[] {
  const counts = new Map(projects?.map((one) => [one.id, one]));
  const rank = ({ id }: NamedProject) => { const count = counts.get(id); return count?.waiting?.length ? 0 : count && count.atWork > 0 ? 1 : 2; };
  const { compare } = new Intl.Collator(locale, { numeric: true });
  return [...named].sort((a, b) => rank(a) - rank(b) || compare(a.name, b.name));
}
