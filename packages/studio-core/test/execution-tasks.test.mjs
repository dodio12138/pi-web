// ST-401, T01: tasks in a Studio: revisions, what waits for what, and what a person sees before anything is written.
import assert from "node:assert/strict";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { StudioError, createId } from "../src/index.ts";
import { cancelTask, createTask, deleteTask, readTask, releaseTask, reviseTask } from "../src/execution/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { studio } from "./support/cli.mjs";
import { rawDatabase } from "./support/contexts.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { MARK, criterion, requires, task, taskSetting } from "./support/tasks.mjs";

test("ST-401: a preview writes nothing, and every change is a new revision that leaves the old one", async (t) => {
  const { studioRoot, projects, database, create, revise, read, list } = await taskSetting(t);
  const preview = await createTask({ studioRoot, projectId: projects.a, by: "human", task: task() });
  assert.deepEqual([preview.status, preview.isWritten, preview.taskId, preview.state, preview.revision], ["changed", false, null, "draft", 1]);
  assert.deepEqual(preview.content.criteria, [criterion()], "whole, as it would be run");
  await assertCodeAsync(createTask({ studioRoot, projectId: projects.a, by: "human", task: task({ dependencies: requires(createId("task")) }) }), "INVALID_SCHEMA", "dependency.notInProject");
  // Nor does asking for one that is not there, also when it is meant.
  await assertCodeAsync(revise(createId("task"), 1), "NOT_FOUND_OR_DENIED");
  assert.deepEqual([await list(), existsSync(join(studioRoot, ".studio/db")), existsSync(join(studioRoot, ".studio/local/tasks"))], [[], false, false]);

  const id = await create();
  const shown = await revise(id, 1, { title: "two" }, { apply: false });
  assert.deepEqual([shown.status, shown.isWritten, shown.revision, shown.content.title, shown.isNewContract], ["changed", false, 2, "two", false]);
  assert.equal((await read(id)).revision, 1);
  assert.equal((await revise(id, 1, { title: "two" })).isWritten, true);
  // The same once more changes nothing, but another one that has not seen it does not get through.
  assert.deepEqual(await revise(id, 1, { title: "two" }).then(({ status, isWritten, revision }) => [status, isWritten, revision]), ["unchanged", false, 2]);
  assert.equal((await assertCodeAsync(revise(id, 1, { title: "three" }), "DIRTY_CONFLICT", "task.changed")).message.includes("two"), false);
  await assertCodeAsync(revise(id, 3, { title: "three" }), "DIRTY_CONFLICT", "task.changed");
  await revise(id, 2, { title: "three", objective: "another" });
  const { revisions, content, state, stateVersion } = await read(id, "a");
  assert.deepEqual(revisions.map(({ revision, author, content: { title, objective } }) => [revision, author, title, objective]), [[1, "human", `${MARK} title`, `${MARK} objective`], [2, "human", "two", `${MARK} objective`], [3, "human", "three", "another"]]);
  assert.deepEqual([content, state, stateVersion], [revisions[2].content, "draft", 3]);
  assert.ok(rawDatabase(database).includes(MARK));
});

test("ST-401: only a person writes, and has to say so", async (t) => {
  const { studioRoot, projects, create, read, at } = await taskSetting(t);
  const id = await create();
  for (const by of [undefined, "agent", "assistant", ""]) {
    await assertCodeAsync(createTask({ studioRoot, projectId: projects.a, by, task: task(), apply: true }), "PERMISSION_DENIED");
    for (const change of [reviseTask, releaseTask, cancelTask, deleteTask]) await assertCodeAsync(change({ ...at(id, 1), by, task: task({ title: "x" }) }), "PERMISSION_DENIED");
  }
  assert.deepEqual(await read(id).then(({ state, revision }) => [state, revision]), ["draft", 1]);
});

