// ST-607, T01, U02, P03: tasks as a workflow of the library: what is in it and what is not, publishing just that, reading one that somebody else has made, and drafts of it.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createId, createTreeManifest, parseYamlDocument, treeDigest } from "../src/index.ts";
import { cancelTask, draftTaskSet, listTasks, lookAtTaskSet, openTaskSet, publishTaskSet, readTaskFile, readWorkflowFile } from "../src/execution/index.ts";
import { approveSource, changeLifecycle, openDiskStore, openRelease, publishDraft, readSources, withdrawSource } from "../src/registry/index.ts";
import { madeEntries, validateDraft } from "../src/registry/draft.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { rawDatabase } from "./support/contexts.mjs";
import { criterion, requires, task, taskSetting } from "./support/tasks.mjs";

const HOME = ["/Us", "ers/somebody"].join("");
const TOKEN = ["gh", "p_a1B2c3D4e5F6g7H8i9J0k1L2"].join("");
const OWN = { paths: [HOME], user: "somebody" };
const WORDS = { name: "Harbour", description: "A wall and its lamps.", version: "1.0.0" };

async function setting(t) {
  const s = await taskSetting(t, ["a", "b"]);
  const { studioRoot, projects, place } = s;
  const store = openDiskStore(studioRoot);
  const at = { studioRoot, store, projectId: projects.a };
  const look = (tasks, more) => lookAtTaskSet({ ...at, tasks, own: OWN, ...more });
  const publish = async (tasks, { words = WORDS, resource = null, resourceId = resource?.resourceId ?? createId("resource"), seen, ...more } = {}) => {
    const { tree, basis } = seen ?? await look(tasks, { resource });
    return publishTaskSet({ ...at, tasks, own: OWN, resource, resourceId, words, tree, basis, ...more });
  };
  const open = (release, project = "b") => openTaskSet({ ...at, projectId: projects[project], release });
  const draft = (release, more) => draftTaskSet({ ...at, projectId: projects.b, release, by: "human", apply: true, ...more });
  const textOf = async ({ record }, path) => {
    const { read } = await openRelease({ studioRoot, store, projectId: projects.b, release: { libraryId: record.libraryId, resourceId: record.resourceId, version: record.version } });
    const chunks = [];
    for await (const chunk of read(path)) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  };
  let count = 0;
  /** Two that were made within a millisecond have no order of their own. Here each is a second after the one before. */
  const create = async (more, project) => {
    const id = await s.create(more, project);
    const db = new DatabaseSync(s.database);
    db.prepare("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(new Date(Date.UTC(2026, 0, 1, 0, 0, count += 1)).toISOString(), id);
    db.close();
    return id;
  };
  /** A workflow that was made by hand, with the command line's own way to publish. */
  const byHand = async (files, more, by) => {
    const [{ libraryId, sourceId } = await approveSource({ studioRoot, sourceId: createId("source"), libraryId: createId("library"), allow: ["publish", "lifecycle"] }).then(async () => (await readSources(studioRoot))[0])] = await readSources(studioRoot);
    const directory = join(place, `hand-${count += 1}`);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), typeof text === "string" ? text : JSON.stringify(text));
    }
    const identity = { libraryId, resourceId: createId("resource"), slug: "hand" };
    writeFileSync(join(directory, "resource.yaml"), JSON.stringify({ schemaVersion: 1, identity, kind: "workflow", version: "1.0.0", metadata: { name: "By hand", description: "", tags: [] }, entrypoints: { workflow: "workflow.yaml" }, dependencies: [], permissionsRequested: [], license: { status: "unknown" }, ...more }));
    const { record } = await publishDraft({ studioRoot, store, sourceId: by ?? sourceId, draft: directory });
    rmSync(directory, { recursive: true });
    return record;
  };
  return { ...s, create, store, look, publish, open, draft, textOf, byHand };
}

