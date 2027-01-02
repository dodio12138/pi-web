// The tasks on the page (M4-ADR-0067 to 0069): when it asks again, that a decision is sent until it has an answer and with one ID, and what the pages say.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { enMessages } = await jiti.import("@/lib/i18n/messages/en");
const { StudioCallError } = await jiti.import("./studio-client.ts");
const { isUnanswered, resumeOrders, sendOrder } = await jiti.import("./studio-orders.ts");
const { acceptTasks, pauseAfter, refreshTasks } = await jiti.import("./studio-watch.ts");
const { StudioQuestion } = await jiti.import("./StudioTaskQuestion.tsx");
const { Checks } = await jiti.import("./StudioTaskResult.tsx");
const { Now, StudioTaskPage, TaskFooter } = await jiti.import("./StudioTaskPage.tsx");
const { StudioTasks, TASK_LIST } = await jiti.import("./StudioTasks.tsx");
const view = await jiti.import("./task-view.ts");
const { errorText } = await jiti.import("./studio-view.ts");
const { MOMENTS } = await import("../../lib/studio-task-moments.ts");

const h = React.createElement;
const noop = () => {};
const render = (element) => renderToStaticMarkup(h(I18nProvider, null, element));
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const t = (name, params = {}) => { assert.ok(Object.hasOwn(enMessages, name), name); return enMessages[name].replace(/\{(\w+)\}/g, (_, param) => String(params[param])); };
const row = (moment, more) => ({
  id: "task_1", title: "Turn slower", revision: 1, moment, why: null, waits: ["asking", "result", "again"].includes(moment), lacks: [], waitsFor: [], isChecked: false, next: { attempts: 1, minutes: 60, tokens: 3_000_000 },
  attempt: { id: "attempt_1", number: 1, since: "2026-12-26T10:00:00.000Z", end: null, use: { minutes: 12.6, ofMinutes: 60, tokens: 42_000, ofTokens: 3_000_000, unknown: 0 } }, workflow: { id: "wf_1", model: "a/b", tasks: 1, isPaused: false, merge: [] }, result: null, ...more,
});
const tasks = (rows = [], more) => ({ rows, questions: [], waits: rows.filter(({ waits }) => waits).length, isMoving: false, ...more });
const lost = () => { throw new StudioCallError(0, { code: "NETWORK", message: "gone" }); };

test("ST-407: the page asks soon while something is at work, slowly when nothing is, and not at all behind a closed tab at rest", () => {
  const [rest, moving, asking] = [tasks(), tasks([], { isMoving: true }), tasks([], { questions: [{}] })];
  assert.deepEqual([rest, moving, asking, null].map((one) => [pauseAfter(one, true), pauseAfter(one, false)]), [[30_000, null], [3_000, 10_000], [5_000, 30_000], [5_000, null]]);
});

test("ST-407: one question at a time, and an older answer never takes the place of what the person has done since", async () => {
  const answers = [];
  const list = () => new Promise((resolve) => answers.push(resolve));
  const { useTasks } = await jiti.import("./studio-watch.ts");
  const shown = () => { let found; render(h(() => { found = useTasks("/w"); return null; })); return found; };
  assert.equal(shown().view, null, "the server has none");
  const [one, two] = [refreshTasks("/w", list), refreshTasks("/w", list)];
  assert.equal(answers.length, 1);
  acceptTasks("/w", tasks([row("working")]));
  answers[0](tasks([row("ready")]));
  await Promise.all([one, two]);
  const watch = await readFile(new URL("./studio-watch.ts", import.meta.url), "utf8");
  assert.match(watch, /if \(mine === turn\) set\(cwd, \{ view, error: null \}\)/);
});