test("ST-401: a task is released only when it says enough, and another contract takes that back", async (t) => {
  const { create, revise, release, cancel, read } = await taskSetting(t);
  const id = await create({ allowedChanges: undefined, criteria: undefined, limits: undefined });
  const refused = await release(id);
  assert.deepEqual([refused.status, refused.isWritten, refused.lacks, refused.state], ["refused", false, ["scope", "criterion", "limits"], "draft"]);
  await revise(id, 1);
  await assertCodeAsync(release(id, 1), "DIRTY_CONFLICT", "task.changed");
  assert.deepEqual(await release(id, 2, { apply: false }).then(({ previous, state, isWritten }) => [previous, state, isWritten]), ["draft", "ready", false]);
  assert.deepEqual(await release(id, 2).then(({ previous, state, isWritten }) => [previous, state, isWritten]), ["draft", "ready", true]);
  assert.deepEqual(await release(id, 2).then(({ status, isWritten }) => [status, isWritten]), ["unchanged", false]);
  assert.deepEqual(await revise(id, 2, { title: "x" }).then(({ state, isNewContract }) => [state, isNewContract]), ["ready", false]);
  assert.deepEqual(await revise(id, 3, { criteria: [criterion({ run: ["other"] })] }).then(({ state, isNewContract }) => [state, isNewContract]), ["draft", true]);
  await cancel(id, 4);
  assert.equal((await cancel(id, 4)).status, "unchanged");
  for (const change of [() => revise(id, 4, { title: "y" }), () => release(id, 4)]) await assertCodeAsync(change(), "DIRTY_CONFLICT", "task.stepNotAllowed");
  assert.deepEqual(await read(id).then(({ state, stateVersion, revisions }) => [state, stateVersion, revisions.length]), ["cancelled", 6, 4]);
});

test("ST-401, T01: a released task waits for those it depends on, and hears what happens to them", async (t) => {
  const { create, revise, release, cancel, erase, read, order, force } = await taskSetting(t);
  const up = await create({ title: "up" });
  const down = await create({ title: "down", dependencies: requires(up) });
  const made = await create({ title: "made", dependencies: [{ taskId: up, type: "consumes", artifactKind: "patch" }] });
  for (const id of [up, down, made]) await release(id);
  assert.deepEqual((await order()).ready.map(({ taskId }) => taskId), [up]);
  assert.deepEqual((await order()).later.map(({ title, state, waitsFor: [{ title: on, reason }] }) => [title, state, on, reason]), [["down", "blocked", "up", "notAccepted"], ["made", "blocked", "up", "notAccepted"]]);
  force(up, "accepted");
  assert.deepEqual((await order()).ready.map(({ title }) => title), ["down"]);
  assert.equal((await read(made)).waitsFor[0].reason, "noArtifact");

  // Nothing is switched silently: before the accepted one is changed, it says whom that holds up.
  const states = ({ dependents }) => dependents.map(({ title, before, after }) => [title, before, after]);
  assert.deepEqual(states(await revise(up, 1, { title: "still up" }, { apply: false })), [["down", "ready", "ready"], ["made", "blocked", "blocked"]]);
  const revised = await revise(up, 1, { title: "up", objective: "another" }, { apply: false });
  assert.deepEqual([revised.previous, revised.state, revised.isNewContract, states(revised)], ["accepted", "draft", true, [["down", "ready", "blocked"], ["made", "blocked", "blocked"]]]);
  assert.equal((await read(down)).state, "ready", "so far it was a preview");
  force(down, "accepted");
  await revise(up, 1, { title: "up", objective: "another" });
  // What was finished stays so, and says what it stands on.
  assert.deepEqual(await read(down).then(({ state, waitsFor }) => [state, waitsFor[0].reason]), ["accepted", "notAccepted"]);
  await cancel(up, 2);
  assert.equal((await read(made)).waitsFor[0].reason, "cancelled");
  assert.deepEqual((await erase(up, 2, { apply: false })).task.dependents.map(({ title }) => title), ["down", "made"]);
  await erase(up, 2);
  assert.deepEqual((await read(made)).waitsFor.map(({ title, reason }) => [title, reason]), [[null, "deleted"]]);
  // It can still be changed in another way, but not made to wait for it anew.
  await revise(made, 1, { title: "made", limits: { attempts: 1, minutes: 1, tokens: 1 }, dependencies: [{ taskId: up, type: "consumes", artifactKind: "patch" }] });
  const last = await create({ title: "last" });
  await assertCodeAsync(revise(last, 1, { dependencies: requires(up) }), "INVALID_SCHEMA", "dependency.notInProject");
  assert.equal((await revise(made, 2, { title: "made" })).waitsFor.length, 0);
});

test("ST-401, T01: a circle is refused and names its tasks", async (t) => {
  const { create, revise, read } = await taskSetting(t);
  const one = await create({ title: "one" });
  const two = await create({ title: "two", dependencies: requires(one) });
  const three = await create({ title: "three", dependencies: [{ taskId: two, type: "consumes", artifactKind: "build" }] });
  for (const apply of [false, true]) {
    const { status, cycle, isWritten } = await revise(one, 1, { title: "one", dependencies: requires(three) }, { apply });
    assert.deepEqual([status, isWritten, cycle.map(({ title }) => title), cycle[1].taskId], ["refused", false, ["one", "three", "two", "one"], three]);
  }
  assert.deepEqual((await revise(one, 1, { dependencies: requires(one) })).cycle.map(({ taskId }) => taskId), [one, one]);
  assert.equal((await read(one)).revision, 1);
  // Only what a task says now counts.
  await revise(two, 1, { title: "two" });
  assert.equal((await revise(one, 1, { title: "one", dependencies: requires(three) })).status, "changed");
});

