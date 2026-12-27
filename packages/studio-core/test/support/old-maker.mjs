// Makes a Studio with something of all that an earlier version had, by that
// version's own command line; what only an agent does, by its engine and the
// agent without a model of its tests. Started by scripts/old-studios.mjs with
// the folder of the code of then. Nothing of today's program is loaded here.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** `brief`: only what says the most about it is asked; there are others of nearly the same version. */
const [core, place, extent, half] = process.argv.slice(2);
const has = (path) => existsSync(join(core, path));
const from = (path) => import(join(core, path));

if (half) {
  // Before there were runs: who works on an attempt is a process that is gone afterwards.
  const { startAttempt, endAttempt } = await from("src/execution/index.ts");
  const { path, files, ...at } = JSON.parse(half);
  await startAttempt(at);
  put(path, files);
  await endAttempt({ ...at, outcome: "interrupted", used: { minutes: 1, tokens: 10 } });
  process.exit(0);
}

const { main } = await from("scripts/studio-cli.mjs");
const studioRoot = join(place, "studio");
const said = [];
async function call(args) {
  let text = "";
  const add = (more) => { text += more; };
  return { code: await main(args, { out: add, err: add }), text };
}
/** One command that has to succeed, and its JSON. */
async function studio(...args) {
  const { code, text } = await call([...args, "--studio", studioRoot, "--json"]);
  assert.equal(code, 0, `${args.join(" ")}: ${text.length > 2500 ? `${text.slice(0, 1500)} … ${text.slice(-1000)}` : text}`);
  return JSON.parse(text);
}
/** One that only reads, kept with its answer, also when that is a refusal. */
async function ask(...args) {
  const { code, text } = await call([...args, "--studio", studioRoot, "--json"]);
  assert.notEqual(code, 2, text);
  const answer = JSON.parse(text);
  said.push({ args, code, answer });
  return answer;
}
function put(root, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}
const git = (...args) => execFileSync("git", ["-c", "gc.auto=0", "-c", "maintenance.auto=false", ...args], { cwd: join(place, "bone"), encoding: "utf8" });
const about = { projects: {}, releases: {}, chats: {}, notes: {}, tasks: {}, attempts: {}, workflows: {} };
const { projects, releases, chats, notes, tasks, attempts, workflows } = about;

