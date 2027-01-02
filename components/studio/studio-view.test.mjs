import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";
import { binding, change, conflict, decision, failedPreview, key, operation, preview, project, release, target } from "./__fixtures__/previews.mjs";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const view = await jiti.import("./studio-view.ts");
const { previewWithChoices, StudioCallError } = await jiti.import("./studio-client.ts");
const { enMessages } = await jiti.import("@/lib/i18n/messages/en");
const t = (name, params = {}) => enMessages[name].replace(/\{(\w+)\}/g, (_, param) => String(params[param]));

const unreachable = { code: "SOURCE_UNAVAILABLE", message: "gone", details: { reason: "unreachable" } };
const busy = { code: "SOURCE_UNAVAILABLE", message: "busy", details: { reason: "busy" } };
const badChoice = { code: "PLAN_INVALID", message: "A choice does not fit.", details: { issues: [{ pointer: "/a", rule: "choice.noConflict" }] } };

test("each state of a folder is one of the tab's", () => {
  const cases = [
    [[null, null, null], "noFolder"], [["/g", null, null], "loading"], [["/g", { state: "none" }, null], "none"],
    [["/g", { state: "unregistered" }, null], "unregistered"], [["/g", { state: "otherStudio" }, null], "otherStudio"],
    [["/g", project([]), null], "ready"], [["/g", project([], { state: "elsewhere" }), null], "ready"],
    [["/g", null, unreachable], "studioGone"], [["/g", null, busy], "failed"], [["/g", project([]), busy], "ready"], [["/g", project([]), unreachable], "studioGone"],
  ];
  for (const [given, expected] of cases) assert.equal(view.gateOf(...given), expected, expected);
});

test("what waits is counted by the rows a person sees, not by what comes along with them", () => {
  const bindings = [binding(1, { lockedVersion: null }), binding(2)];
  const along = preview({ changes: [change(1), change(3, "added", { direct: false })] });
  assert.equal(view.waitingCount(along, bindings), 1);
  assert.equal(view.waitingCount(null, bindings), 1, "without a preview, what was never applied");
  assert.equal(view.waitingCount(preview(), [binding(1)]), 0);
  assert.equal(view.waitingCount(preview({ plan: { operations: [operation("a.png", "create", "bind_2")] } }), [binding(1), binding(2)]), 1, "a file that is gone");
  assert.equal(view.waitingCount(preview({ plan: { conflicts: [conflict("a", { bindingId: "bind_2" })] } }), [binding(1), binding(2)]), 1, "a file that somebody changed");
  assert.equal(view.waitingCount(preview({ changes: [change(1), change(9, "removed", { direct: false })] }), [binding(1, { lockedVersion: null })]), 2, "a removed one has a row, too");
  assert.equal(view.waitingCount(preview({ plan: { isCurrent: false } }), [binding(1)]), 1, "only Studio's own records");
  // The preview of a moment ago does not know the new binding.
  assert.equal(view.waitingCount(preview(), [binding(1), binding(2, { lockedVersion: null })]), 1);
  const damaged = preview({ plan: { isCurrent: false, directories: [{ instanceId: "i2", directory: "x", state: "damaged" }] }, instances: [{ instanceId: "i2", ...target(2) }] });
  assert.deepEqual([...view.waitingKeys(damaged, [binding(1), binding(2)])], [key(2)]);
});

test("a row says only what is out of the ordinary", () => {
  const names = new Map([[key(1), "一"], [key(2), "Two"]]);
  const newer = { version: "2.0.0", isInRange: false };
  const [first, pinned, gone] = view.bindingRows([
    binding(1, { lockedVersion: null, bestVersion: "1.4.0", newer }), binding(2, { updateMode: "pinned", newer }), binding(3, { slug: null, name: null, kind: null }),
  ], preview({ changes: [change(1, "added", { to: "1.2.0" })] }), names);
  assert.deepEqual([first.name, first.version, first.isWaiting, first.newer], ["一", "1.2.0", true, newer], "the version that will come, not the best there is");
  assert.deepEqual([pinned.version, pinned.isWaiting, pinned.newer], ["1.0.0", false, null], "a pinned one is to stay");
  assert.deepEqual([gone.isUnreadable, gone.name], [true, "res_00000000"]);
  assert.deepEqual(view.removedKeys(preview({ changes: [change(5, "removed", { direct: false }), change(1, "removed")] }), [binding(1)]), [key(5)]);
});