test("ACTUAL ST-407, A01: a decision without an answer is sent again as it was, also by the page after a reload; a refusal is not", async (t) => {
  const kept = new Map();
  globalThis.window = { sessionStorage: { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) } };
  t.after(() => { delete globalThis.window; });
  const order = { action: "pause", workflow: "wf_1" };
  const sent = [];
  const wait = async () => {};
  const done = { isRepeated: false, view: tasks() };
  await sendOrder("/a", order, { wait, api: async (_cwd, given) => { sent.push(given); if (sent.length < 3) lost(); return done; } });
  assert.deepEqual([sent.length, new Set(sent.map(({ request }) => request)).size, sent[2].workflow], [3, 1, "wf_1"]);
  assert.deepEqual(JSON.parse(kept.get("pi-web:studio-orders")), {});
  await sendOrder("/a", order, { wait, api: async (_cwd, given) => { sent.push(given); return done; } });
  assert.notEqual(sent[3].request, sent[0].request, "another press is another decision");

  let tries = 0;
  const refuse = async () => { tries += 1; throw new StudioCallError(409, { code: "DIRTY_CONFLICT", message: "no" }); };
  await assert.rejects(sendOrder("/a", order, { wait, api: refuse }));
  assert.equal(tries, 1);
  await assert.rejects(sendOrder("/a", order, { wait, api: async () => { tries += 1; lost(); } }));
  assert.equal(tries, 6);
  const status = (code, number) => isUnanswered(new StudioCallError(number, { code, message: "" }));
  assert.deepEqual([status("NETWORK", 0), status("CANCELLED", 503), status("HTTP", 502), status("HTTP", 404), status("UNKNOWN", 500), status("DIRTY_CONFLICT", 409)], [true, true, true, false, false, false]);

  // The page before went away in the middle of one.
  kept.set("pi-web:studio-orders", JSON.stringify({ "id-of-before": { cwd: "/a", order: { ...order, request: "id-of-before" } }, "elsewhere": { cwd: "/b", order } }));
  const resumed = [];
  resumeOrders("/a", assert.fail, { wait, api: async (cwd, given) => { resumed.push([cwd, given.request]); return done; } });
  resumeOrders("/a", assert.fail, { wait, api: assert.fail });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(resumed, [["/a", "id-of-before"]]);
});

test("ST-407: every moment and every reason has words, and what went wrong does not look like a turn of the person's", () => {
  const whys = ["unmerged", "place", "unknownTree", "model", "credentials", "unseen", "noProgress", "error", "problems", "tooMany", "noTree", "noTask", "neverBegan", "otherTree", "lock", "revised", "deleted", "cancelled", "before", "notReleased", "noRoom", "dependency", "sentBack", "ended", "notMade", "byHand", "interrupted", "olderDatabase", "checkUnseen", "checks", "damaged"];
  for (const moment of MOMENTS) for (const why of [null, ...whys]) assert.ok(view.momentText(row(moment, { why }), t).length > 3, `${moment} ${why}`);
  assert.equal(view.momentText(row("again", { why: "ended", attempt: { end: { outcome: "failed", reason: "model" } } }), t), "The model gave an error");
  assert.equal(view.momentText(row("incomplete", { lacks: ["criterion", "scope"] }), t), "Still missing: how it is checked, what may be changed");
  const result = (state, obstacles = ["criteria"]) => row("result", { result: { changes: 2, obstacles, standings: [{ criterionId: "a", kind: "command", state }] } });
  assert.deepEqual([result("passed", []), result("failed"), result("couldNotRun"), result("passed", ["outside"])].map((one) => [view.momentText(one, t), view.toneOf(one)]),
    [["Changed files to look at: 2", "waiting"], ["A check has failed", "wrong"], ["A check could not run", "wrong"], ["It changed files it may not", "wrong"]]);
  assert.deepEqual([view.toneOf(row("asking")), view.toneOf(row("again", { why: "ended" })), view.toneOf(row("working"))], ["waiting", "wrong", "quiet"]);

  const { open, over } = view.groupsOf([row("ready", { id: "a" }), row("accepted", { id: "b" }), row("asking", { id: "c" }), row("working", { id: "d" }), row("givenUp", { id: "e" })]);
  assert.deepEqual([open.map((group) => group.map(({ id }) => id)), over.map(({ id }) => id)], [[["c"], ["d"], ["a"]], ["e", "b"]]);
  // More tokens are no news; another attempt, or its end, is.
  const now = row("working");
  const later = { ...now, attempt: { ...now.attempt, use: { ...now.attempt.use, tokens: 99 } } };
  assert.equal(view.changeKey(now), view.changeKey(later));
  assert.notEqual(view.changeKey(now), view.changeKey({ ...now, attempt: { ...now.attempt, end: { outcome: "finished", reason: null } } }));
  assert.equal(view.amountsText({ attempts: 3, minutes: 180, tokens: 9_000_000 }, t, "en"), "3× · 3 hr · 9.0M tokens");
  assert.deepEqual([view.timeText(0.4, "en"), view.timeText(12.6, "en"), view.timeText(90, "en")], ["24 sec", "12 min", "90 min"]);
  assert.equal(errorText({ code: "DIRTY_CONFLICT", message: "Words of Studio.", details: { issues: [{ pointer: "", rule: "task.stepNotAllowed" }] } }, t).detail, "Words of Studio.");
  assert.equal(errorText({ code: "DIRTY_CONFLICT", message: "x", details: { issues: [{ pointer: "", rule: "approval.late" }] } }, t).detail, undefined);
});