// M1: a library of every kind, in every state; two projects, one that may read the other.
assert.equal((await call(["init", "--name", "Studio of then", "--path", studioRoot])).code, 0);
for (const name of ["bone", "farm"]) {
  mkdirSync(join(place, name));
  projects[name] = (await studio("project", "create", "--root", join(place, name), "--name", name)).project.projectId;
}
const FILES = {
  asset: [{ "hero.txt": "a picture\n" }, { main: "hero.txt" }], knowledge: [{ "index.md": "# 索引\n状态机 state machine\n" }, { index: "index.md" }], skill: [{ "SKILL.md": "---\nname: light\ndescription: Makes light.\n---\n# Light\n", "scripts/run.sh": "echo light\n" }, { skill: "SKILL.md" }],
  template: [{ "template.yaml": "x\n", "files/notes/start.md": "# Start\n" }, { template: "template.yaml" }], bundle: [{ "bundle.yaml": "x\n" }, { bundle: "bundle.yaml" }], workflow: [{ "workflow.yaml": "x\n" }, { workflow: "workflow.yaml" }],
};
const { createId } = await from("src/index.ts");
const approve = async (...more) => { const { source } = await studio("source", "approve", createId("library"), "--allow", "publish,lifecycle", ...more); return source; };
const drafts = join(place, "drafts");
async function publish({ libraryId, sourceId }, kind, slug, { version = "1.0.0", resourceId = createId("resource"), files = {}, dependencies = [] } = {}) {
  const [own, entrypoints] = FILES[kind];
  const folder = join(drafts, `${slug}-${version}`);
  put(folder, { ...own, ...files, "resource.yaml": JSON.stringify({
    schemaVersion: 1, identity: { libraryId, resourceId, slug }, kind, version, metadata: { name: slug, description: `The ${slug}`, tags: ["then"] }, entrypoints, dependencies, permissionsRequested: [], license: { status: "declared", expression: "MIT", redistribution: "allowed" },
  }) });
  await studio("resource", "publish", folder, "--source", sourceId);
  return releases[`${slug} ${version}`] = `${libraryId}/${resourceId}@${version}`;
}
const keyOf = (release) => release.split("@")[0];
const partsOf = (release) => { const [libraryId, resourceId] = keyOf(release).split("/"); return { libraryId, resourceId }; };
const shared = await approve();
const own = await approve("--project", projects.bone);
const gone = await approve();
const light = await publish(shared, "skill", "light");
const newer = { resourceId: partsOf(light).resourceId };
await publish(shared, "skill", "light", { ...newer, version: "1.1.0", files: { "SKILL.md": "---\nname: light\ndescription: Makes more light.\n---\n# More light\n" } });
const hero = await publish(shared, "asset", "hero");
const start = await publish(shared, "template", "start");
if (extent !== "brief") await publish(shared, "bundle", "both", { dependencies: [{ target: partsOf(light), range: "^1.0.0", type: "required" }] });
if (extent !== "brief") await publish(shared, "workflow", "steps");
const secret = await publish(own, "knowledge", "secret");
for (const [slug, state, ...more] of [["old", "deprecated"], ["pulled", "yanked"], ["kept", "archived"], ["bad", "revoked", "--irreversible", "--reason", "It deletes too much."]].slice(extent === "brief" ? -1 : 0)) {
  const release = await publish(shared, "knowledge", slug);
  await studio("resource", "lifecycle", release, state, "--source", shared.sourceId, ...more);
}
await publish(gone, "knowledge", "gone");
await studio("source", "withdraw", gone.sourceId);
await studio("project", "grant", projects.farm, "--reads", projects.bone);
const { grant } = await studio("project", "grant", projects.bone, "--reads", projects.farm);
await studio("project", "revoke", grant.grantId);
await studio("registry", "rebuild");
put(studioRoot, { "library/skills/draft/SKILL.md": "# 草稿\n", "AGENTS.md": "Rules\n" });

// M2: what a project uses, put into it; a file that the person changed since; and an export.
put(join(place, "bone"), { "src/a.txt": "one\n", "README.md": "# Bone\n" });
if (has("src/project/index.ts")) {
  await studio("project", "bind", projects.bone, keyOf(light), "--range", "~1.0.0", "--apply");
  await studio("project", "bind", projects.bone, keyOf(hero), "--mount", "assets/hero", "--apply");
  await studio("project", "bind", projects.bone, keyOf(start), "--mount", ".", "--apply").catch(() => studio("project", "bind", projects.bone, keyOf(start), "--apply"));
  await studio("project", "bind", projects.bone, keyOf(secret), "--apply");
  await studio("project", "bind", projects.farm, keyOf(light), "--apply");
  const install = async (project, ...more) => {
    const { plan } = await studio("resolve", project, "--preview", ...more);
    await studio("apply", project, "--digest", plan.digest, ...more);
  };
  for (const project of Object.values(projects)) await install(project);
  put(join(place, "bone"), { "assets/hero/hero.txt": "my own picture\n" });
  if (has("src/project/choices.ts")) await install(projects.bone, "--keep", "assets/hero/hero.txt");
  await studio("project", "export", projects.farm, "--to", join(place, "export"));
}
git("init", "--quiet", "--template=", "--initial-branch", "main");
git("config", "user.name", "Test");
git("config", "user.email", "test@example.com");
git("add", ".");
git("commit", "--quiet", "-m", "synthetic");

// M5: a file of the project that went into the library.
if (has("src/registry/keep.ts")) {
  put(join(place, "farm"), { "docs/rules.md": "# Rules\n\n先问再改。\n" });
  const words = ["resource", "keep", "docs/rules.md", "--project", projects.farm, "--name", "Rules", "--description", "How we work", "--slug", "rules", "--kind", "knowledge"];
  const { digest } = await studio(...words);
  await studio(...words, "--digest", digest, "--apply");
}

