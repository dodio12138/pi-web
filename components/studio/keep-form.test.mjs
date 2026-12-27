// ST-505, U02: what the page makes of a look and of what the person says: what is still missing, what would be sent, and that it is sent once.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const { StudioCallError } = await jiti.import("./studio-client.ts");
const form = await jiti.import("./keep-form.ts");
const { byFile, foldersAbove, isWorthKeeping, keptDrafts, newKeepDraft, orderOf, pickOf, pickOfIgnored, publishDraft, ruleKey, stateOf, toggleFiles, togglePath, togglePick, writeDraft } = form;
const { enMessages } = await jiti.import("@/lib/i18n/messages/en");

const file = (path, sizeBytes = 1) => ({ type: "file", path, blobDigest: `sha256:${path}`, sizeBytes, executable: false });
const look = (more) => ({
  within: "", projectFiles: [], base: "skills/p", entries: [file("SKILL.md"), file("a.md"), file("b/c.md")], changes: {}, gone: [], problems: [], remarks: [], leftOut: [], next: null, uncommitted: [], commit: "abc", basis: "sha256:b", carried: { dependencies: [], permissionsRequested: [] },
  words: { kind: "skill", name: "P", slug: "p", description: "d", version: "1.0.0", entry: "SKILL.md", license: "", licenseFile: null }, target: { library: null, resource: null }, last: null, ...more,
});
const before = (more) => ({ last: { resource: "lib_1/res_1", words: { ...look().words, version: "1.2.0" }, isOtherwise: false, isFound: true, ...more }, words: { ...look().words, version: "1.2.1" }, target: { library: "lib_1", resource: "res_1" }, next: { minor: "1.3.0", patch: "1.2.1" } });
const missing = (found, draft = {}) => stateOf(found, { ...newKeepDraft(), ...draft }).missing;

test("ST-505: a folder that is picked stands for all in it", () => {
  let paths = togglePath(["a/b.md", "a/c/d.md", "ab"], "a");
  assert.deepEqual(paths, ["ab", "a"]);
  assert.deepEqual(["a", "a/b.md", "ab", "abc", "c"].map((path) => pickOf(paths, path)), ["in", "above", "in", "out", "out"]);
  paths = togglePath(paths, "a");
  assert.deepEqual([paths, pickOf(["a/b/c"], "a/b"), pickOf(["a/b/c"], "a"), foldersAbove("a/b/c")], [["ab"], "partly", "partly", ["a", "a/b"]]);
  // What Git ignores in it is not taken along by that, and has a box of its own.
  const draft = newKeepDraft({ paths: ["a"], without: ["x"] });
  assert.deepEqual([pickOfIgnored(draft, "a/log"), pickOfIgnored({ paths: ["a/log"], also: [] }, "a/log")], ["out", "in"]);
  const more = togglePick(draft, "a/log", true);
  assert.deepEqual([more.paths, more.also, more.without, pickOfIgnored(more, "a/log"), pickOfIgnored(more, "a/log/x")], [["a"], ["a/log"], [], "in", "above"]);
  assert.deepEqual([togglePick(more, "a/log", true).also, togglePick(more, "a", false).also], [[], []]);
  assert.deepEqual([toggleFiles(["a"], ["a", "b"]), toggleFiles(["a", "b", "c"], ["a", "b"])], [["a", "b"], ["c"]]);
});

test("ST-505, U02: all that is missing is known at once, and what stands in the way goes with its file", () => {
  assert.deepEqual(missing(look()), []);
  const bare = look({ words: { ...look().words, kind: null, name: " ", description: null, slug: null, version: "1", entry: null } });
  assert.deepEqual(missing(bare), ["kind", "name", "description", "version"], "a short name is never asked for");
  assert.deepEqual(missing(bare, { said: { kind: "asset", name: "N", description: "d", version: "1.0.0" } }), []);
  for (const [entry, kind, result] of [["b", "asset", []], ["b", "knowledge", ["entry"]], ["b/c.md", "knowledge", []], ["none", "asset", []]]) assert.deepEqual(missing(look(), { said: { entry, kind } }), result, `${kind} ${entry}`);
  const pack = (...paths) => stateOf(look({ entries: paths.map((path) => file(path)), words: { ...look().words, kind: "asset", slug: null, entry: null } }), newKeepDraft({ id: "res_00000000-0000-4000-8000-00000000beef" })).words;
  assert.deepEqual([pack("a.png", "b/c.png").entry, pack("b/a.png", "b/c/d.png").entry, pack("a.png").entry, pack("a.png").slug], ["a.png", "b", "a.png", "asset-beef"], "a pack begins with its folder or its first file");
  assert.deepEqual(missing(look(), { said: { kind: "skill", entry: "a.md" } }), [], "a Skill begins with one file only");
  assert.deepEqual(missing(look(), { without: ["SKILL.md"] }), ["entry"]);
  assert.deepEqual(missing(look(), { without: ["SKILL.md", "a.md", "b/c.md"] }), ["files"]);
  for (const slug of ["", "Ship", "a_b", "-a", "船"]) assert.deepEqual(missing(look(), { said: { slug } }), ["slug"], slug);
  const found = look({ problems: [{ path: "a.md", rule: "secret.token", line: 3 }], remarks: [{ path: "b/c.md", rule: "private.path", line: 1 }], words: { ...look().words, licenseFile: "a.md" }, uncommitted: ["a.md"] });
  const [all, less] = [[], ["a.md"]].map((without) => stateOf(found, { ...newKeepDraft(), without }));
  assert.deepEqual([all.problems.length, all.words.licenseFile, all.isCommitted], [1, "a.md", false]);
  assert.deepEqual([less.problems, less.words.licenseFile, less.isCommitted, less.files, less.remarks.length], [[], null, true, ["SKILL.md", "b/c.md"], 1]);
  assert.equal(stateOf(look({ commit: null }), newKeepDraft()).isCommitted, false);
});

