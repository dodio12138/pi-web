import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Compile as CompileJsonSchema } from "typebox/schema";
import {
  CORE_EVENT_TYPES, DOCUMENT_SCHEMAS, ERROR_CODES, ID_PREFIXES, NO_HOST_CAPABILITIES, SPEC_ERROR_NAMES, StudioError, assessSchemaVersion, createId,
  formatResourceKey, idKind, isCoreEventType, isId, parseDocument, parseJsonDocument, parseResourceKey, parseYamlDocument, toStudioError,
} from "../src/index.ts";
import { GENERATED_SCHEMA_URL, generateJsonSchema } from "../src/protocol/schema/generate.ts";
import { assertCode, fixtureJson, fixtureText, fixtureYaml } from "./helpers.mjs";

const releases = fixtureJson("valid/releases.json");
const trees = fixtureJson("valid/trees.json");
const records = fixtureJson("valid/records.json");
const manifest = fixtureYaml("valid/skill-v1.yaml");

const VALID = {
  ...records,
  ResourceManifest: manifest,
  TreeManifest: trees["skill-v1"],
  ReleaseRecord: releases["skill-v1"],
  ProjectManifest: fixtureYaml("valid/project-a.yaml"),
  ProjectLock: fixtureYaml("valid/project-a.lock.yaml"),
};
const clone = (value) => structuredClone(value);

test("M0-P01: every document type accepts its valid fixture", () => {
  assert.deepEqual(Object.keys(VALID).sort(), Object.keys(DOCUMENT_SCHEMAS).sort());
  for (const [type, value] of Object.entries(VALID)) {
    assert.deepEqual(parseDocument(type, clone(value)), value, type);
    assert.deepEqual(parseJsonDocument(type, JSON.stringify(value)), value, type);
  }
});

test("M0-P01: a newer major is refused for its version, before its unknown fields", () => {
  for (const [type, value] of Object.entries(VALID)) {
    if (!("schemaVersion" in value)) continue;
    const error = assertCode(() => parseDocument(type, { ...value, schemaVersion: 2, addedLater: true }), "UNSUPPORTED_VERSION");
    assert.deepEqual(error.details, { documentType: type, found: 2, supported: 1, direction: "newer" });
    for (const schemaVersion of [0, -1, 1.5, "1", null, undefined, true, 2 ** 53]) {
      const bad = { ...value, schemaVersion };
      if (schemaVersion === undefined) delete bad.schemaVersion;
      assertCode(() => parseDocument(type, bad), "INVALID_SCHEMA", "version.invalid");
    }
  }
});

test("M0-P01: older majors are readable only when a migrator exists", () => {
  const support = { current: 3, migratableFrom: [2] };
  assert.deepEqual([0, 1, 2, 3, 4].map((found) => assessSchemaVersion(found, support)), ["invalid", "older", "migratable", "current", "newer"]);
  assert.equal(assessSchemaVersion(1), "current");
});

/** Every object in a document, by the path to it. */
function* objectsIn(value, path = []) {
  if (typeof value !== "object" || value === null) return;
  if (!Array.isArray(value)) yield path;
  for (const [key, item] of Object.entries(value)) yield* objectsIn(item, [...path, key]);
}
const at = (value, path) => path.reduce((item, key) => item[key], value);

test("M0-P01: an unknown field is refused at every level, except inside free-form data", () => {
  const freeForm = /^(extensions\..+|payload(\..+)?)$/;
  for (const [type, value] of Object.entries(VALID)) {
    for (const path of objectsIn(value)) {
      if (freeForm.test(path.join("."))) continue;
      for (const name of ["Not A Field", "constructor", "toString", "hasOwnProperty"]) {
        const bad = clone(value);
        at(bad, path)[name] = 1;
        assertCode(() => parseDocument(type, bad), "INVALID_SCHEMA");
      }
      const polluted = JSON.parse(JSON.stringify(value));
      Object.defineProperty(at(polluted, path), "__proto__", { value: 1, enumerable: true, configurable: true, writable: true });
      assertCode(() => parseDocument(type, polluted), "INVALID_SCHEMA");
    }
  }
});

