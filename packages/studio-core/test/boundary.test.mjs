// M0-ADR-0001: core knows no host. Every import in src/ must be a Node built-in,
// an approved package, or a file of studio-core itself. Inside, storage and the
// resolver may use the protocol, never the other way round and never each other
// (M0-ADR-0010, M0-ADR-0014). The registry may use the protocol, storage's file
// helpers (M1-ADR-0021), and the resolver's data types, not its code
// (M1-ADR-0025). Only its index may use a database (M1-ADR-0026). The project
// area may use all of these, but of storage only the file helpers, and it is
// handed its solver (M2-ADR-0029). The context area may use the protocol,
// storage with its database and the rules of searching (M3-ADR-0041), and of the registry only the projects, the Studio's
// manifest and the numbered log (M3-ADR-0039); it is
// handed its host (M3-ADR-0038). The execution area may use the same of the
// registry, and storage's database (M4-ADR-0047); for the work trees of the
// attempts also how a project is applied and locked, and one file of it starts
// Git and the runner (M4-ADR-0049, 0052). The run of an attempt also knows which
// Skills are applied, and is handed its host. What makes a result reads the
// project's lock, and holds the Studio's while it does (M4-ADR-0059). One file
// of it makes a release of tasks, and tasks of a release, and so may use all of
// the registry (M6-ADR-0079). A backup is
// of all of it, so the backup area may use every other but the resolver and the
// projects, and only the doctor may use it (M6-ADR-0077). The doctor looks at
// all of it by the readers of every area, and is handed its solver; nothing may
// use it (M6-ADR-0080).
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureText } from "./helpers.mjs";
import { references } from "./support/imports.mjs";

const SOURCE = fileURLToPath(new URL("../src/", import.meta.url));
const APPROVED_PACKAGES = ["typebox", "semver", "js-yaml"];