const orders = { busy: null, error: null, give: async () => null, clear: noop };
test("D-05: a last attempt that a person stopped is not told as one that ran into its limit", () => {
  const ended = (outcome, reason = null) => row("noRoom", { waits: true, next: null, workflow: null, attempt: { ...row("noRoom").attempt, end: { outcome, reason } } });
  const now = (one) => text(render(h(Now, { row: one, detail: null, orders, isAsked: false, onStop: noop })));
  const footer = (one) => text(render(h(TaskFooter, { row: one, detail: { review: null }, orders, canSendBack: false, attempt: one.attempt, onEdit: noop, onStart: noop, onSendBack: noop, onFocus: noop })));
  const [stopped, used] = [ended("cancelled"), ended("limit", "tokens")];
  assert.deepEqual([view.momentText(stopped, t), now(stopped), footer(stopped)], ["It was stopped", "It was stopped", "Its limits are used up Edit"]);
  for (const one of [used, ended("finished"), row("noRoom", { attempt: null })]) assert.deepEqual([view.momentText(one, t), footer(one)], ["Its limits are used up", "Edit"]);
});

test("ST-407, RT03: a question shows all of its command, and nothing can be pressed before it has stood there for a moment", () => {
  const question = { id: "op_1", task: "task_1", digest: "sha256:x", number: 2, askedAt: new Date().toISOString(), text: { lines: ["curl a⟦U+000A⟧", "rm -rf <b>"], unusual: 1 }, directory: { lines: ["web"], unusual: 0 }, seconds: 120, marks: ["network"], mayRepeat: false };
  const html = render(h(StudioQuestion, { question, orders, cwd: "/a", onAnswered: noop }));
  const said = text(html);
  for (const words of ["curl a⟦U+000A⟧", "rm -rf <b>", "web/", "Command 2 of this run", "Uses the network", "Characters shown by their number: 1", "up to 2 min"]) assert.ok(said.includes(words), words);
  assert.ok(!said.includes("Allow in this run"), "no button for what Studio would refuse");
  assert.ok(render(h(StudioQuestion, { question: { ...question, marks: [], mayRepeat: true }, orders, cwd: "/a", onAnswered: noop })).includes("Allow in this run"));
  const buttons = [...html.matchAll(/<button\b[^>]*>/g)].map(([tag]) => tag);
  assert.ok(buttons.length === 2 && buttons.every((tag) => tag.includes('aria-disabled="true"')));
  assert.ok(!html.includes("autofocus"));
});