test("wrong value types anywhere give INVALID_SCHEMA, never another exception", () => {
  for (const [type, value] of Object.entries(VALID)) {
    for (const junk of [null, 1, "x", true, [], {}, [null], -1.5]) {
      if (type !== "none") assertCode(() => parseDocument(type, junk), "INVALID_SCHEMA");
      for (const path of objectsIn(value)) {
        for (const key of Object.keys(at(value, path))) {
          const changed = clone(value);
          at(changed, path)[key] = junk;
          try {
            parseDocument(type, changed);
          } catch (error) {
            assert.ok(error instanceof StudioError, `${type} ${path.join(".")}.${key}: ${error.stack}`);
            assert.ok(["INVALID_SCHEMA", "UNSUPPORTED_VERSION"].includes(error.code));
          }
        }
      }
    }
  }
});

test("M0-P01: ordinary unknown extensions are kept untouched; critical ones are refused unless known", () => {
  const withExtensions = (extensions) => ({ ...clone(manifest), extensions });
  const ordinary = {
    "org.example.tool/notes": { any: ["thing", 1.5, null], permissions: ["project.write"] },
    "com.example.flag": true,
    "com.example.not-critical": { critical: false },
  };
  assert.deepEqual(parseDocument("ResourceManifest", withExtensions(clone(ordinary))).extensions, ordinary);

  const critical = withExtensions({ "org.example.tool/rule": { critical: true } });
  const error = assertCode(() => parseDocument("ResourceManifest", critical), "UNSUPPORTED_CAPABILITY");
  assert.equal(error.details.capability, "extension:org.example.tool/rule");
  assert.ok(parseDocument("ResourceManifest", critical, { knownExtensions: new Set(["org.example.tool/rule"]) }));

  assertCode(() => parseDocument("ResourceManifest", withExtensions({ "org.example.x": { critical: "yes" } })), "INVALID_SCHEMA", "extension.criticalNotBoolean");
  for (const name of ["notes", "Org.Example", "org..example", "org.example/", "/x", "org.example/a/b", ""]) {
    assertCode(() => parseDocument("ResourceManifest", withExtensions({ [name]: {} })), "INVALID_SCHEMA");
  }
});

test("M0-P01: IDs need the right prefix and a full UUID; the spec's short examples are invalid", () => {
  const uuid = "0b8f1a5e-7c1d-4e2a-9f3b-5d6c7e8f9a0b";
  assert.equal(new Set(Object.values(ID_PREFIXES)).size, Object.keys(ID_PREFIXES).length);
  for (const [kind, prefix] of Object.entries(ID_PREFIXES)) {
    assert.match(createId(kind), new RegExp(`^${prefix}_`));
    assert.equal(idKind(createId(kind)), kind);
    assert.ok(isId(kind, `${prefix}_${uuid}`));
  }
  assert.equal(idKind(`studio_${uuid}`), "studio");
  assert.ok(isId("resource", "res_0197f3a0-1111-7222-8333-444455556666"), "UUIDv7");
  const invalid = [
    `stu_${uuid}`, "stu_example", "lib_example", "res_godot_skill", "prj_bone_by_bone", "bind_godot", uuid, `studio-${uuid}`, `_${uuid}`,
    `studio_${uuid.toUpperCase()}`, `STUDIO_${uuid}`, `studio_${uuid} `, ` studio_${uuid}`, `studio_${uuid}\n`, `studio_${uuid.replaceAll("-", "")}`,
    "studio_00000000-0000-0000-0000-000000000000", "studio_0b8f1a5e-7c1d-1e2a-9f3b-5d6c7e8f9a0b", "studio_0b8f1a5e-7c1d-4e2a-7f3b-5d6c7e8f9a0b",
    `constructor_${uuid}`, "", null, 5, {},
  ];
  for (const value of invalid) assert.equal(idKind(value), null, String(value));
  assertCode(() => parseDocument("ProjectManifest", { ...VALID.ProjectManifest, studioId: `stu_${uuid}` }), "INVALID_SCHEMA");
  assertCode(() => parseDocument("ProjectManifest", { ...VALID.ProjectManifest, studioId: `prj_${uuid}` }), "INVALID_SCHEMA");
});