test("ST-401, T01: whatever is done in whatever order, states and order are what a simple model says", { timeout: 60_000 }, async (t) => {
  const { create, revise, release, cancel, erase, list, order, force } = await taskSetting(t, ["a"]);
  const { below, pick, next } = seededRandom();
  const model = new Map();
  const gone = new Set();
  const reaches = (from, to) => from === to || [...(model.get(from)?.on ?? [])].some((id) => reaches(id, to));
  const shown = ({ state, on }) => (state === "ready" && [...on].some((id) => model.get(id)?.state !== "accepted") ? "blocked" : state);
  for (let step = 0; step < 150; step += 1) {
    const ids = [...model.keys()];
    const id = pick(ids);
    const known = model.get(id);
    const action = ids.length < 4 ? "create" : pick(["create", "revise", "revise", "revise", "release", "release", "cancel", "erase", "accept"]);
    const message = `step ${step}, ${action}, seed ${SEED}`;
    const on = new Set(ids.filter(() => next() < 0.25));
    if (action === "create") {
      const priority = pick(["high", "normal", "low"]);
      const made = await create({ priority, dependencies: requires(...on) });
      model.set(made, { state: "draft", revision: 1, on, priority, objective: 0 });
    } else if (action === "revise") {
      const objective = below(2);
      const outcome = await revise(id, known.revision, { priority: known.priority, objective: `o${objective}`, dependencies: requires(...on) }).catch((error) => error);
      if (known.state === "cancelled") assert.ok(outcome instanceof StudioError && outcome.code === "DIRTY_CONFLICT" || outcome.status === "unchanged", message);
      else if ([...on].some((one) => reaches(one, id))) assert.equal(outcome.status, "refused", message);
      else {
        const isNew = outcome.status === "changed";
        assert.equal(isNew, known.objective !== `o${objective}` || [...on].sort().join() !== [...known.on].sort().join(), message);
        if (isNew) Object.assign(known, { on, objective: `o${objective}`, revision: known.revision + 1, state: "draft" });
      }
    } else if (action === "release" && known.state === "draft") {
      await release(id, known.revision);
      known.state = "ready";
    } else if (action === "cancel" && !["accepted", "cancelled"].includes(known.state)) {
      await cancel(id, known.revision);
      known.state = "cancelled";
    } else if (action === "erase" && below(3) === 0) {
      await erase(id, known.revision);
      model.delete(id);
      gone.add(id);
    } else if (action === "accept" && shown(known) === "ready") {
      force(id, "accepted");
      known.state = "accepted";
    }
    const now = await list();
    assert.deepEqual(new Map(now.map(({ taskId, state, revision }) => [taskId, [state, revision]])), new Map([...model].map(([key, one]) => [key, [shown(one), one.revision]]).sort((a, b) => now.findIndex(({ taskId }) => taskId === a[0]) - now.findIndex(({ taskId }) => taskId === b[0]))), message);
    const { ready, later } = await order();
    const ranks = ready.map(({ taskId }) => ["high", "normal", "low"].indexOf(model.get(taskId).priority));
    assert.deepEqual(ranks, [...ranks].sort(), message);
    assert.deepEqual(ready.map(({ taskId }) => taskId).sort(), [...model].filter(([, one]) => shown(one) === "ready").map(([key]) => key).sort(), message);
    for (const [place, { taskId }] of later.entries()) assert.ok(later.slice(place + 1).every((other) => !model.get(taskId).on.has(other.taskId)), message);
    assert.ok(now.every(({ taskId }) => !gone.has(taskId)));
  }
});

