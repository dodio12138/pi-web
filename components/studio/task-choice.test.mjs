// ST-607, U02: several tasks at once on the page: what can be chosen, what comes along, and what is made of them as a workflow.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { key } from "./__fixtures__/previews.mjs";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { enMessages } = await jiti.import("@/lib/i18n/messages/en");
const { canChoose, choiceOf, comesWith, flowsOf, toggled } = await jiti.import("./task-choice.ts");
const { draftName, isWorthKeeping, newKeepDraft } = await jiti.import("./keep-form.ts");
const { newWorkflow, placesOf, targetOf, workflowOrder, workflowStateOf } = await jiti.import("./workflow-form.ts");
const { afterText, StepCommands, TaskSteps } = await jiti.import("./StudioTaskSteps.tsx");
const { TaskWords } = await jiti.import("./StudioTaskWords.tsx");
const { keepApi } = await jiti.import("./studio-client.ts");
const { groupsOf, momentText } = await jiti.import("./task-view.ts");
const { errorText } = await jiti.import("./studio-view.ts");

const h = React.createElement;
const render = (type, props) => renderToStaticMarkup(h(I18nProvider, null, h(type, props)));
const text = (html) => html.replace(/<title>[^<]*<\/title>/g, "").replace(/<[^>]+>/g, " ").replace(/[\u2068\u2069]/g, "").replace(/\s+/g, " ").trim();
const t = (name, params = {}) => { assert.ok(Object.hasOwn(enMessages, name), name); return enMessages[name].replace(/\{(\w+)\}/g, (_, param) => String(params[param])); };
const row = (id, moment = "ready", more) => ({ id, title: `Task ${id}`, moment, why: null, waits: false, lacks: [], waitsFor: [], attempts: [], attempt: null, workflow: null, result: null, ...more });
const waits = (id, ...on) => row(id, "waitsFor", { waitsFor: on.map((one) => (typeof one === "string" ? { id: one, title: `Task ${one}`, reason: "notAccepted" } : { id: one[0], title: `Task ${one[0]}`, reason: one[1] })) });
const flow = (id, more) => ({ id, model: "a/b", tasks: 3, left: 2, isPaused: false, merge: [], ...more });

test("ST-607: what a task waits for comes along when it can begin as well, and what cannot begin cannot be ticked", () => {
  const rows = [row("a"), waits("b", "a"), waits("c", "b", "a"), row("late", "incomplete"), waits("d", "late"), waits("e", ["no", "cancelled"]), row("busy", "working", { workflow: flow("wf") }), waits("f", "busy"), waits("g", "nowhere"), row("in", "waitsFor", { workflow: flow("wf") }), row("done", "accepted"), row("no", "givenUp"), row("result", "result")];
  assert.deepEqual(comesWith(rows[2], rows).sort(), ["a", "b"]);
  assert.deepEqual(rows.filter((one) => canChoose(one, rows)).map(({ id }) => id), ["a", "b", "c", "done", "no"]);
  const choice = choiceOf(["c", "a", "late", "unknown"], rows);
  assert.deepEqual([[...choice.chosen], [...choice.along], choice.tasks.map(({ id }) => id), choice.canBegin], [["a", "c"], [["b", ["Task c"]]], ["a", "b", "c"], true]);
  assert.deepEqual([...choiceOf(["b", "c"], rows).along], [["a", ["Task b", "Task c"]]]);
  // What has ended can be kept, and nothing of it begins again, nor does anything come along for it.
  const over = { ...row("over", "accepted"), waitsFor: [{ id: "a", title: "Task a", reason: "notAccepted" }] };
  assert.deepEqual([choiceOf(["over"], [...rows, over]).along.size, choiceOf(["over", "a"], [...rows, over]).canBegin, choiceOf([], rows).canBegin], [0, false, false]);
  assert.deepEqual([toggled(["a"], "b"), toggled(["a", "b"], "a")], [["a", "b"], ["b"]]);
  // A long line of tasks, each waiting for all before it, is no reason to wait.
  const many = Array.from({ length: 100 }, (_, index) => (index === 0 ? row("0") : waits(String(index), ...Array.from({ length: index }, (_one, at) => String(at)))));
  assert.equal(choiceOf(["99"], many).tasks.length, 100);
});