test("the preview names each permission and unknown license of what is new once, and nothing of what was there", () => {
  const { resources, permissions, unknownLicenses } = view.summaryOf(preview({
    changes: [change(3, "removed", { from: "1.0.0" }), change(2, "added", { direct: false }), change(1, "upgraded", { from: "1.0.0", to: "2.0.0" })],
    releases: [
      release(1, { permissionsRequested: ["project.read"] }), release(2, { permissionsRequested: ["project.read", "git.push"], license: { status: "unknown" } }),
      release(4, { permissionsRequested: ["secret.use"], license: { status: "unknown" } }),
    ],
  }), new Map([[key(1), "One"], [key(2), "Two"], [key(3), "Three"]]));
  assert.deepEqual(resources.map(({ name, change: kind }) => [name, kind]), [["One", "upgraded"], ["Three", "removed"], ["Two", "added"]], "what was asked for first");
  assert.deepEqual(permissions, [{ name: "project.read", resources: ["Name 1", "Name 2"] }, { name: "git.push", resources: ["Name 2"] }]);
  assert.deepEqual(unknownLicenses, ["Name 2"]);
});

test("files go by folder, each before those inside it", () => {
  const items = ["b/x", "a/z/1", "a/2", "top", "a/1"].map((path) => ({ path }));
  assert.deepEqual(view.byFolder(items).map(({ folder, items: found }) => [folder, found.map(({ path }) => path)]), [["", ["top"]], ["a", ["a/2", "a/1"]], ["a/z", ["a/z/1"]], ["b", ["b/x"]]]);
  assert.deepEqual(view.countKinds([operation("a"), operation("b", "remove"), operation("c")]), [["create", 2], ["remove", 1]]);
});

test("a conflict keeps its row once it is decided, and says when the choice does not work out", () => {
  const { plan } = preview({ plan: {
    conflicts: [conflict("b"), conflict("dir", { rule: "file.directory" }), conflict("a.studio-new.png", { rule: "file.exists" }), conflict("long", { rule: "path.tooLong", choice: "replace" }), conflict("gone", { isWanted: false })],
    decisions: [decision("a.png", "beside", { beside: "a.studio-new.png" }), decision("c", "keep"), decision("given-back", "replace", { rule: "file.kept" })],
  } });
  const rows = view.conflictRows(plan);
  assert.deepEqual(rows.map(({ path }) => path), ["a.png", "b", "c", "dir", "gone", "long"], "the place beside has no row of its own, and a file that was given back is no conflict");
  const row = Object.fromEntries(rows.map((item) => [item.path, item]));
  assert.deepEqual(row["a.png"].problem, { rule: "file.exists", path: "a.studio-new.png" });
  assert.deepEqual([row.long.isBlocked, row.long.problem.path, row.dir.isBlocked], [false, "long", true]);
  assert.deepEqual(["keep", "replace", "beside"].map((choice) => view.canChoose(row.gone, choice)), [true, true, false], "nothing to put beside a file that is no longer wanted");
  assert.equal(view.canChoose(row.dir, "keep"), false);

  const choices = new Map([["a.png", "beside"], ["c", "keep"], ["long", "replace"]]);
  assert.equal(view.undecidedCount(rows, choices), 5, "all but c");
});

