import { randomUUID } from "node:crypto";
import type { PublicError } from "@/packages/studio-core/src/protocol/errors";
import { isStudioError, StudioRequestError } from "./studio-http";
import { runStudioJob, type StudioJob } from "./studio-tasks";

// One long piece of work of a kind that goes on, or has ended and was not put
// away yet (fork only, M6-ADR-0077, 0080): a backup, or the look at the whole
// Studio. It is kept here and not in the page, which may be closed or loaded
// again meanwhile.

export interface JobView<Answer> {
  id: string;
  state: "running" | "stopping" | "done" | "failed";
  /** How much of it is done, from 0 to 1. */
  part: number;
  answer?: Answer;
  error?: PublicError;
}
interface Job<View> { view: View; stop: AbortController }
/** Survives the reloading of these files while developing. */
const held = globalThis as { __piWebStudioJobs?: Record<string, { job: Job<never> | null }> };
const isOver = ({ view: { state } }: { view: JobView<unknown> }) => state === "done" || state === "failed";

/** There is one at a time in each slot. `busy`: what to say then. */
export function jobSlot<Request extends StudioJob, Answer, View extends JobView<Answer>>(name: string, { busy, viewOf }: { busy: string; viewOf: (request: Request) => Omit<View, keyof JobView<Answer>> }) {
  const kept = (held.__piWebStudioJobs ??= {})[name] ??= { job: null } as { job: Job<never> | null };
  const slot = kept as unknown as { job: Job<View> | null };
  return {
    current: (): View | null => slot.job && { ...slot.job.view },
    start(request: Request, { run = runStudioJob, onDone = () => {} }: { run?: typeof runStudioJob; onDone?: (answer: Answer) => void } = {}): View {
      if (slot.job && !isOver(slot.job)) throw new StudioRequestError(409, "SOURCE_UNAVAILABLE", busy, { reason: "busy" });
      const job: Job<View> = { view: { id: randomUUID(), ...viewOf(request), state: "running", part: 0 } as unknown as View, stop: new AbortController() };
      slot.job = job;
      const { view, stop } = job;
      // Also when the process cannot even be started, it has failed and does not go on for ever.
      void new Promise<string>((resolve) => resolve(run(request, ({ done, total }) => { view.part = Math.min(1, done / Math.max(1, total)); }, stop.signal))).then(
        (text) => {
          Object.assign(view, { state: "done", part: 1, answer: JSON.parse(text) as Answer });
          return view.answer!;
        },
      ).then(onDone, (error: unknown) => {
        // The person knows that it was stopped: there is nothing left to say, or to look at.
        if (stop.signal.aborted) slot.job = slot.job === job ? null : slot.job;
        if (!isStudioError(error)) console.error("[studio]", error);
        Object.assign(view, { state: "failed", error: isStudioError(error) ? error.toPublic() : { code: "UNKNOWN", message: "Something went wrong in Studio. The server's log says more.", details: {} } });
      }).catch((error: unknown) => { console.error("[studio]", error); });
      return { ...view };
    },
    /** Another one that has begun since is not stopped, nor put away. */
    stop(id: string): void {
      if (slot.job?.view.id !== id || slot.job.view.state !== "running") return;
      slot.job.view.state = "stopping";
      slot.job.stop.abort();
    },
    /** The person has seen how it ended. */
    dismiss(id: string): void {
      if (slot.job?.view.id === id && isOver(slot.job)) slot.job = null;
    },
  };
}
