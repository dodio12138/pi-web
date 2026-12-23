// The installed Pi SDK, a model server on 127.0.0.1 and nothing else: a home of
// its own, no credentials, and any connection to another machine fails the test.
// Import this before the SDK, which looks for its directories when it loads.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-pi-host-")));
export const work = join(root, "project");
const agentDir = join(root, "agent");
for (const directory of [work, agentDir]) mkdirSync(directory);
process.env.HOME = root;
process.env.PI_CODING_AGENT_DIR = agentDir;

/** Hosts other than this machine that anything here tried to reach. */
export const outsideConnections = [];
const { connect } = Socket.prototype;
Socket.prototype.connect = function (...args) {
  const [options] = Array.isArray(args[0]) ? args[0] : args;
  const host = typeof options === "object" ? options.host : args[1];
  if (typeof options === "object" && options.path) return connect.apply(this, args);
  if (host && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    outsideConnections.push(host);
    throw new Error(`test tried to reach ${host}`);
  }
  return connect.apply(this, args);
};

/** Raw request bodies in order of arrival. */
export const requests = [];
/** Replies to come: `{ text }`, `{ tool, args }` or `{ parts, wait }`, where `wait(index)` runs after each part. */
export const script = [];
const server = http.createServer(async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  requests.push(Buffer.concat(chunks));
  const step = script.shift() ?? { text: "好" };
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta, finish = null, extra = {}) => response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "stub-1", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
  if (step.tool) {
    send({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: step.tool, arguments: JSON.stringify(step.args) } }] });
    send({}, "tool_calls");
  } else {
    for (const [index, content] of (step.parts ?? [step.text]).entries()) {
      send({ content });
      await step.wait?.(index);
    }
    send({}, "stop", { usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } });
  }
  response.end("data: [DONE]\n\n");
});
// Never close an idle connection: after 5 s (a slow import between two tests) Pi would reuse
// one just closed, get ECONNRESET and retry, which announces the reply twice.
server.keepAliveTimeout = 0;
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { stub: {
  baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic", models: [{ id: "stub-1", contextWindow: 100000, maxTokens: 1000 }],
} } }));

const sdk = await import("@earendil-works/pi-coding-agent");

after(() => {
  server.close();
  server.closeAllConnections();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

export const sessionDirectory = (name) => join(root, "sessions", name);

/** A real AgentSession that keeps its file in `sessionDirectory(name)`. */
export async function startSession(t, { name = t.name.replace(/\W+/g, "-"), id, extensions = [], sessionManager } = {}) {
  const modelRuntime = await sdk.ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json"), refreshOnCreate: false });
  const settingsManager = sdk.SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } });
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: work, agentDir, settingsManager, extensionFactories: extensions, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await sdk.createAgentSession({
    cwd: work, agentDir, modelRuntime, model: modelRuntime.getModel("stub", "stub-1"), settingsManager, resourceLoader,
    sessionManager: sessionManager ?? sdk.SessionManager.create(work, sessionDirectory(name), id === undefined ? undefined : { id }),
  });
  t.after(() => session.dispose());
  const errors = [];
  await session.bindExtensions({ onError: ({ event }) => errors.push(event) });
  return { session, errors };
}

/** What a request said, system prompt left out. */
export const said = (request) => JSON.parse(request).messages.flatMap(({ role, content }) =>
  ["system", "developer"].includes(role) ? [] : [`${role}:${typeof content === "string" ? content : (content ?? []).map(({ text }) => text).join("")}`]);
