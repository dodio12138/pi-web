// Real sessions of Pi Web with a model of our own instead of a provider, in an
// agent directory of the test's. One process, one agent directory.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
export const loadLib = (name) => jiti.import(join(process.cwd(), "lib", `${name}.ts`));
/** All that are open, those of subagents among them. */
export const openSessions = () => [...globalThis.__piSessions?.values() ?? []];
test.after(() => Promise.all(openSessions().map((session) => session.shutdown())));

export function fauxSessions(agentDir) {
  const faux = fauxProvider({ models: [{ id: "faux-model" }] });
  globalThis.__studioFauxProvider = faux.provider;
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFileSync(join(agentDir, "extensions/faux.js"), "export default (pi) => pi.registerProvider(globalThis.__studioFauxProvider);\n");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: faux.provider.id, defaultModel: "faux-model" }));
  let count = 0;
  /** What the model was asked since, as the provider got it. */
  let requests = [];

  /** A session as the page starts one, or with `file` one that exists. */
  async function start(cwd, { file = "", id = `__new__${count += 1}`, ...options } = {}) {
    const { startRpcSession } = await loadLib("rpc-manager");
    const { session } = await startRpcSession(id, file, file ? undefined : cwd, options);
    const notes = [];
    session.onEvent((event) => { if (event.method === "notify") notes.push(event.message); });
    await session.waitUntilReady();
    return {
      session, notes,
      skills: () => session.inner.resourceLoader.getSkills(),
      commands: async () => (await session.send({ type: "get_commands" })).commands.map(({ name }) => name).filter((name) => name.startsWith("skill:")),
      reload: () => session.send({ type: "reload" }),
      stop: () => session.shutdown(),
      /** Sends a prompt that the model answers with these tool calls, and then with a word. Returns the first system prompt, and the calls' results. */
      async ask(message = "Go on", calls = []) {
        requests = [];
        const answer = (context) => {
          requests.push(getCurrentSystemPrompt(context.messages));
          const isFirst = requests.length === 1 && calls.length > 0;
          return fauxAssistantMessage(isFirst ? calls.map(([name, args]) => fauxToolCall(name, args)) : [fauxText("done")], isFirst ? { stopReason: "toolUse" } : {});
        };
        faux.setResponses(Array.from({ length: 6 }, () => answer));
        const before = session.inner.agent.state.messages.length;
        await session.send({ type: "prompt", message });
        const deadline = Date.now() + 20_000;
        while (session.isRunning() || session.inner.agent.state.messages.at(-1)?.role !== "assistant") {
          assert.ok(Date.now() < deadline, "the run ends");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const added = session.inner.agent.state.messages.slice(before);
        const results = added.filter(({ role }) => role === "toolResult").map(({ content, isError }) => ({ isError, text: content.map(({ text }) => text ?? "").join("") }));
        return { prompt: requests[0], requests, results, added };
      },
    };
  }
  return { start };
}
