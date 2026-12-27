import { newId } from "./new-id";
import { asClientError, StudioCallError, taskApi, type ClientError, type TaskDone, type TaskOrder } from "./studio-client";
import { acceptTasks, refreshTasks } from "./studio-watch";

// What a person decides about tasks, on its way to Studio (M4-ADR-0069). Each
// decision has an ID, so whoever got no answer sends the same once more, also
// after the page was loaded anew: it is done once, and the view tells how.

/** `Omit` for each kind of order by itself. */
type Unsent<T> = T extends unknown ? Omit<T, "request"> : never;
export type NewOrder = Unsent<TaskOrder>;

const STORAGE_KEY = "pi-web:studio-orders";
const AGAIN_MS = 2_000;
const MAX_TRIES = 5;

type Sent = Record<string, { cwd: string; order: TaskOrder }>;
function remembered(): Sent {
  try {
    return JSON.parse(window.sessionStorage.getItem(STORAGE_KEY) ?? "{}") as Sent;
  } catch {
    return {};
  }
}
function remember(request: string, sent: Sent[string] | null) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...remembered(), [request]: sent ?? undefined }));
  } catch { /* storage is optional */ }
}
/** Sent by this page, so not to be sent by `resumeOrders` as well. */
const own = new Set<string>();

/** No answer from Studio: the way there, or its process, ended before it said anything. */
export const isUnanswered = (cause: unknown): boolean => {
  const { code } = asClientError(cause);
  return code === "NETWORK" || code === "CANCELLED" || (code === "HTTP" && cause instanceof StudioCallError && cause.status >= 502);
};

const pause = () => new Promise<void>((resolve) => setTimeout(resolve, AGAIN_MS));
/** Asks again as long as there is no answer: for what is done once, however often it is asked for. */
export async function untilAnswered<T>(ask: () => Promise<T>, wait: () => Promise<void> = pause): Promise<T> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await ask();
    } catch (cause) {
      if (!isUnanswered(cause) || tries >= MAX_TRIES) throw cause;
      await wait();
    }
  }
}

async function send(cwd: string, order: TaskOrder, api: typeof taskApi.order, wait: () => Promise<void>): Promise<TaskDone> {
  own.add(order.request);
  remember(order.request, { cwd, order });
  try {
    const done = await untilAnswered(() => api(cwd, order), wait);
    remember(order.request, null);
    acceptTasks(cwd, done.view);
    return done;
  } catch (cause) {
    // Refused, or nobody knows. Either way what is on the screen may be old.
    remember(order.request, null);
    void refreshTasks(cwd);
    throw cause;
  }
}

/** Sends one decision of the person's. It goes on whatever becomes of the tab. */
export const sendOrder = (cwd: string, order: NewOrder, { api = taskApi.order, wait = pause } = {}): Promise<TaskDone> => send(cwd, { ...order, request: newId() } as TaskOrder, api, wait);

/** After the page was loaded anew: asks for the answers that the one before did not wait for. */
export function resumeOrders(cwd: string, onError: (error: ClientError) => void, { api = taskApi.order, wait = pause } = {}): void {
  for (const [request, sent] of Object.entries(remembered())) {
    if (sent.cwd === cwd && !own.has(request)) void send(cwd, sent.order, api, wait).catch((cause: unknown) => onError(asClientError(cause)));
  }
}
