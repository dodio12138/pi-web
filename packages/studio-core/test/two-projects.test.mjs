// M1's demonstration (ST-105): one Studio and two Git repositories, on the command line alone. Nothing here is a real game.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { main } from "../scripts/studio-cli.mjs";
import { canonicalize, createId, parseYamlDocument } from "../src/index.ts";
import { openDiskStore, readCatalogSnapshot } from "../src/registry/index.ts";
import { resolveProject } from "../src/resolver/index.ts";
import { POLICY } from "./support/catalogs.mjs";
import { temporaryDirectory } from "./support/databases.mjs";
import { withoutFlushes } from "./support/disk-steps.mjs";
import { stateOf, writeFiles } from "./support/drafts.mjs";
import { solver, solverTest } from "./support/solver.mjs";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");
const HIDDEN = "NOT_FOUND_OR_DENIED: Not found, or access is not allowed.\n";

/** Two repositories with a Godot project each, and the Studio with what they share and what is private to A. */
async function demonstration(t) {
  withoutFlushes(t);
  const place = temporaryDirectory(t);
  const at = (...parts) => join(place, ...parts);
  const root = at("studio");
  /** Runs one command, which must end like this, and returns its JSON or its text. */
  const studio = async (args, code = 0) => {
    const written = { out: "", err: "" };
    const status = await main(args, { out: (text) => { written.out += text; }, err: (text) => { written.err += text; } });
    assert.equal(status, code, `${args.slice(0, 2).join(" ")}: ${written.out}${written.err}`);
    return args.includes("--json") ? JSON.parse(written.out) : written.out + written.err;
  };
  const inStudio = (...args) => studio([...args, "--studio", root]);
  const refused = (code, ...args) => studio([...args, "--studio", root], code);

  mkdirSync(at("home"));
  const git = (name, ...args) => {
    const env = { PATH: process.env.PATH, HOME: at("home"), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", LC_ALL: "C" };
    const { status, stdout, stderr } = spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: at(name), env, encoding: "utf8" });
    assert.equal(status, 0, stderr);
    return stdout;
  };
  await studio(["init", "--name", "Demonstration", "--path", root]);
  const projects = {};
  for (const name of ["a", "b"]) {
    writeFiles(at(name), { "project.godot": `config_version=5\n[application]\nconfig/name="${name}"\n`, "scenes/main.tscn": "[gd_scene format=3]\n" });
    git(name, "init", "--quiet");
    git(name, "add", ".");
    git(name, "commit", "--quiet", "-m", "synthetic project");
    projects[name] = (await inStudio("project", "create", "--root", at(name), "--name", `Game ${name}`, "--json")).project.projectId;
  }

  const [shared, own] = [createId("library"), createId("library")];
  const sources = {
    [shared]: (await inStudio("source", "approve", shared, "--allow", "publish,lifecycle", "--json")).source.sourceId,
    [own]: (await inStudio("source", "approve", own, "--allow", "publish", "--project", projects.a, "--json")).source.sourceId,
  };
  /** Writes a draft, or completes one that is there, and publishes it. Returns what the command line says about the release. */
  const publish = async (libraryId, slug, kind, files, entrypoints, manifest = {}) => {
    const identity = { libraryId, resourceId: createId("resource"), slug };
    const resource = {
      schemaVersion: 1, identity, kind, version: "1.0.0", metadata: { name: slug, description: `about ${slug}`, tags: [] }, entrypoints, dependencies: [], permissionsRequested: [], license: { status: "declared", expression: "MIT" }, ...manifest,
    };
    writeFiles(at("drafts", slug), { ...files, "resource.yaml": JSON.stringify(resource) });
    const { record } = await inStudio("resource", "publish", at("drafts", slug), "--source", sources[libraryId], "--json");
    return { key: { libraryId, resourceId: identity.resourceId }, name: `${libraryId}/${identity.resourceId}@1.0.0`, record };
  };
  const notes = await publish(own, "boss-notes", "knowledge", { "index.md": "# 首领的弱点\n" }, { index: "index.md" });
  const releases = {
    notes,
    asset: await publish(shared, "hero-sprites", "asset", { "sprites/hero.png": PNG, "sprites/tree.png": Buffer.concat([PNG, PNG]) }, { folder: "sprites" }, { license: { status: "unknown" } }),
    skill: await publish(shared, "godot-help", "skill", { "SKILL.md": "# Godot\n" }, { skill: "SKILL.md" }, { permissionsRequested: ["project.read"] }),
    // A shared one that only works for who may read A's notes.
    guide: await publish(shared, "boss-guide", "skill", { "SKILL.md": "# Boss\n" }, { skill: "SKILL.md" }, { dependencies: [{ type: "required", target: notes.key, range: "^1.0.0" }] }),
  };
  const slugs = async (project, ...args) => (await inStudio("registry", "search", ...args, ...(project ? ["--project", projects[project]] : []), "--json")).resources.map(({ slug }) => slug).sort();
  return { at, root, git, projects, libraries: { shared, own }, releases, publish, inStudio, refused, slugs };
}

