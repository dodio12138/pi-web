// A Studio with a repository, released tasks and workflows over them, driven in
// this process with an agent that asks no model, or by a process that is killed.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cancelWorkflow, continueWorkflow, driveWorkflow, listWorkflows, pauseWorkflow, readWorkflow, startWorkflow } from "../../src/execution/index.ts";
import { attemptSetting } from "./attempts.mjs";
import { startWorker } from "./databases.mjs";
import { fakeHost } from "./fake-host.mjs";

const script = (name) => fileURLToPath(new URL(`./${name}.mjs`, import.meta.url));
export const manual = (criterionId = "look") => ({ criterionId, kind: "manual", description: "d" });
/** A check that leaves a line each time it runs, wherever that is, and then does what `code` says. */
export const counted = (log, criterionId = "tests", code = "") => ({ criterionId, kind: "command", description: "d", timeoutSeconds: 600, run: [process.execPath, "-e", `require("node:fs").appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(`${criterionId}\n`)}); ${code}`] });
export const LIMITS = { attempts: 20, minutes: 2000, tokens: 2_000_000 };
/** A quick driver: a pause is over at once, and patience lasts for as many looks as there have to be. */
const QUICK = { look: 20, lookAround: 50, patience: 200 };

export async function workflowSetting(t, options) {
  const setting = await attemptSetting(t, ["a", "b"], options);
  const { studioRoot, store, projects, place, sql, runHere, restarted, attempt: readOne } = setting;
  const at = { studioRoot, projectId: projects.a, by: "human", apply: true };
  const starting = { ...at, store, host: fakeHost([]), model: "one", driver: script("no-driver") };
  const log = join(place, "checks");
  writeFileSync(log, "");
  /** Every attempt whose runner was started, in order. */
  const begun = [];
  const states = ({ steps }) => Object.fromEntries(steps.map(({ stepId, state, why }) => [stepId, why ? `${state} ${why}` : state]));
  const show = (workflowId) => readWorkflow({ studioRoot, projectId: null, workflowId });
  return {
    ...setting, log, begun, states, show, starting,
    checked: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
    list: (projectId = null) => listWorkflows({ studioRoot, projectId }),
    plan: (more) => startWorkflow({ ...starting, apply: false, ...more }),
    /** Agrees to exactly what is shown. */
    async begin(more) {
      const { digest, why, others } = await startWorkflow({ ...starting, apply: false, ...more });
      if (!digest) throw new Error(`${why} ${JSON.stringify(others)}`);
      const { workflow } = await startWorkflow({ ...starting, digest, ...more });
      return workflow.workflowId;
    },
    /** What a person's `continue` does, without its process. */
    goOn: (workflowId, options) => continueWorkflow({ ...at, workflowId, driver: script("no-driver"), ...options }),
    pause: (workflowId, options) => pauseWorkflow({ ...at, workflowId, ...options }),
    cancel: (workflowId, options) => cancelWorkflow({ ...at, store, workflowId, ...options }),
    /** Drives it in this process until it leaves. `agent(count, attempt)` gives what the agent does; its runner is known to be gone afterwards. */
    async drive(workflowId, agent = () => [["ask"], ["do", "change", "write", "src/made.txt", "x"]], { timing, signal, onBegun, start } = {}) {
      const { status } = await driveWorkflow({
        studioRoot, store, workflowId, signal, onBegun, timing: { ...QUICK, ...timing },
        start: start ?? (async ({ attemptId }) => {
          begun.push(attemptId);
          const attempt = await readOne(attemptId);
          await runHere(attempt, await agent(begun.length, attempt));
          restarted(attemptId);
          return { status: "started", why: null };
        }),
      });
      return status === "left" ? states(await show(workflowId)) : status;
    },
    /** The same in a process of its own, with runners of their own that do `steps`; killed after its step `dieAt`. */
    driver(workflowId, steps, { dieAt = null, ...run } = {}) {
      writeFileSync(join(place, "run-default.json"), JSON.stringify({ steps, log: join(place, "runs"), ...run }));
      if (!existsSync(join(place, "runs"))) appendFileSync(join(place, "runs"), "");
      return startWorker(t, "drive", { studioRoot, workflowId, dieAt }, script("workflow-worker"));
    },
    runs: () => readFileSync(join(place, "runs"), "utf8").trim().split("\n"),
    /** The last attempt at a task, as the ledger has it. */
    lastOf: (taskId) => sql("SELECT attempt_id FROM attempts WHERE task_id = ? ORDER BY number DESC LIMIT 1", taskId)[0]?.attempt_id,
    numberOf: (taskId) => sql("SELECT count(*) AS count FROM attempts WHERE task_id = ?", taskId)[0].count,
  };
}
export async function until(isSo, what = "it takes too long") {
  for (let tries = 0; ; tries += 1) {
    const found = await isSo();
    if (found) return found;
    if (tries > 3000) throw new Error(what);
    await delay(40);
  }
}