test("ST-607, T01: tasks with their order become a workflow, and that becomes drafts in another project, of which nothing begins", async (t) => {
  const s = await setting(t);
  const { create, look, publish, open, draft, textOf, projects, studioRoot, place, list, read } = s;
  const wall = await create({ title: "wall", inputs: ["notes/wall.md"], priority: "low" });
  const lamps = await create({ title: "lamps", objective: "Hang them.\n\n三盏灯。", dependencies: requires(wall), limits: undefined, criteria: [{ criterionId: "see", kind: "manual", description: "straight" }] });
  const flag = await create({ title: "flag", dependencies: [{ taskId: wall, type: "consumes", artifactKind: "patch" }, ...requires(lamps)] });

  const seen = await look([flag, lamps, wall]);
  assert.deepEqual(seen.tasks.map(({ name, title, after, taskId }) => [name, title, after, taskId]), [["task-1", "wall", [], wall], ["task-2", "lamps", ["task-1"], lamps], ["task-3", "flag", ["task-1", "task-2"], flag]]);
  assert.deepEqual([seen.outside, seen.problems, seen.remarks, seen.last, seen.known, seen.next, seen.isSame], [[], [], [], null, [], null, false]);
  assert.deepEqual((await look([wall, flag, lamps])).basis, seen.basis, "in whatever order they were chosen");
  const resourceId = createId("resource");
  const done = await publish([wall, lamps, flag], { resourceId, seen });
  assert.equal(done.status, "published");

  // The files are those that the command line reads, and tell nothing of the project.
  const files = ["workflow.yaml", "tasks/task-1.yaml", "tasks/task-2.yaml", "tasks/task-3.yaml"];
  for (const file of files) {
    const text = await textOf(done, file);
    for (const word of [wall, lamps, flag, projects.a, place]) assert.ok(!text.includes(word), file);
    writeFileSync(join(place, "one.yaml"), text);
    await (file === "workflow.yaml" ? readWorkflowFile : readTaskFile)(join(place, "one.yaml"));
  }
  assert.deepEqual(parseYamlDocument("Workflow", await textOf(done, "workflow.yaml")).steps.map(({ stepId, dependsOn = [] }) => [stepId, ...dependsOn]), [
    ["task-1-work"], ["task-1-checks", "task-1-work"], ["task-1-review", "task-1-checks"], ["task-2-work", "task-1-review"], ["task-2-review", "task-2-work"], ["task-3-work", "task-1-review", "task-2-review"], ["task-3-checks", "task-3-work"], ["task-3-review", "task-3-checks"],
  ]);
  const { manifest } = await openRelease({ studioRoot, store: s.store, projectId: null, release: { libraryId: done.record.libraryId, resourceId, version: "1.0.0" } });
  assert.ok(!JSON.stringify(manifest).includes(projects.a));

  // Another project sees it whole, and gets drafts of its own.
  const set = await open(done.record);
  assert.deepEqual([set.name, set.made, set.tasks.map(({ name, after, content }) => [name, after, content.title, content.dependencies])], ["Harbour", [], [["task-1", [], "wall", []], ["task-2", ["task-1"], "lamps", []], ["task-3", ["task-1", "task-2"], "flag", []]]]);
  assert.equal((await draft(done.record, { apply: false })).isWritten, false);
  assert.deepEqual(await list("b"), []);
  const made = await draft(done.record);
  const drafts = await list("b");
  assert.deepEqual(drafts.map(({ taskId, title, state, revision }) => [taskId, title, state, revision]), made.tasks.map(({ taskId, title }) => [taskId, title, "draft", 1]));
  assert.deepEqual(made.tasks.map(({ title }) => title), ["wall", "lamps", "flag"]);
  const [one, two, three] = await Promise.all(made.tasks.map(({ taskId }) => read(taskId)));
  assert.deepEqual(three.content.dependencies.map(({ taskId, type }) => [taskId, type]).sort(), [[one.taskId, "requires"], [two.taskId, "requires"]].sort());
  for (const [now, before] of [[one, wall], [two, lamps], [three, flag]]) assert.deepEqual({ ...now.content, dependencies: [] }, { ...(await read(before)).content, dependencies: [] });
  const { setId, ...from } = one.origin;
  assert.deepEqual([from, two.origin.setId, three.origin.setId], [{ libraryId: done.record.libraryId, resourceId, version: "1.0.0", name: "Harbour" }, setId, setId]);

  // Twice gives two, and both are known until they are given up.
  await draft(done.record);
  assert.deepEqual((await open(done.record)).made.map(({ version, tasks }) => [version, tasks]), [["1.0.0", 3], ["1.0.0", 3]]);
  for (const { taskId } of made.tasks) await cancelTask({ studioRoot, projectId: projects.b, taskId, revision: 1, by: "human", apply: true });
  assert.deepEqual((await open(done.record)).made.length, 1);
  assert.deepEqual((await open(done.record, "a")).made, []);
  assert.equal((await listTasks({ studioRoot, projectId: projects.a })).length, 3);
});