test("a ResourceKey has one text form", () => {
  const { libraryId, resourceId } = manifest.identity;
  const text = formatResourceKey({ libraryId, resourceId });
  assert.equal(text, `${libraryId}/${resourceId}`);
  assert.deepEqual(parseResourceKey(text), { libraryId, resourceId });
  for (const bad of ["", libraryId, `${resourceId}/${libraryId}`, `${text}/`, `/${text}`, `${text}/x`, "lib_example/res_godot_skill"]) {
    assertCode(() => parseResourceKey(bad), "INVALID_SCHEMA", "id.invalid");
  }
});

test("versions, ranges and times keep one canonical form", () => {
  const release = (change) => () => parseDocument("ReleaseRecord", { ...releases["skill-v1"], ...change });
  for (const version of ["1.0.0", "1.0.0-beta.1", "0.0.0", "10.20.30-rc-1"]) release({ version })();
  for (const version of ["1.0", "v1.0.0", "1.0.0+build", "01.0.0", "1.0.0-01", "latest", " 1.0.0", "1.0.0-", "99999999999999999999.0.0"]) {
    assertCode(release({ version }), "INVALID_SCHEMA");
  }
  const dependency = (range) => () => parseDocument("DependencySpec", { ...records.DependencySpec, range });
  for (const range of ["^1.2.0", "~1.2", "1.x", "*", ">=1 <2 || 3.1.4", "1.0.0 - 2.0.0", "1.2.3-beta.1"]) dependency(range)();
  for (const range of ["", " ", "latest", "https://example.org/x.tgz", "git+ssh://x", "${VERSION}", "workspace:*", " ^1.0.0"]) {
    assertCode(dependency(range), "INVALID_SCHEMA");
  }
  for (const publishedAt of ["2026-12-23T00:00:00Z", "2024-02-29T23:59:59.123456789Z"]) release({ publishedAt })();
  for (const publishedAt of ["2026-12-23", "2026-12-23T00:00:00", "2026-12-23T00:00:00+00:00", "2026-02-29T00:00:00Z", "2026-13-01T00:00:00Z",
    "2026-12-23T24:00:00Z", "2026-12-23T23:59:60Z", "2026-12-23t00:00:00z"]) {
    assertCode(release({ publishedAt }), "INVALID_SCHEMA");
  }
});

test("the committed JSON Schema is what the TypeBox source generates", () => {
  assert.equal(readFileSync(GENERATED_SCHEMA_URL, "utf8"), generateJsonSchema(), "stale: run `npm run generate` in packages/studio-core");
});

test("the generated JSON Schema, read as plain JSON, agrees with the runtime", () => {
  const schema = JSON.parse(readFileSync(GENERATED_SCHEMA_URL, "utf8"));
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
  for (const [type, value] of Object.entries(VALID)) {
    const plain = CompileJsonSchema(schema.$defs[type]);
    assert.ok(plain.Check(value), type);
    assert.ok(!plain.Check({ ...value, "Not A Field": 1 }), type);
    for (const key of Object.keys(value)) {
      const { [key]: removed, ...rest } = value;
      let accepted = true;
      try { parseDocument(type, rest); } catch { accepted = false; }
      // The runtime may refuse more (x-studio-rules), never less.
      if (accepted) assert.ok(plain.Check(rest), `${type} without ${key} (${typeof removed})`);
    }
  }
  const error = new StudioError("CANCELLED", { reason: "timeout" }).toPublic();
  assert.ok(CompileJsonSchema(schema.$defs.PublicError).Check(error));
});

