// M0-ADR-0001: core knows no host. Every import in src/ must be a Node built-in,
// an approved package, or a file of studio-core itself. Inside, storage and the
// resolver may use the protocol, never the other way round and never each other
// (M0-ADR-0010, M0-ADR-0014).
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { fixtureText } from "./helpers.mjs";

const SOURCE = fileURLToPath(new URL("../src/", import.meta.url));
const APPROVED_PACKAGES = ["typebox", "semver", "js-yaml"];

/** Every module a file refers to, in any syntax; null for one that cannot be read from the source. */
function references(fileName, text) {
  const file = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found = [...file.referencedFiles, ...file.typeReferenceDirectives].map((reference) => reference.fileName);
  const add = (node) => found.push(node && ts.isStringLiteralLike(node) ? node.text : null);
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier) add(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) add(node.expression);
    else if (ts.isImportTypeNode(node)) add(ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined);
    else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) add(node.name);
    else if (ts.isCallExpression(node)) {
      const { expression } = node;
      const isImport = expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = /(^|\.)(require|createRequire|getBuiltinModule)$|^import\.meta\.resolve$|(^|\.)require\.resolve$/.test(expression.getText(file));
      if (isImport || isRequire) add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

/** `from` is the importing file, relative to src/. */
function isAllowed(specifier, from) {
  if (specifier === null) return false;
  if (specifier === "node:sqlite") return from === "storage/driver.ts";
  // One file starts the solver; everything else in the package stays free of processes.
  if (/^(node:)?child_process$/.test(specifier)) return from === "resolver/process.ts" && specifier.startsWith("node:");
  // The verifier must not share the code it checks.
  if (from === "resolver/verify.ts" && specifier.startsWith("#resolver/") && !["#resolver/input.ts", "#resolver/types.ts"].includes(specifier)) return false;
  // The proof schemas are for tests; nothing may come to depend on them.
  if (specifier.startsWith("#storage/proof/") && !from.startsWith("storage/proof/")) return false;
  const ownArea = ["storage", "resolver"].some((area) => specifier.startsWith(`#${area}/`) && from.startsWith(`${area}/`));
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
  for (const directory of ["protocol/", "storage/", "storage/proof/", "resolver/"]) assert.ok(files.some((name) => name.startsWith(directory)), directory);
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

test("package.json maps only #protocol, #storage and #resolver and declares only approved packages", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.imports, { "#protocol/*.ts": "./src/protocol/*.ts", "#storage/*.ts": "./src/storage/*.ts", "#resolver/*.ts": "./src/resolver/*.ts" });
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [...APPROVED_PACKAGES].sort());
  assert.equal(manifest.private, true);
});
