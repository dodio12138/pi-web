// @ts-expect-error TS5097: Node needs the extension.
import { StudioError } from "../packages/studio-core/src/index.ts";

// What the processes that Studio starts beside the server say on stderr (fork
// only, docs/agents/studio.md).

/** For the server's log only. An error that was not foreseen may repeat the words of a note or a task, so of that only its name and place are kept. */
export function logOf(error: unknown): void {
  if (!(error instanceof Error)) return console.error("Unknown error");
  const { stack = "", message } = error;
  const frames = stack.slice(stack.indexOf(message) + message.length).split("\n").filter((text) => /^\s+at /.test(text));
  console.error([error instanceof StudioError ? `${error.code}: ${message}` : error.name, ...frames].join("\n"));
  if (error.cause !== undefined) logOf(error.cause);
}