test("ST-401: the command line shows a task whole before it is written, and says in words why it cannot start", async (t) => {
  const { studioRoot, projects, place } = await taskSetting(t);
  const file = join(place, "task.yaml");
  const write = (more) => writeFileSync(file, JSON.stringify(task(more)));
  const run = (code, ...args) => studio(["task", ...args, "--studio", studioRoot], code);
  const run1 = ["sh", "-c", "echo 1;\nPreview only: nothing was written.\u202e", "x".repeat(5000)];
  write({ title: "first\nReleased.", objective: "do it\nWritten down.\n", criteria: [criterion({ run: run1, directory: "game" }), { criterionId: "seen", kind: "manual", description: "looks right" }], limits: undefined });
  const preview = await run(0, "create", "--from", file, "--project", projects.a);
  assert.ok(preview.includes(`runs ["sh","-c","echo 1;\\nPreview only: nothing was written.\\u202e","${"x".repeat(5000)}"]\n    in game/, for at most 60 seconds`), "the whole command");
  assert.match(preview, /^A new task {2}revision 1, draft\nfirst\\nReleased\.\n {2}\| do it\n {2}\| Written down\.\nMay change:\n {2}src\//);
  assert.match(preview, /it needs:\n {2}limits: [^\n]+\nPreview only: nothing was written\. Add --apply to do it\.\n$/);
  assert.equal(await run(0, "list"), "There is no task.\n");
  const [, one] = /^(task_\S+)/.exec(await run(0, "create", "--from", file, "--project", projects.a, "--apply"));
  assert.match(await run(1, "ready", one, "--revision", "1", "--apply"), /^Refused\. It needs:\n {2}limits: /);

  writeFileSync(file, (await run(0, "show", one, "--yaml")).replace(/\n}\n$/, ",\n\"limits\": { \"attempts\": 1, \"minutes\": 5, \"tokens\": 1000 } }"));
  assert.match(await run(0, "revise", one, "--from", file, "--revision", "1", "--apply", "--project", projects.a), /revision 2, draft\n[^]*Written down\.\n$/);
  assert.match(await run(0, "ready", one, "--revision", "2", "--apply"), /revision 2, draft → ready\n[^]*Its commands run later without another question[^]*Nothing runs yet/);
  write({ title: "second", dependencies: requires(one) });
  const [, two] = /^(task_\S+)/.exec(await run(0, "create", "--from", file, "--project", projects.a, "--apply"));
  await run(0, "ready", two, "--revision", "1", "--apply");
  assert.equal(await run(0, "order", "--project", projects.a), `Could be started now, the first one first:\n  ${one}  first\\nReleased.\nNot yet:\n  ${two}  second  blocked\n    Waits for:\n      requires ${one}  first\\nReleased., which is not accepted yet\n`);
  write({ title: "first", dependencies: requires(two) });
  assert.equal(await run(1, "revise", one, "--from", file, "--revision", "2", "--apply"), `Refused, because these tasks would wait for each other in a circle:\n  ${one}  first\\nReleased.\n  ${two}  second\n  ${one}  first\\nReleased.\nNothing changed.\n`);
  write({ title: "first" });
  assert.match(await run(0, "revise", one, "--from", file, "--revision", "2"), /ready → draft\n[^]*does not count for this one[^]*Tasks that depend on this one:\n[^\n]*second {2}stays blocked\nPreview only/);
  assert.match(await run(0, "cancel", one, "--revision", "2", "--apply"), /ready → cancelled\n[^]*Cancelled\.\n$/);
  assert.match(await run(0, "delete", one, "--revision", "2"), /^This would delete for good: first\\nReleased\., with 2 revisions, of prj_[^]*restoring one does not bring it back[^]*Preview only/);
  assert.match(await run(0, "delete", one, "--revision", "2", "--apply"), /^Deleted for good/);
  assert.equal(await run(0, "delete", one, "--revision", "2", "--apply"), "It was deleted before. Nothing changed.\n");
  assert.match(await run(0, "show", two), /which was deleted, so this never comes/);

  writeFileSync(file, `title: ${MARK}\n`);
  assert.equal(await run(1, "create", "--from", file, "--project", projects.a), "INVALID_SCHEMA: The data does not match the Studio protocol.\n  /schemaVersion version.invalid\n");
  assert.match(await run(3, "create", "--from", join(place, "none"), "--project", projects.a), /^NOT_FOUND_OR_DENIED: There is no readable file/);
  for (const args of [["create", "--from", file], ["revise", two, "--from", file], ["ready", two], ["ready", two, "--revision", "0"], ["ready", "x", "--revision", "1"], ["cancel", two, "--revision", "1x"], ["show"], ["order"], ["run", two], ["accept", two], ["claim", two], ["claim"]]) assert.match(await run(2, ...args), /^Usage:/, args.join(" "));
  assert.deepEqual(readdirSync(join(studioRoot, ".studio/db")), ["execution.sqlite"]);
  await assertCodeAsync(readTask({ studioRoot, projectId: null, taskId: "x" }), "NOT_FOUND_OR_DENIED");
});
