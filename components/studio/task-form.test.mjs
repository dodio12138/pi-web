// What the form makes of a task, and a task of it (M4-ADR-0067): nothing that it does not show is lost, and nothing is run otherwise than it reads.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { taskContent } from "../../packages/studio-core/src/execution/task-content.ts";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { addCheck, contentOf, draftOf, emptyForm, formOf, isComplete, isDirty, keepMine, keepWritten, KEPT_MS, newTaskDraft, titleOf, withLine, withoutTitle, wordsOf, writtenFor } = await jiti.import("./task-form.ts");

const content = (more) => ({ title: "Turn slower", priority: "high", objective: "Turn slower\n\nNine seconds.", inputs: ["art/ref.png"], allowedChanges: ["src/", "README.md"], dependencies: [{ taskId: "task_x", type: "requires" }], limits: { attempts: 2, minutes: 30, tokens: 5000 }, criteria: [
  { criterionId: "look", kind: "manual", description: "Smooth" }, { criterionId: "t", kind: "command", description: "All of them", run: ["node", "-e", "a\nb 'c' $d *"], directory: "web", timeoutSeconds: 7 }, { criterionId: "f", kind: "file", description: "There", path: "out.txt" },
], ...more });

test("ST-407: a task that nobody changes stays as it is, in every field and in its order", () => {
  for (const task of [content(), content({ allowedChanges: ["./"], title: "Another title", criteria: [] }), content({ allowedChanges: ["./", "x"] })]) {
    const { content: back, problems } = contentOf(formOf(task));
    assert.deepEqual([back, problems], [task, []]);
  }
  // Without limits, which only the command line can write, it gets the usual ones.
  assert.deepEqual(contentOf(formOf(content({ limits: null }))).content.limits, { attempts: 3, minutes: 180, tokens: 9_000_000 });
  assert.deepEqual([formOf(content()).title, formOf(content({ title: "Mine" })).title], [null, "Mine"], "a title of its own is shown");
  assert.deepEqual([titleOf("\n  one  \ntwo"), titleOf("字".repeat(300)).length, titleOf("")], ["one", 120, ""]);
  assert.deepEqual([withoutTitle(content()), withoutTitle(content({ title: "Mine" })), withoutTitle({ title: "a", objective: "a" })], ["Nine seconds.", content().objective, ""]);
});

test("ST-407: what is written becomes a task that Studio takes, and what needs a shell is refused at its line", () => {
  const form = { ...emptyForm(), objective: "  Ring a bell\nonce  ", scope: " ./src/ \nassets\\bell.ogg\n\nsrc/" };
  form.checks = addCheck(addCheck(addCheck(form.checks, "command"), "manual"), "command");
  assert.deepEqual(form.checks.map(({ id }) => id), ["check-1", "look-1", "check-2"]);
  form.checks = form.checks.map((row) => (row.id === "check-1" ? { ...row, line: "npm test -- 'a b'", directory: "./web/" } : row.id === "look-1" ? { ...row, text: " Loud enough " } : row));
  const { content: made, problems } = contentOf(form);
  assert.deepEqual(problems, []);
  assert.deepEqual([made.title, made.objective, made.allowedChanges], ["Ring a bell", "Ring a bell\nonce", ["src/", "assets/bell.ogg"]]);
  assert.deepEqual(made.criteria, [{ criterionId: "check-1", kind: "command", description: "npm test -- 'a b'", run: ["npm", "test", "--", "a b"], directory: "web", timeoutSeconds: 600 }, { criterionId: "look-1", kind: "manual", description: "Loud enough" }], "an empty row says nothing");
  assert.equal(taskContent({ schemaVersion: 1, ...made }).title, "Ring a bell");
  assert.deepEqual(addCheck(form.checks.slice(1), "command").at(-1).id, "check-1", "a name that is free again");

  assert.deepEqual([wordsOf("a 'b*' \"$\""), wordsOf("a \"*.js\"")], [["a", "b*", "$"], ["a", "*.js"]]);
  for (const line of ["a && b", "a | b", "a > b", "a $HOME", "a `b`", "a $(b)", "X=1 a", "a *.js", "a src/?.js", "a 'b", "a; b", "a &", "", "   "]) assert.equal(wordsOf(line), null, line);
  const wrong = contentOf({ ...form, objective: " ", scope: "../x", checks: [{ ...form.checks[0], line: "a && b" }], limits: { attempts: "0", minutes: "many", tokens: "9 000 000" } });
  assert.deepEqual(wrong.problems, [{ field: "objective" }, { field: "scope" }, { field: "check", id: "check-1" }, { field: "attempts" }, { field: "minutes" }]);
  for (const scope of ["/etc", "a/../b", "C:\\x", "a//b"]) assert.deepEqual(contentOf({ ...form, scope }).problems, [{ field: "scope" }], scope);
  assert.deepEqual([isComplete({ content: made, problems }), isComplete(contentOf({ ...form, checks: [] })), isComplete(contentOf({ ...form, scope: "" })), isComplete(wrong)], [true, false, false, false]);
});