test("ST-607: those that were begun together can be held up or stopped as one, and how each stands is said truthfully", () => {
  const of = (moments, more) => flowsOf(moments.map((moment, index) => row(String(index), moment, { workflow: flow("wf", more) })))[0];
  assert.deepEqual(of(["working", "queued"]), { id: "wf", left: 2, isPaused: false, canPause: true, canStop: true });
  assert.deepEqual([of(["result", "waitsFor"]).canPause, of(["working"], { isPaused: true }).canPause, of(["stopping", "working"]).canStop, of(["stopUnknown"]).canPause], [false, false, false, false]);
  assert.deepEqual(flowsOf([row("a", "working", { workflow: flow("one", { tasks: 1 }) }), row("b")]), [], "one alone has its own page");
  assert.deepEqual(groupsOf([row("a"), row("b", "queued"), row("c", "working")]).open.map((group) => group.map(({ id }) => id)), [["b", "c"], ["a"]]);
  assert.equal(momentText(waits("a", "b", "c"), t), "Waits for Task b, Task c");
  assert.equal(momentText(waits("a", "b", ["c", "cancelled"]), t), "It waits for Task c, which never comes");
  assert.equal(momentText({ ...waits("a", ["c", "deleted"]), waitsFor: [{ id: "c", title: null, reason: "deleted" }] }, t), "It waits for A task that was deleted, which never comes");
});

const LOOK = {
  tasks: [{ name: "task-1", title: "wall", after: [], taskId: "task_1" }, { name: "task-2", title: "lamps", after: ["task-1"], taskId: "task_2" }], outside: [], problems: [], remarks: [], last: null, known: [], next: null, isSame: false,
  carried: { dependencies: [], permissionsRequested: [] }, tree: "sha256:t", basis: "sha256:b",
};
const LAST = { last: { resource: key(7), words: { name: "Harbour", description: "d", version: "1.2.0" } }, next: { minor: "1.3.0", patch: "1.2.1", isOtherShape: false } };

test("ST-607: tasks are kept as a workflow with a draft like that of files, and exactly what was shown is sent", async (t2) => {
  const draft = newKeepDraft(newWorkflow([{ id: "task_1", title: "wall" }, { id: "task_2", title: "lamps" }], "wall, lamps"));
  assert.deepEqual([draft.tasks, isWorthKeeping(draft), draftName(draft), targetOf(draft)], [["task_1", "task_2"], false, "wall, lamps", {}]);
  assert.deepEqual([targetOf({ resource: "own" }), targetOf({ resource: key(7) })], [{ resource: null }, { resource: key(7) }]);
  const said = { ...draft, said: { name: " Harbour " } };
  assert.ok(isWorthKeeping(said));
  assert.deepEqual([workflowStateOf(LOOK, said).missing, workflowStateOf(LOOK, said).words.version], [["description"], "1.0.0"]);
  const whole = { ...said, said: { ...said.said, description: "d" }, leavesOut: true };
  assert.deepEqual(workflowOrder(whole, LOOK, workflowStateOf(LOOK, whole)), { action: "workflow", tasks: ["task_1", "task_2"], target: null, resource: draft.id, tree: "sha256:t", basis: "sha256:b", leaveOut: true, words: { name: "Harbour", description: "d", version: "1.0.0" } });

  const later = { ...LOOK, ...LAST };
  const state = workflowStateOf(later, draft);
  assert.deepEqual([state.words, state.missing, state.isSame], [{ name: "Harbour", description: "d", version: "1.2.1" }, [], false]);
  assert.equal(workflowStateOf({ ...later, next: { ...LAST.next, isOtherShape: true } }, draft).words.version, "1.3.0");
  assert.deepEqual([workflowStateOf({ ...later, isSame: true }, draft).isSame, workflowStateOf({ ...later, isSame: true }, { said: { description: "better" } }).isSame], [true, false]);
  assert.deepEqual([workflowStateOf(later, { said: { version: "1.2.0" } }).missing, workflowStateOf(later, { said: { version: "2" } }).missing], [["higher"], ["version"]]);
  const order = workflowOrder(draft, later, state);
  assert.deepEqual([order.target, order.resource, order.leaveOut], [key(7), key(7).split("/")[1], false]);

  const before = globalThis.fetch;
  t2.after(() => { globalThis.fetch = before; });
  let asked;
  globalThis.fetch = async (path, init) => { asked = [path, JSON.parse(init.body)]; return new Response("{}"); };
  await keepApi.publish("/a", order);
  assert.deepEqual([asked[0], asked[1].action, asked[1].cwd, asked[1].target], ["/api/studio/workflow", "publish", "/a", key(7)]);
});

