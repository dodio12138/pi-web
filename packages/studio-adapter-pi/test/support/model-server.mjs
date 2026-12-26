// A model on 127.0.0.1 that says what the test says. In a module of its own,
// because the runner is another process and finds it by Pi's own models.json.
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const GUARD = fileURLToPath(new URL("./only-this-machine.mjs", import.meta.url));

/** What a request said, by role; the system prompt too. */
export const messagesOf = ({ messages }) => messages.map(({ role, content }) => ({ role, text: typeof content === "string" ? content : (content ?? []).map(({ text }) => text).join("") }));

/**
 * `reply(body, number)` gives the next answer: `{ text }`, `{ calls: [[tool, args], …] }`, or what goes wrong:
 * `{ status }`, `{ raw }` for bytes that are no answer, `{ breakOff }` after a part of it, `{ hang }` with nothing at all.
 * `usage: null` leaves out what was used; `wait` is awaited before the answer. The agent directory it makes knows no other model.
 */
export async function modelServer(t, home, reply) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request.setEncoding("utf8")) text += chunk;
    const body = JSON.parse(text);
    const number = requests.push(body);
    const { text: said, calls, usage = { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 }, status, raw, breakOff, hang, wait } = await reply(body, number) ?? { text: "done" };
    await wait;
    if (hang) return;
    if (status) return response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "synthetic failure" } }));
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (raw !== undefined) return response.end(raw);
    const send = (delta, finish = null, extra = {}) => response.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
    if (breakOff) {
      send({ role: "assistant", content: "half of" });
      setTimeout(() => response.destroy(), 20);
      return;
    }
    if (calls) send({ role: "assistant", tool_calls: calls.map(([name, args], index) => ({ index, id: `call_${number}_${index}`, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } })) });
    else send({ role: "assistant", content: said });
    send({}, calls ? "tool_calls" : "stop", usage ? { usage } : {});
    response.end("data: [DONE]\n\n");
  });
  server.keepAliveTimeout = 0;
  await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const agentDir = join(home, "agent");
  mkdirSync(agentDir, { recursive: true });
  const model = { contextWindow: 100_000, maxTokens: 1000 };
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {
    stub: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "synthetic", models: [{ id: "one", ...model }, { id: "small", ...model, contextWindow: 20_000 }] },
    bare: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "$STUDIO_TEST_NO_SUCH_KEY", models: [{ id: "one", ...model }] },
  } }));
  return {
    requests, agentDir,
    /** For a process that finds this model, and nothing of this machine's. It may connect to nobody else, and leaves a file when it tries. */
    env: { HOME: home, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", NODE_OPTIONS: `--import=${GUARD}`, STUDIO_TEST_OUTSIDE: join(home, "outside.txt") },
  };
}
