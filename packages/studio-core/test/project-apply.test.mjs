// ST-203: from a bound resource to the files of a project, on the command line and on a real disk (M2-ADR-0031).
// What happens to a single file is in project-plan.test.mjs, and that many files change together or not at all in project-changes.test.mjs.
import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { blobDigest, canonicalBytes, createId, parseYamlDocument } from "../src/index.ts";
import { applyPlan, previewApply } from "../src/project/index.ts";
import { directoryState } from "../src/project/resource-directories.ts";
import { grantRead, openRelease, registerProject, revokeGrant } from "../src/registry/index.ts";
import { assertCodeAsync } from "./helpers.mjs";
import { appliedSetting, contentOf, generationOf, gitIn, receiptsOf, requires } from "./support/applied-projects.mjs";
import { startWorker } from "./support/databases.mjs";
import { objectPath } from "./support/disk-stores.mjs";
import { stateOf, writeFiles } from "./support/drafts.mjs";
import { REGISTRY_WORKER } from "./support/logs.mjs";
import { modelOf } from "./support/plan-model.mjs";
import { systemError } from "./support/fs-faults.mjs";
import { dieAt, stepsOf, without } from "./support/project-changes.mjs";
import { byChoice, randomChoices } from "./support/random-choices.mjs";
import { SEED, seededRandom } from "./support/random.mjs";
import { solver, solverTest } from "./support/solver.mjs";

const textOf = (root, path) => readFileSync(join(root, path), "utf8");
/** The names of a project's own files, without those of Studio and Git. */
const namesIn = (root) => Object.entries(contentOf(root)).filter(([name, content]) => content !== "/" && !name.startsWith(".studio/")).map(([name]) => name);
/** The directories of a project's resources, by what comes before the digest. */
const resourcesIn = (root) => readdirSync(join(root, ".studio/resources")).map((name) => name.replace(/-[0-9a-f]{12}$/, "")).sort();
const resourceIn = (root, name) => join(root, ".studio/resources", readdirSync(join(root, ".studio/resources")).find((entry) => entry.startsWith(`${name}-`)));

/** A Skill that needs another, an asset below assets/pack and a template at the root, bound by each project. */
async function game(t, names = ["a"]) {
  const setting = await appliedSetting(t, names);
  const { skill, asset, template, setBindings } = setting;
  const notes = await skill("boss-notes", { "scripts/run.sh": ["echo 首领", 0o755] });
  const guide = await skill("boss-guide", { "references/moves.md": "# 1" }, { dependencies: requires(notes) });
  const pack = await asset("sprites", { "img/a.png": "a1", "img/b.png": "b1", "img/same.png": "same", "old/only.png": "o1", tool: ["t1", 0o755] });
  const start = await template("starter", { "src/main.gd": "main", "src/extra.gd": "extra", "README.md": "readme" });
  const bindings = [[guide], [pack, { mode: "managed-asset", path: "assets/pack" }], [start, { mode: "seed" }]];
  for (const name of names) {
    writeFiles(setting.rootOf(name), { "project.godot": `name="${name}"\n`, "assets/own.png": "own" });
    setBindings(name, bindings);
  }
  return {
    ...setting, bindings, releases: { notes, guide, pack, start },
    /** A later release of each: files of the asset that changed, went and came, and one that is executable now. */
    async publishNext() {
      await skill("boss-guide", { "references/moves.md": "# 2" }, { resourceId: guide.resourceId, version: "1.1.0", dependencies: requires(notes) });
      await asset("sprites", { "img/a.png": "a2", "img/b.png": ["b1", 0o755], "img/same.png": "same", "new/c.png": "c2", tool: ["t1", 0o755] }, { resourceId: pack.resourceId, version: "1.1.0" });
      await template("starter", { "src/main.gd": "main 2", "src/new.gd": "new" }, { resourceId: start.resourceId, version: "1.1.0" });
    },
  };
}
const PACK = ["img/a.png", "img/b.png", "img/same.png", "old/only.png", "tool"].map((name) => `assets/pack/${name}`);
const PACK_NEXT = ["img/a.png", "img/b.png", "img/same.png", "new/c.png", "tool"].map((name) => `assets/pack/${name}`);
const START = ["README.md", "src/extra.gd", "src/main.gd"];