test("ST-605: another command does not keep what was said of the one before", () => {
  const form = formOf(content());
  const of = (checks) => contentOf({ ...form, checks }).content.criteria[1];
  assert.equal(of(form.checks).description, "All of them");
  const { description, run, directory } = of(form.checks.map((row) => (row.kind === "command" ? withLine(row, "npm run 'a b'") : row)));
  assert.deepEqual([description, run, directory], ["npm run 'a b'", ["npm", "run", "a b"], "web"]);
});

test("ST-407: words on their way outlive the tab, and never go over what somebody else has written", (t) => {
  const kept = new Map();
  const storage = { get length() { return kept.size; }, key: (index) => [...kept.keys()][index] ?? null, getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => { if (storage.isFull) throw new Error("full"); kept.set(key, value); }, removeItem: (key) => { kept.delete(key); } };
  globalThis.window = { localStorage: storage };
  t.after(() => { delete globalThis.window; });
  const draft = newTaskDraft();
  assert.match(draft.id, /^task_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(isDirty(draft), false);
  const mine = { ...draft, form: { ...draft.form, objective: "half a" } };
  assert.equal(keepWritten("draft", "/a", mine.id, mine), true);
  keepWritten("note", "/a", "op_1", "因为");
  assert.deepEqual([[...writtenFor("draft", "/a")], [...writtenFor("draft", "/b")], [...writtenFor("note", "/a")]], [[[mine.id, mine]], [], [["op_1", "因为"]]]);
  keepWritten("draft", "/a", mine.id, null);
  assert.equal(writtenFor("draft", "/a").size, 0);
  // Too old, or no longer to be read: neither is in the way of the rest.
  kept.set("pi-web:studio-task:draft:old", JSON.stringify({ at: Date.now() - KEPT_MS - 1, cwd: "/a", value: 1 }));
  kept.set("pi-web:studio-task:draft:bad", "{");
  kept.set("pi-web:studio-task:draft:good", JSON.stringify({ at: Date.now(), cwd: "/a", value: 2 }));
  assert.deepEqual([...writtenFor("draft", "/a")], [["good", 2]]);
  assert.ok(!kept.has("pi-web:studio-task:draft:old"));
  storage.isFull = true;
  assert.equal(keepWritten("draft", "/a", "x", 1), false);

  // Changed elsewhere since: only what the person touched is theirs.
  const begun = draftOf({ id: "task_x", revision: 1, content: content() });
  const touched = { ...begun, form: { ...begun.form, objective: "Turn slower\n\nTwelve." } };
  const now = { revision: 4, content: content({ objective: "Turn slower\n\nTen.", allowedChanges: ["lib/"], priority: "low" }) };
  const both = keepMine(touched, now);
  assert.equal(both.base, 4);
  const { content: written } = contentOf(both.form);
  assert.deepEqual([written.objective, written.allowedChanges, written.priority], ["Turn slower\n\nTwelve.", ["lib/"], "low"]);
  assert.equal(isDirty(both), true);
});
