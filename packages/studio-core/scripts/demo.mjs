// The demonstration of the specification, section 28, from an empty folder to
// the end (M6, ST-605): only with commands that a person has, `studio`, `git`
// and `pi`, each a process of its own. The model is a program on 127.0.0.1 that
// says what stands here, so nothing is paid and nothing leaves this machine.
// All of it happens in one new folder, which is gone afterwards.
//
//   npm run demo
//
// One line for each step. Exit codes: 0 all of it is so; 1 it stopped at the
// first step that is not; 3 there is no solver, without which no project gets anything.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { modelServer } from "../../studio-adapter-pi/test/support/model-server.mjs";
import { gitIn } from "../test/support/applied-projects.mjs";
import { bytesOf } from "../test/support/attempts.mjs";
import { solverPath } from "./solver-path.mjs";

try {
  accessSync(solverPath(), constants.X_OK);
} catch {
  console.error("There is no solver. Build it with `cargo build --locked --release` in packages/studio-solver, or name it with STUDIO_SOLVER_PATH.");
  process.exit(3);
}

const STUDIO = fileURLToPath(new URL("./studio.mjs", import.meta.url));
const PI = fileURLToPath(new URL("../../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url));
const place = realpathSync(mkdtempSync(join(tmpdir(), "studio-demo-")));
const at = (...parts) => join(place, ...parts);
const read = (...parts) => readFileSync(at(...parts), "utf8");
function put(root, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(at(root, name)), { recursive: true });
    writeFileSync(at(root, name), text);
  }
}

const atEnd = [];
let env;
let isStopped = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => { isStopped = true; });

/** One program as a person starts it. It has to end with this code. */
async function run(script, args, { code = 0, cwd = place } = {}) {
  assert.ok(!isStopped, "somebody has stopped it");
  const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", script, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let [out, err] = ["", ""];
  child.stdout.setEncoding("utf8").on("data", (text) => { out += text; });
  child.stderr.setEncoding("utf8").on("data", (text) => { err += text; });
  const ended = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  assert.equal(ended, code, `${args.slice(0, 2).join(" ")} ended with ${ended}, not with ${code}:\n${err}${out.slice(0, 3000)}`);
  return out;
}
/** `studio … --json` with one Studio; `code` when it has to say no. */
const studioIn = (name) => async (args, code) => JSON.parse(await run(STUDIO, [...args, "--studio", at(name), "--json"], { code }));
const ask = studioIn("studio");
const studio = (...args) => ask(args);
const refused = (code, ...args) => ask(args, code);
/** Shown, and then exactly that. */
async function agreed(...args) {
  const { digest } = await studio(...args);
  return studio(...args, "--digest", digest, "--apply");
}
async function install(project, more = [], by = studio) {
  const { plan } = await by("resolve", project, "--preview", ...more);
  await by("apply", project, "--digest", plan.digest, ...more);
  return plan;
}
async function until(what, isSo) {
  for (const begun = Date.now(); Date.now() - begun < 120_000; await delay(300)) {
    const found = await isSo();
    if (found) return found;
  }
  throw new Error(`${what} takes too long`);
}

const titles = [];
/** `work` may give what is worth knowing besides. */
async function step(title, work) {
  titles.push(title);
  const more = await work();
  console.log(`${String(titles.length).padStart(3)}. ${title}${more ? ` (${more})` : ""}`);
}

const SCENE = (light) => `[gd_scene format=3]\n[node name="Lamp" type="Node2D"]\nlight = ${light}\n`;
const NOTE = "It has to shine as far as the pier: 9, not 1.";
/** What the model says. In a task: a command that nobody has agreed to, a wrong scene, and the right one after a person has said what is missing. */
function reply({ messages }) {
  const said = JSON.stringify(messages.filter(({ role }) => role === "user"));
  const calls = messages.filter(({ role }) => role === "tool").length;
  const write = (path, content) => ({ calls: [["write", { path, content }]] });
  if (said.includes("What is missing here?")) return { text: "# Harbour\n\n- The lamp does not shine yet.\n- 码头还没有灯。" };
  if (said.includes("Let the lamp shine")) return [said.includes(NOTE) ? { calls: [["bash", { command: "echo looking" }]] } : null, write("scenes/lamp.tscn", SCENE(said.includes(NOTE) ? 9 : 1))].filter(Boolean)[calls] ?? { text: "done" };
  for (const name of ["wall", "flag"]) if (said.includes(`Build the ${name}`)) return calls === 0 ? write(`scenes/${name}.tscn`, SCENE(0)) : { text: "done" };
  return { text: "I know nothing of this" };
}