test("ST-505, R01: a new version has to be higher, and is none when nothing is new", () => {
  const same = (more, draft) => stateOf(look({ ...before(), ...more }), { ...newKeepDraft(), ...draft }).isSame;
  assert.equal(same(), true);
  assert.equal(same({}, { said: { version: "3.0.0" } }), true, "a number alone is nothing new");
  assert.deepEqual([same({ changes: { "a.md": "changed" } }), same({ changes: { "a.md": "added" } }), same({ gone: ["x"] }), same(before({ isOtherwise: true })), same({}, { said: { name: "Q" } }), same({}, { without: ["a.md"] })], [false, false, false, false, false, false]);
  assert.equal(same({ changes: { "a.md": "added" } }, { without: ["a.md"] }), true, "the only new file stays out");
  assert.equal(same({ last: null }), false);
  const of = (version) => missing(look(before()), { said: { version } });
  assert.deepEqual(["1.2.0", "1.1.9", "0.9.0", "1.2.1", "2.0.0", "1.10.0", "2.0.0-beta.1", "1.2.0-a"].map((version) => of(version).join()), ["higher", "higher", "higher", "", "", "", "", ""]);
  const proposed = (more, draft) => stateOf(look({ ...before(), ...more }), { ...newKeepDraft(), ...draft }).words.version;
  assert.deepEqual([proposed({ changes: { "a.md": "changed" } }), proposed({ changes: { "a.md": "added" } }), proposed({ gone: ["x"] }), proposed({}, { without: ["a.md"] }), proposed({ changes: { "a.md": "added", "SKILL.md": "changed" } }, { without: ["a.md"] }), proposed({}, { said: { version: "9.0.0" } })], ["1.2.1", "1.3.0", "1.3.0", "1.3.0", "1.2.1", "9.0.0"]);
  assert.equal(stateOf(look(before()), { ...newKeepDraft(), said: { kind: "asset" } }).words.kind, "skill", "what it is stays");
});

test("ST-505: what is sent is what the page shows, for a new resource and for a version of one", () => {
  const draft = { ...newKeepDraft({ paths: ["skills/p"], also: ["skills/p/log"] }), without: ["a.md"], said: { name: " Painter " } };
  const found = look();
  const order = orderOf(draft, found, stateOf(found, draft));
  assert.deepEqual([order.resource, order.library, order.isNew, order.words.name, order.entries.map(({ path }) => path), order.paths, order.also, order.basis, "attempt" in order], [draft.id, null, true, "Painter", ["SKILL.md", "b/c.md"], ["skills/p"], ["skills/p/log"], "sha256:b", false]);
  assert.match(draft.id, /^res_[0-9a-f-]{36}$/);
  const next = look(before());
  const second = orderOf({ ...draft, from: { attempt: "attempt_1", title: "T" } }, next, stateOf(next, draft));
  assert.deepEqual([second.resource, second.library, second.isNew, second.attempt], ["res_1", "lib_1", false, "attempt_1"]);
  const own = look({ target: { library: "lib_2", resource: "res_2" } });
  assert.equal(orderOf(draft, own, stateOf(own, draft)).resource, "res_2", "the ID of the folder's own resource.yaml");
});