await ask("project", "list");
await ask("source", "list");
await ask("registry", "search", "--all");
await ask("registry", "search", "状态");
for (const release of extent === "brief" ? [light] : Object.values(releases)) {
  await ask("registry", "show", release);
  if (extent !== "brief") for (const project of Object.values(projects)) await ask("registry", "show", release, "--project", project);
}

// M3: chats of a project, one with two ways, notes, one that was taken out and one that was deleted.
if (has("src/context/index.ts")) {
  const { header, reply, text, user } = await import(join(core, "../studio-adapter-pi/test/support/sessions.mjs"));
  const idOf = (number) => `${String(number).repeat(8)}-2222-4222-8222-222222222222`;
  for (const [index, [name, project]] of [["noted", "bone"], ["plain", "farm"], ["out", "bone"], ["deleted", "bone"]].entries()) {
    const file = join(place, "chats", `${name}.jsonl`);
    put(place, { [`chats/${name}.jsonl`]: text([
      header({ id: idOf(index + 1), cwd: `/work/${project}` }), user("u1", null, `Chat ${name}: 问一`), reply("a1", "u1", "# Plan\n\n1. One\n2. Two"), user("u2", "a1", "One way"), reply("a2", "u2", "Done"), user("u3", "a1", "Another way"), reply("a3", "u3", "Done, too"),
    ]) });
    const { assignment: { sessionId } } = await studio("session", "assign", file, "--project", projects[project], "--apply");
    chats[name] = sessionId;
    await studio("session", "record", sessionId, "--apply");
  }
  if (has("src/context/notes.ts")) {
    const note = async (...more) => (await studio("session", "note", ...more, "--apply")).written.noteId;
    notes.kept = await note(chats.noted, "--entry", "a1", "--quote", "One", "--text", "先做这个", "--state", "confirmed", "--kind", "decision");
    await studio("session", "note", notes.kept, "--text", "先做这个，再做那个", "--apply");
    notes.deleted = await note(chats.noted, "--entry", "a1", "--quote", "Two", "--text", "GONENOTE");
    await studio("session", "delete-note", notes.deleted, "--apply");
  }
  await studio("session", "remove", chats.out, "--apply");
  await studio("session", "delete", chats.deleted, "--apply");
  await ask("session", "list");
  for (const chat of [chats.noted, chats.plain]) {
    const { session: { branches } } = await ask("session", "show", chat);
    if (notes.kept) await ask("session", "notes", chat);
    if (notes.kept && extent !== "brief") for (const { branchId } of branches) await ask("session", "graph", chat, "--branch", branchId);
    if (has("src/context/plan.ts") && extent !== "brief") for (const { branchId } of branches) await ask("session", "plan", chat, "--branch", branchId, "--budget", "2000");
  }
}