test("one choice for a folder goes to those files that can have it", () => {
  const rows = view.conflictRows(preview({ plan: { conflicts: [conflict("a"), conflict("b", { isWanted: false }), conflict("c", { rule: "file.link" })] } }).plan);
  const chosen = view.chooseFor(new Map([["b", "keep"], ["z", "keep"]]), rows, "beside");
  assert.deepEqual([...chosen], [["b", "keep"], ["z", "keep"], ["a", "beside"]]);
  assert.equal(view.sharedChoice(chosen, rows.slice(0, 2)), null);
  assert.equal(view.sharedChoice(view.chooseFor(chosen, rows, "replace"), rows.slice(0, 2)), "replace");
  assert.equal(view.sharedChoice(new Map(), rows), null);
});

test("of earlier choices those stay that the project still has a use for", async () => {
  const now = preview({ plan: { conflicts: [conflict("a"), conflict("b", { isWanted: false })] } });
  const before = new Map([["a", "keep"], ["b", "beside"], ["old", "replace"]]);
  assert.deepEqual([...view.fittingChoices(before, now.plan)], [["a", "keep"]]);
  assert.equal(view.fittingChoices(before, null).size, 0);

  const asked = [];
  const ask = (answer) => async (request) => { asked.push(request.choices ?? null); return answer(request); };
  const refuse = () => { throw new StudioCallError(422, badChoice); };
  const { choices } = await previewWithChoices("/g", { mode: "install" }, before, ask((request) => (request.choices?.beside.length ? refuse() : now)));
  assert.deepEqual([...choices], [["a", "keep"]]);
  assert.deepEqual(asked, [{ keep: ["a"], replace: ["old"], beside: ["b"] }, null, { keep: ["a"], replace: [], beside: [] }]);

  asked.length = 0;
  await previewWithChoices("/g", { mode: "install" }, new Map([["old", "keep"]]), ask((request) => (request.choices ? refuse() : now)));
  assert.equal(asked.length, 2, "with none left there is nothing more to ask");

  // Changed once more in between: the plain preview is better than an error.
  const bare = await previewWithChoices("/g", { mode: "install" }, before, ask((request) => (request.choices ? refuse() : now)));
  assert.deepEqual([bare.preview, bare.choices.size], [now, 0]);
  await assert.rejects(previewWithChoices("/g", { mode: "install" }, before, async () => { throw new StudioCallError(503, unreachable); }), /gone/, "any other error is one");
});

test("an error is in the reader's words by its rule, reason or code, with Studio's own where they say more", () => {
  const text = (error) => view.errorText(error, t);
  assert.deepEqual(text(busy), { text: enMessages["studio.error.busy"] });
  assert.deepEqual(text({ code: "UNSATISFIABLE", message: "There is: 1.0.0", details: { reason: "version" } }), { text: enMessages["studio.error.unsatisfiable"], detail: "There is: 1.0.0" });
  assert.equal(text({ code: "DIRTY_CONFLICT", message: "x", details: { issues: [{ pointer: "", rule: "bindings.handWritten" }] } }).text, enMessages["studio.error.handWritten"]);
  assert.equal(text({ code: "UNSUPPORTED_CAPABILITY", message: "x", details: { capability: "file.text" } }).text, enMessages["studio.error.notText"]);
  assert.deepEqual(text({ code: "UNSUPPORTED_VERSION", message: "Newer than this.", details: {} }), { text: "Newer than this." }, "no key: as Studio says it");
  assert.deepEqual(text({ code: "HTTP", message: "HTTP 502" }), { text: enMessages["studio.error.http"], detail: "HTTP 502" });
  const wrong = (rule) => text({ code: "INVALID_SCHEMA", message: "The data does not match.", details: { issues: [{ pointer: "", rule }] } });
  assert.deepEqual([wrong("path.dotComponent").text, wrong("range.notNodeSemver").text, wrong("schema.type").text], ["studio.error.path", "studio.error.range", "studio.error.invalid"].map((name) => enMessages[name]));
  assert.deepEqual(text({ code: "constructor", message: "" }), { text: "constructor" });
});