test("ST-606: a template keeps the paths of the project, never what is this project's alone, and as the last one was made", () => {
  const found = look({ base: "", within: "", entries: [file("project.yaml"), file("src/main.gd")], projectFiles: ["project.yaml"], words: { ...look().words, kind: null, entry: null } });
  const as = (more, where = found) => stateOf(where, { ...newKeepDraft(), said: { kind: "template" }, ...more });
  const state = as();
  assert.deepEqual([state.missing, state.words.entry, state.files, state.neverIn, state.within], [[], "template.yaml", ["src/main.gd"], ["project.yaml"], ""]);
  assert.deepEqual(stateOf(found, { ...newKeepDraft(), said: { kind: "asset" } }).files, ["project.yaml", "src/main.gd"], "of a template only");
  const inside = { ...found, base: "src", within: "src", entries: [file("main.gd")], projectFiles: [] };
  assert.deepEqual([as({}, inside).within, as({ within: "" }, inside).within, stateOf(inside, newKeepDraft()).within], ["src", "", null]);
  const order = (more) => orderOf({ ...newKeepDraft(), ...more }, inside, as(more, inside));
  assert.deepEqual([order().within, order({ within: "" }).within, "within" in orderOf(newKeepDraft(), look(), stateOf(look(), newKeepDraft()))], ["src", "", false]);
  const last = { ...inside, ...before(), changes: {}, last: { ...before().last, words: { ...look().words, kind: "template", entry: "template.yaml", version: "1.0.0" } }, words: { ...look().words, kind: "template" } };
  assert.deepEqual([stateOf(last, { ...newKeepDraft(), within: "" }).within, stateOf(last, newKeepDraft()).isSame], ["src", true]);
});

test("ST-505: every rule has words, and one thing about a file is said once with its lines", () => {
  const rules = ["secret.fileName", "secret.privateKey", "secret.token", "secret.assigned", "private.path", "private.user", "file.lfsPointer", "file.symlink", "file.hardLink", "file.missing", "file.unreadable", "file.large", "file.special", "path.collision", "path.notNfc", "exclude.versionControl", "draft.tooManyEntries", "draft.tooDeep", "who.knows"];
  for (const rule of rules) assert.ok(Object.hasOwn(enMessages, ruleKey({ path: "a", rule })), rule);
  assert.deepEqual([ruleKey({ path: "resource.yaml", rule: "yaml.syntax" }), ruleKey({ path: "SKILL.md", rule: "frontMatter.notClosed" }), ruleKey({ path: "SKILL.md", rule: "secret.token" })], ["studio.put.rule.manifest", "studio.put.rule.skill", "studio.put.rule.token"]);
  assert.deepEqual(byFile([{ path: "a", rule: "private.path", line: 1 }, { path: "a", rule: "private.path", line: 4 }, { path: "a", rule: "private.user", line: 1 }, { path: "b", rule: "file.symlink" }]), [{ path: "a", rule: "private.path", lines: [1, 4] }, { path: "a", rule: "private.user", lines: [1] }, { path: "b", rule: "file.symlink", lines: [] }]);
});

test("ACTUAL ST-505, A01: a publication without an answer is sent again as it was, also by the page after a reload, and never twice at a time", async (t) => {
  const kept = new Map();
  const storage = { get length() { return kept.size; }, key: (index) => [...kept.keys()][index] ?? null, getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value), removeItem: (key) => kept.delete(key) };
  globalThis.window = { localStorage: storage };
  t.after(() => { delete globalThis.window; });
  const draft = { ...newKeepDraft(), paths: ["skills/p"] };
  writeDraft("/w", newKeepDraft());
  assert.equal(kept.size, 0, "nothing was picked, so nothing is kept");
  writeDraft("/w", draft);
  assert.deepEqual([[...keptDrafts("/w").values()], keptDrafts("/other").size, isWorthKeeping(draft)], [[draft], 0, true]);
  // Begun by a press on "New version", or from a result, and left again: nothing is lost by that.
  assert.deepEqual([[{ first: ["skills/p"] }, false], [{ first: null }, true], [{ first: ["skills/p"], said: { name: "N" } }, true], [{ first: ["skills/p"], also: ["x"] }, true]].map(([more, result]) => isWorthKeeping({ ...draft, ...more }) === result), [true, true, true, true]);

  const sent = { action: "publish", resource: draft.id };
  const asked = [];
  const wait = async () => { assert.deepEqual(keptDrafts("/w").get(draft.id).sent, sent, "a reload now would find it"); };
  const api = async (cwd, order) => { asked.push([cwd, order]); if (asked.length < 3) throw new StudioCallError(0, { code: "NETWORK", message: "gone" }); return { status: "published" }; };
  const [one, two] = [publishDraft("/w", { ...draft, sent }, { api, wait }), publishDraft("/w", { ...draft, sent }, { api, wait })];
  assert.deepEqual(await Promise.all([one, two]), [{ status: "published" }, { status: "published" }]);
  assert.deepEqual([asked, kept.size], [Array(3).fill(["/w", sent]), 0]);

  // A refusal is no silence: the draft is there again, to be changed.
  const refuse = async () => { throw new StudioCallError(409, { code: "PLAN_STALE", message: "other" }); };
  await assert.rejects(publishDraft("/w", { ...draft, sent }, { api: refuse, wait: () => assert.fail("asked again") }));
  assert.deepEqual([...keptDrafts("/w").values()], [{ ...draft, sent: null }]);
});
