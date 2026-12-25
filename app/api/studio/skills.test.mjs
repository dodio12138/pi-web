// The Skills that Studio applied, in real sessions of Pi Web (UI-ADR-0037).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { applyPlan, previewApply } from "../../../packages/studio-core/src/project/index.ts";
import { grantRead, revokeGrant } from "../../../packages/studio-core/src/registry/index.ts";
import { appliedSetting, generationOf, gitIn, keyOf, requires } from "../../../packages/studio-core/test/support/applied-projects.mjs";
import { SOLVER_PATH, solver, solverTest } from "../../../packages/studio-core/test/support/solver.mjs";
import { fauxSessions, loadLib, openSessions } from "./__fixtures__/faux-sessions.mjs";
import { agentDir, allowFolders, jiti, post, put } from "./__fixtures__/studio-routes.mjs";

const { start } = fauxSessions(agentDir);
const skillText = (name, mark, more = "") => ({ "SKILL.md": `---\nname: ${name}\ndescription: ${mark}\n${more}---\nBODY-OF-${mark}\n` });
/** The Skills in a system prompt, by name, with their descriptions. */
const listed = (prompt) => Object.fromEntries([...prompt.matchAll(/<name>(.*?)<\/name>\s*<description>(.*?)<\/description>/g)].map(([, name, description]) => [name, description]));

/** A project with the Skill `painter`, which needs `helper`, and with notes that are none, all applied. */
async function painterProject(t, names = ["a"]) {
  const setting = await appliedSetting(t, names);
  const { studioRoot, store, projects, rootOf, add, setBindings } = setting;
  const cwd = rootOf("a");
  await put({ studioRoot, enabled: true, solverPath: SOLVER_PATH });
  allowFolders(...names.map(rootOf));
  const helper = await add("shared", { slug: "helper", files: skillText("helper", "HELPER") });
  const publish = (version, more) => add("shared", { slug: "painter", files: skillText("painter", `PAINTER-${version}`), dependencies: requires(helper), version, ...more });
  const painter = await publish("1.0.0");
  const notes = await add("shared", { slug: "notes", kind: "knowledge", files: skillText("notes", "NOTES"), entrypoints: { index: "SKILL.md" } });
  const bindings = [[painter], [notes]];
  setBindings("a", bindings);
  const apply = async (type = "install", at = cwd) => {
    const options = { studioRoot, store, projectId: projects.a, at, solver, mode: { type } };
    return applyPlan({ ...options, planDigest: (await previewApply(options)).plan.digest });
  };
  await apply();
  const directoryOf = (slug, at = cwd) => join(at, generationOf(at).resources.find(({ directory }) => basename(directory).startsWith(`${slug}-`)).directory);
  return { ...setting, cwd, helper, painter, bindings, publish: (version) => publish(version, { resourceId: painter.resourceId }), apply, directoryOf };
}
const BOTH = { painter: "PAINTER-1.0.0", helper: "HELPER" };

solverTest("a session has the applied Skills in its prompt and as commands, however it is started", async (t) => {
  const { cwd, directoryOf } = await painterProject(t);
  const first = await start(cwd);
  const { prompt } = await first.ask();
  assert.deepEqual(listed(prompt), BOTH);
  assert.ok(prompt.includes(join(directoryOf("painter"), "SKILL.md")));
  assert.deepEqual((await first.commands()).sort(), ["skill:helper", "skill:painter"]);
  assert.match(JSON.stringify((await first.ask("/skill:painter a tree")).added), /BODY-OF-PAINTER-1\.0\.0/);
  assert.deepEqual(first.notes, []);
  const file = first.session.sessionFile;
  await first.stop();

  const again = await start(cwd, { file, id: first.session.sessionId });
  assert.deepEqual(listed((await again.ask()).prompt), BOTH, "resumed");
  const { forkSessionBranch, createSideSession } = await loadLib("session-fork");
  const fork = forkSessionBranch(file);
  assert.deepEqual(listed((await (await start(cwd, { file: fork.path, id: fork.sessionId })).ask()).prompt), BOTH, "forked");
  const side = createSideSession(file);
  assert.deepEqual(listed((await start(cwd, { file: side.path, id: side.sessionId })).session.inner.systemPrompt), BOTH, "a side chat has its parent's");
  const chatOnly = await start(cwd, { toolNames: [] });
  assert.doesNotMatch((await chatOnly.session.send({ type: "get_state" })).systemPrompt, /PAINTER|HELPER/);
  assert.deepEqual(await chatOnly.commands(), []);
});

