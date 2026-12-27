// Stands in for Pi Web's server where a test needs one whose log and temporary
// folder are its own: asks Studio's processes what it is told, and gives back
// what they answer. See lib/studio-full-disk.test.mjs.
import { createJiti } from "jiti";
import { ignoreClosedOutput } from "../server-process.ts";

// As the server does first of all: a log that cannot be written ends nobody.
ignoreClosedOutput();

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const { askStudioTasks, endStudioTasks, runStudioJob } = await jiti.import("../studio-tasks.ts");
const { runContext } = await jiti.import("../studio-context.ts");
const WAYS = { tasks: askStudioTasks, context: runContext, job: (request) => runStudioJob(request, () => {}, new AbortController().signal) };
process.on("message", async ({ way, request }) => {
  if (way === "end") {
    endStudioTasks();
    return process.disconnect();
  }
  process.send(await Promise.resolve().then(() => WAYS[way](request)).then((text) => ({ answer: JSON.parse(text) }), (error) => ({ error: error.toPublic?.() ?? { code: "NOT_STUDIOS", message: String(error.stack) } })));
});
process.send("ready");
