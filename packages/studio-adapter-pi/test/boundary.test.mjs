// M0-ADR-0001: this package is the only place where Studio and Pi meet. One file
// reaches studio-core, two the SDK's public entry, and none can write a file.
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { references } from "../../studio-core/test/support/imports.mjs";

const SOURCE = fileURLToPath(new URL("../src/", import.meta.url));
const SDK = "@earendil-works/pi-coding-agent";

function isAllowed(specifier, from) {
  if (specifier === null) return false;
  if (specifier === "../../studio-core/src/index.ts") return from === "core.ts";
  if (specifier === SDK) return ["host.ts", "runs.ts"].includes(from);
  if (specifier === "#core") return true;
  // These two load the whole SDK, so nothing may pull them in on the way.
  return /^#adapter\/[a-z/-]+\.ts$/.test(specifier) && !["#adapter/host.ts", "#adapter/runs.ts"].includes(specifier) && existsSync(join(SOURCE, specifier.slice("#adapter/".length)));
}

test("the adapter imports studio-core, the SDK's public entry and its own files, nothing else", () => {
  const files = readdirSync(SOURCE, { recursive: true }).filter((name) => /\.[cm]?[jt]sx?$/.test(name));
  assert.ok(files.length > 10, "the scan found the sources");
  for (const name of files) {
    // No Node module at all: reading goes through studio-core's checked path functions.
    assert.deepEqual(references(name, readFileSync(join(SOURCE, name), "utf8")).filter((specifier) => !isAllowed(specifier, name)), [], name);
  }
});

test("the check refuses what it should", () => {
  for (const refused of [null, "node:fs", "fs", "node:child_process", `${SDK}/dist/core/session-manager.js`, "@earendil-works/pi-ai", "@/lib/rpc-manager", "../../../lib/x.ts", "#adapter/../../../lib/x.ts", "#adapter/none.ts", "#adapter/host.ts", "#adapter/runs.ts", "studio-core"]) {
    for (const from of ["core.ts", "host.ts", "events.ts"]) assert.equal(isAllowed(refused, from), false, `${refused} from ${from}`);
  }
  assert.equal(isAllowed(SDK, "session/snapshot.ts"), false);
  assert.equal(isAllowed("../../studio-core/src/index.ts", "events.ts"), false);
});

test("package.json is private and depends on the SDK version the fixtures ran against", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.private, true);
  assert.deepEqual(manifest.exports, { ".": "./src/index.ts", "./host": "./src/host.ts", "./runs": "./src/runs.ts" });
  assert.deepEqual(manifest.imports, { "#core": "./src/core.ts", "#adapter/*.ts": "./src/*.ts" });
  const root = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.dependencies, { [SDK]: root.dependencies[SDK] });
});