/** `from` is the importing file, relative to src/. */
function isAllowed(specifier, from) {
  if (specifier === null) return false;
  if (specifier === "node:sqlite") return from === "storage/driver.ts";
  // One file starts the solver, and one Git; everything else in the package stays free of processes.
  if (/^(node:)?child_process$/.test(specifier)) return ["resolver/process.ts", "execution/programs.ts"].includes(from) && specifier.startsWith("node:");
  // The verifier must not share the code it checks.
  if (from === "resolver/verify.ts" && specifier.startsWith("#resolver/") && !["#resolver/input.ts", "#resolver/types.ts"].includes(specifier)) return false;
  // The proof schemas are for tests; nothing may come to depend on them.
  if (specifier.startsWith("#storage/proof/") && !from.startsWith("storage/proof/")) return false;
  const ownArea = ["storage", "resolver", "registry", "project", "context", "execution", "backup", "doctor"].some((area) => specifier.startsWith(`#${area}/`) && from.startsWith(`${area}/`))
    || (["#storage/files.ts", "#resolver/types.ts"].includes(specifier) && from.startsWith("registry/"))
    || (specifier === "#storage/index.ts" && ["registry/registry-index.ts", "project/write-lock.ts", "context/database.ts", "context/copies.ts", "execution/database.ts", "execution/copies.ts"].includes(from))
    || (from.startsWith("context/") && ["#storage/files.ts", "#storage/search-text.ts", "#registry/projects.ts", "#registry/numbered-log.ts", "#registry/studio.ts"].includes(specifier))
    || (from.startsWith("execution/") && ["#storage/files.ts", "#registry/projects.ts", "#registry/numbered-log.ts", "#registry/studio.ts"].includes(specifier))
    || (["execution/git.ts", "execution/work-tree.ts", "execution/steps.ts"].includes(from) && ["#project/apply.ts", "#project/files.ts", "#project/records.ts"].includes(specifier))
    || (from.startsWith("backup/") && (/^#(registry|context|execution)\//.test(specifier) || ["#storage/index.ts", "#storage/files.ts"].includes(specifier)))
    || (from.startsWith("doctor/") && (/^#(registry|project|context|execution|backup)\//.test(specifier) || ["#storage/index.ts", "#storage/files.ts", "#resolver/process.ts", "#resolver/wire.ts"].includes(specifier)))
    || (from === "execution/task-sets.ts" && specifier.startsWith("#registry/"))
    || (from === "execution/results.ts" && specifier === "#project/files.ts")
    || (from === "execution/runs.ts" && specifier === "#project/applied-skills.ts")
    || (["execution/attempts.ts", "execution/reconcile.ts", "execution/results.ts", "execution/checks.ts", "execution/task-deletion.ts"].includes(from) && specifier === "#project/write-lock.ts")
    || (from.startsWith("project/") && (specifier.startsWith("#registry/") || specifier === "#storage/files.ts" || (specifier.startsWith("#resolver/") && !["#resolver/process.ts", "#resolver/index.ts"].includes(specifier))));
  if (specifier.startsWith("#protocol/") || ownArea) {
    // Package imports resolve inside their directory; `..` would leave it.
    return specifier.endsWith(".ts") && !specifier.split("/").includes("..") && existsSync(join(SOURCE, specifier.slice(1)));
  }
  if (specifier.startsWith("node:")) return isBuiltin(specifier) && specifier !== "node:module";
  return APPROVED_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`));
}

test("studio-core imports nothing outside its boundary", () => {
  const files = readdirSync(SOURCE, { recursive: true }).filter((name) => /\.[cm]?[jt]sx?$/.test(name));
  assert.ok(files.length > 15, "the scan found the sources");
  for (const directory of ["protocol/", "storage/", "storage/proof/", "resolver/", "registry/", "project/", "context/", "execution/", "backup/", "doctor/"]) assert.ok(files.some((name) => name.startsWith(directory)), directory);
  let count = 0;
  for (const name of files) {
    const specifiers = references(name, readFileSync(join(SOURCE, name), "utf8"));
    count += specifiers.length;
    assert.deepEqual(specifiers.filter((specifier) => !isAllowed(specifier, name)), [], name);
  }
  assert.ok(count > 50, "the scan found the imports");
});

test("the scan catches every kind of forbidden import", () => {
  const expected = [...fixtureText("boundary/violations.ts.txt").matchAll(/\/\/ expect: (.+)$/gm)].map(([, name]) => (name === "unreadable" ? null : name));
  const refused = references("violations.ts", fixtureText("boundary/violations.ts.txt")).filter((specifier) => !isAllowed(specifier, "protocol/violations.ts"));
  assert.ok(expected.length >= 15);
  assert.deepEqual(refused.map(String).sort(), expected.map(String).sort());
});

test("storage may use the protocol, but only its driver knows SQLite and only proof/ knows the proof schemas", () => {
  const allowed = (specifier) => ["index.ts", "protocol/a.ts", "storage/a.ts", "storage/driver.ts", "storage/proof/a.ts"].filter((from) => isAllowed(specifier, from));
  assert.deepEqual(allowed("#protocol/ids.ts").length, 5);
  assert.deepEqual(allowed("#storage/driver.ts"), ["storage/a.ts", "storage/driver.ts", "storage/proof/a.ts"]);
  assert.deepEqual(allowed("node:sqlite"), ["storage/driver.ts"]);
  assert.deepEqual(allowed("#storage/proof/registry.ts"), ["storage/proof/a.ts"]);
  for (const refused of ["next/server", "@/lib/paths", "../../lib/x.ts", "#storage/../../../lib/paths.ts", "#storage/not-there.ts", "better-sqlite3"]) assert.deepEqual(allowed(refused), [], refused);
});

test("the resolver knows the protocol only, one file of it starts a process, and the verifier shares no solving code", () => {
  const allowed = (specifier) => ["index.ts", "protocol/a.ts", "storage/a.ts", "resolver/a.ts", "resolver/process.ts", "resolver/verify.ts", "resolver/input.ts"].filter((from) => isAllowed(specifier, from));
  assert.deepEqual(allowed("#resolver/input.ts"), ["resolver/a.ts", "resolver/process.ts", "resolver/verify.ts", "resolver/input.ts"]);
  assert.deepEqual(allowed("#resolver/domain.ts"), ["resolver/a.ts", "resolver/process.ts", "resolver/input.ts"]);
  assert.deepEqual(allowed("#storage/driver.ts"), ["storage/a.ts"]);
  assert.deepEqual(allowed("node:child_process"), ["resolver/process.ts"]);
  assert.deepEqual(allowed("child_process"), []);
  // What the verifier does share must not lead back to the solver's side.
  const shared = references("input.ts", readFileSync(join(SOURCE, "resolver/input.ts"), "utf8")).filter((specifier) => specifier.startsWith("#resolver/"));
  assert.deepEqual(shared, ["#resolver/types.ts"]);
  assert.deepEqual(references("types.ts", readFileSync(join(SOURCE, "resolver/types.ts"), "utf8")).filter((specifier) => specifier.startsWith("#resolver/")), []);
});

test("the registry knows the protocol, storage's file helpers and the resolver's types, only its index a database, starts nothing, and nothing depends on it", () => {
  const allowed = (specifier) => ["index.ts", "protocol/a.ts", "storage/a.ts", "resolver/a.ts", "registry/a.ts", "registry/registry-index.ts"].filter((from) => isAllowed(specifier, from));
  assert.deepEqual(allowed("#registry/catalog.ts"), ["registry/a.ts", "registry/registry-index.ts"]);
  assert.deepEqual(allowed("#storage/files.ts"), ["storage/a.ts", "registry/a.ts", "registry/registry-index.ts"]);
  assert.deepEqual(allowed("#storage/index.ts"), ["storage/a.ts", "registry/registry-index.ts"], "no record depends on a database");
  assert.deepEqual(allowed("#storage/connection.ts"), ["storage/a.ts"]);
  assert.deepEqual(allowed("#resolver/types.ts"), ["resolver/a.ts", "registry/a.ts", "registry/registry-index.ts"]);
  for (const code of ["input", "domain", "resolve", "process", "verify", "index"]) assert.deepEqual(allowed(`#resolver/${code}.ts`), ["resolver/a.ts"]);
  for (const refused of ["node:sqlite", "node:child_process", "#registry/not-there.ts", "#registry/../storage/driver.ts"]) assert.deepEqual(allowed(refused), [], refused);
});

test("the project area knows the registry, the resolver and storage's file helpers, but nothing that starts a solver, and nothing depends on it", () => {
  const allowed = (specifier) => ["index.ts", "protocol/a.ts", "storage/a.ts", "resolver/a.ts", "registry/a.ts", "registry/registry-index.ts", "project/a.ts"].filter((from) => isAllowed(specifier, from));
  assert.deepEqual(allowed("#project/bindings.ts"), ["project/a.ts"]);
  for (const known of ["#protocol/ids.ts", "#registry/snapshot.ts", "#registry/projects.ts", "#resolver/resolve.ts", "#resolver/domain.ts", "#storage/files.ts"]) assert.ok(allowed(known).includes("project/a.ts"), known);
  // Not even by way of the resolver's entry, which can.
  for (const refused of ["#resolver/process.ts", "#resolver/index.ts", "#storage/index.ts", "#storage/connection.ts", "#project/not-there.ts", "node:child_process", "node:sqlite"]) assert.ok(!allowed(refused).includes("project/a.ts"), refused);
});

test("the context area knows projects and the database, but no library, resolver or host, and nothing depends on it", () => {
  const allowed = (specifier) => ["index.ts", "protocol/a.ts", "storage/a.ts", "resolver/a.ts", "registry/a.ts", "project/a.ts", "context/a.ts", "context/database.ts", "context/copies.ts"].filter((from) => isAllowed(specifier, from));
  assert.deepEqual(allowed("#context/sessions.ts"), ["context/a.ts", "context/database.ts", "context/copies.ts"]);
  assert.deepEqual(allowed("#storage/index.ts"), ["storage/a.ts", "context/database.ts", "context/copies.ts"], "two files open the database");
  for (const known of ["#protocol/session.ts", "#registry/projects.ts", "#registry/numbered-log.ts", "#registry/studio.ts", "#storage/files.ts", "#storage/search-text.ts"]) assert.ok(allowed(known).includes("context/a.ts"), known);
  for (const refused of ["#registry/grants.ts", "#registry/index.ts", "#project/files.ts", "#resolver/types.ts", "#storage/connection.ts", "node:sqlite", "../../studio-adapter-pi/src/index.ts", "@earendil-works/pi-coding-agent"]) assert.ok(!allowed(refused).includes("context/a.ts"), refused);
});

test("the execution area knows projects and the database, but no session, library, resolver or host, one file of it starts programs, three know how a project is applied, and nothing depends on it", () => {
  const allowed = (specifier) => ["index.ts", "protocol/a.ts", "storage/a.ts", "resolver/a.ts", "registry/a.ts", "project/a.ts", "context/a.ts", "execution/a.ts", "execution/database.ts", "execution/copies.ts", "execution/programs.ts", "execution/work-tree.ts", "execution/runs.ts"].filter((from) => isAllowed(specifier, from));
  assert.deepEqual(allowed("#execution/tasks.ts"), ["execution/a.ts", "execution/database.ts", "execution/copies.ts", "execution/programs.ts", "execution/work-tree.ts", "execution/runs.ts"]);
  assert.deepEqual(allowed("#project/applied-skills.ts"), ["project/a.ts", "execution/runs.ts"]);
  assert.deepEqual(allowed("node:child_process"), ["execution/programs.ts"]);
  assert.deepEqual(allowed("#project/apply.ts"), ["project/a.ts", "execution/work-tree.ts"]);
  assert.deepEqual(allowed("#storage/index.ts"), ["storage/a.ts", "execution/database.ts", "execution/copies.ts"]);
  for (const known of ["#protocol/task.ts", "#storage/files.ts", "#registry/projects.ts", "#registry/numbered-log.ts", "#registry/studio.ts"]) assert.ok(allowed(known).includes("execution/a.ts"), known);
  for (const refused of ["#context/sessions.ts", "#registry/grants.ts", "#registry/index.ts", "#project/files.ts", "#resolver/types.ts", "#storage/connection.ts", "node:sqlite", "node:child_process"]) assert.ok(!allowed(refused).includes("execution/a.ts"), refused);
});

test("the backup area knows whatever a Studio holds, but no resolver, project's files or process, and nothing depends on it", () => {
  const allowed = (specifier) => ["index.ts", "protocol/a.ts", "storage/a.ts", "resolver/a.ts", "registry/a.ts", "project/a.ts", "context/a.ts", "execution/a.ts", "backup/a.ts"].filter((from) => isAllowed(specifier, from));
  assert.deepEqual(allowed("#backup/list.ts"), ["backup/a.ts"]);
  for (const known of ["#protocol/ids.ts", "#storage/index.ts", "#storage/files.ts", "#registry/catalog.ts", "#context/database.ts", "#execution/database.ts"]) assert.ok(allowed(known).includes("backup/a.ts"), known);
  for (const refused of ["#storage/connection.ts", "#project/files.ts", "#resolver/types.ts", "node:sqlite", "node:child_process"]) assert.ok(!allowed(refused).includes("backup/a.ts"), refused);
});

test("the doctor may read by whatever any area has, but opens no database and starts nothing by itself, and nothing depends on it", () => {
  const allowed = (specifier) => ["index.ts", "protocol/a.ts", "storage/a.ts", "resolver/a.ts", "registry/a.ts", "project/a.ts", "context/a.ts", "execution/a.ts", "backup/a.ts", "doctor/a.ts"].filter((from) => isAllowed(specifier, from));
  assert.deepEqual(allowed("#doctor/findings.ts"), ["doctor/a.ts"]);
  for (const known of ["#backup/inventory.ts", "#project/files.ts", "#execution/reconcile.ts", "#context/database.ts", "#storage/index.ts"]) assert.ok(allowed(known).includes("doctor/a.ts"), known);
  for (const refused of ["#storage/connection.ts", "#storage/driver.ts", "#resolver/index.ts", "node:sqlite", "node:child_process"]) assert.ok(!allowed(refused).includes("doctor/a.ts"), refused);
});

test("the verifier of a plan shares nodes and the counter with the compiler, and nothing that decides", () => {
  const source = readFileSync(join(SOURCE, "context/plan-verify.ts"), "utf8");
  assert.deepEqual(references("plan-verify.ts", source).filter((specifier) => specifier.startsWith("#context/")).sort(), ["#context/graph.ts", "#context/plan.ts", "#context/tokens.ts"]);
  assert.match(source, /^import type \{[^}]+\} from "#context\/plan\.ts";$/m, "of the compiler only its types");
});

test("package.json maps only #protocol, #storage, #resolver, #registry, #project, #context, #execution, #backup and #doctor and declares only approved packages", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.imports, { "#protocol/*.ts": "./src/protocol/*.ts", "#storage/*.ts": "./src/storage/*.ts", "#resolver/*.ts": "./src/resolver/*.ts", "#registry/*.ts": "./src/registry/*.ts", "#project/*.ts": "./src/project/*.ts", "#context/*.ts": "./src/context/*.ts", "#execution/*.ts": "./src/execution/*.ts", "#backup/*.ts": "./src/backup/*.ts", "#doctor/*.ts": "./src/doctor/*.ts" });
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [...APPROVED_PACKAGES].sort());
  assert.equal(manifest.private, true);
});