solverTest("S03, R03: two repositories, from bound resources to their files, an update of one, a resource less, a clone and an older commit", async (t) => {
  const setting = await game(t, ["a", "b"]);
  const { place, rootOf, run, preview, apply, install, bind, unbind, setBindings, publishNext, releases: { pack, guide, start }, projects } = setting;
  const [a, b] = [rootOf("a"), rootOf("b")];
  setBindings("a", []);
  await bind("a", guide);
  await bind("a", pack, "--mount", "assets/pack");
  await bind("a", start);
  mkdirSync(join(place, "home"));
  const git = Object.fromEntries([["a", a], ["b", b]].map(([name, root]) => [name, gitIn(root, join(place, "home"))]));
  const status = (name) => git[name]("status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean);
  const commit = (name) => { git[name]("add", "."); git[name]("commit", "--quiet", "-m", "synthetic"); };
  for (const name of ["a", "b"]) { git[name]("init", "--quiet"); commit(name); }

  const before = stateOf(place);
  const shown = await run(["resolve", projects.a, "--preview"]);
  assert.deepEqual(stateOf(place), before, "a preview writes nothing");
  const [, digest] = /--digest (sha256:\w+)/.exec(shown);
  const short = (text) => text.replaceAll(/-[0-9a-f]{12}$/gm, "-<digest>");
  assert.ok(short(shown).includes([
    "Changes to files of the project:", ...[...START, ...PACK].sort().map((path) => `  create   ${path}`),
    "Made for agents to read:", "  .studio/resources/boss-guide-1.0.0-<digest>", "  .studio/resources/boss-notes-1.0.0-<digest>",
    "To do exactly this:", `  studio apply ${projects.a} --digest ${digest} --studio <root>`, "Preview only: nothing was written.", "",
  ].join("\n")), shown);

  const applied = await run(["apply", projects.a, "--digest", digest]);
  assert.match(applied, /^Changes to the lock:\n[^]*\nChanges to files of the project:\n[^]*\nApplied\.\n$/);
  assert.deepEqual(status("a"), [...START, ...PACK, "project.lock.yaml"].sort().map((path) => `?? ${path}`), "and nothing of .studio");
  assert.deepEqual([textOf(a, "assets/pack/img/a.png"), (lstatSync(join(a, "assets/pack/tool")).mode & 0o111) !== 0, textOf(a, "assets/own.png")], ["a1", true, "own"]);
  assert.deepEqual([resourcesIn(a), textOf(resourceIn(a, "boss-notes"), "scripts/run.sh")], [["boss-guide-1.0.0", "boss-notes-1.0.0"], "echo 首领"]);
  assert.deepEqual([lstatSync(join(resourceIn(a, "boss-notes"), "scripts/run.sh")).mode & 0o333, lstatSync(join(resourceIn(a, "boss-notes"), "SKILL.md")).mode & 0o333], [0o111, 0], "nobody may write there");

  // The same again: the same command, as after one whose answer was lost, and a new preview.
  const done = stateOf(a);
  assert.equal((await apply("a", digest)).status, "unchanged");
  const again = await run(["resolve", projects.a, "--preview"]);
  assert.match(again, /\nThe project is as its lock says\.\nPreview only: nothing was written\.\n$/);
  assert.deepEqual(stateOf(a), done);
  await install("b");
  for (const name of ["a", "b"]) commit(name);

  // A moves on, and has changed what the template gave it.
  await publishNext();
  const [other, kept] = [stateOf(b), lstatSync(resourceIn(a, "boss-notes")).ino];
  writeFileSync(join(a, "src/main.gd"), "mine");
  rmSync(join(a, "src/extra.gd"));
  const update = await preview("a", ["--mode", "update-all"]);
  assert.deepEqual(update.plan.operations.map(({ kind, path }) => `${kind} ${path}`), ["replace assets/pack/img/a.png", "replace assets/pack/img/b.png", "create assets/pack/new/c.png", "remove assets/pack/old/only.png"]);
  assert.deepEqual(update.plan.notes.map(({ code, version }) => [code, version]), [["templateNotReapplied", "1.1.0"]]);
  await apply("a", update.plan.digest, ["--mode", "update-all"]);
  assert.deepEqual(namesIn(a), ["README.md", "assets/own.png", ...PACK_NEXT, "project.godot", "project.lock.yaml", "project.yaml", "src/main.gd"]);
  assert.deepEqual([textOf(a, "assets/pack/img/a.png"), textOf(a, "src/main.gd"), existsSync(join(a, "assets/pack/old"))], ["a2", "mine", false]);
  assert.deepEqual([resourcesIn(a), lstatSync(resourceIn(a, "boss-notes")).ino], [["boss-guide-1.0.0", "boss-guide-1.1.0", "boss-notes-1.0.0"], kept], "the old one stays once, and what did not change is not copied again");
  assert.deepEqual(stateOf(b), other, "B, its .studio/ included, is the same to the byte");
  commit("a");

  await unbind("a", pack);
  await install("a");
  assert.deepEqual(status("a"), [...PACK_NEXT.map((path) => ` D ${path}`), " M project.lock.yaml", " M project.yaml"]);
  assert.deepEqual([existsSync(join(a, "assets/pack")), textOf(a, "assets/own.png"), resourcesIn(a)], [false, "own", ["boss-guide-1.1.0", "boss-notes-1.0.0"]]);
  commit("a");

  // An older commit, and back. Git brings the files; what only .studio/ holds is made again.
  for (const [commitName, guideVersion] of [["HEAD~2", "1.0.0"], ["-", "1.1.0"]]) {
    git.a("checkout", "--quiet", commitName);
    const files = contentOf(a);
    const { plan: { operations } } = await install("a", "--mode", "frozen");
    assert.deepEqual([operations, status("a")], [[], []]);
    assert.ok(resourcesIn(a).includes(`boss-guide-${guideVersion}`));
    assert.deepEqual(namesIn(a).map((name) => contentOf(a)[name]), namesIn(a).map((name) => files[name]));
  }
  assert.equal(textOf(a, "src/main.gd"), "mine", "a template's file that was changed is in nobody's way");

  // B on another machine: without .studio/, and without a file of each kind.
  const clone = join(place, "clone");
  git.b("clone", "--quiet", b, clone);
  rmSync(join(clone, "assets/pack/img/b.png"));
  writeFileSync(join(clone, "src/main.gd"), "changed there");
  rmSync(join(clone, "README.md"));
  await registerProject({ studioRoot: setting.studioRoot, root: clone });
  const restored = await preview("b", ["--mode", "frozen"]);
  assert.deepEqual([restored.plan.operations.map(({ kind, path }) => [kind, path]), restored.plan.takenOver, restored.plan.conflicts], [[["create", "assets/pack/img/b.png"]], PACK.filter((path) => !path.endsWith("b.png")), []]);
  assert.deepEqual(restored.plan.notes, [{ code: "templateFileMissing", path: "README.md" }]);
  await apply("b", restored.plan.digest, ["--mode", "frozen"]);
  assert.deepEqual(contentOf(clone), { ...without(contentOf(b), "README.md"), "src/main.gd": "644 changed there", ".studio/active-generation.json": contentOf(clone)[".studio/active-generation.json"] });
  assert.deepEqual(generationOf(clone).resources, generationOf(b).resources);
});

solverTest("S06: whatever happens between the preview and the apply, nothing is done that was not shown", async (t) => {
  const setting = await game(t, ["a", "b"]);
  const { studioRoot, projects, rootOf, preview, apply, install, publishNext, skill, setBindings, bindings, set, add, releases: { guide, pack } } = setting;
  const root = rootOf("a");
  const secret = await add("b", { slug: "secret" });
  const lent = await skill("lent", {}, { dependencies: requires(secret) });
  const lend = () => grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  const { grant } = await lend();
  await install("a");
  await publishNext();
  setBindings("a", [...bindings, [lent]]);
  const mode = ["--mode", "update-all"];
  const { plan: { digest } } = await preview("a", mode);
  const assertStale = async (given, options, name) => {
    const before = stateOf(root);
    const { error } = await apply("a", given, options, 3);
    assert.deepEqual([error.code, stateOf(root)], ["PLAN_STALE", before], name);
    return error.message;
  };
  // Each is taken back, so nothing but the next one makes a difference.
  const edits = {
    "an edited file": ["assets/pack/img/a.png", () => "mine"], "a file that would only have been left alone": ["assets/pack/img/same.png", () => "mine"], "a comment in project.yaml": ["project.yaml", (text) => `# mine\n${text}`],
    "a changed lock": ["project.lock.yaml", (text) => text.replace(/range: \^1\.0\.0/, "range: ^1.0.0 || ^1.0.1")],
  };
  for (const [name, [path, change]] of Object.entries(edits)) {
    const text = textOf(root, path);
    writeFileSync(join(root, path), change(text));
    assert.notEqual(textOf(root, path), text);
    await assertStale(digest, mode, name);
    writeFileSync(join(root, path), text);
  }
  await revokeGrant({ studioRoot, grantId: grant.grantId });
  assert.match(await assertStale(digest, mode, "a withdrawn grant"), /It does not resolve now \(SOURCE_INCOMPLETE\)/);
  await lend();
  const newest = await skill("boss-guide", {}, { resourceId: guide.resourceId, version: "1.2.0" });
  await assertStale(digest, mode, "a new release");
  const { plan: { digest: withNewest } } = await preview("a", mode);
  await set("shared", newest, "revoked");
  await assertStale(withNewest, mode, "a revocation");
  assert.equal((await apply("a", digest, mode)).status, "applied", "as it was shown at first");

  // Frozen does not go on either, and the preview says why.
  const { plan } = await preview("a", ["--mode", "frozen"]);
  await set("shared", { ...pack, version: "1.1.0" }, "revoked");
  assert.match(await assertStale(plan.digest, ["--mode", "frozen"], "frozen"), /It does not resolve now \(PERMISSION_DENIED\)/);
  assert.equal((await preview("a", ["--mode", "frozen"], 1)).result.lockProblems[0].rule, "release.revoked");
});

solverTest("M02: a conflict is shown with its reason and stops everything, on the command line as well", async (t) => {
  const setting = await game(t);
  const { projects, rootOf, run, install, preview, apply } = setting;
  const root = rootOf("a");
  writeFiles(root, { "src/main.gd": "mine", "assets/pack/tool/x": "mine" });
  await run(["project", "recover", projects.a]);
  const { plan } = await preview("a", [], 1);
  const text = await run(["resolve", projects.a, "--preview"], 1);
  const conflicts = ["Conflicts, so nothing can be applied:", "  assets/pack/tool  is a directory", "  src/main.gd  is there already with other content, and Studio did not put it there",
    "For a file you can say --keep <path>, --replace <path> or --beside <path>, or move it away, and preview again.", "Preview only: nothing was written.", ""].join("\n");
  assert.ok(text.endsWith(conflicts) && !text.includes("studio apply"), text);
  const before = stateOf(root);
  const { error } = await apply("a", plan.digest, [], 1);
  assert.deepEqual([error.code, error.details.issues.map(({ pointer, rule }) => [pointer, rule]), stateOf(root)], ["DIRTY_CONFLICT", [["assets/pack/tool", "file.directory"], ["src/main.gd", "file.exists"]], before]);
  rmSync(join(root, "assets/pack"), { recursive: true });
  rmSync(join(root, "src/main.gd"));
  await install("a");


  // With many files a line for each directory, but every conflict by its name.
  const { asset, bindings, setBindings } = setting;
  const many = Object.fromEntries(Array.from({ length: 24 }, (_, index) => [`${index % 2 ? "odd" : "even"}/${index}`, `${index}`]));
  setBindings("a", [...bindings, [await asset("many", { ...many, top: "x" }), { mode: "managed-asset", path: "many" }]]);
  assert.match(await run(["resolve", projects.a, "--preview"]), /\nChanges to files of the project:\n {2}create {3}many\/even\/ {2}12 files\n {2}create {3}many\/odd\/ {2}12 files\n {2}create {3}many\/ {2}1 file\n/);
});

solverTest("M03: the command killed at telling moments, and then the same command again, ends as if it had never been stopped", async (t) => {
  const { place, studioRoot, projects, rootOf, run, preview, apply, install, publishNext } = await game(t);
  const root = rootOf("a");
  await install("a");
  await publishNext();
  const mode = ["--mode", "update-all"];
  const { plan: { digest } } = await preview("a", mode);
  const copy = (from, to) => { rmSync(to, { recursive: true, force: true }); cpSync(from, to, { recursive: true }); };
  copy(root, join(place, "copy"));
  const steps = await stepsOf(root, () => apply("a", digest, mode));
  const wanted = contentOf(root);

  // What the changes end in: the project's files, Studio's records of them, and the lock last of all.
  const ends = steps.filter((step) => /^(link|rename|unlink) /.test(step)).map((step) => step.split(" ").at(-1)).filter((path) => !/^\.studio\/(staging|resources)\//.test(path));
  assert.deepEqual(ends, ["assets/pack/new", ...["img/a.png", "img/b.png", "new/c.png", "old/only.png"].map((name) => `assets/pack/${name}`), ".studio/projection.json", ".studio/active-generation.json", "project.lock.yaml"]);
  const at = (pattern) => { const index = steps.findIndex((step) => pattern.test(step)); assert.ok(index >= 0, `${pattern}`); return index; };
  const placed = at(/^rename \.studio\/staging\/resources\/boss-guide-1\.1\.0-\w+ \.studio\/resources\/boss-guide/);
  assert.ok(placed > at(/^link .*\/journal\.json$/) && placed < at(/ assets\/pack\/new$/), "a directory gets its place after everything is staged, and before the first file changes");
  assert.ok(!steps.some((step) => /^sync .*resources\/./.test(step)), "what can be made again is not flushed");

  const moments = {
    "while a directory is made": at(/^create \.studio\/staging\/resources\/boss-guide-.*SKILL\.md$/), "in the middle of the files": at(/^link .* assets\/pack\/new\/c\.png$/),
    "before the lock": at(/^rename .* project\.lock\.yaml$/), "after the lock": at(/^rename .*\/done\.json$/),
  };
  const kill = async (stopAt) => {
    copy(join(place, "copy"), root);
    const worker = startWorker(t, "run", { studioRoot: root, stopAt, work: [["command", { args: ["apply", projects.a, "--digest", digest, ...mode, "--studio", studioRoot] }]] }, REGISTRY_WORKER);
    await worker.next();
    worker.go();
    assert.deepEqual(await worker.next(), { step: steps[stopAt] });
    assert.equal((await worker.kill()).signal, "SIGKILL");
  };
  const [touched, untouched] = ["assets/pack/img/a.png", "src/main.gd"];
  for (const [name, moment] of Object.entries(moments)) {
    await kill(moment);
    let recovered = moment < placed ? "nothing" : "undone";
    let expected = wanted;
    if (name === "after the lock") {
      const { error } = await preview("a", mode, 3);
      assert.deepEqual([error.code, error.message.includes(`\`studio project recover ${projects.a}\``)], ["RECOVERY_REQUIRED", true]);
      assert.equal(await run(["project", "recover", projects.a]), "An interrupted change was taken back. The project is as it was before that.\n");
      assert.equal(await run(["project", "recover", projects.a]), "No change of this project was interrupted.\n");
      recovered = "nothing";
    }
    if (name === "before the lock") {
      // What somebody else writes in between stays, be it where the command had been or where it had not.
      for (const path of [touched, untouched]) writeFileSync(join(root, path), "theirs");
      assert.deepEqual((await apply("a", digest, mode, 3)).error.details.issues, [{ pointer: touched, rule: "file.changed" }]);
      assert.deepEqual([textOf(root, touched), textOf(root, untouched)], ["theirs", "theirs"]);
      rmSync(join(root, touched));
      expected = { ...wanted, [untouched]: "644 theirs" };
    }
    const { status, recovery } = await apply("a", digest, mode);
    assert.deepEqual([status, recovery], ["applied", recovered], name);
    assert.deepEqual(contentOf(root), expected, name);
  }
  // Once the change is made, there is only its answer to give.
  copy(join(place, "copy"), root);
  assert.ok(await dieAt(root, at(/^rmdir assets\/pack\/old$/), () => apply("a", digest, mode, 3)));
  const { status, recovery } = await apply("a", digest, mode);
  assert.deepEqual([status, recovery, contentOf(root)], ["unchanged", "finished", wanted]);
});

solverTest("M03, R04: permission, project.yaml and each file are looked at again when everything is staged, and until then nothing has changed", async (t) => {
  const setting = await game(t, ["a", "b"]);
  const { studioRoot, projects, rootOf, preview, apply, install, publishNext, add, setBindings, bindings, skill, set, releases: { guide } } = setting;
  const root = rootOf("a");
  const secret = await add("b", { slug: "secret" });
  setBindings("a", [...bindings, [await skill("lent", {}, { dependencies: requires(secret) })]]);
  const lend = () => grantRead({ studioRoot, readerId: projects.a, ownerId: projects.b });
  const { grant } = await lend();
  await install("a");
  await publishNext();
  const mode = ["--mode", "update-all"];
  const yaml = textOf(root, "project.yaml");
  const own = "assets/pack/img/b.png";
  // While the first directory is made, and as the last step before the first change.
  const [EARLY, LATE] = [/^create \.studio\/staging\/resources\//, /^link .*\/journal\.json$/];
  const happenings = [
    [EARLY, () => revokeGrant({ studioRoot, grantId: grant.grantId }), "NOT_FOUND_OR_DENIED", lend],
    [LATE, () => writeFileSync(join(root, "project.yaml"), `${yaml}# mine\n`), "PLAN_STALE", () => writeFileSync(join(root, "project.yaml"), yaml)],
    [EARLY, () => chmodSync(join(root, "assets/pack/old/only.png"), 0o755), "DIRTY_CONFLICT", () => chmodSync(join(root, "assets/pack/old/only.png"), 0o644)],
    [LATE, () => writeFileSync(join(root, own), "mine"), "DIRTY_CONFLICT", () => writeFileSync(join(root, own), "b1")],
    [LATE, () => set("shared", { ...guide, version: "1.1.0" }, "revoked"), "PERMISSION_DENIED", () => {}],
  ];
  const { plan: { digest } } = await preview("a", mode);
  for (const [when, happen, code, takeBack] of happenings) {
    let after = null;
    await stepsOf(root, async () => {
      assert.equal((await apply("a", digest, mode, code === "DIRTY_CONFLICT" ? 1 : 3)).error.code, code, `${when} ${happen}`);
    }, async (step) => {
      if (after || !when.test(step)) return;
      // What it does are steps, too.
      after = {};
      await happen();
      after = contentOf(root);
    });
    assert.deepEqual(contentOf(root), after, `${when} ${happen}`);
    assert.deepEqual(readdirSync(join(root, ".studio/staging")), [], "and nothing is left");
    await takeBack();
  }
});

solverTest("M04, O02: content that is missing or damaged in the store stops an apply before the project is touched", async (t) => {
  const { studioRoot, store, projects, rootOf, run, preview, apply, releases: { guide, pack } } = await game(t);
  const root = rootOf("a");
  await run(["project", "recover", projects.a]);
  const { plan } = await preview("a");
  const before = contentOf(root);
  // One that a directory needs, and the last one of the project's own files.
  for (const [release, path] of [[guide, "references/moves.md"], [pack, "tool"]]) {
    const { tree } = await openRelease({ studioRoot, store, projectId: null, release });
    const file = objectPath(studioRoot, { kind: "blob", digest: tree.entries.find((entry) => entry.path === path).blobDigest });
    const bytes = readFileSync(file);
    for (const [damage, code] of [[() => {}, "SOURCE_UNAVAILABLE"], [() => writeFileSync(file, Buffer.from(bytes).fill("~")), "INTEGRITY_FAILED"]]) {
      rmSync(file, { force: true });
      damage();
      assert.equal((await apply("a", plan.digest, [], 3)).error.code, code, path);
      assert.deepEqual(contentOf(root), before, path);
    }
    rmSync(file);
    writeFileSync(file, bytes, { mode: 0o444 });
  }
  assert.equal((await apply("a", plan.digest)).status, "applied", "the same plan, once the store is whole again");
});

solverTest("ST-203: a resource's directory is relied on only when it holds its release and nothing else, and goes when no generation needs it", async (t) => {
  const { place, studioRoot, store, rootOf, preview, apply, install, publishNext, setBindings, bindings, releases: { notes } } = await game(t);
  const root = rootOf("a");
  await install("a");
  const { manifest: { treeDigest } } = await openRelease({ studioRoot, store, projectId: null, release: notes });
  const at = (name = "boss-notes-1.0.0") => resourceIn(root, name);
  const sound = contentOf(at());
  const other = stateOf(at("boss-guide-1.0.0"));
  const directory = at();
  const force = (path, change) => { chmodSync(path, 0o755); change(path); };
  const damages = {
    "other bytes": () => force(join(directory, "SKILL.md"), (path) => writeFileSync(path, "# boss-NOTES")), "a file less": () => rmSync(join(directory, "SKILL.md")), "a file more": () => writeFileSync(join(directory, "scripts/mine"), "x"),
    "a directory more": () => mkdirSync(join(directory, "mine")), "executable": () => chmodSync(join(directory, "SKILL.md"), 0o555), "not executable any more": () => chmodSync(join(directory, "scripts/run.sh"), 0o444),
    "a resource.yaml": () => writeFileSync(join(directory, "resource.yaml"), "x"), "a repository": () => mkdirSync(join(directory, ".git")),
    "a link in it": () => { renameSync(join(directory, "SKILL.md"), join(place, "moved")); symlinkSync(join(place, "moved"), join(directory, "SKILL.md")); },
    "a link to it": () => { rmSync(join(place, "moved"), { recursive: true, force: true }); renameSync(directory, join(place, "moved")); symlinkSync(join(place, "moved"), directory); },
    "a file in its place": () => { rmSync(directory, { recursive: true }); writeFileSync(directory, "x"); }, "nothing in its place": () => rmSync(directory, { recursive: true }),
  };
  const frozen = ["--mode", "frozen"];
  const keep = join(place, "keep");
  cpSync(directory, keep, { recursive: true });
  for (const [name, damage] of Object.entries(damages)) {
    damage();
    assert.equal(await directoryState(root, relative(root, directory), treeDigest), name.startsWith("nothing") ? "missing" : "damaged", name);
    if (["other bytes", "a link to it"].includes(name)) {
      const { plan } = await preview("a", frozen);
      assert.deepEqual([plan.isCurrent, plan.operations], [false, []], name);
      await apply("a", plan.digest, frozen);
    } else {
      rmSync(directory, { recursive: true, force: true });
      cpSync(keep, directory, { recursive: true });
    }
    assert.deepEqual([contentOf(directory), stateOf(at("boss-guide-1.0.0"))], [sound, other], name);
  }
  assert.ok(existsSync(join(place, "moved/SKILL.md")), "what a link led to is not Studio's");
  writeFileSync(join(directory, ".DS_Store"), "x");
  assert.equal((await preview("a", frozen)).plan.isCurrent, true, "Finder writes this one");

  // Two generations have what they name. Whatever is no resource's stays.
  writeFiles(join(root, ".studio/resources"), { "mine/x": "x", "left-1.0.0-0123456789ab/x": "x" });
  await publishNext();
  await install("a", "--mode", "update-all");
  assert.deepEqual(resourcesIn(root), ["boss-guide-1.0.0", "boss-guide-1.1.0", "boss-notes-1.0.0", "mine"]);
  setBindings("a", bindings.slice(1));
  await install("a");
  assert.deepEqual([resourcesIn(root), generationOf(root).resources], [["boss-guide-1.1.0", "boss-notes-1.0.0", "mine"], []]);
});

solverTest("D-02: what somebody changed in a copy that only agents read is shown before, and kept when the copy is made anew or goes", async (t) => {
  const { studioRoot, store, rootOf, preview, apply, install, publishNext, setBindings, bindings, projects } = await game(t);
  const root = rootOf("a");
  await install("a");
  const [notes, guide] = ["boss-notes-1.0.0", "boss-guide-1.0.0"].map((name) => relative(root, resourceIn(root, name)));
  /** All but the record of which plan was the last. */
  const now = () => without(contentOf(root), ".studio/active-generation.json");
  const sound = now();
  const edit = (path, content) => { chmodSync(join(root, path), 0o644); writeFileSync(join(root, path), content); };
  const frozen = ["--mode", "frozen"];
  const edited = ({ notes: all }) => all.filter(({ code }) => code === "copyChanged").map(({ path }) => path);
  const keptIn = (directory) => Object.fromEntries(Object.entries(contentOf(join(root, directory))).filter(([, content]) => content !== "/"));

  edit(`${notes}/SKILL.md`, "mine");
  writeFiles(join(root, notes), { "scripts/more.txt": "more", ".DS_Store": "x" });
  const { plan } = await preview("a", frozen);
  assert.deepEqual([edited(plan), plan.isCurrent], [[`${notes}/SKILL.md`, `${notes}/scripts/more.txt`], false]);
  const { status, replaced } = await apply("a", plan.digest, frozen);
  assert.match(replaced, /^\.studio\/replaced\/[^/]+$/);
  assert.deepEqual([status, keptIn(replaced)], ["applied", { [`${notes}/SKILL.md`]: "644 mine", [`${notes}/scripts/more.txt`]: "644 more" }], "only what is theirs");
  rmSync(join(root, ".studio/replaced"), { recursive: true });
  assert.deepEqual(now(), sound);

  // Nothing of anybody's is in a copy that only lacks something.
  rmSync(join(root, notes, "SKILL.md"));
  const lacking = await preview("a", frozen);
  assert.deepEqual([edited(lacking.plan), (await apply("a", lacking.plan.digest, frozen)).replaced, now()], [[], null, sound]);

  // An apply that fails has taken nothing away.
  edit(`${notes}/SKILL.md`, "mine");
  const before = contentOf(root);
  const options = { studioRoot, store, projectId: projects.a, mode: { type: "frozen" }, solver };
  const { digest } = (await previewApply(options)).plan;
  let isBroken = false;
  await assert.rejects(stepsOf(root, () => applyPlan({ ...options, planDigest: digest }), (name) => {
    if (isBroken || !name.startsWith("rename ") || !existsSync(join(root, ".studio/replaced"))) return;
    isBroken = existsSync(join(root, notes, "SKILL.md")) && textOf(root, `${notes}/SKILL.md`) !== "mine";
    if (isBroken) throw systemError("EIO");
  }));
  assert.ok(isBroken, "the new copy was there already");
  assert.deepEqual(contentOf(root), before);
  await install("a", ...frozen);

  // One that is not needed any more goes, but not with what somebody wrote into it.
  edit(`${guide}/references/moves.md`, "my moves");
  await publishNext();
  const next = await preview("a", ["--mode", "update-all"]);
  assert.deepEqual(edited(next.plan), [`${guide}/references/moves.md`]);
  const updated = await apply("a", next.plan.digest, ["--mode", "update-all"]);
  assert.deepEqual(keptIn(updated.replaced), { [`${guide}/references/moves.md`]: "644 my moves" });
  setBindings("a", bindings.slice(1));
  await install("a");
  assert.equal(textOf(root, `${updated.replaced}/${guide}/references/moves.md`), "my moves");
});

solverTest("ST-203: records that are damaged are an error, and without them files that are as wanted are taken over", async (t) => {
  const { projects, rootOf, run, preview, apply, install } = await game(t);
  const root = rootOf("a");
  await install("a");
  const { plan } = await preview("a");
  for (const name of ["projection", "active-generation"]) {
    const file = join(root, ".studio", `${name}.json`);
    const text = readFileSync(file, "utf8");
    const changed = JSON.parse(text);
    changed.lockDigest = `sha256:${"0".repeat(64)}`;
    const damages = {
      "no JSON": () => writeFileSync(file, "x"), "cut short": () => writeFileSync(file, text.slice(0, -40)), "nothing": () => writeFileSync(file, ""), "another content": () => writeFileSync(file, JSON.stringify(changed)),
      "a field more": () => writeFileSync(file, JSON.stringify({ ...JSON.parse(text), more: 1 })), "a directory": () => { rmSync(file); mkdirSync(file); },
    };
    for (const [message, damage] of Object.entries(damages)) {
      damage();
      const before = stateOf(root);
      const { error } = await (message === "nothing" ? apply("a", plan.digest, [], 3) : preview("a", [], 3));
      assert.deepEqual([error.code, error.message.startsWith(`.studio/${name}.json: `), stateOf(root)], ["INTEGRITY_FAILED", true, before], message);
    }
    rmSync(file, { recursive: true });
    if (name === "projection") {
      // Sound as a document, but nothing that Studio writes: by these it would remove what is not its own.
      const body = JSON.parse(text);
      delete body.recordDigest;
      const [receipt] = body.receipts.filter(({ ownership }) => ownership === "managed");
      for (const wrong of [{ ...receipt }, { ...receipt, path: "project.godot" }, { ...receipt, path: ".git/config", mountPath: ".git" }, { ...receipt, path: "project.lock.yaml/x", mountPath: "project.lock.yaml" }, { ...receipt, path: "x", mountPath: null }]) {
        const other = { ...body, receipts: [...body.receipts, wrong] };
        writeFileSync(file, JSON.stringify({ ...other, recordDigest: blobDigest(canonicalBytes(other)) }));
        assert.equal((await preview("a", [], 3)).error.code, "INTEGRITY_FAILED", wrong.path);
      }
    }
    writeFileSync(file, text.replace('"schemaVersion": 1', '"schemaVersion": 2'));
    assert.equal((await preview("a", [], 3)).error.code, "UNSUPPORTED_VERSION");
    writeFileSync(file, text);
  }
  assert.equal((await preview("a")).plan.isCurrent, true);
  const receipts = receiptsOf(root);
  rmSync(join(root, ".studio"), { recursive: true });
  assert.match(await run(["resolve", projects.a, "--preview"]), new RegExp(`\nNo file of the project changes\\.\nThere already just as wanted, so only recorded:\n${PACK.map((path) => `  ${path}\n`).join("")}Made for agents to read:\n`));
  await install("a", "--mode", "frozen");
  assert.deepEqual(receiptsOf(root), receipts);
});

solverTest("ST-203: random bindings, mounts, versions, edits and deletions on a real disk, one apply after the other, against a model of names and texts", async (t) => {
  const random = seededRandom();
  const chance = (percent) => random.below(100) < percent;
  const { studioRoot, store, projects, rootOf, asset, template } = await appliedSetting(t, ["a"]);
  const NAMES = ["a", "b", "e/a", "e/f/c"];
  const content = () => `${random.pick(["", "1", "22"])}${chance(25) ? "+x" : ""}`;
  const written = (text) => (text.endsWith("+x") ? [text.slice(0, -2), 0o755] : text);
  const treeOf = () => Object.fromEntries(NAMES.filter(() => chance(65)).map((name) => [name, content()]));
  const resources = [];
  for (const [slug, publish, ...versions] of [["pack", asset, "1.0.0", "1.1.0", "2.0.0"], ["sound", asset, "1.0.0", "2.0.0"], ["starter", template, "1.0.0", "2.0.0"]]) {
    // Never two for one path: that is a plan nobody can apply.
    const resource = { slug, isTemplate: publish === template, mounts: { pack: ["x", "y"], sound: ["x/sound", "z/d"], starter: [null, "z"] }[slug], trees: {} };
    for (const version of versions) {
      const tree = { ...treeOf(), a: content() };
      const release = await publish(slug, Object.fromEntries(Object.entries(tree).map(([name, text]) => [name, written(text)])), { version, ...(resource.key ? { resourceId: resource.key.resourceId } : {}) });
      resource.key = { libraryId: release.libraryId, resourceId: release.resourceId };
      resource.trees[version] = tree;
    }
    resources.push(resource);
  }

  const seen = {};
  const count = (name) => { seen[name] = (seen[name] ?? 0) + 1; };
  const root = rootOf("a");
  const manifest = parseYamlDocument("ProjectManifest", textOf(root, "project.yaml"));
  let state = { files: {}, receipts: {}, locked: new Set(), bindings: {} };
  const read = () => Object.fromEntries(readdirSync(root, { recursive: true }).filter((path) => !/^(\.studio|project)/.test(path)).flatMap((path) => {
    const stat = lstatSync(join(root, path));
    return stat.isDirectory() ? (readdirSync(join(root, path)).length === 0 ? [[path, "/"]] : []) : [[path, `${readFileSync(join(root, path), "utf8")}${stat.mode & 0o100 ? "+x" : ""}`]];
  }));
  for (let step = 0; step < 14; step += 1) {
    for (const resource of resources) {
      if (!chance(step === 0 ? 80 : 40)) continue;
      const bound = Object.entries(state.bindings).find(([, binding]) => binding.slug === resource.slug);
      if (bound && chance(35)) delete state.bindings[bound[0]];
      else {
        const version = random.pick(Object.keys(resource.trees));
        state.bindings[bound?.[0] ?? createId("binding")] = { ...resource, version, mount: bound && chance(60) ? bound[1].mount : random.pick(resource.mounts), tree: resource.trees[version] };
      }
    }
    const known = [...new Set([...Object.keys(state.receipts), "x/a", "own"])];
    for (let edits = random.below(3); edits > 0; edits -= 1) {
      const path = join(root, random.pick(known));
      if (existsSync(path) && chance(50)) rmSync(path, { recursive: true });
      else if (!existsSync(path)) { if (existsSync(dirname(path)) && lstatSync(dirname(path)).isDirectory()) { if (chance(25)) mkdirSync(path); else writeFiles(dirname(path), { [path.split("/").at(-1)]: written(content()) }); } }
      else if (lstatSync(path).isFile()) { rmSync(path); writeFiles(dirname(path), { [path.split("/").at(-1)]: written(content()) }); }
    }
    if (chance(20)) { rmSync(join(root, ".studio"), { recursive: true, force: true }); state.receipts = {}; count("forgotten"); }
    manifest.bindings = Object.entries(state.bindings).map(([bindingId, { key, version, isTemplate, mount }]) => ({
      bindingId, target: key, range: version, features: [], updateMode: "manual", mount: { mode: isTemplate ? "seed" : "managed-asset", ...(mount ? { path: mount } : {}) },
    }));
    writeFileSync(join(root, "project.yaml"), JSON.stringify(manifest));

    state.files = read();
    const choices = randomChoices(random, modelOf(state), state.receipts);
    const model = modelOf({ ...state, choices });
    const options = { choices: byChoice(choices), studioRoot, store, projectId: projects.a, mode: { type: "install" }, solver };
    const message = `seed ${SEED}, step ${step}: ${JSON.stringify({ choices, files: state.files, receipts: state.receipts, bindings: Object.values(state.bindings).map(({ slug, version, mount, tree }) => ({ slug, version, mount, tree })) })}`;
    if (model.isWrong) {
      await assertCodeAsync(previewApply(options), "PLAN_INVALID");
      await assertCodeAsync(applyPlan({ ...options, planDigest: blobDigest(Buffer.from("x")) }), "PLAN_INVALID");
      assert.deepEqual(read(), state.files, message);
      continue;
    }
    const { plan } = await previewApply(options);
    const isConflict = Object.values(model.outcome).includes("conflict");
    const outcome = Object.fromEntries([...plan.operations.map(({ path, kind }) => [path, kind]), ...plan.takenOver.map((path) => [path, "takeOver"]), ...plan.conflicts.map(({ path }) => [path, "conflict"])]);
    assert.deepEqual(outcome, model.outcome, message);
    for (const kind of Object.values(outcome)) count(kind);
    if (isConflict) {
      await assertCodeAsync(applyPlan({ ...options, planDigest: plan.digest }), "DIRTY_CONFLICT");
      assert.deepEqual(read(), state.files, message);
      // Somebody clears the way, or some of it.
      for (const { path } of plan.conflicts) if (chance(70) && existsSync(join(root, path))) rmSync(join(root, path), { recursive: true });
      continue;
    }
    const { replaced } = await applyPlan({ ...options, planDigest: plan.digest });
    count("applied");
    for (const choice of Object.values(model.decided)) count(choice);
    const givenUp = replaced === null ? [] : Object.entries(contentOf(join(root, replaced))).filter(([, content]) => content !== "/");
    assert.deepEqual(givenUp, Object.entries(model.givenUp).sort(([a], [b]) => (a < b ? -1 : 1)).map(([path, text]) => [path, [written(text)].flat()[1] ? `755 ${text.slice(0, -2)}` : `644 ${text}`]), message);
    assert.deepEqual(read(), model.files, message);
    state = { ...state, ...model };
    assert.deepEqual(Object.fromEntries(receiptsOf(root).map(({ path, bindingId, ownership }) => [path, [bindingId, ownership]])), Object.fromEntries(Object.entries(state.receipts).map(([path, { binding, isOwned }]) => [path, [binding, isOwned ? "owned" : "managed"]])), message);
    if (step % 3 === 0) assert.equal((await previewApply({ ...options, choices: {} })).plan.isCurrent, true, message);
  }
  // Many more of them, without a disk, are in project-plan.test.mjs.
  assert.ok(seen.create > 0 && seen.applied > 0, JSON.stringify(seen));
});
