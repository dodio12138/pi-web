// Studio's routes, called as a browser on this machine calls them, with an
// agent directory of their own. One process, one agent directory.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

export const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-web-studio-")));
export const agentDir = join(base, "agent");
const [previousAgentDir, previousRoots] = [process.env.PI_CODING_AGENT_DIR, globalThis.__piAllowedRootsCache];
process.env.PI_CODING_AGENT_DIR = agentDir;
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRoots;
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

export const jiti = createJiti(import.meta.url, { alias: { "@": process.cwd() }, interopDefault: true });
const load = (path) => jiti.import(`../${path}/route.ts`);
export const ROUTES = {
  settings: await load("settings"), project: await load("project"), resources: await load("resources"), release: await load("resources/[library]/[resource]/[version]"),
  bind: await load("bind"), unbind: await load("unbind"), select: await load("select"), bundle: await load("bundle"), preview: await load("preview"), apply: await load("apply"), session: await load("session"), tasks: await load("tasks"), library: await load("library"), projects: await load("projects"), workflow: await load("workflow"), backup: await load("backup"), doctor: await load("doctor"),
};

/** The folders that Pi Web may work in, instead of those of its sessions. */
export function allowFolders(...roots) {
  globalThis.__piAllowedRootsCache = { roots: new Set(roots), expiresAt: Date.now() + 600_000 };
}

/** Sends a request and returns its status and JSON. Nothing but the settings, the backups, the look at the whole Studio, opening one project, and the command for a task that is stuck, may say where anything is on this machine. */
export async function send(name, { method = "GET", query = {}, body, params, headers = {} } = {}) {
  const url = `http://localhost/api/studio/${name}?${new URLSearchParams(query)}`;
  const request = new Request(url, {
    method, headers: { host: "localhost", ...(method === "GET" ? {} : { "content-type": "application/json", origin: "http://localhost" }), ...headers },
    ...(method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const response = await ROUTES[name][method](request, { params: Promise.resolve(params ?? {}) });
  const text = await response.text();
  const told = name === "tasks" && body.action === "task" && response.status === 200 ? JSON.stringify({ ...JSON.parse(text), command: null }) : text;
  if (!["settings", "backup", "doctor"].includes(name) && !(name === "projects" && body.action === "open")) for (const place of [base, realpathSync(tmpdir()), tmpdir(), homedir(), process.cwd()]) assert.ok(!told.includes(place), `${name} names a place: ${text}`);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return { status: response.status, body: JSON.parse(text) };
}
/** The body of an answer that has to have this status. */
async function expectStatus(answer, status) {
  const { status: found, body } = await answer;
  assert.equal(found, status, JSON.stringify(body));
  return body;
}
export const get = (name, query, status = 200, params) => expectStatus(send(name, { query, params }), status);
export const post = (name, body, status = 200) => expectStatus(send(name, { method: "POST", body }), status);
export const put = (body, status = 200) => expectStatus(send("settings", { method: "PUT", body }), status);

export const NEW_KEY = "lib_1aea95be-4263-427f-8a21-d76cbf0057f2/res_4324472b-939e-4e7f-8170-ed97509bd1a1";
/** Every route but the settings, each with a request that is well formed. */
export const requestsFor = (cwd) => {
  const [library, resource] = NEW_KEY.split("/");
  const write = (body) => ({ method: "POST", body: { cwd, ...body } });
  return [
    ["project", { query: { cwd } }], ["project", write({ action: "create", name: "New" })], ["project", write({ action: "register" })], ["project", write({ action: "recover" })],
    ["resources", { query: { cwd } }], ["release", { query: { cwd }, params: { library, resource, version: "1.0.0" } }],
    ["bind", write({ resource: NEW_KEY, apply: true })], ["unbind", write({ resource: NEW_KEY, apply: true })],
    ["select", write({ selected: [{ resource: NEW_KEY }], apply: false })], ["select", write({ selected: [{ resource: NEW_KEY }], apply: true, digest: `sha256:${"0".repeat(64)}` })],
    ["bundle", write({ bundle: null, selected: [{ resource: NEW_KEY }], apply: false })],
    ["bundle", write({ bundle: null, selected: [{ resource: NEW_KEY }], apply: true, resource: "res_x", words: { name: "", description: "", version: "" }, parts: [{ resource: NEW_KEY, range: "*" }] })],
    ["session", write({ session: "none", action: "add", apply: true })], ["session", write({ session: "none", action: "view", leaf: "a", window: 1000, lock: [], exclude: [] })],
    ["session", write({ session: "none", action: "entry", leaf: "a", entry: "a", isPartly: false, window: 1000, lock: [], exclude: [] })],
    ["session", write({ session: "none", action: "addNote", apply: true, note: "note_x", on: { entry: "a" }, change: {} })],
    ["session", write({ session: "none", action: "reviseNote", apply: true, note: "note_x", expected: 1, change: {} })], ["session", write({ session: "none", action: "deleteNote", apply: true, note: "note_x", expected: 1 })],
    ["tasks", write({ action: "list" })], ["tasks", write({ action: "upgrade", apply: true })], ["tasks", write({ action: "write", request: "0123456789abcdef", task: "task_x", revision: null, content: {} })],
    ["workflow", write({ action: "look", tasks: ["task_x"] })], ["workflow", write({ action: "read", resource: NEW_KEY, version: "1.0.0" })],
    ["library", write({ action: "folder", folder: "" })], ["library", write({ action: "look", paths: ["a"], also: [] })], ["library", write({ action: "file", path: "a" })],
    ["library", write({ action: "publish", paths: ["a"], also: [], resource: "res_x", library: null, isNew: true, basis: `sha256:${"0".repeat(64)}`, entries: [{ type: "directory", path: "a" }], words: { kind: "asset", name: "", slug: "", description: "", version: "", entry: "", license: "", licenseFile: null } })],
    ["preview", write({ mode: "install" })], ["apply", write({ digest: `sha256:${"0".repeat(64)}` })],
  ];
};