// M4: tasks in every state that this version could bring one into.
if (has("src/execution/index.ts")) {
  const execution = await from("src/execution/index.ts");
  const task = async (name, { project = "bone", isReady = true, ...more } = {}) => {
    const file = join(drafts, `${name}.json`);
    put(drafts, { [`${name}.json`]: JSON.stringify({
      schemaVersion: 1, title: `Task ${name}`, objective: "做一个小文件", inputs: ["src/a.txt"], allowedChanges: ["src/"], limits: { attempts: 3, minutes: 60, tokens: 100_000 },
      criteria: [{ criterionId: "passes", kind: "command", description: "It passes", run: ["true"], timeoutSeconds: 60 }, { criterionId: "look", kind: "manual", description: "It looks good" }], ...more,
    }) });
    tasks[name] = (await studio("task", "create", "--from", file, "--project", projects[project], "--apply")).change.taskId;
    if (isReady) await studio("task", "ready", tasks[name], "--revision", "1", "--apply");
  };
  await task("draft", { isReady: false });
  put(drafts, { "again.json": JSON.stringify({ schemaVersion: 1, title: "Task draft, again", objective: "另一个" }) });
  await studio("task", "revise", tasks.draft, "--from", join(drafts, "again.json"), "--revision", "1", "--apply");
  await task("farm", { project: "farm", isReady: false });
  await task("cancelled");
  await studio("task", "cancel", tasks.cancelled, "--revision", "1", "--apply");
  await task("deleted");
  await studio("task", "delete", tasks.deleted, "--revision", "1", "--apply");

  const hasRuns = has("src/execution/runs.ts");
  const store = (await from("src/registry/index.ts")).openDiskStore(studioRoot);
  /** What the agent of the tests of then does, in a runner of its own that is gone afterwards. */
  const agent = (steps, name = "default") => put(place, { [`run-${name}.json`]: JSON.stringify({ steps, log: join(place, "runs") }), runs: "" });
  const until = async (isSo) => {
    for (let tries = 0; tries < 600; tries += 1) {
      const found = await isSo();
      if (found) return found;
      await delay(100);
    }
    throw new Error("it takes too long");
  };
  async function work(name, files) {
    const { claim: { attempt } } = await studio("task", "claim", tasks[name], "--revision", "1", "--apply");
    const { attemptId, fence, path } = attempt;
    attempts[name] = attemptId;
    if (!files) return attempt;
    if (hasRuns) {
      const { fakeHost } = await from("test/support/fake-host.mjs");
      const hasQuestions = name === "worked" && has("src/execution/operations.ts");
      agent([["ask"], ...Object.entries(files).map(([file, text]) => ["do", "change", "write", file, text]), ...(hasQuestions ? [["run", "echo then"]] : [])], attemptId);
      const started = await execution.startRun({ studioRoot, store, projectId: null, attemptId, by: "human", host: fakeHost([]), model: "one", runner: join(core, "test/support/run-worker.mjs") });
      assert.equal(started.status, "started", JSON.stringify(started));
      if (hasQuestions) {
        const asked = await until(async () => (await studio("task", "approvals")).approvals[0]);
        await studio("task", "answer", asked.operationId, "--digest", asked.digest, "--yes", "--note", "可以", "--apply");
      }
      await until(async () => (await studio("task", "attempts")).attempts.find((one) => one.attemptId === attemptId).status !== "running");
      await delay(500);
    } else {
      const { status, stderr } = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", process.argv[1], core, place, extent, JSON.stringify({ studioRoot, attemptId, fence, path, files })], { encoding: "utf8" });
      assert.equal(status, 0, stderr);
    }
    await studio("task", "reconcile", "--apply");
    return attempt;
  }
  if (has("src/execution/attempts.ts")) {
    await task("worked");
    await work("worked", { "src/worked.txt": "worked\n" });
    if (has("src/execution/results.ts")) {
      const { collecting: { result: { digest } } } = await studio("task", "collect", attempts.worked, "--apply");
      await studio("task", "check", attempts.worked, "--digest", digest, "--apply");
      await task("accepted");
      await work("accepted", { "src/made.txt": "made\n" });
      const { collecting: { result } } = await studio("task", "collect", attempts.accepted, "--apply");
      await studio("task", "check", attempts.accepted, "--digest", result.digest, "--apply");
      await studio("task", "judge", attempts.accepted, "--digest", result.digest, "--criterion", "look", "--passed", "--note", "好", "--apply");
      await studio("task", "accept", attempts.accepted, "--revision", "1", "--digest", result.digest, "--apply");
      await task("back");
      await work("back", { "src/back.txt": "back\n" });
      const { collecting: { result: other } } = await studio("task", "collect", attempts.back, "--apply");
      await studio("task", "send-back", attempts.back, "--revision", "1", "--note", "Once more, 短一点", "--digest", other.digest, "--go-on", "--apply");
    }
    await task("given");
    await work("given");
    await studio("task", "give-up", attempts.given, "--apply");
  }
  if (has("src/execution/workflows.ts")) {
    const { fakeHost } = await from("test/support/fake-host.mjs");
    await task("first");
    await task("second", { dependencies: [{ taskId: tasks.first, type: "requires" }] });
    const starting = { studioRoot, store, projectId: projects.bone, by: "human", host: fakeHost([]), model: "one", driver: join(core, "test/support/no-driver.mjs"), tasks: [{ taskId: tasks.first }, { taskId: tasks.second }] };
    const { digest } = await execution.startWorkflow({ ...starting, apply: false });
    workflows.open = (await execution.startWorkflow({ ...starting, digest, apply: true })).workflow.workflowId;
    agent([["ask"], ["do", "change", "write", "src/first.txt", "first\n"]]);
    const driver = spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", join(core, "test/support/workflow-worker.mjs"), "drive", JSON.stringify({ studioRoot, workflowId: workflows.open, dieAt: null })], { encoding: "utf8", timeout: 120_000 });
    assert.equal(driver.status, 0, driver.stderr + driver.stdout);
  }
  await task("ready");
  if (has("src/execution/attempts.ts")) {
    // The last one is still at work, or as far as this version can tell, when the computer goes down.
    await task("broken");
    const { attemptId } = await work("broken");
    if (has("src/execution/operations.ts")) {
      const { fakeHost } = await from("test/support/fake-host.mjs");
      agent([["ask"], ["do", "change", "write", "src/broken.txt", "half\n"], ["run", "echo never"]], attemptId);
      await execution.startRun({ studioRoot, store, projectId: null, attemptId, by: "human", host: fakeHost([]), model: "one", runner: join(core, "test/support/run-worker.mjs") });
      await until(async () => (await studio("task", "approvals")).approvals.length > 0);
      const { attempt: { processes } } = await studio("task", "attempt", attemptId);
      for (const { pid } of processes) process.kill(pid, "SIGKILL");
      await until(async () => (await studio("task", "attempt", attemptId)).attempt.processes.length === 0);
    }
  }
  if (has("src/execution/task-origins.ts") || (await from("src/execution/index.ts")).isFromPassage || /origin/.test(String(execution.createTask))) {
    const content = { schemaVersion: 1, title: "Task from a chat", objective: "从对话来的" };
    tasks.passage = (await execution.createTask({ studioRoot, projectId: projects.bone, by: "human", task: content, origin: { sessionId: "11111111-2222-4222-8222-222222222222", entryId: "a1" }, apply: true })).taskId;
  }

  const { tasks: listed } = await ask("task", "list");
  for (const { taskId } of listed) await ask("task", "show", taskId);
  for (const project of Object.values(projects)) await ask("task", "order", "--project", project);
  if (has("src/execution/attempts.ts")) {
    const { attempts: list } = await ask("task", "attempts");
    for (const { attemptId } of list) {
      await ask("task", "attempt", attemptId);
      if (attemptId === attempts.given) continue;
      if (hasRuns && !(attemptId === attempts.broken && !has("src/execution/operations.ts"))) await ask("task", "show-run", attemptId);
      if (has("src/execution/results.ts") && attemptId !== attempts.broken) {
        await ask("task", "changes", attemptId);
        await ask("task", "review", attemptId);
      }
    }
  }
  if (has("src/execution/operations.ts")) await ask("task", "approvals");
  if (attempts.accepted) await ask("task", "merge-preview", attempts.accepted);
  if (workflows.open) {
    await ask("workflow", "list");
    await ask("workflow", "show", workflows.open);
  }
}

for (const name of ["drafts", "home", "tmp", "runs", "run-default.json", ...Object.values(attempts).map((id) => `run-${id}.json`)]) rmSync(join(place, name), { recursive: true, force: true });
// It can be made again, and has been the same in all of them.
if (extent === "brief") rmSync(join(studioRoot, ".studio/db/registry-index.sqlite"));
writeSync(3, JSON.stringify({ ...about, said }));
process.exit(0);
