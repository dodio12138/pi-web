// For a script that goes on alone after the command that started it: what it says
// to that command, and how it hears that it has to end.
import { closeSync, writeSync } from "node:fs";

let isSaid = false;
/** Once: after that the number 3 may belong to another file. */
export function say(value) {
  if (isSaid) return;
  isSaid = true;
  try {
    writeSync(3, `${JSON.stringify(value)}\n`);
  } catch {
    // Nobody listens any more.
  }
  closeSync(3);
}
const controller = new AbortController();
/** With the reason "crashed" when something went wrong that nobody caught. */
export const ending = controller.signal;
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => controller.abort());
for (const fault of ["uncaughtException", "unhandledRejection"]) process.on(fault, () => controller.abort("crashed"));
