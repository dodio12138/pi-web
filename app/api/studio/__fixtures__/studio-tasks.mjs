// The tasks of a project over the route, with the real process beside the
// server, the real driver, runner and Pi, and a model on 127.0.0.1.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { attemptSetting } from "../../../../packages/studio-core/test/support/attempts.mjs";
import { until } from "../../../../packages/studio-core/test/support/workflows.mjs";
import { modelServer } from "../../../../packages/studio-adapter-pi/test/support/model-server.mjs";
import { agentDir, allowFolders, jiti, post, put } from "./studio-routes.mjs";

export const { endStudioTasks } = await jiti.import(join(process.cwd(), "lib/studio-tasks.ts"));
export const LIMITS = { attempts: 3, minutes: 30, tokens: 300_000 };
export const content = (more) => ({ title: "Add a greeting", objective: "Add a greeting\n\nIn src/hello.txt.", allowedChanges: ["src"], limits: LIMITS, criteria: [
  { criterionId: "there", kind: "command", description: "d", run: ["/bin/test", "-f", "src/hello.txt"], timeoutSeconds: 60 }, { criterionId: "nice", kind: "manual", description: "It sounds friendly" },
], ...more });
export const ruleOf = ({ error }) => error.details.issues?.[0].rule ?? error.details.reason;

export async function setting(t, reply = () => ({ text: "done" })) {
  const s = await attemptSetting(t, ["a", "b"]);
  mkdirSync(agentDir, { recursive: true });
  const server = await modelServer(t, join(s.place, "pi"), reply);
  copyFileSync(join(server.agentDir, "models.json"), join(agentDir, "models.json"));
  const env = { ...server.env };
  delete env.PI_CODING_AGENT_DIR;
  const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
  Object.assign(process.env, env);
  t.after(() => {
    endStudioTasks();
    for (const [name, value] of Object.entries(before)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    assert.equal(existsSync(env.STUDIO_TEST_OUTSIDE), false, "nothing but this machine was contacted");
  });
  await put({ studioRoot: s.studioRoot, enabled: true });
  const other = join(s.place, "b");
  allowFolders(s.root, other);
  const ask = (action, more, status, cwd = s.root) => post("tasks", { cwd, action, ...more }, status);
  const order = (action, more, status, request = randomUUID()) => ask(action, { request, ...more }, status);
  const row = async (id) => (await ask("list")).rows.find((one) => one.id === id);
  return {
    ...s, ...server, other, ask, order, row,
    seen: (id, moment) => until(async () => { const found = await row(id); return found?.moment === moment ? found : null; }, `it never is ${moment}`),
  };
}
