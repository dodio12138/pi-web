// M0-ADR-0001: core knows no host. Every import in src/ must be a Node built-in,
// an approved package, or a file of the protocol module itself.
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

function isAllowed(specifier) {
  if (specifier === null) return false;
  if (specifier.startsWith("#protocol/")) {
    // Package imports resolve inside src/protocol; `..` would leave it.
    return specifier.endsWith(".ts") && !specifier.split("/").includes("..") && existsSync(join(SOURCE, specifier.slice(1)));
  }
  if (specifier.startsWith("node:")) return isBuiltin(specifier) && specifier !== "node:module";
  return APPROVED_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`));
}

test("studio-core imports nothing outside its boundary", () => {
  const files = readdirSync(SOURCE, { recursive: true }).filter((name) => /\.[cm]?[jt]sx?$/.test(name));
  assert.ok(files.length > 15, "the scan found the sources");
  let count = 0;
  for (const name of files) {
    const specifiers = references(name, readFileSync(join(SOURCE, name), "utf8"));
    count += specifiers.length;
    assert.deepEqual(specifiers.filter((specifier) => !isAllowed(specifier)), [], name);
  }
  assert.ok(count > 50, "the scan found the imports");
});

test("the scan catches every kind of forbidden import", () => {
  const expected = [...fixtureText("boundary/violations.ts.txt").matchAll(/\/\/ expect: (.+)$/gm)].map(([, name]) => (name === "unreadable" ? null : name));
  const refused = references("violations.ts", fixtureText("boundary/violations.ts.txt")).filter((specifier) => !isAllowed(specifier));
  assert.ok(expected.length >= 15);
  assert.deepEqual(refused.map(String).sort(), expected.map(String).sort());
});

test("package.json maps only #protocol and declares only approved packages", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.imports, { "#protocol/*.ts": "./src/protocol/*.ts" });
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [...APPROVED_PACKAGES].sort());
  assert.equal(manifest.private, true);
});