test("ST-607, P03: what is in the way is told by its place in a task, and commands stand under the task that they are of, whole and with their marks", () => {
  const places = placesOf([{ name: "task-2", field: "objective", line: 3, rule: "secret.token" }, { name: "task-1", field: "title", line: 1, rule: "private.path" }], LOOK);
  assert.deepEqual(places.map(({ title, field, line, why }) => [title, t(field), line, t(why)]), [["lamps", "What shall be done", 3, t("studio.put.rule.token")], ["wall", "Title", null, t("studio.put.rule.path")]]);
  const command = { id: "a", text: { lines: ["curl x⟦U+202E⟧"], unusual: 1 }, directory: { lines: ["w⟦U+0435⟧b"], unusual: 1 }, seconds: 60, marks: ["network"] };
  const said = text(render(StepCommands, { tasks: [{ id: "1", title: "wall", commands: [command] }, { id: "2", title: "lamps", commands: [] }] }));
  for (const words of ["wall", "curl x⟦U+202E⟧", "w⟦U+0435⟧b/", "Uses the network", "Pi still asks each time"]) assert.ok(said.includes(words), words);
  assert.ok(!said.includes("lamps"));
  const steps = render(TaskSteps, { steps: [{ id: "1", title: "wall" }, { id: "2", title: "lamps", notes: [afterText(["wall"], t), null] }] });
  assert.equal(text(steps), "1 wall 2 lamps after wall");
  assert.ok(steps.startsWith("<ol"));
  const content = { title: "a", objective: "a", priority: "normal", inputs: ["notes/a.md"], allowedChanges: ["./"], criteria: [], dependencies: [], limits: null };
  assert.match(text(render(TaskWords, { content, hasHeading: true })), /Files it needs notes\/a\.md/);
  assert.match(text(render(TaskWords, { content, commands: [command] })), /curl x⟦U\+202E⟧ w⟦U\+0435⟧b\/ up to 1 min/);
  assert.equal(errorText({ code: "INVALID_SCHEMA", message: "Words of Studio.", details: { issues: [{ pointer: "", rule: "set.fileMissing" }] } }, t).text, "This workflow cannot be used here.");
});

test("ST-607, U02: the page before several begin has them in their order, each with what it waits for and a way out, and one alone has none of that", async () => {
  const { StudioTaskStart } = await jiti.import("./StudioTaskStart.tsx");
  const noop = () => {};
  const orders = { busy: null, error: null, give: async () => null, clear: noop };
  const rows = [row("a"), waits("b", "a"), row("c")];
  const page = (tasks, several) => render(StudioTaskStart, { cwd: "/a", isLocked: false, onPreview: noop, tasks, several, orders, isShown: true, modelsKey: 0, onOpenModels: noop, onBack: noop, onBegun: noop });
  const html = page(rows, { along: new Map([["a", ["Task b"]]]), onTakeOut: noop, onGo: noop, onEdit: noop, onKeep: noop });
  assert.match(text(html), /Begin together: 3 .*One after the other 1 Task a for Task b 2 Task b after Task a 3 Task c Keep as a workflow… Begin$/);
  assert.deepEqual([...html.matchAll(/aria-label="Take out: ([^"]*)"/g)].map(([, name]) => name), ["Task b", "Task c"], "one that another needs goes with that");
  assert.match(html, /data-studio-focus="start" aria-disabled="true"/, "nothing begins before it was shown what that is");
  assert.doesNotMatch(text(page([rows[0]], null)), /One after the other|workflow/);
});
