// Pi as it is without Studio, in a folder: loads what the folder and the agent
// directory have, connects the MCP servers, and prints the system prompt.
import { DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, createAgentSession, createMcpExtension, getAgentDir } from "@earendil-works/pi-coding-agent";
import { setTimeout as delay } from "node:timers/promises";

const cwd = process.argv[2];
const agentDir = getAgentDir();
const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, extensionFactories: [createMcpExtension()] });
await resourceLoader.reload();
const modelRuntime = await ModelRuntime.create();
const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader, modelRuntime, model: modelRuntime.getModel("stub", "one"), sessionManager: SessionManager.inMemory(cwd) });
await session.bindExtensions({});
console.log(session.systemPrompt, resourceLoader.getExtensions().errors);
await delay(1500);
process.exit(0);