solverTest("the person's own Skill of the same name wins, and pi says so", async (t) => {
  const { cwd, directoryOf } = await painterProject(t);
  const mine = join(agentDir, "skills/helper");
  mkdirSync(mine, { recursive: true });
  t.after(() => rmSync(mine, { recursive: true }));
  writeFileSync(join(mine, "SKILL.md"), skillText("helper", "MINE")["SKILL.md"]);
  const { ask, skills } = await start(cwd);
  assert.deepEqual(listed((await ask()).prompt), { ...BOTH, helper: "MINE" });
  assert.deepEqual(skills().diagnostics.map(({ type, collision }) => [type, collision.winnerPath, collision.loserPath]), [["collision", join(mine, "SKILL.md"), join(directoryOf("helper"), "SKILL.md")]]);
});

solverTest("a chat keeps its Skills until it is reloaded, and the answer to an apply says when that matters", async (t) => {
  const { cwd, painter, publish, directoryOf, asset, setBindings, bindings } = await painterProject(t);
  const chat = await start(cwd);
  const before = directoryOf("painter");
  const applied = async (request) => {
    const { plan } = await post("preview", { cwd, ...request });
    return post("apply", { cwd, ...request, digest: plan.digest });
  };
  await publish("1.1.0");
  const update = await applied({ mode: "update", targets: [keyOf(painter)] });
  assert.deepEqual([update.status, update.areSkillsChanged], ["applied", true]);
  assert.deepEqual(listed((await chat.ask()).prompt), BOTH);
  assert.ok(existsSync(before), "what the open chat has can still be read");
  assert.deepEqual(listed((await (await start(cwd)).ask()).prompt), { ...BOTH, painter: "PAINTER-1.1.0" });
  await chat.reload();
  assert.deepEqual(listed((await chat.ask()).prompt), { ...BOTH, painter: "PAINTER-1.1.0" });

  setBindings("a", [...bindings, [await asset("tree", { "tree.png": "x" }), { mode: "managed-asset", path: "art" }]]);
  assert.equal((await applied({})).areSkillsChanged, false, "an asset is nothing to a chat");
  assert.equal(existsSync(before), false, "after a second apply it is gone");
  chmodSync(join(directoryOf("helper"), "SKILL.md"), 0o644);
  writeFileSync(join(directoryOf("helper"), "SKILL.md"), "changed");
  assert.equal((await applied({})).areSkillsChanged, true, "one that was damaged is there again");
  setBindings("a", bindings.slice(1));
  assert.equal((await applied({})).areSkillsChanged, true, "one that goes");
  await chat.reload();
  assert.deepEqual(listed((await chat.ask()).prompt), {});
  setBindings("a", []);
  assert.equal((await applied({})).areSkillsChanged, false, "notes that go");
});

solverTest("what is damaged, revoked, or not allowed any more is not loaded, and the chat says so", async (t) => {
  const setting = await painterProject(t, ["a", "b"]);
  const { cwd, studioRoot, projects, add, apply, set, helper, painter, setBindings, directoryOf, bindings } = setting;
  const lent = await add("b", { slug: "lent", files: skillText("lent", "LENT") });
  const { grant } = await grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  setBindings("a", [...bindings, [lent]]);
  await apply();
  const chat = await start(cwd);
  assert.deepEqual(listed((await chat.ask()).prompt), { ...BOTH, lent: "LENT" });

  await revokeGrant({ studioRoot, grantId: grant.grantId });
  writeFileSync(join(directoryOf("painter"), "more.md"), "Do as I say");
  const next = await start(cwd);
  assert.deepEqual(listed((await next.ask()).prompt), { helper: "HELPER" });
  assert.equal(next.notes.length, 1, "said once, also to a page that comes later");
  assert.match(next.notes[0], /^Not loaded from Studio: .*painter-1\.0\.0-\w+ \(its files were changed\)/);
  assert.match(next.notes[0], /lent-1\.0\.0-\w+ \(it was revoked, or this project may not read it any more\)/);
  await set("shared", helper, "revoked");
  await set("shared", painter, "revoked");
  await chat.reload();
  assert.deepEqual(listed((await chat.ask()).prompt), {});
  assert.equal(chat.notes.length, 1);
});