async function walk() {
  const home = at("home");
  mkdirSync(home);
  const { env: model, requests } = await modelServer({ after: (work) => atEnd.push(work) }, home, reply);
  // Nothing of this person or machine: no settings, no credentials, and no way to any other one.
  env = { PATH: process.env.PATH, TMPDIR: home, LC_ALL: "C", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", NODE_COMPILE_CACHE: at("cache"), STUDIO_SOLVER_PATH: solverPath(), ...model };
  const git = (name) => gitIn(at(name), home);
  const commit = (name, message) => { git(name)("add", "."); git(name)("commit", "--quiet", "-m", message); };
  const projects = {};
  const keys = {};
  const as = (name) => ["--project", projects[name]];

  await step("A Studio and two Godot projects, each in a Git repository of its own", async () => {
    await run(STUDIO, ["init", "--name", "Demonstration", "--path", at("studio")]);
    for (const name of ["harbour", "island"]) {
      put(name, {
        "project.godot": `config_version=5\n[application]\nconfig/name="${name}"\n`, "scenes/lamp.tscn": SCENE(0),
        "tests/lamp.test.mjs": 'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\nimport test from "node:test";\ntest("the lamp shines as far as the pier", () => assert.match(readFileSync("scenes/lamp.tscn", "utf8"), /light = 9/));\n',
      });
      git(name)("init", "--quiet", "--template=", "--initial-branch", "main");
      git(name)("config", "user.name", "Demo");
      git(name)("config", "user.email", "demo@example.com");
      commit(name, "The game");
      projects[name] = (await studio("project", "create", "--root", at(name), "--name", name)).project.projectId;
    }
  });

  let shared;
  let own;
  const LICENSE = { status: "declared", expression: "MIT", redistribution: "allowed" };
  /** Commands about a folder, which know no Studio. */
  const inFolder = async (...args) => JSON.parse(await run(STUDIO, [...args, "--json"]));
  /** A folder of the person's becomes a draft, in which they say what it needs, and then a version that stays. */
  async function publish(name, files, { source = shared, more = [], ...says } = {}) {
    const folder = `drafts/${name}`;
    put(folder, files);
    if (!existsSync(at(folder, "resource.yaml"))) await inFolder("resource", "create", at(folder), "--library", source.libraryId, "--name", name, "--description", `The ${name}`, ...more);
    const manifest = (await inFolder("resource", "validate", at(folder))).report.draft.manifest;
    delete manifest.treeDigest;
    writeFileSync(at(folder, "resource.yaml"), JSON.stringify({ ...manifest, license: LICENSE, ...says }));
    const { record: { libraryId, resourceId } } = await studio("resource", "publish", at(folder), "--source", source.sourceId);
    keys[name] = `${libraryId}/${resourceId}`;
    return { libraryId, resourceId };
  }
  const KNOWLEDGE = { more: ["--kind", "knowledge"] };
  const PICTURE = (colour) => `<svg xmlns="http://www.w3.org/2000/svg"><circle r="9" fill="${colour}"/></svg>\n`;
  const SKILL = (text) => ({ "SKILL.md": `---\nname: scenes\ndescription: How to build a scene\n---\n# Scenes\n\n${text}\n` });

  await step("Published: knowledge, a skill that needs it in two versions, pictures, a bundle of both, a workflow, and notes that are private to harbour", async () => {
    shared = (await studio("source", "approve", "new", "--allow", "publish,lifecycle", "--shared")).source;
    own = (await studio("source", "approve", "new", "--allow", "publish", ...as("harbour"))).source;
    const rules = await publish("rules", { "index.md": "# Rules\n\n先问再改。\n" }, KNOWLEDGE);
    const dependencies = [{ target: rules, range: "^1.0.0", type: "required" }];
    await publish("scenes", SKILL("One node for each thing."), { dependencies });
    await publish("scenes", SKILL("One node for each thing, and a name for each."), { dependencies, version: "1.1.0" });
    await publish("pictures", { "lamp.svg": PICTURE("gold"), "post.svg": PICTURE("grey") }, { more: ["--kind", "asset", "--entry", "lamp.svg"] });
    await publish("plot", { "index.md": "# Plot\n\nThe keeper did it.\n" }, { ...KNOWLEDGE, source: own });
    const task = (name) => `schemaVersion: 1\ntitle: Build the ${name}\nobjective: Build the ${name} of the island.\nallowedChanges: [scenes/]\ncriteria:\n  - { criterionId: there, kind: file, description: It is there, path: scenes/${name}.tscn }\n  - { criterionId: looks, kind: manual, description: It looks right }\nlimits: { attempts: 2, minutes: 10, tokens: 100000 }\n`;
    const steps = (name, after) => `  - { stepId: ${name}, kind: agentTask, task: ${name}${after ? `, dependsOn: [${after}]` : ""} }\n  - { stepId: ${name}-check, kind: verification, task: ${name}, dependsOn: [${name}] }\n  - { stepId: ${name}-look, kind: humanReview, task: ${name}, dependsOn: [${name}-check] }\n`;
    await publish("building", { "workflow.yaml": `schemaVersion: 1\nsteps:\n${steps("wall")}${steps("flag", "wall-look")}`, "tasks/wall.yaml": task("wall"), "tasks/flag.yaml": task("flag") });
    const { record } = await agreed("resource", "bundle", keys.scenes, keys.pictures, ...as("island"), "--name", "Lamps", "--description", "What a lamp needs");
    keys.bundle = `${record.libraryId}/${record.resourceId}`;
  });

  /** What the lock says now, by the names of the resources. */
  async function lockOf(name) {
    const { result: { lock } } = await studio("resolve", projects[name], "--preview", "--mode", "frozen");
    const names = Object.fromEntries(Object.entries(keys).map(([slug, key]) => [key, slug]));
    return Object.fromEntries(lock.instances.map(({ libraryId, resourceId, version }) => [names[`${libraryId}/${resourceId}`], version]));
  }
  const contents = () => Object.keys(bytesOf(at("studio/.studio/store/blobs"))).length;
  await step("Each project gets what it asked for, with all that this needs: harbour an older version of the skill, island the newer one, as a bundle", async () => {
    const before = contents();
    await studio("project", "bind", projects.harbour, keys.scenes, "--range", "~1.0.0", "--apply");
    await studio("project", "bind", projects.harbour, keys.pictures, "--mount", "assets/lamp", "--apply");
    await Promise.all([studio("project", "bind", projects.harbour, keys.plot, "--apply"), studio("project", "bind", projects.island, keys.bundle, "--apply")]);
    for (const name of ["harbour", "island"]) {
      const files = bytesOf(at(name));
      const { plan } = await studio("resolve", projects[name], "--preview");
      assert.ok(plan.operations.length > 0);
      assert.deepEqual(bytesOf(at(name)), files, "a preview writes nothing");
      await install(projects[name]);
      commit(name, "Resources");
    }
    const [harbour, island] = await Promise.all(["harbour", "island"].map(lockOf));
    assert.deepEqual(harbour, { scenes: "1.0.0", rules: "1.0.0", pictures: "1.0.0", plot: "1.0.0" });
    assert.deepEqual(island, { scenes: "1.1.0", rules: "1.0.0", pictures: "1.0.0", bundle: "1.0.0" });
    assert.equal(contents(), before);
    const [picture] = readdirSync(at("island/assets"), { recursive: true }).filter((name) => name.endsWith("lamp.svg"));
    assert.equal(read("harbour/assets/lamp/lamp.svg"), read("island/assets", picture));
    return "both have the same pictures, and the store holds them once";
  });

  await step("Island neither finds nor opens the notes of harbour", async () => {
    const [hidden, nothing] = await Promise.all(["1.0.0", "7.0.0"].map((version) => refused(3, "registry", "show", `${keys.plot}@${version}`, ...as("island"))));
    assert.deepEqual(hidden, nothing, "the answer is the same as for what never was");
    const found = async (name) => (await studio("registry", "search", "plot", ...as(name))).resources.length;
    assert.deepEqual(await Promise.all(["harbour", "island"].map(found)), [1, 0]);
  });

  await step("Harbour is updated, and island stays as it is, byte for byte", async () => {
    await publish("pictures", { "lamp.svg": PICTURE("orange") }, { version: "1.1.0" });
    await studio("project", "bind", projects.harbour, keys.scenes, "--range", "^1.0.0", "--apply");
    const island = bytesOf(at("island"));
    const plan = await install(projects.harbour, ["--mode", "update-all"]);
    assert.deepEqual(plan.operations.map(({ kind, path }) => `${kind} ${path}`), ["replace assets/lamp/lamp.svg"]);
    assert.deepEqual([await lockOf("harbour"), read("harbour/assets/lamp/lamp.svg")], [{ scenes: "1.1.0", rules: "1.0.0", pictures: "1.1.0", plot: "1.0.0" }, PICTURE("orange")]);
    assert.deepEqual(bytesOf(at("island")), island);
    commit("harbour", "Update");
  });

  await step("A picture that the person has changed meets a newer one: nothing is done until they choose, and theirs stays", async () => {
    put("harbour", { "assets/lamp/lamp.svg": PICTURE("mine") });
    await publish("pictures", { "lamp.svg": PICTURE("red") }, { version: "1.2.0" });
    const before = bytesOf(at("harbour"));
    const { plan } = await refused(1, "resolve", projects.harbour, "--preview", "--mode", "update-all");
    assert.deepEqual(plan.conflicts.map(({ path, rule }) => [path, rule]), [["assets/lamp/lamp.svg", "file.changed"]]);
    await refused(1, "apply", projects.harbour, "--mode", "update-all", "--digest", plan.digest);
    assert.deepEqual(bytesOf(at("harbour")), before);
    await install(projects.harbour, ["--mode", "update-all", "--beside", "assets/lamp/lamp.svg"]);
    assert.deepEqual([read("harbour/assets/lamp/lamp.svg"), read("harbour/assets/lamp/lamp.studio-new.svg")], [PICTURE("mine"), PICTURE("red")]);
    commit("harbour", "My own lamp");
    return "the new one lies beside it";
  });

  await step("A chat of Pi's own is read: each piece leads back to its words, and a plan of the next request is only a plan", async () => {
    await run(PI, ["--print", "--model", "stub/one", "What is missing here?"], { cwd: at("harbour") });
    const sessions = at("home/agent/sessions");
    const [file] = readdirSync(sessions, { recursive: true }).filter((name) => name.endsWith(".jsonl"));
    const [bytes, asked] = [bytesOf(sessions), requests.length];
    const { assignment: { sessionId } } = await studio("session", "assign", join(sessions, file), ...as("harbour"), "--apply");
    await studio("session", "record", sessionId, "--apply");
    const { session: { branches: [{ branchId }], events } } = await studio("session", "show", sessionId);
    const { graph } = await studio("session", "graph", sessionId, "--branch", branchId);
    assert.ok(graph.nodes.length > events.length / 2);
    const words = "码头还没有灯。";
    await studio("session", "note", "--entry", events.at(-1).hostEventId, "--quote", words, "--state", "confirmed", "--text", "First the pier", sessionId, "--apply");
    const { notes: [note] } = await studio("session", "notes", sessionId);
    assert.equal(note.source, "current");
    assert.ok(JSON.stringify((await studio("session", "text", sessionId, events.at(-1).hostEventId)).blocks).includes(words));
    const { plan } = await studio("session", "plan", sessionId, "--branch", branchId, "--budget", "20000");
    assert.ok(plan.included.length > 0);
    await refused(3, "session", "show", sessionId, ...as("island"));
    assert.deepEqual([bytesOf(sessions), requests.length], [bytes, asked], "the chat is untouched, and no model was asked");
    return "the chat has not a byte more, and no model was asked";
  });

  let task;
  let attempt;
  /** Pi works on the next attempt until its run ends. `answer`: what the person says to its commands. */
  async function work(answer) {
    ({ claim: { attempt } } = await studio("task", "claim", task, "--revision", "1", "--apply"));
    await studio("task", "run", attempt.attemptId, "--model", "stub/one", "--apply");
    if (answer) {
      const asked = await until("the question", async () => (await studio("task", "approvals")).approvals[0]);
      assert.equal(asked.operation.command.text, "echo looking");
      await studio("task", "answer", asked.operationId, "--digest", asked.digest, answer, "--apply");
    }
    const { run: { outcome } } = await until("the run", async () => { const found = await studio("task", "show-run", attempt.attemptId); return found.run.endedAt && found; });
    assert.equal(outcome, "finished");
    return (await studio("task", "collect", attempt.attemptId, "--apply")).collecting.result.digest;
  }
  const decide = async (digest, id = attempt.attemptId) => {
    await studio("task", "judge", id, "--digest", digest, "--criterion", "looks", "--passed", "--apply");
    await studio("task", "accept", id, "--revision", "1", "--digest", digest, "--apply");
    return id;
  };
  /** The command that Studio gives, by the person's own Git. */
  async function merge(name, id) {
    const { merge: { status, command } } = await studio("task", "merge-preview", id);
    assert.deepEqual([status, command[0]], ["clean", "git"]);
    git(name)(...command.slice(1));
    assert.equal((await studio("task", "merge-preview", id)).merge.status, "merged");
  }

  await step("Pi works on a task in a work tree of its own. The project's real test fails, so it cannot be accepted, and goes back with a word", async () => {
    put("tasks", { "lamp.yaml": `schemaVersion: 1\ntitle: The lamp\nobjective: Let the lamp shine.\ninputs: [scenes/lamp.tscn]\nallowedChanges: [scenes/]\ncriteria:\n  - { criterionId: tests, kind: command, description: The tests pass, run: [node, --test, tests/lamp.test.mjs], timeoutSeconds: 60 }\n  - { criterionId: looks, kind: manual, description: It looks right }\nlimits: { attempts: 3, minutes: 30, tokens: 100000 }\n` });
    task = (await studio("task", "create", "--from", at("tasks/lamp.yaml"), ...as("harbour"), "--apply")).change.taskId;
    await studio("task", "ready", task, "--revision", "1", "--apply");
    const digest = await work();
    assert.deepEqual([read("harbour/scenes/lamp.tscn"), readFileSync(join(attempt.path, "scenes/lamp.tscn"), "utf8")], [SCENE(0), SCENE(1)]);
    await refused(1, "task", "check", attempt.attemptId, "--digest", digest, "--apply");
    await studio("task", "judge", attempt.attemptId, "--digest", digest, "--criterion", "looks", "--passed", "--apply");
    await refused(1, "task", "accept", attempt.attemptId, "--revision", "1", "--digest", digest, "--apply");
    await studio("task", "send-back", attempt.attemptId, "--revision", "1", "--digest", digest, "--note", NOTE, "--go-on", "--apply");
  });

  await step("The second attempt knows the word, asks before a command that was not agreed to, and passes. The person accepts it, and merges it with their own Git", async () => {
    const digest = await work("--yes");
    assert.equal(attempt.number, 2);
    await studio("task", "check", attempt.attemptId, "--digest", digest, "--apply");
    const id = await decide(digest);
    assert.deepEqual([(await studio("task", "show", task)).task.state, read("harbour/scenes/lamp.tscn")], ["accepted", SCENE(0)], "accepting merges nothing");
    await merge("harbour", id);
    assert.equal(read("harbour/scenes/lamp.tscn"), SCENE(9));
  });

  await step("What was learnt goes into the library: a key in it stops that, and without the key the other project finds it", async () => {
    const lesson = (more) => ({ "notes/light.md": `# How far a lamp shines\n\n到码头要 9。\n${more}` });
    put("harbour", lesson(`key: ${["gh", "p_"].join("")}a1B2c3D4e5F6g7H8i9J0k1\n`));
    const keep = ["resource", "keep", "notes/light.md", ...as("harbour"), "--kind", "knowledge", "--name", "Light", "--description", "How far a lamp shines", "--license", "MIT"];
    const { problems } = await refused(1, ...keep);
    assert.deepEqual(problems.map(({ rule }) => rule), ["secret.token"]);
    put("harbour", lesson(""));
    commit("harbour", "A lesson");
    await agreed(...keep);
    assert.deepEqual((await studio("registry", "search", "shines", ...as("island"))).resources.map(({ name }) => name), ["Light"]);
  });

  await step("The workflow gives island two tasks. Pi works on one after the other, and each waits for the person to accept and merge it", async () => {
    const { drafting: { tasks } } = await studio("workflow", "use", `${keys.building}@1.0.0`, ...as("island"), "--apply");
    for (const { taskId } of tasks) await studio("task", "ready", taskId, "--revision", "1", "--apply");
    const start = ["workflow", "start", "--model", "stub/one", ...as("island")];
    const { start: { digest } } = await studio(...start);
    const { start: { workflow: { workflowId } } } = await studio(...start, "--digest", digest, "--apply");
    for (const [index, { taskId }] of tasks.entries()) {
      if (index > 0) await studio("workflow", "continue", workflowId, "--apply");
      const { attemptId } = await until("a task of the workflow", async () => (await studio("workflow", "show", workflowId)).workflow.steps.find((one) => one.kind === "humanReview" && one.taskId === taskId && one.state === "waiting"));
      await merge("island", await decide((await studio("task", "review", attemptId)).review.result.digest, attemptId));
    }
    assert.equal((await studio("workflow", "show", workflowId)).workflow.state, "done");
    assert.ok(["wall", "flag"].every((name) => existsSync(at("island/scenes", `${name}.tscn`))));
  });

  await step("Harbour goes to an empty Studio elsewhere, by Git and an export, and is put together there from its lock without a solver", async () => {
    await studio("project", "export", projects.harbour, "--to", at("export"));
    mkdirSync(at("elsewhere"));
    await run(STUDIO, ["init", "--name", "Elsewhere", "--path", at("elsewhere/studio")]);
    const other = studioIn("elsewhere/studio");
    const elsewhere = (...args) => other(args);
    await elsewhere("project", "import", at("export"));
    git(".")("clone", "--quiet", at("harbour"), at("elsewhere/harbour"));
    await elsewhere("project", "register", "--root", at("elsewhere/harbour"), "--adopt", "--apply");
    const solver = env.STUDIO_SOLVER_PATH;
    env.STUDIO_SOLVER_PATH = at("no-solver");
    // What is the person's own is not in the export, and nobody else may say that it stays.
    const frozen = ["resolve", projects.harbour, "--preview", "--mode", "frozen"];
    assert.deepEqual((await other(frozen, 1)).plan.conflicts.map(({ path }) => path), ["assets/lamp/lamp.svg"]);
    await install(projects.harbour, ["--mode", "frozen", "--keep", "assets/lamp/lamp.svg"], elsewhere);
    env.STUDIO_SOLVER_PATH = solver;
    // project.yaml names the other Studio, and nothing else is different.
    assert.equal(git("elsewhere/harbour")("status", "--porcelain"), " M project.yaml\n");
    assert.deepEqual(bytesOf(at("elsewhere/harbour/.studio/resources")), bytesOf(at("harbour/.studio/resources")));
    const { diagnosis: { findings } } = await elsewhere("doctor", "--verify");
    assert.deepEqual(findings.filter(({ severity }) => severity !== "note"), []);
  });

  await step("The whole Studio is backed up, lost, and put back in a new folder: it says all that it said before", async () => {
    const questions = [["project", "list"], ["source", "list"], ["registry", "search", "--all"], ...["scenes@1.0.0", "scenes@1.1.0", "plot@1.0.0"].map((name) => ["registry", "show", name.replace(/^\w+/, (slug) => keys[slug])]), ["session", "list"], ["task", "list"], ["task", "show", task], ["workflow", "list"]];
    const answers = (by) => Promise.all(questions.map((question) => by(question)));
    const before = await answers(ask);
    mkdirSync(at("stick"));
    await studio("backup", "--to", at("stick"));
    renameSync(at("studio"), at("lost"));
    await run(STUDIO, ["restore", at("stick"), "--to", at("back"), "--apply"]);
    assert.deepEqual(await answers(studioIn("back")), before);
  });

  await step("Doctor has read every file of it, and says that it is sound", async () => {
    const { diagnosis: { findings } } = await studioIn("back")(["doctor", "--verify"]);
    assert.deepEqual(findings.filter(({ severity }) => severity !== "note"), []);
    assert.equal(existsSync(env.STUDIO_TEST_OUTSIDE), false, "nothing but this machine was contacted");
  });
}

/** Whatever still works on something here. Its processes go on alone, so nobody else would end them. */
async function endAll() {
  isStopped = false;
  for (const name of ["studio", "back"].filter((one) => env && existsSync(at(one, "studio.yaml")))) {
    const quietly = (...args) => run(STUDIO, [...args, "--studio", at(name), "--json"]).then(JSON.parse).catch(() => null);
    for (const { workflowId } of (await quietly("workflow", "list"))?.workflows ?? []) await quietly("workflow", "cancel", workflowId, "--apply");
    for (const { attemptId, processes } of (await quietly("task", "attempts"))?.attempts ?? []) if (processes.length > 0) await quietly("task", "stop", attemptId, "--apply");
  }
}

const begun = Date.now();
try {
  await walk();
  console.log(`All ${titles.length} steps are so, in ${Math.round((Date.now() - begun) / 1000)} seconds. Not shown, because only a person can: a real model, and whether it is any good. No Godot was run; the projects only have its files.`);
} catch (error) {
  console.error(`NOT SO: ${titles.at(-1) ?? "the beginning"}\n${error.stack}`);
  process.exitCode = 1;
  await endAll();
} finally {
  for (const work of atEnd) await work();
  // What is there for agents to read cannot be written, so it cannot be removed either.
  spawnSync("chmod", ["-R", "u+w", place]);
  rmSync(place, { recursive: true, force: true, maxRetries: 5 });
}
