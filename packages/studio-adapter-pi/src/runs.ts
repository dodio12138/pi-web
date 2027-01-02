// Pi as the host of a run (M4-ADR-0052). Needs the SDK, through its public
// exports only.
//
// Nothing is looked for in the project's folder, nor among the person's own
// extensions, settings and prompts: the session gets a loader that finds
// nothing, settings that no file holds, and tools that have no way to a file or
// a command but the gate's hands. The person's models and credentials are Pi's own matter, and
// are read by Pi alone.

import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  type AgentSession, ModelRuntime, type ResourceLoader, SessionManager, SettingsManager, type ToolDefinition, VERSION, createAgentSession, createEditToolDefinition, createExtensionRuntime, createFindToolDefinition, createLsToolDefinition,
  createReadToolDefinition, createWriteToolDefinition, defineTool, getAgentDir, loadSkills, truncateHead, truncateLine, truncateTail,
} from "@earendil-works/pi-coding-agent";
import { StudioError, type AgentAction, type AgentCommand, type Gate, type Hands, type RunSession, type RunHost, type RunModel, type RunOptions } from "#core";
import { piHostProfile } from "#adapter/capabilities.ts";

/** What each tool does. One that is not here does not exist in a run. */
const ACTIONS: Readonly<Record<string, AgentAction>> = Object.freeze({ read: "read", ls: "list", find: "search", grep: "search", edit: "change", write: "change", bash: "run" });

const hasCode = (error: unknown, code: string) => typeof error === "object" && error !== null && "code" in error && error.code === code;
/** For Pi's tools, which ask whether something is there. A refusal is no answer to that. */
const isThere = (hands: Hands) => async (path: string) => {
  try {
    await hands.kindOf(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
};

const MAX_MATCHES = 100;
function grepTool(folder: string): (hands: Hands) => ToolDefinition {
  return (hands) => defineTool({
    name: "grep", label: "grep",
    description: `Search the contents of files for a pattern, line by line. Files that Git ignores are left out. At most ${MAX_MATCHES} matches unless limit says otherwise.`,
    parameters: {
      type: "object", required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "JavaScript regular expression, or literal text" }, path: { type: "string", description: "Folder or file to search (default: the project)" },
        glob: { type: "string", description: "Only files whose path matches, e.g. '*.ts' or 'src/**/*.ts'" }, ignoreCase: { type: "boolean" }, literal: { type: "boolean", description: "Take the pattern as plain text" },
        context: { type: "number", description: "Lines to show before and after each match (default: 0)" }, limit: { type: "number", description: `Most matches to show (default: ${MAX_MATCHES})` },
      },
    } as never,
    async execute(_id, given) {
      const { pattern, path = folder, glob, ignoreCase, literal, context = 0, limit = MAX_MATCHES } = given as { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; context?: number; limit?: number };
      const { lines, isCut } = await hands.grep({
        pattern, path: path || folder, ...(glob ? { glob } : {}), ignoreCase: ignoreCase === true, isLiteral: literal === true, context: Math.min(Math.max(0, Math.floor(context) || 0), 50), limit: Math.min(Math.max(1, Math.floor(limit) || 1), 1000),
      });
      const { content, truncated } = truncateHead(lines.map(({ path: file, line, text, isMatch }) => (isMatch ? `${file}:${line}: ${truncateLine(text).text}` : `${file}-${line}- ${truncateLine(text).text}`)).join("\n"));
      return { content: [{ type: "text", text: lines.length === 0 ? "No matches found" : `${content}${isCut || truncated ? "\n\n[There are more. Narrow the search down.]" : ""}` }], details: undefined };
    },
  }) as ToolDefinition;
}

/** Not Pi's own, which keeps a long output in a file outside of the project, and gives the command more of the environment. */
const bashTool = (hands: Hands) => defineTool({
  name: "bash", label: "bash",
  description: "Run a command with bash, in the project's folder. The checks of the task run at once when written exactly as given. A person is asked about any other, which can take long. Gives what was printed, without the middle of a long output.",
  parameters: {
    type: "object", required: ["command"],
    properties: { command: { type: "string", description: "The command" }, directory: { type: "string", description: "Folder to run it in (default: the project)" }, timeout: { type: "number", description: "Seconds after which it is ended. A check of the task has its own." } },
  } as never,
  // Pi then runs all calls of this answer one after the other, so nothing is written on the ground of what a command changes meanwhile.
  executionMode: "sequential",
  async execute() {
    const { exitCode, output, notes } = await hands.run();
    const { content, truncated } = truncateTail(output);
    const said = [...(truncated ? ["[The beginning is left out.]"] : []), content.trimEnd() || "(no output)", ...notes, ...(exitCode === 0 ? [] : [exitCode === null ? "It has no exit code." : `Exit code ${exitCode}`])];
    return { content: [{ type: "text", text: said.join("\n\n") }], details: undefined, isError: exitCode !== 0 };
  },
}) as ToolDefinition;
/** What the model asked for, as far as it is of the right kind. The gate judges it. */
function commandOf(given: unknown): AgentCommand {
  const { command, directory, timeout } = (given ?? {}) as Record<string, unknown>;
  return { text: command as string, ...(typeof directory === "string" ? { directory } : {}), ...(typeof timeout === "number" ? { timeoutSeconds: timeout } : {}) };
}