test("event types: core ones drive state, extension ones are only recorded, others are refused", () => {
  const event = (type) => parseDocument("RuntimeEvent", { ...records.RuntimeEvent, type });
  for (const type of CORE_EVENT_TYPES) assert.ok(isCoreEventType(event(type).type));
  assert.equal(isCoreEventType(event("org.example.tool/run.completed").type), false);
  for (const type of ["run.exploded", "org.example.tool", "", "run.completed ", "/run.completed"]) assertCode(() => event(type), "INVALID_SCHEMA");
});

test("events require the common envelope", () => {
  for (const key of ["eventId", "sessionId", "seq", "occurredAt", "recordedAt", "type"]) {
    const { [key]: removed, ...rest } = records.RuntimeEvent;
    assertCode(() => parseDocument("RuntimeEvent", rest), "INVALID_SCHEMA", "schema.required");
    assert.notEqual(removed, undefined);
  }
  assertCode(() => parseDocument("RuntimeEvent", { ...records.RuntimeEvent, seq: -1 }), "INVALID_SCHEMA");
});

test("events: a host's own history needs neither a run nor a project, but nothing may pass for a Studio run", () => {
  const { runId, projectId, branchId, ...history } = records.RuntimeEvent;
  const parse = (event) => () => parseDocument("RuntimeEvent", event);
  assert.equal("projectId" in parse({ ...history, branchId })(), false, "unassigned stays visible as such");
  for (const type of CORE_EVENT_TYPES) {
    const mustHaveRun = /^run\.|^tool\.approved$/.test(type);
    if (mustHaveRun) assertCode(parse({ ...history, projectId, branchId, type }), "INVALID_SCHEMA", "event.runMissing");
    else parse({ ...history, branchId, type })();
    // A run may still be unassigned, as its scope may (M0-ADR-0009).
    parse({ ...history, runId, branchId, type })();
    if (type === "session.created") parse({ ...history, type })();
    else assertCode(parse({ ...history, runId, projectId, type }), "INVALID_SCHEMA", "event.branchMissing");
  }
  for (const [key, value] of [["runId", null], ["projectId", null], ["projectId", ""], ["branchId", null]]) assertCode(parse({ ...records.RuntimeEvent, [key]: value }), "INVALID_SCHEMA");
});

test("host capabilities: an unnamed or unknown level is refused, and the default promises nothing", () => {
  assert.deepEqual(parseDocument("HostCapabilities", { ...NO_HOST_CAPABILITIES }), NO_HOST_CAPABILITIES);
  assert.ok(Object.values(NO_HOST_CAPABILITIES).every((value) => value === "none" || value === false));
  for (const key of Object.keys(NO_HOST_CAPABILITIES)) {
    const { [key]: removed, ...rest } = NO_HOST_CAPABILITIES;
    assertCode(() => parseDocument("HostCapabilities", rest), "INVALID_SCHEMA", "schema.required");
    for (const value of [null, "exact", typeof removed === "string" ? true : "none"]) assertCode(() => parseDocument("HostCapabilities", { ...rest, [key]: value }), "INVALID_SCHEMA");
  }
});

test("mounts: agent-only has no path, managed-asset needs one, seed may have one", () => {
  const mount = (value) => () => parseDocument("Binding", { ...records.Binding, mount: value });
  mount({ mode: "seed" })();
  mount({ mode: "seed", path: "src" })();
  assertCode(mount({ mode: "agent-only", path: "x" }), "INVALID_SCHEMA");
  assertCode(mount({ mode: "managed-asset" }), "INVALID_SCHEMA");
  assertCode(mount({ mode: "managed-asset", path: "../x" }), "INVALID_SCHEMA");
  assertCode(mount({ mode: "symlink", path: "x" }), "INVALID_SCHEMA");
});

test("paths inside manifests are checked wherever they appear", () => {
  const base = clone(manifest);
  for (const change of [{ entrypoints: { skill: "../SKILL.md" } }, { license: { status: "declared", file: "a/../LICENSE" } }, { provenance: { sourceFiles: ["a/CON"] } }]) {
    assertCode(() => parseDocument("ResourceManifest", { ...base, ...change }), "INVALID_SCHEMA", "path.unsafe");
  }
});