test("ST-407, U02: checks say what is known of them, and only what can be done has a button", () => {
  const check = (id, kind, state, more) => ({ id, kind, state, description: `Name ${id}`, command: null, endedAt: null, exitCode: null, end: null, seconds: null, note: null, hasOutput: false, altered: [], failedBefore: 0, isOutdated: false, ...more });
  const review = { attempt: "attempt_1", digest: "sha256:x", commit: "abc", hasRoom: true, checks: [check("a", "command", "passed", { hasOutput: true }), check("b", "command", "failed", { exitCode: 3 }), check("c", "command", "couldNotRun", { end: "notStarted" }), check("d", "manual", "open"), check("e", "command", "couldNotRun", { end: "altered", altered: ["src/x.js"] })] };
  const html = render(h(Checks, { cwd: "/a", review, orders, revision: 1, canDecide: true }));
  const said = text(html);
  for (const words of ["Passed", "Exit code 3", "There is no such program", "It changed the files it was checking", "src/x.js", "It does not", "It does"]) assert.ok(said.includes(words), words);
  const again = [...html.matchAll(/aria-label="Run it again: ([^"]*)"/g)].map(([, name]) => name);
  assert.deepEqual(again, ["Name b", "Name c", "Name e"]);
  assert.ok(!/<button/.test(render(h(Checks, { cwd: "/a", review: { ...review, checks: [review.checks[3]] }, orders, revision: 1, canDecide: false }))), "after it was decided nothing is left to press");
  assert.equal(view.obstacleText(review.checks, ["criteria"], t), "Failed: Name b +3");
  assert.equal(view.obstacleText([review.checks[3]], ["criteria"], t), "Yours to judge: Name d");
  assert.equal(view.obstacleText([review.checks[0]], [], t), null);
});

test("ST-605, P03: a check says what it runs, beside its description when that says something else", () => {
  const said = (description, line) => {
    const check = { id: "a", kind: "command", state: "failed", description, command: { lines: [line], unusual: 0 }, endedAt: null, exitCode: 1, end: null, seconds: null, note: null, hasOutput: false, altered: [], failedBefore: 0, isOutdated: false };
    return text(render(h(Checks, { cwd: "/a", review: { attempt: "attempt_1", digest: "sha256:x", commit: "abc", hasRoom: true, checks: [check] }, orders, revision: 1, canDecide: true })));
  };
  assert.match(said("npm test", "node other.js"), /npm test Exit code 1 node other\.js$/);
  assert.match(said("npm tеst", "npm t⟦U+0435⟧st"), /npm t⟦U\+0435⟧st$/, "a letter that passes for another");
  // Only quoted in another way.
  for (const [description, line] of [["npm test", "npm test"], ["node a=b", "node 'a=b'"]]) assert.match(said(description, line), new RegExp(`${description} Exit code 1$`));
});

test("ST-407: at work it says since when and how much is used, and that not all is known", () => {
  const page = (one) => text(render(h(StudioTaskPage, { cwd: "/a", row: one, questions: [], isShown: true, onBack: noop, onEdit: noop, onStart: noop, onFocus: noop })));
  const known = row("working");
  assert.match(page(known), /Pi is at work .*12 min of 60 min Tokens 42k of 3\.0M/);
  assert.match(page({ ...known, attempt: { ...known.attempt, use: { ...known.attempt.use, unknown: 1 } } }), /42k \+ \? of 3\.0M/);
  // What it did last, and when: without that, long work looks like none.
  const doing = (step, askedAt = null) => page({ ...known, attempt: { ...known.attempt, step, askedAt } });
  const at = new Date(Date.now() - 3 * 60_000).toISOString();
  assert.match(doing({ tool: "edit", what: "game/x.gd", at }, at), /Write game\/x\.gd 3\S* min\S* ago Waiting for the model Time/);
  assert.match(doing({ tool: "bash", what: "npm test", at }), /Run npm test 3\S* min\S* ago Time/);
  assert.match(doing({ tool: "grep", what: null, at }), /Search 3\S* min\S* ago Time/);
  assert.match(doing(null, at), /Waiting for the model 3\S* min\S* ago Time/);
  assert.doesNotMatch(doing(null), /Waiting|Write/);
  assert.match(page(row("stopUnknown", { waits: true })), /Not known whether it has stopped/);
  // The line comes whole from the server, and stands there only as long as the task is stuck.
  const now = (one, command) => text(render(h(Now, { row: one, detail: { command, content: { dependencies: [] } }, orders, isAsked: false, onStop: noop })));
  const stuck = row("stuck", { why: "unknownTree", waits: true });
  assert.match(now(stuck, "npm --prefix '/a b' run x"), /This needs the command line: npm --prefix '\/a b' run x/);
  assert.doesNotMatch(now(stuck, null) + now(row("working"), "npm x"), /command line/);
  assert.match(text(render(h(StudioTasks, { cwd: "/none", place: TASK_LIST, isShown: true, onPlace: noop, onFocus: noop, onAnnounce: noop }))), /Reading|Loading/);
});