/** Pi's own tools, but with hands instead of the disk. */
function toolMakers(folder: string): Record<string, (hands: Hands) => ToolDefinition> {
  const access = (hands: Hands) => async (path: string) => { await hands.kindOf(path); };
  const readFile = (hands: Hands) => async (path: string) => Buffer.from(await hands.read(path));
  return {
    read: (hands) => createReadToolDefinition(folder, { operations: { access: access(hands), readFile: readFile(hands) } }) as unknown as ToolDefinition,
    ls: (hands) => createLsToolDefinition(folder, { operations: { exists: isThere(hands), readdir: (path) => hands.list(path), stat: async (path) => { const kind = await hands.kindOf(path); return { isDirectory: () => kind === "directory" }; } } }) as unknown as ToolDefinition,
    find: (hands) => createFindToolDefinition(folder, { operations: { exists: isThere(hands), glob: (pattern, path, { limit }) => hands.glob(pattern, path, limit) } }) as unknown as ToolDefinition,
    grep: grepTool(folder),
    edit: (hands) => createEditToolDefinition(folder, { operations: { access: access(hands), readFile: readFile(hands), writeFile: (path, text) => hands.write(path, text) } }) as unknown as ToolDefinition,
    // The hands make the folders that are missing, after they have judged the file.
    write: (hands) => createWriteToolDefinition(folder, { operations: { mkdir: async () => {}, writeFile: (path, text) => hands.write(path, text) } }) as unknown as ToolDefinition,
    bash: bashTool,
  };
}

/** Hands that nobody gave: for the description of a tool, before there is a call. */
const NO_HANDS = new Proxy({}, { get: () => () => Promise.reject(new Error("There is no gate for this call.")) }) as Hands;

export function gatedTools(folder: string, gate: Gate): ToolDefinition[] {
  if (typeof gate?.enter !== "function" || typeof gate.refuse !== "function") throw new TypeError("No tool without a gate");
  return Object.entries(toolMakers(folder)).map(([tool, make], index) => ({
    ...make(NO_HANDS),
    ...(tool === "read" ? { description: "Read a text file. A long one is cut: go on with offset, the first line from 1, and limit, the number of lines." } : {}),
    promptSnippet: undefined, promptGuidelines: undefined,
    execute: async (callId, ...rest) => make(await gate.enter({ callId, tool, action: ACTIONS[tool], ...(tool === "bash" ? { command: commandOf(rest[0]) } : {}) })).execute(callId, ...rest),
    // Pi asks the tools that there are about one that there is not.
    ...(index === 0 ? { directCallError: (name: string) => gate.refuse(name) } : {}),
  }));
}

/** Finds nothing, whatever lies in a folder: no extension, no hook, no server, no setting, no prompt, no AGENTS.md. */
function emptyLoader(instructions: string, skills: ReturnType<ResourceLoader["getSkills"]>): ResourceLoader {
  const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
  return {
    getExtensions: () => extensions, getSkills: () => skills, getPrompts: () => ({ prompts: [], diagnostics: [] }), getThemes: () => ({ themes: [], diagnostics: [] }), getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => instructions, getSystemPromptSource: () => undefined, getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [], extendResources: () => {}, reload: async () => {},
  };
}

/** Each request that costs something passes `beforeRequest`, so nothing may send one by itself: no warming of caches, and no repeating below Pi's own. */
const settings = () => SettingsManager.inMemory({ cacheWarming: "off", retry: { provider: { maxRetries: 0 } }, enableSkillCommands: false, enableAnalytics: false }, { projectTrusted: false });

function assertProven(): void {
  if (!piHostProfile(VERSION).proven) throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "host.version" }, { message: `Studio was not tested with this version of Pi (${VERSION}), so it runs nothing with it.` });
}
/** As Pi has it, without asking the network. The part before the first "/" is the provider. */
async function modelOf(name: string) {
  assertProven();
  const runtime = await ModelRuntime.create();
  const [provider, id] = [name.slice(0, Math.max(0, name.indexOf("/"))), name.slice(name.indexOf("/") + 1)];
  return { runtime, model: runtime.getModel(provider, id) };
}

const SOURCES: Record<string, string> = { stored: "Pi's own store", environment: "an environment variable", runtime: "this process", models_json_key: "Pi's models.json", models_json_command: "a command in Pi's models.json" };

/** Which file a call was about, below the project's folder: it is told only of calls that the gate has let through. */
function pathOf(folder: string, given: unknown): string | null {
  const path = (given as { path?: unknown } | null)?.path;
  if (typeof path !== "string") return null;
  const below = relative(folder, resolve(folder, path));
  return below === "" || below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below) ? null : below;
}

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength;