const objects = (root) => stateOf(join(root, ".studio/store"));
const stored = (root) => readdirSync(join(root, ".studio/store/blobs"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length;
/** A changes a copy of the shared asset and publishes that as its own. There is no command for a fork yet. */
async function copyByA({ at, root, publish, libraries, releases: { asset } }) {
  const before = stored(root);
  assert.equal(before, 5, "one object for each different file, however many projects read it");
  cpSync(at("drafts/hero-sprites"), at("drafts/hero-of-a"), { recursive: true });
  const { libraryId, resourceId, version, revisionDigest } = asset.record;
  const derivedFrom = [{ libraryId, resourceId, version, revisionDigest }];
  const copy = await publish(libraries.own, "hero-of-a", "asset", { "sprites/hero.png": Buffer.concat([PNG, Buffer.from("changed")]) }, { folder: "sprites" }, { provenance: { derivedFrom } });
  assert.equal(stored(root), before + 1, "the unchanged file is not stored again");
  return { copy, derivedFrom };
}

test("M1: two projects, a shared library and a private one, on the command line alone", async (t) => {
  const setting = await demonstration(t);
  const { at, root, git, projects, libraries, releases: { notes, asset, skill }, inStudio, refused, slugs } = setting;
  const as = (project) => ["--project", projects[project]];
  await t.test("R04: B neither finds nor opens what is private to A, until a grant and only as long as that holds", async () => {
    const everywhere = ["boss-guide", "godot-help", "hero-sprites"];
    const all = [...everywhere, "boss-notes"].sort();
    assert.deepEqual([await slugs(null), await slugs("a"), await slugs("b")], [all, all, everywhere]);

    // As if there were no such thing: the same words as for something that never was.
    const nothing = [notes.name.replace("@1.0.0", "@7.0.0"), `${libraries.own}/${createId("resource")}@1.0.0`, `${createId("library")}/${createId("resource")}@1.0.0`];
    for (const name of [notes.name, ...nothing]) assert.equal(await refused(3, "registry", "show", name, ...as("b")), HIDDEN);
    const unfound = "No resource was found.\n";
    assert.deepEqual([await inStudio("registry", "search", "首领", ...as("b")), await inStudio("registry", "search", "boss-notes", ...as("b")), await inStudio("registry", "search", "--library", libraries.own, ...as("b"))], [unfound, unfound, unfound]);

    const { grant } = await inStudio("project", "grant", projects.b, "--reads", projects.a, "--json");
    assert.deepEqual([await slugs("b"), await slugs("a")], [all, all]);
    assert.equal(await inStudio("registry", "show", notes.name, ...as("b")), await inStudio("registry", "show", notes.name));
    const line = `${grant.grantId}  ${projects.b} reads ${projects.a}  `;
    assert.equal(await inStudio("project", "list"), `${projects.a}  ${at("a")}  Game a\n${projects.b}  ${at("b")}  Game b\n${line}in force\n`);
    assert.equal(await inStudio("project", "grant", projects.b, "--reads", projects.a), `${line}in force\nNothing changed.\n`);
    const { grant: { grantId: other } } = await inStudio("project", "grant", projects.b, "--reads", projects.a, "--expires", "2999-01-01T00:00:00Z", "--json");
    assert.equal(await inStudio("project", "revoke", other), `${other}  ${projects.b} reads ${projects.a} until 2999-01-01T00:00:00Z  withdrawn\n${projects.b} can still read ${projects.a}, because of:\n  ${line}in force\n`);
    assert.equal(await inStudio("project", "revoke", grant.grantId), `${line}withdrawn\n`);
    assert.equal(await inStudio("project", "revoke", grant.grantId), `${line}withdrawn\nNothing changed.\n`);
    assert.deepEqual(await slugs("b"), everywhere);
    assert.equal(await refused(3, "registry", "show", notes.name, ...as("b")), HIDDEN);
  });

  await t.test("ST-105: what a release is and asks for can be seen (section 3.1 item 2)", async () => {
    const { source: { sourceId } } = await inStudio("registry", "show", asset.name, "--json");
    assert.equal(await inStudio("registry", "show", asset.name, ...as("b")), [
      "hero-sprites 1.0.0  asset  hero-sprites", "  about hero-sprites", `  ${asset.name.split("@")[0]}`, `  revision ${asset.record.revisionDigest}`, `Source: ${sourceId}, shared, approved`,
      "License: unknown, so nobody has said what may be done with it", "Permissions it asks for: none", "Dependencies: none", "Files (2):", `  sprites/hero.png  ${PNG.length} bytes`, `  sprites/tree.png  ${2 * PNG.length} bytes`, "",
    ].join("\n"));
    await inStudio("resource", "lifecycle", skill.name, "deprecated", "--source", sourceId);
    assert.match(await inStudio("registry", "show", skill.name), /^godot-help 1\.0\.0 \(deprecated\) [^]*\nLicense: MIT\nPermissions it asks for:\n {2}project\.read\n/);
  });

  await t.test("R03: A changes its own copy of a shared asset, and B's stays as it is", async () => {
    const show = (project, name = asset.name) => inStudio("registry", "show", name, ...as(project), "--json");
    const [seen, kept] = [await show("b"), objects(root)];
    assert.deepEqual(await show("a"), seen);

    const { copy, derivedFrom } = await copyByA(setting);
    const after = objects(root);
    // Directories do change when something is added to them.
    for (const [name, state] of Object.entries(kept)) if (/[0-9a-f]{64}$/.test(name)) assert.equal(after[name], state, name);
    assert.deepEqual(await show("b"), seen);
    assert.deepEqual((await show("a", copy.name)).manifest.provenance, { derivedFrom });
    assert.equal(await refused(3, "registry", "show", copy.name, ...as("b")), HIDDEN);
    assert.deepEqual([await slugs("a", "hero"), await slugs("b", "hero")], [["hero-of-a", "hero-sprites"], ["hero-sprites"]]);
  });

  await t.test("ST-105: the repositories got their project.yaml and nothing else", async () => {
    for (const name of ["a", "b"]) {
      assert.equal(git(name, "status", "--porcelain", "--untracked-files=all"), "?? project.yaml\n");
      git(name, "add", "project.yaml");
      git(name, "commit", "--quiet", "-m", "register");
    }
    // On another machine, or in another place, the clone is registered.
    git("b", "clone", "--quiet", at("b"), at("clone"));
    assert.equal(await inStudio("project", "register", "--root", at("clone")), `${projects.b}  ${at("clone")}\nIt was at ${at("b")} before.\n`);
    assert.equal(git("clone", "status", "--porcelain"), "");
    await refused(1, "project", "create", "--root", at("a"), "--name", "again");
  });
});

solverTest("R03, R04: the same needs resolve for A and fail for B, which learns nothing, and B's lock outlives A's copy", async (t) => {
  const setting = await demonstration(t);
  const { at, root, projects, libraries, releases: { notes, asset, guide }, inStudio } = setting;
  const { bindings: none, ...manifest } = parseYamlDocument("ProjectManifest", readFileSync(at("b/project.yaml")));
  assert.deepEqual(none, []);
  const needing = (...targets) => ({ ...manifest, bindings: targets.map(({ key }) => ({ bindingId: createId("binding"), target: key, range: "^1.0.0", features: [], updateMode: "manual", mount: { mode: "agent-only" } })) });
  const resolve = async (project, needs, { lock = null, mode = "install" } = {}) => {
    const { snapshot, problems } = await readCatalogSnapshot({ studioRoot: root, store: openDiskStore(root), policy: POLICY, projectId: projects[project] });
    assert.deepEqual(problems, []);
    return { snapshot, result: await resolveProject({ schemaVersion: 1, snapshot, manifest: needs, lock, mode: { type: mode } }, { solver }) };
  };

  // Directly, and by way of a shared resource. The library's ID stands in what B asks for, or in the shared manifest. Nothing else is said.
  for (const needs of [needing(notes), needing(guide)]) {
    assert.equal((await resolve("a", needs)).result.status, "resolved");
    const { snapshot, result } = await resolve("b", needs);
    assert.deepEqual([result.status, result.error.code, result.incompleteLibraries, result.explanation], ["failed", "SOURCE_INCOMPLETE", [libraries.own], undefined]);
    assert.ok(!JSON.stringify([snapshot.sources, result]).includes(notes.key.resourceId) && !JSON.stringify([snapshot, result]).includes("boss-notes"));
  }
  // A library that never was gives the same answer.
  const [unknown, hidden] = await Promise.all([{ key: { libraryId: createId("library"), resourceId: createId("resource") } }, notes].map((target) => resolve("b", needing(target))));
  assert.deepEqual([unknown.result.status, unknown.result.error], [hidden.result.status, hidden.result.error]);

  // With a grant it resolves for B, too. When that ends, the lock from then opens nothing either.
  const { grant } = await inStudio("project", "grant", projects.b, "--reads", projects.a, "--json");
  const lentNeeds = needing(guide);
  const { result: lent } = await resolve("b", lentNeeds);
  assert.equal(lent.lock.instances.length, 2);
  await inStudio("project", "revoke", grant.grantId);
  for (const mode of ["install", "frozen"]) {
    const { result } = await resolve("b", lentNeeds, { lock: lent.lock, mode });
    assert.deepEqual([result.status, result.error.code], ["failed", "SOURCE_INCOMPLETE"], mode);
  }

  const needs = needing(asset);
  const { snapshot, result: { lock } } = await resolve("b", needs);
  await copyByA(setting);
  for (const mode of ["install", "frozen"]) {
    const again = await resolve("b", needs, { lock, mode });
    assert.deepEqual([canonicalize(again.result.lock), again.snapshot], [canonicalize(lock), snapshot], mode);
  }
});