test("errors expose only declared public details", () => {
  const secret = "/private/home/someone/token=abc";
  const error = new StudioError("PERMISSION_DENIED", { reason: "pathEscape" }, {
    cause: new Error(secret), redactedRefs: [{ kind: "path", reason: "hostPrivate" }],
  });
  assert.equal(error.cause.message, secret);
  assert.ok(!JSON.stringify(error).includes(secret));
  assert.deepEqual(error.toPublic().redactedRefs, [{ kind: "path", reason: "hostPrivate" }]);
  assert.throws(() => new StudioError("NOT_FOUND_OR_DENIED", { exists: true }), TypeError);
  assert.throws(() => new StudioError("PERMISSION_DENIED", { reason: "noGrant", path: secret }), TypeError);
  assert.throws(() => new StudioError("NOT_A_CODE", {}), TypeError);
  assert.throws(() => new StudioError("UNKNOWN", {}, { redactedRefs: [{ kind: "path", reason: "hostPrivate", value: secret }] }), TypeError);
  assertCode(() => parseDocument("ResourceManifest", { ...manifest, entrypoints: { skill: secret } }), "INVALID_SCHEMA");
});

test("unknown, unsupported, unsatisfiable, incomplete, invalid plan and cancelled are separate codes", () => {
  for (const code of ["UNKNOWN", "UNSUPPORTED_CAPABILITY", "UNSATISFIABLE", "SOURCE_INCOMPLETE", "PLAN_INVALID", "CANCELLED"]) assert.ok(ERROR_CODES.includes(code));
  assert.equal(toStudioError(new Error("boom")).code, "UNKNOWN");
  assert.equal(toStudioError("boom").code, "UNKNOWN");
  assert.equal(toStudioError(AbortSignal.abort().reason).code, "CANCELLED");
  const original = new StudioError("UNSATISFIABLE", { reason: "version" });
  assert.equal(toStudioError(original), original);
  assert.equal("retryable" in new StudioError("UNKNOWN", {}).toPublic(), false, "nobody promised a retry is safe");
});

test("every error name in the spec has one code, and ADR 0005 shows the same table", () => {
  const docs = new URL("../../../docs/architecture/", import.meta.url);
  const spec = readFileSync(new URL("Studio_Architecture_V1.0.md", docs), "utf8");
  const names = new Set([...spec.matchAll(/\b[A-Z]{3,}(?:_[A-Z]+)+\b/g)].map(([name]) => name));
  for (const name of ["CANCELLED", "UNSATISFIABLE", "UNKNOWN", "UNSAT", "INCOMPLETE"]) if (new RegExp(`\\b${name}\\b`).test(spec)) names.add(name);
  assert.deepEqual([...names].sort(), Object.keys(SPEC_ERROR_NAMES).sort());
  for (const { code } of Object.values(SPEC_ERROR_NAMES)) assert.ok(ERROR_CODES.includes(code));

  const adr = readFileSync(new URL("m0/adr/0005-schema-version-and-errors.md", docs), "utf8");
  const rows = [...adr.matchAll(/^\| `([A-Z_]+)` \| ([^|]+) \| `([A-Z_]+)` \| ([^|]+) \|/gm)]
    .map(([, name, sections, code, details]) => [name, { code, ...(details.trim() === "—" ? {} : { details: details.trim().replaceAll("`", "") }), sections: sections.trim() }]);
  assert.deepEqual(Object.fromEntries(rows), SPEC_ERROR_NAMES);
  assert.equal(rows.length, names.size, "a name appears once");
});

test("YAML and JSON of one document decode to the same data", () => {
  assert.deepEqual(parseYamlDocument("ResourceManifest", fixtureText("valid/skill-v1.yaml")), parseJsonDocument("ResourceManifest", JSON.stringify(manifest)));
});