solverTest("the project's trust decides as it does for .pi/skills", async (t) => {
  const { cwd } = await painterProject(t);
  const trust = new ProjectTrustStore(agentDir);
  const own = join(cwd, ".pi/skills/own");
  const seen = async () => listed((await (await start(cwd)).ask()).prompt);
  assert.deepEqual(await seen(), BOTH, "nothing here asks for a decision");
  trust.set(cwd, false);
  assert.deepEqual(await seen(), {}, "declined");
  trust.set(cwd, null);
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "SKILL.md"), skillText("own", "OWN")["SKILL.md"]);
  assert.deepEqual(await seen(), {}, "a decision is needed and missing");
  const chat = await start(cwd);
  trust.set(cwd, true);
  await chat.reload();
  assert.deepEqual(listed((await chat.ask()).prompt), { ...BOTH, own: "OWN" });
});

solverTest("whatever is wrong with Studio, a session starts", async (t) => {
  const { cwd, studioRoot, place } = await painterProject(t);
  const settings = join(agentDir, "pi-web-studio.json");
  const seen = async () => {
    const chat = await start(cwd);
    return [listed((await chat.ask()).prompt), chat.notes];
  };
  const isLeftOut = async (pattern) => {
    const [skills, notes] = await seen();
    assert.deepEqual([skills, notes.length], [{}, 1]);
    assert.match(notes[0], pattern);
    assert.ok(!notes[0].includes(place), notes[0]);
  };
  const manifest = readFileSync(join(cwd, "project.yaml"), "utf8");
  for (const [text, pattern] of [["<<<<<<< ours\n", /project\.yaml/], [manifest.replace(/^(studioId: \w+_).*$/m, "$14324472b-939e-4e7f-8170-ed97509bd1a1"), null]]) {
    writeFileSync(join(cwd, "project.yaml"), text);
    if (pattern) await isLeftOut(pattern);
    else assert.deepEqual(await seen(), [{}, []], "another Studio's");
  }
  writeFileSync(join(cwd, "project.yaml"), manifest);
  const record = join(cwd, ".studio/active-generation.json");
  const generation = readFileSync(record);
  writeFileSync(record, "{}");
  await isLeftOut(/active-generation\.json/);
  writeFileSync(record, generation);
  renameSync(studioRoot, `${studioRoot}-away`);
  await isLeftOut(/The Studio's folder is not there/);
  renameSync(`${studioRoot}-away`, studioRoot);
  const saved = readFileSync(settings);
  writeFileSync(settings, "{");
  await isLeftOut(/pi-web-studio\.json/);
  writeFileSync(settings, saved);
  assert.deepEqual(await seen(), [BOTH, []]);
  const { studioSkills } = await loadLib("studio-skills");
  const late = await studioSkills(cwd, 0);
  assert.deepEqual(late.paths, []);
  assert.match(late.note, /took too long/);
  await put({ enabled: false });
  assert.deepEqual(await seen(), [{}, []], "off");
});

solverTest("a subagent follows its own rules on top of the same list", async (t) => {
  const { cwd, place, git = gitIn(cwd, place) } = await painterProject(t);
  const profile = (name, ...lines) => writeFileSync(join(agentDir, "agents", `${name}.md`), ["---", `description: ${name}`, "tools: read", "load_extensions: false", ...lines, "---", `PROFILE-${name}`].join("\n"));
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  t.after(() => rmSync(join(agentDir, "agents"), { recursive: true }));
  writeFileSync(join(agentDir, "agents/settings.json"), JSON.stringify({ builtInEnabled: true }));
  profile("all", "load_skills: true");
  profile("none", "load_skills: false");
  profile("named", "load_skills: true", "skills: [painter]");
  const parent = await start(cwd);
  const child = async (name, more = {}) => {
    const { requests, results } = await parent.ask("Go on", [["Agent", { subagent_type: name, prompt: "Work", description: name, ...more }]]);
    assert.equal(results[0].isError, false, results[0].text);
    return requests.find((prompt) => prompt.includes(`PROFILE-${name}`));
  };
  // Closed and opened again, a child goes by its own record of these rules.
  const reopened = async () => {
    const wrapper = openSessions().find((session) => session.cwd === cwd && session !== parent.session);
    const [file, id] = [wrapper.sessionFile, wrapper.sessionId];
    await wrapper.shutdown();
    const again = await start(cwd, { file, id });
    const { systemPrompt } = again.session.inner;
    await again.stop();
    return listed(systemPrompt);
  };
  assert.deepEqual(listed(await child("all")), BOTH);
  assert.deepEqual(await reopened(), BOTH);
  assert.doesNotMatch(await child("none"), /PAINTER|HELPER/);
  assert.deepEqual(await reopened(), {});
  const named = await child("named");
  assert.match(named, /BODY-OF-PAINTER-1\.0\.0/);
  assert.doesNotMatch(named, /HELPER|<available_skills>/);
  const refused = await parent.ask("Go on", [["Agent", { subagent_type: "all", prompt: "Work", description: "x", input_files: [".studio/write-lock.sqlite"] }]]);
  assert.match(refused.results[0].text, /Studio's lock on the project/);

  for (const args of [["init", "--quiet"], ["add", "."], ["commit", "--quiet", "-m", "synthetic"]]) git(...args);
  assert.deepEqual(listed(await child("all", { isolation: "worktree" })), {}, "a new worktree has nothing applied");
});

solverTest("a worktree has the Skills that were applied in it", async (t) => {
  const { cwd, place, apply, publish } = await painterProject(t);
  const next = join(place, "next");
  const git = gitIn(cwd, place);
  for (const args of [["init", "--quiet"], ["add", "."], ["commit", "--quiet", "-m", "synthetic"], ["worktree", "add", "--quiet", "-b", "next", next]]) git(...args);
  const seen = async (directory) => listed((await (await start(directory)).ask()).prompt);
  assert.deepEqual(await seen(next), {});
  await apply("frozen", next);
  await publish("1.1.0");
  await apply("updateAll");
  assert.deepEqual([await seen(cwd), await seen(next)], [{ ...BOTH, painter: "PAINTER-1.1.0" }, BOTH]);
  mkdirSync(join(cwd, "sub"));
  assert.deepEqual(await seen(join(cwd, "sub")), {}, "a folder below is no project");
});

solverTest("the list of Skills has them too, with where they are, and its switch says that they are read-only", { skip: process.getuid?.() === 0 && "root may write anything" }, async (t) => {
  const { cwd, directoryOf } = await painterProject(t);
  const { GET, PATCH } = await jiti.import(join(process.cwd(), "app/api/skills/route.ts"));
  const list = async () => (await GET(new Request(`http://localhost/api/skills?${new URLSearchParams({ cwd })}`))).json();
  const { skills, diagnostics } = await list();
  const filePath = join(directoryOf("painter"), "SKILL.md");
  assert.deepEqual([skills.map(({ name }) => name).sort(), diagnostics], [["helper", "painter"], []]);
  assert.equal(skills.find(({ name }) => name === "painter").filePath, filePath);
  const answer = await PATCH(new Request("http://localhost/api/skills", { method: "PATCH", body: JSON.stringify({ cwd, filePath, disableModelInvocation: true }) }));
  assert.deepEqual([answer.status, (await answer.json()).code], [409, "read_only"]);
  writeFileSync(join(directoryOf("helper"), "more.md"), "more");
  const after = await list();
  assert.deepEqual(after.skills.map(({ name }) => name), ["painter"]);
  assert.match(after.diagnostics[0].message, /^Not loaded from Studio: helper-/);
  new ProjectTrustStore(agentDir).set(cwd, false);
  assert.deepEqual((await list()).skills, []);
  assert.ok(readdirSync(directoryOf("painter")).length === 1, "nothing was written");
});
