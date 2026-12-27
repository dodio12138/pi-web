// Chats and tasks that know each other, on the page (M5-ADR-0074).
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { AddFirst, FirstTasks, FromPassage, RunChats, lacksChat } = await jiti.import("./StudioTaskLinks.tsx");
const { StudioTaskForm } = await jiti.import("./StudioTaskForm.tsx");
const { taskOfRun } = await jiti.import("./task-view.ts");
const { circleIn, contentOf, draftOf, isDirty, keepMine, newTaskDraft, withFirst, withoutFirst } = await jiti.import("./task-form.ts");
const { askStudio, takeAsk } = await jiti.import("./studio-ask.ts");

const noop = () => {};
const render = (type, props) => renderToStaticMarkup(React.createElement(I18nProvider, null, React.createElement(type, props)));
const text = (html) => html.replace(/<title>[^<]*<\/title>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const row = (id, moment, more) => ({ id, title: `Task ${id}`, moment, why: null, waits: false, lacks: [], waitsFor: [], attempts: [], attempt: null, workflow: null, result: null, ...more });
const requires = (...ids) => ids.map((taskId) => ({ taskId, type: "requires" }));
const content = (more) => ({ title: "a", priority: "normal", objective: "a", inputs: [], allowedChanges: ["./"], dependencies: [], limits: { attempts: 3, minutes: 180, tokens: 9_000_000 }, criteria: [{ criterionId: "look", kind: "manual", description: "Smooth" }], ...more });

test("ST-504: each attempt leads to its chat, and one that is gone says so and leads nowhere", () => {
  const chats = [{ attempt: "a1", number: 1, session: "s1" }, { attempt: "a2", number: 2, session: "s/2" }];
  const at = (moment, id, end = null) => row("x", moment, { attempt: { id, end } });
  const shown = (detail, of) => render(RunChats, { detail, row: of, onOpen: noop });
  const both = shown({ chats, gone: ["s1"] }, at("result", "a2", {}));
  assert.equal(text(both), "Pi's chat Attempt 1: not there any more Attempt 2");
  assert.deepEqual([...both.matchAll(/href="([^"]*)"/g)].map(([, href]) => href), ["?session=s%2F2"]);
  assert.equal(text(shown({ chats: chats.slice(0, 1) }, at("result", "a1", {}))), "Pi's chat");
  assert.equal(shown({ chats: [] }, at("ready", "a1", {})), "");
  // Pi writes the file with its first message: until then there is nothing to say, and the page looks again.
  const beginning = { chats: chats.slice(0, 1), gone: ["s1"] };
  assert.equal(shown(beginning, at("working", "a1")), "");
  assert.deepEqual([lacksChat(at("working", "a1"), beginning), lacksChat(at("working", "a1"), { chats: [] }), lacksChat(at("asking", "a1"), { chats, gone: [] }), lacksChat(at("result", "a1", {}), beginning), lacksChat(row("x", "ready"), { chats: [] })], [true, true, false, false, false]);
  const from = (isGone) => render(FromPassage, { origin: { session: "s1", entry: "e" }, isGone, onOpen: noop });
  assert.deepEqual([text(from(false)), text(from(true)), from(true).includes("href")], ["A passage of a chat", "A passage of a chat: not there any more", false]);
});

test("ST-504: a passage becomes a draft of its own, beside any other, and is asked for once", () => {
  const draft = newTaskDraft({ text: "Ring a bell\nonce", session: "s", entry: null });
  assert.deepEqual([draft.form.objective, draft.origin, isDirty(draft), draft.base], ["Ring a bell\nonce", { session: "s", entry: null }, true, null]);
  assert.notEqual(newTaskDraft().id, draft.id);
  assert.ok(!("origin" in newTaskDraft()) && !isDirty(newTaskDraft()));
  assert.ok(!("origin" in contentOf(draft.form).content));
  const ask = { cwd: "/a", task: "x" };
  askStudio(ask);
  assert.deepEqual([takeAsk({ ...ask }), takeAsk(ask), takeAsk(ask)], [false, true, false]);
});

test("ST-504: what comes first is added and taken out, and nothing else of the task changes by that", () => {
  const begun = draftOf({ id: "me", revision: 1, content: content({ dependencies: [{ taskId: "t1", type: "consumes", artifactKind: "patch" }], inputs: ["a.png"] }) });
  const form = withFirst(begun.form, "t2");
  assert.deepEqual(contentOf(form).content.dependencies, [{ taskId: "t1", type: "consumes", artifactKind: "patch" }, { taskId: "t2", type: "requires" }]);
  assert.deepEqual(withoutFirst(form, "t2"), begun.form);
  // Somebody has changed its priority meanwhile: that stays theirs.
  const both = keepMine({ ...begun, form }, { revision: 2, content: content({ dependencies: [{ taskId: "t1", type: "consumes", artifactKind: "patch" }], priority: "high" }) });
  assert.deepEqual([both.form.rest.priority, both.form.rest.inputs, both.form.rest.dependencies.length], ["high", [], 2]);
  const circle = { code: "DIRTY_CONFLICT", message: "", details: { issues: [{ pointer: "/dependencies/1/taskId", rule: "dependency.cycle" }] } };
  assert.deepEqual([circleIn(circle, requires("a", "b")), circleIn({ code: "NETWORK", message: "" }, requires("a", "b")), circleIn({ ...circle, details: { issues: [{ pointer: "/dependencies/1/taskId", rule: "dependency.notInProject" }] } }, requires("a", "b"))], ["b", null, null]);
});

test("ST-504: it does not look as if it could begin while it waits, and the form names who waits for whom", () => {
  const orders = { busy: null, error: null, give: noop, clear: noop };
  const form = (dependencies, rows, more) => {
    const { id, ...draft } = draftOf({ id: "me", revision: 1, content: content({ dependencies: requires(...dependencies) }) });
    return render(StudioTaskForm, { draft: { id, ...draft }, rows: [row("me", "ready"), ...rows], theirs: null, orders, isShown: true, onChange: noop, onBack: noop, onDiscard: noop, onKeepMine: noop, onSave: noop, onFocus: noop, ...more });
  };
  const begins = (html) => text(html).includes("Begin…");
  assert.equal(begins(form([], [])), true);
  assert.ok(!text(form([], [])).includes("Do first"), "with no other task there is nothing to choose");
  assert.equal(begins(form(["b"], [row("b", "accepted")])), true);
  for (const rows of [[row("b", "result")], [], [row("b", "accepted"), row("c", "ready")]]) assert.equal(begins(form(rows.length === 2 ? ["b", "c"] : ["b"], rows)), false);
  const waits = form(["b"], [row("b", "accepted")], { rows: [row("me", "waitsFor", { waitsFor: [{ id: "b", title: "Task b", reason: "noArtifact" }] }), row("b", "accepted")] });
  assert.equal(begins(waits), false, "Studio says what is not there");
  const error = { code: "DIRTY_CONFLICT", message: "x", details: { issues: [{ pointer: "/dependencies/0/taskId", rule: "dependency.cycle" }] } };
  assert.match(text(form(["b"], [row("b", "waitsFor")], { orders: { ...orders, error } })), /“Task b” waits for this one already\./);

  const list = render(FirstTasks, { dependencies: requires("b", "gone"), rows: [row("b", "working")], onGo: noop });
  assert.equal(text(list), "Task b Pi is at work A task that was deleted");
  assert.equal([...list.matchAll(/<button/g)].length, 1, "nothing leads to one that is gone");
  const add = (rows, dependencies = []) => render(AddFirst, { task: "me", dependencies, rows, onAdd: noop });
  assert.deepEqual([add([row("me", "ready")]), add([row("me", "ready"), row("b", "ready")], requires("b")), add([row("b", "givenUp")])], ["", "", ""]);
  assert.match(text(add([row("b", "accepted")])), /A task that comes first/);
});

test("ST-504: the chat of a run leads to its task, also after another attempt, and any other chat to none", () => {
  const view = { rows: [row("x", "accepted", { attempts: ["a1", "a2"] }), row("y", "ready")], questions: [], waits: 0, isMoving: false };
  assert.deepEqual(["a1", "a2", "a3"].map((attempt) => taskOfRun(view, attempt)?.id), ["x", "x", undefined]);
  assert.equal(taskOfRun(null, "a1"), undefined);
});