async function open({ model: name, folder, title, link, instructions, skills: skillPaths, gate, beforeRequest, onEvent }: RunOptions): Promise<RunSession> {
  const customTools = gatedTools(folder, gate);
  const { runtime, model } = await modelOf(name);
  if (!model) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "Pi does not know this model any more." });
  const agentDir = getAgentDir();
  const manager = SessionManager.create(folder);
  manager.appendCustomEntry("studio-run", link);
  const names = customTools.map((tool) => tool.name);
  const { session } = await createAgentSession({
    cwd: folder, agentDir, modelRuntime: runtime, model, settingsManager: settings(), sessionManager: manager, tools: names, customTools,
    resourceLoader: emptyLoader(instructions, loadSkills({ cwd: folder, agentDir, skillPaths: [...skillPaths], includeDefaults: false })),
  });
  // Were one of them Pi's own after all, it would go past the gate.
  const isGated = session.getAllTools().every(({ name: tool, sourceInfo }) => names.includes(tool) && sourceInfo.source === "sdk") && session.getActiveToolNames().every((tool) => names.includes(tool));
  if (!isGated || !session.sessionFile) {
    session.dispose();
    throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "host.gate" }, { message: "Pi has tools that do not go through Studio's gate, so nothing is run." });
  }
  session.setSessionName(title);

  const send = session.agent.streamFunction;
  // Summaries come by the same way, with an ID of their own.
  session.agent.streamFunction = async (requested, context, options) => {
    const ended = await beforeRequest({ bytes: bytesOf(context), isSummary: options?.sessionId !== session.sessionId });
    const stream = await send(requested, context, options);
    void stream.result().then(({ usage, stopReason, content }) => {
      const tokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      // Pi begins with zeros. An answer that broke off may have used more than was said until then.
      ended({ tokens: tokens > 0 && stopReason !== "error" && stopReason !== "aborted" ? tokens : null, answerBytes: bytesOf(content), stopReason });
    }, () => ended({ tokens: null, answerBytes: 0, stopReason: "error" }));
    return stream;
  };

  let seen = manager.getEntries().length;
  /** Of the calls whose result is not there yet. */
  const paths = new Map<string, string>();
  /** What stands in the session now, by its IDs there. */
  const tellNew = () => {
    const entries = manager.getEntries();
    for (const entry of entries.slice(seen)) {
      const told = { key: entry.id, occurredAt: entry.timestamp };
      if (entry.type === "compaction") onEvent({ ...told, type: "context.compacted" });
      if (entry.type !== "message") continue;
      const { message } = entry;
      if (message.role === "assistant") for (const part of message.content) {
        const path = part.type === "toolCall" ? pathOf(folder, part.arguments) : null;
        if (part.type === "toolCall" && path !== null) paths.set(part.id, path);
      }
      if (message.role === "toolResult") {
        const path = paths.get(message.toolCallId);
        paths.delete(message.toolCallId);
        onEvent({ ...told, type: message.isError ? "tool.failed" : "tool.completed", payload: { tool: message.toolName, ...(path !== undefined && !message.isError ? { path } : {}) } });
      }
      else if (message.role === "user" || message.role === "assistant") onEvent({ ...told, type: "message.completed", payload: { role: message.role } });
    }
    seen = entries.length;
  };
  let retries = 0;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "auto_retry_start" || event.type === "summarization_retry_attempt_start") onEvent({ key: `retry-${retries += 1}`, type: "studio.run/retried", occurredAt: new Date().toISOString() });
    tellNew();
  });
  return {
    sessionId: session.sessionId,
    path: session.sessionFile,
    async prompt(text) {
      try {
        await session.prompt(text, { expandPromptTemplates: false });
      } catch {
        return { outcome: "failed", reason: "host" };
      }
      return outcomeOf(session);
    },
    abort: () => session.abort(),
    close() {
      tellNew();
      unsubscribe();
      session.dispose();
    },
  };
}
/** What the session did, by how its last answer ended. What the answer says is not looked at. */
function outcomeOf(session: AgentSession): Awaited<ReturnType<RunSession["prompt"]>> {
  const last = session.messages.findLast(({ role }) => role === "assistant");
  const stopReason = last?.role === "assistant" ? last.stopReason : undefined;
  if (stopReason === "stop") return { outcome: "finished" };
  return { outcome: "failed", reason: stopReason === "length" ? "answerCutOff" : stopReason === "error" ? "model" : "host" };
}

export const piRuns: RunHost = Object.freeze<RunHost>({
  name: "pi",
  version: VERSION,
  async describe(name): Promise<RunModel | null> {
    const { runtime, model } = await modelOf(name);
    if (!model) return null;
    const { configured, source, label } = runtime.getProviderAuthStatus(model.provider);
    return {
      provider: model.provider, id: model.id, name: model.name, contextWindow: model.contextWindow, maxOutput: model.maxTokens, isPriced: Object.values(model.cost).some((price) => typeof price === "number" && price > 0),
      credentials: configured ? `${SOURCES[source ?? ""] ?? "Pi"}${label ? ` (${label})` : ""}` : null,
    };
  },
  open,
});