test("only what was shown and is not so any more is stale", () => {
  assert.deepEqual([{ code: "PLAN_STALE", message: "" }, { code: "DIRTY_CONFLICT", message: "" }, badChoice].map(view.isStaleError), [true, true, true]);
  assert.deepEqual([busy, { code: "PLAN_INVALID", message: "", details: { issues: [{ pointer: "", rule: "mount.collision" }] } }].map(view.isStaleError), [false, false]);
});

test("notes of one kind are one line, and those that nothing follows from are none", () => {
  const notes = view.notesOf(preview({
    plan: { notes: [{ code: "emptyDirectoryLeftOut", path: "a" }, { code: "emptyDirectoryLeftOut", path: "b" }, { code: "noRecords" }, { code: "copyChanged", path: ".studio/resources/x/a.md" }] },
    diagnostics: [{ code: "optionalWithoutFeature", resource: target(1) }, { code: "releaseNotCurrent", resource: target(1) }],
  }), new Map([[key(1), "One"]]));
  assert.deepEqual(notes, [{ code: "emptyDirectoryLeftOut", count: 2, names: ["a", "b"] }, { code: "noRecords", count: 1, names: [""] }, { code: "copyChanged", count: 1, names: [".studio/resources/x/a.md"] }, { code: "releaseNotCurrent", count: 1, names: ["One"] }]);
  for (const { code } of notes) assert.ok(enMessages[`studio.note.${code}`], code);
  assert.equal(view.someNames(["a", "b", "a", "c", "d", ""]), "a, b, c +1");
});

test("why nothing fits is said with names and ranges", () => {
  const explanation = {
    blockedBy: [], minimal: true, roots: [{ bindingId: "b", target: target(1), range: "^1.0.0", matching: ["1.0.0"] }, { bindingId: "c", target: target(2), range: "^9.0.0", matching: [] }],
    facts: [{ type: "conflict", owner: target(1), versions: ["1.0.0"], target: target(2), range: "*", matching: [] }, { type: "excluded", owner: target(2), versions: ["1.0.0"], rule: "policy", reason: "revoked" }],
  };
  const names = new Map([[key(1), "One"], [key(2), "Two"]]);
  assert.deepEqual(view.reasonsOf(failedPreview({ code: "UNSATISFIABLE" }, { explanation }).result, names, t), [
    "The project wants One ^1.0.0: 1.0.0", "The project wants Two ^9.0.0, and there is no such version", "One does not go with Two *", "Two 1.0.0 cannot be used: revoked",
  ]);
  assert.deepEqual(view.reasonsOf(failedPreview({ code: "X" }, { explanation: { ...explanation, cycle: [{ resource: target(1) }, { resource: target(2) }, { resource: target(1) }] } }).result, names, t), ["One → Two → One"]);
  assert.deepEqual(view.reasonsOf(preview().result, names, t), []);
});

test("a release's files are a tree with folders first, each with its number of files", () => {
  const file = (path) => ({ type: "file", path, sizeBytes: 1, executable: false, blobDigest: "" });
  const [assets, empty, readme] = view.treeOf({ schemaVersion: 1, entries: [file("README.md"), file("assets/a/1.png"), file("assets/2.png"), { type: "directory", path: "empty" }] });
  assert.deepEqual([assets.name, assets.files, assets.children.map(({ name, files }) => [name, files])], ["assets", 2, [["a", 1], ["2.png", 1]]]);
  assert.deepEqual([empty.name, empty.children, empty.files, readme.name, readme.children], ["empty", [], 0, "README.md", undefined]);
  assert.equal(view.folderName("C:\\games\\one\\"), "one");
  assert.equal(view.folderName("/"), "/");
  assert.deepEqual([" ./art/hero/ ", "art\\hero", "../out", "/", "/abs/"].map(view.typedFolder), ["art/hero", "art/hero", "../out", "/", "/abs"], "written another way, never another place");
});