test("ST-607, T01: drafts keep the order of the tasks also where none waits for another, and all of them are made or none", async (t) => {
  const s = await setting(t);
  const titles = Array.from({ length: 12 }, (_, index) => `t${String(index).padStart(2, "0")}`);
  const ids = [];
  for (const title of titles) ids.push(await s.create({ title }));
  const { record } = await s.publish(ids);
  const { prepare } = DatabaseSync.prototype;
  let left = 7;
  DatabaseSync.prototype.prepare = function (statement) {
    if (statement.startsWith("INSERT INTO tasks ") && (left -= 1) === 0) throw new Error("the disk is full");
    return prepare.call(this, statement);
  };
  t.after(() => { DatabaseSync.prototype.prepare = prepare; });
  await assert.rejects(s.draft(record));
  DatabaseSync.prototype.prepare = prepare;
  assert.ok(left <= 0, "it did come in between");
  assert.deepEqual(await s.list("b"), []);
  await s.draft(record);
  assert.deepEqual((await s.list("b")).map(({ title }) => title), titles);
});

test("ST-607, R01: a new version is one of what these were made from, the same is not published twice, and the same request finds what it did", async (t) => {
  const s = await setting(t);
  const { create, revise, look, publish, draft, open, read, projects, store, studioRoot } = s;
  const [one, two] = [await create({ title: "one" }), await create({ title: "two" })];
  const resourceId = createId("resource");
  const seen = await look([one, two]);
  const first = await publish([one, two], { resourceId, seen });
  const key = { libraryId: first.record.libraryId, resourceId };
  await revise(one, 1, { title: "one, changed" });
  assert.deepEqual([(await publish([one, two], { resourceId, seen })).status, (await publish([one, two], { resourceId, seen })).record.releaseId], ["unchanged", first.record.releaseId], "whatever has become of the tasks");
  await assertCodeAsync(publish([one, two], { resourceId, seen, words: { ...WORDS, name: "Other" } }), "IDENTITY_CONFLICT");
  await assertCodeAsync(publish([one, two], { resourceId, seen, words: { ...WORDS, version: "1.1.0" } }), "IDENTITY_CONFLICT");
  await assertCodeAsync(publish([one, two], { seen }), "PLAN_STALE");

  // By hand another version of it is possible, and nothing says that these were made from it.
  assert.deepEqual([(await look([one, two])).last, (await look([one, two])).known], [null, [{ key, name: "Harbour" }]]);
  const next = await look([one, two], { resource: key });
  assert.deepEqual([next.last.words, next.next, next.isSame], [WORDS, { minor: "1.1.0", patch: "1.0.1", isOtherShape: false }, false]);
  assert.equal((await look([one], { resource: key })).next.isOtherShape, true);
  await assertCodeAsync(publish([one, two], { resource: key, words: { ...WORDS, version: "0.9.0" } }), "INVALID_SCHEMA", "version.notHigher");
  assert.equal((await publish([one, two], { resource: key, words: { ...WORDS, version: "1.0.1" } })).status, "published");
  assert.equal((await look([one, two], { resource: key })).isSame, true);
  assert.equal((await publish([one, two], { resource: key, words: { ...WORDS, version: "1.0.2" } })).record.version, "1.0.1", "nothing is new");
  assert.equal((await publish([one, two], { resource: key, words: { ...WORDS, description: "Better words.", version: "1.0.2" } })).record.version, "1.0.2");
  // Of what somebody has seen before: another version came in between.
  await assertCodeAsync(publish([one, two], { resource: key, seen: next, words: { ...WORDS, version: "1.0.3" } }), "PLAN_STALE");

  // Drafts know what they were made from, and no later version changes them.
  const drafts = (await draft({ ...key, version: "1.0.0" })).tasks.map(({ taskId }) => taskId);
  const inB = { projectId: projects.b };
  assert.deepEqual((await look(drafts, inB)).last.key, key);
  const mine = await create({ title: "mine" }, "b");
  assert.equal((await look([...drafts, mine], inB)).last, null, "one of them is from elsewhere");
  const after = await create({ title: "after", priority: "low" }, "b");
  assert.equal((await look([after, ...drafts], inB)).last, null, "whichever comes first");
  // One that is private to another project is not even named.
  const own = { studioRoot, sourceId: createId("source"), libraryId: createId("library"), projectId: projects.b, allow: ["publish"] };
  await approveSource(own);
  await s.byHand({ "workflow.yaml": "x" }, { identity: { libraryId: own.libraryId, resourceId: createId("resource"), slug: "private" } }, own.sourceId);
  assert.deepEqual([(await look([one], { resource: null })).known.length, (await look(drafts, inB)).known.length], [1, 2]);
  assert.equal((await look(drafts, { ...inB, resource: null })).last, null);
  assert.deepEqual([(await read(drafts[0])).content.title, (await open({ ...key, version: "1.0.2" })).made.map(({ version }) => version)], ["one", ["1.0.0"]]);
  // Two workflows that wait differently have another shape, with as many tasks.
  const chained = await create({ title: "three", dependencies: requires(drafts[0]) }, "b");
  assert.equal((await look([drafts[0], chained], { ...inB, resource: key })).next.isOtherShape, true);
  // Where nothing may be published any more, there is nothing to make a version of.
  const { sourceId } = (await readSources(studioRoot)).find(({ type }) => type === "local");
  await changeLifecycle({ studioRoot, store, release: { ...key, version: "1.0.0" }, to: "revoked", sourceId, irreversible: true }).catch(() => {});
  await withdrawSource({ studioRoot, sourceId });
  assert.deepEqual((await look(drafts, inB)).known.map(({ name }) => name), ["By hand"]);
  await assertCodeAsync(look(drafts, { ...inB, resource: key }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(publish([one, two]), "PERMISSION_DENIED");
});

test("ST-607, P03: a secret or a folder of this machine keeps it out, with its place; a name is only pointed at; and what waits for one outside is left out only on a word", async (t) => {
  const s = await setting(t);
  const { create, look, publish, erase, projects, studioRoot } = s;
  const bad = await create({ title: `for somebody`, objective: `Look\n\nat ${TOKEN}\n`, criteria: [criterion(), criterion({ criterionId: "b", run: ["ls", `${HOME}/x`] }), { criterionId: "c", kind: "manual", description: ["passw", "ord=mima12345678"].join("") }] });
  const good = await create({ title: "good" });
  const { problems, remarks } = await look([good, bad]);
  assert.deepEqual(problems.map(({ name, field, line, rule }) => [name, field, line, rule]), [["task-1", "objective", 3, "secret.token"], ["task-1", "criteria", 2, "private.path"]]);
  assert.deepEqual(remarks.map(({ field, line, rule }) => [field, line, rule]), [["title", 1, "private.user"], ["criteria", 2, "private.user"], ["criteria", 3, "secret.assigned"]]);
  const refused = await assertCodeAsync(publish([bad]), "INVALID_SCHEMA", "set.private");
  assert.ok(!JSON.stringify(refused.toPublic()).includes(TOKEN));
  assert.deepEqual(await readSources(studioRoot), [], "nor is a library made for it");
  // Files that Studio writes are looked into as any other, whoever has them written.
  const layout = { into: "", made: new Map([["tasks/x.yaml", Buffer.from(`a: 1\nb: ${TOKEN}\n`)]]) };
  const report = await validateDraft("", {}, { paths: [], layout, manifest: {}, treeDigest: treeDigest(createTreeManifest(madeEntries(layout))) });
  assert.deepEqual(report.problems.filter(({ path }) => path !== "resource.yaml"), [{ path: "tasks/x.yaml", rule: "secret.token", line: 2 }]);

  const first = await create({ title: "first" });
  const second = await create({ title: "second", dependencies: requires(first, good) });
  const seen = await look([second, good]);
  assert.deepEqual([seen.tasks.map(({ title, after }) => [title, after]), seen.outside], [[["good", []], ["second", ["task-1"]]], [{ name: "task-2", title: "first" }]]);
  await assertCodeAsync(publish([second, good]), "DIRTY_CONFLICT", "set.outside");
  await erase(first);
  assert.deepEqual((await look([second])).outside.map(({ name, title }) => [name, title]).sort(), [["task-1", null], ["task-1", "good"]]);
  const { record } = await publish([second, good], { leaveOut: true });
  assert.deepEqual((await s.open(record)).tasks.map(({ after }) => after), [[], ["task-1"]]);

  // Nobody else's tasks, and no nonsense.
  const foreign = await create({}, "b");
  for (const ids of [[foreign], [good, foreign], [createId("task")], ["x"]]) await assertCodeAsync(look(ids), "NOT_FOUND_OR_DENIED");
  for (const ids of [[], [good, good]]) await assertCodeAsync(look(ids), "INVALID_SCHEMA");
  await assertCodeAsync(look([good], { projectId: null }), "INVALID_SCHEMA");
  await assertCodeAsync(look([good], { projectId: createId("project") }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(look(Array.from({ length: 101 }, () => createId("task"))), "BUDGET_EXCEEDED");
  for (const name of ["name", "description"]) await assertCodeAsync(publish([good], { words: { ...WORDS, [name]: " " } }), "INVALID_SCHEMA", "text.blank");
  await assertCodeAsync(publish([good], { resourceId: "res_x" }), "INVALID_SCHEMA");
  process.env.STUDIO_ATTEMPT = createId("attempt");
  t.after(() => { delete process.env.STUDIO_ATTEMPT; });
  await assertCodeAsync(publish([good]), "PERMISSION_DENIED");
  await assertCodeAsync(draftTaskSet({ studioRoot, store: s.store, projectId: projects.b, release: record, by: "human", apply: true }), "PERMISSION_DENIED");
});

test("ST-607, P03, T01: a workflow that somebody else has made may hold anything, and gives drafts only when all of it is right", async (t) => {
  const s = await setting(t);
  const { byHand, open, draft, list, database, studioRoot } = s;
  const work = (name, ...dependsOn) => ({ stepId: `${name}-work`, kind: "agentTask", task: name, ...(dependsOn.length > 0 ? { dependsOn } : {}) });
  const look = (name) => ({ stepId: `${name}-look`, kind: "humanReview", task: name, dependsOn: [`${name}-work`] });
  const steps = (...all) => ({ schemaVersion: 1, steps: all });
  const said = (title, more) => task({ title, ...more });
  const good = { "workflow.yaml": steps(work("b", "a-work"), look("b"), work("a"), look("a")), "tasks/a.yaml": said("a"), "tasks/b.yaml": said("b"), "README.md": "x" };
  const refused = {
    "no such task": [{ ...good, "tasks/b.yaml": undefined }, "set.fileMissing"],
    "tasks that wait for each other": [{ ...good, "workflow.yaml": steps(work("a"), work("b", "a-work"), look("b"), { ...look("a"), dependsOn: ["a-work", "b-work"] }) }, "set.circle"],
    "steps in a circle": [{ ...good, "workflow.yaml": steps(work("a", "b-look"), look("a"), work("b", "a-look"), look("b")) }, "step.circle"],
    "a step of another kind": [{ ...good, "workflow.yaml": steps({ stepId: "x", kind: "shell", task: "a", run: "rm -rf /" }) }, "schema.unknownField"],
    "a way out of the folder": [{ ...good, "workflow.yaml": steps({ ...work("a"), task: "../a" }, look("a")) }, "schema.pattern"],
    "a task that names another project's": [{ ...good, "tasks/b.yaml": said("b", { dependencies: requires(createId("task")) }) }, "set.dependencies"],
    "a task outside of the project": [{ ...good, "tasks/a.yaml": said("a", { allowedChanges: ["../x"] }) }, "path.unsafe"],
    "a command in Git's own folder": [{ ...good, "tasks/a.yaml": said("a", { criteria: [criterion({ directory: ".git/hooks" })] }) }, "path.notForTasks"],
    "a task that is none": [{ ...good, "tasks/a.yaml": "MARKEDTASK: [" }, "yaml.syntax"],
    "limits without an end": [{ ...good, "tasks/a.yaml": said("a", { limits: { attempts: 1e9, minutes: 1, tokens: 1 } }) }, "schema.maximum"],
  };
  for (const [what, [files, rule]] of Object.entries(refused)) {
    const record = await byHand(Object.fromEntries(Object.entries(files).filter(([, text]) => text !== undefined)));
    for (const work of [open, draft]) {
      const error = await work(record).then(() => assert.fail(what), (reason) => reason);
      assert.ok(error.details?.issues?.some((issue) => issue.rule === rule), `${what}: ${JSON.stringify(error.details)}`);
      assert.ok(!JSON.stringify(error.toPublic()).includes("MARKEDTASK"), what);
    }
  }
  const many = Array.from({ length: 101 }, (_, index) => `t${index}`);
  await assertCodeAsync(open(await byHand({ "workflow.yaml": steps(...many.flatMap((name) => [work(name), look(name)])) })), "BUDGET_EXCEEDED");
  const large = Object.fromEntries(many.slice(0, 6).map((name) => [`tasks/${name}.yaml`, `${JSON.stringify(said(name))}${" ".repeat(900_000)}`]));
  await assertCodeAsync(open(await byHand({ "workflow.yaml": steps(...many.slice(0, 6).flatMap((name) => [work(name), look(name)])), ...large })), "BUDGET_EXCEEDED");
  assert.deepEqual(await list("b"), []);

  // One that is right: also a finer order comes to nothing less than what a task can say.
  const record = await byHand(good);
  assert.deepEqual((await open(record)).tasks.map(({ name, after }) => [name, after]), [["a", []], ["b", ["a"]]]);
  const { tasks: [a, b] } = await draft(record);
  assert.deepEqual((await s.read(b.taskId)).content.dependencies, [{ taskId: a.taskId, type: "requires" }]);
  // Another kind is none, and what a project may not see is not there.
  const other = await byHand({ "index.md": "x" }, { kind: "knowledge", entrypoints: { index: "index.md" } });
  await assertCodeAsync(open(other), "INVALID_SCHEMA", "set.otherKind");
  await assertCodeAsync(open({ ...record, version: "9.9.9" }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(openTaskSet({ studioRoot, store: s.store, projectId: createId("project"), release: record }), "NOT_FOUND_OR_DENIED");
  await assertCodeAsync(openTaskSet({ studioRoot, store: s.store, projectId: null, release: record }), "INVALID_SCHEMA");
  assert.ok(rawDatabase(database).includes("By hand"));
});

test("ST-607, U02: the command line keeps tasks as a workflow and makes drafts of one, each after a look that writes nothing", async (t) => {
  const s = await setting(t);
  const { create, studioRoot, projects, list, open } = s;
  const at = (project) => ["--project", projects[project], "--studio", studioRoot];
  const wall = await create({ title: "wall", criteria: [criterion({ run: ["curl", "http://x.invalid"] })] });
  const second = await create({ title: "second", dependencies: requires(wall) });
  assert.match(await studio(["workflow", "keep", second, ...at("a")], 1), /second: wall[\s\S]*--name <text>\n {2}--description <text>/);
  const words = ["--name", "Harbour", "--description", "d"];
  assert.match(await studio(["workflow", "keep", second, ...words, ...at("a")], 1), /--partly/);
  const shown = await studio(["workflow", "keep", second, wall, ...words, ...at("a")]);
  assert.match(shown, /task-1: wall\n {2}task-2: second, after task-1/);
  const [, digest] = /--digest (\S+) --apply/.exec(shown);
  assert.deepEqual(await readSources(studioRoot), []);
  await studio(["workflow", "keep", second, wall, ...words, "--version", "2.0.0", "--digest", digest, "--apply", ...at("a")], 3);
  const [, release] = /Published as (\S+)\./.exec(await studio(["workflow", "keep", second, wall, ...words, "--digest", digest, "--apply", ...at("a")]));
  const preview = await studio(["workflow", "use", release, ...at("b")]);
  assert.match(preview, /runs \["curl","http:\/\/x\.invalid"\][\s\S]*you are asked each time[\s\S]*only after you have released/);
  assert.deepEqual(await list("b"), []);
  await studio(["workflow", "use", release, "--apply", ...at("b")]);
  const drafts = await list("b");
  assert.deepEqual(drafts.map(({ title, state }) => [title, state]), [["wall", "draft"], ["second", "draft"]]);
  assert.match(await studio(["workflow", "use", release, ...at("b")]), /has already:\n {2}of 1\.0\.0, tasks: 2/);
  assert.match(await studio(["workflow", "keep", ...drafts.map(({ taskId }) => taskId), ...at("b")]), /^workflow 1\.0\.1 {2}Harbour, after 1\.0\.0/);
  assert.equal((await open((await s.look([wall], { resource: null })).known.map(({ key }) => ({ ...key, version: "1.0.0" }))[0])).tasks.length, 2);
  for (const wrong of [["workflow", "keep", "x", ...at("a")], ["workflow", "keep", wall, "--apply", ...at("a")], ["workflow", "use", "x", ...at("a")]]) assert.match(await studio(wrong, 2), /^Usage:/);
});
