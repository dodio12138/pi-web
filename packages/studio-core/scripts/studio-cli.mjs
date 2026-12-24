// The Studio command line, as far as it exists; USAGE lists it.
//
// Exit codes: 0 it is done, or the draft is valid and publishing it would work
// or change nothing; 1 the draft is not valid, or the request conflicts with
// what is there; 2 the command line is wrong; 3 there is no answer, only a part
// of one, or no permission, and the output says why.
import { parseArgs } from "node:util";
import { RESOURCE_KINDS, createId, isId, parseResourceKey, toStudioError } from "../src/index.ts";
import {
  approveSource, catalogLibraries, changeLifecycle, initStudio, openDiskStore, previewPublish, publishDraft, readSources, readStudio, rebuildRegistryIndex, searchRegistry, validateDraft, withdrawSource,
} from "../src/registry/index.ts";

const USAGE = `Usage:
  studio init --name <name> --path <dir>
  studio resource validate <dir>
  studio resource publish <dir> --studio <root> --source <id>
  studio resource publish <dir> --preview --studio <root> [--source <id>]
  studio resource lifecycle <library>/<resource>@<version> <state> --studio <root> --source <id> [--reason <text>]
      <state>: published, deprecated, yanked, archived, or revoked, which is final and needs --irreversible
  studio source approve <library> --allow publish,lifecycle --studio <root> [--source <id>]
  studio source list --studio <root>
  studio source withdraw <id> --studio <root>
  studio registry rebuild [--verify] --studio <root>
  studio registry search [<text>] --studio <root> [--kind <kind>] [--library <id>] [--all]
      <kind>: ${RESOURCE_KINDS.join(", ")}
      --all: also releases that are yanked, archived or revoked
Every command takes --json.`;

/** Draft paths may hold characters that move the cursor or reorder text; in JSON the same escape means the same character. */
const visible = (text) => text.replace(/[\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]|[\u0000-\u0009\u000b-\u001f]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** Names a path on one line, whatever it contains. */
const oneLine = (path) => path.replaceAll("\n", "\\n");
function findingLine({ path, rule, pointer, line, column }) {
  const place = [oneLine(path) || "(draft)", ...(line ? [line, column ?? 1] : [])].join(":");
  return `  ${place}${pointer ? ` ${oneLine(pointer)}` : ""}  ${rule}`;
}
const section = (title, findings) => (findings.length > 0 ? [`${title}:`, ...findings.map(findingLine)] : []);

function reportLines(report) {
  const found = [...section("Problems", report.problems), ...section("Warnings", report.warnings), ...section("Not in the package", report.exclusions)];
  if (!report.ok) return ["The draft is not valid.", ...found];
  const { manifest, revisionDigest, tree } = report.draft;
  const { identity, kind, version, treeDigest } = manifest;
  return [
    "The draft is valid.",
    `  ${kind} ${identity.slug} ${version}`, `  resource ${identity.libraryId}/${identity.resourceId}`, `  revision ${revisionDigest}`, `  tree     ${treeDigest}`,
    `Files (${tree.entries.length}):`,
    ...tree.entries.map((entry) => (entry.type === "directory" ? `  ${oneLine(entry.path)}/` : `  ${oneLine(entry.path)}  ${entry.sizeBytes} bytes${entry.executable ? ", executable" : ""}`)),
    ...found,
  ];
}

const stateNote = (lifecycle) => (lifecycle === "published" ? "" : ` It is ${lifecycle}.`);
const OUTCOMES = {
  new: () => "Publishing would add this version.",
  identical: ({ record, lifecycle }) => `This version is already published with the same content (${record.releaseId}). Publishing would change nothing.${stateNote(lifecycle)}`,
  conflict: ({ reason, record }) => (reason === "kind"
    ? `Conflict: this resource is already published as another kind (${record.version}, ${record.releaseId}).`
    : `Conflict: this version is already published with other content (${record.revisionDigest}).`),
};

const invalidDraft = (report) => ({ code: 1, json: { report }, lines: reportLines(report) });

async function publish(directory, { studio, source }) {
  let result;
  try {
    result = await publishDraft({ draft: directory, studioRoot: studio, sourceId: source, store: openDiskStore(studio) });
  } catch (error) {
    // The error of a draft that is not valid names rules; the report names the files, too.
    const report = ["INVALID_SCHEMA", "UNSUPPORTED_VERSION", "UNSUPPORTED_CAPABILITY"].includes(error?.code) ? await validateDraft(directory) : null;
    if (report && !report.ok) return invalidDraft(report);
    throw error;
  }
  const { status, record, lifecycle, draft, exclusions, warnings } = result;
  const report = { ok: true, draft, exclusions, warnings, problems: [] };
  const line = status === "published" ? `Published as ${record.releaseId}.` : `This version was already published with the same content (${record.releaseId}). Nothing changed.${stateNote(lifecycle)}`;
  return { code: 0, json: { report, status, record, lifecycle }, lines: [...reportLines(report), line] };
}

const sourceLine = ({ sourceId, libraryId, status, allow }) => `${sourceId}  ${libraryId}  ${status === "approved" ? allow.join(",") : status}`;
const sourceResult = ({ status, source }) => ({ code: 0, json: { status, source }, lines: [sourceLine(source), ...(status === "unchanged" ? ["Nothing changed."] : [])] });

const count = (number, noun) => `${number} ${noun}${number === 1 ? "" : "s"}`;
/** What could not be read, by the release it belongs to, as far as that is known. */
function problemLine({ libraryId, resourceId, version, object, error }) {
  const place = libraryId ? `${[libraryId, resourceId].filter(Boolean).join("/")}${version ? `@${version}` : ""}` : "(any library)";
  return `  ${place}  ${object ? `${object.kind} ${object.digest}  ` : ""}${error.code}: ${error.message}`;
}
const problemSection = (title, problems) => (problems.length > 0 ? [title, ...problems.map(problemLine)] : []);
/** The beginning of a longer text, on one line. */
function summary(text, length = 160) {
  const characters = [...text.replace(/\s+/gu, " ").trim()];
  return characters.length > length ? `${characters.slice(0, length).join("")}…` : characters.join("");
}
const foundLines = ({ libraryId, resourceId, slug, name, description, kind, version, lifecycle, otherVersions }) => [
  `${slug} ${version}${lifecycle === "published" ? "" : ` (${lifecycle})`}  ${kind}  ${oneLine(name)}`,
  ...(summary(description) ? [`  ${summary(description)}`] : []),
  `  ${libraryId}/${resourceId}${otherVersions > 0 ? `  and ${count(otherVersions, "other version")}` : ""}`,
];

const STATES = ["published", "deprecated", "yanked", "archived", "revoked"];
const ACTIONS = ["publish", "lifecycle"];

/** `library/resource@version`, or null. */
function parseRelease(text) {
  const at = text.indexOf("@");
  try {
    return at < 0 ? null : { ...parseResourceKey(text.slice(0, at)), version: text.slice(at + 1) };
  } catch {
    return null;
  }
}

/** Each: how many operands it takes, the options it needs and may have, what else must hold, and what it does. */
const COMMANDS = {
  init: {
    operands: 0, needs: ["name", "path"], may: [],
    async run(_, options) {
      const studio = await initStudio(options);
      return { code: 0, json: { studio }, lines: [`${studio.studioId}  ${oneLine(studio.name)}`] };
    },
  },
  "resource validate": {
    operands: 1, needs: [], may: [],
    async run([directory]) {
      const report = await validateDraft(directory);
      return report.ok ? { code: 0, json: { report }, lines: reportLines(report) } : invalidDraft(report);
    },
  },
  "resource publish": {
    operands: 1, needs: ["studio"], may: ["preview", "source"],
    check: (_, { preview, source }) => preview || source !== undefined,
    async run([directory], options) {
      if (!options.preview) return publish(directory, options);
      const { report, outcome } = await previewPublish({ draft: directory, studioRoot: options.studio, sourceId: options.source });
      return {
        code: report.ok && outcome.status !== "conflict" ? 0 : 1,
        json: { report, outcome },
        lines: [...reportLines(report), ...(outcome ? [OUTCOMES[outcome.status](outcome)] : []), "Preview only: nothing was written."],
      };
    },
  },
  "resource lifecycle": {
    operands: 2, needs: ["studio", "source"], may: ["reason", "irreversible"],
    // The flag belongs to revoking alone, so that it cannot become a habit.
    check: ([release, state], { irreversible = false }) => parseRelease(release) && STATES.includes(state) && irreversible === (state === "revoked"),
    async run([release, state], { studio, source, reason }) {
      const { status, previous, record, event } = await changeLifecycle({ studioRoot: studio, sourceId: source, release: parseRelease(release), state, reason });
      const name = `${record.libraryId}/${record.resourceId}@${record.version}`;
      return { code: 0, json: { status, previous, state, record, event }, lines: [status === "changed" ? `${name} was ${previous} and is now ${state}.` : `${name} is ${state} already. Nothing changed.`] };
    },
  },
  "source approve": {
    operands: 1, needs: ["studio", "allow"], may: ["source"],
    check: ([library], { allow }) => isId("library", library) && allow.split(",").every((action, index, all) => ACTIONS.includes(action) && all.indexOf(action) === index),
    run: async ([libraryId], { studio, allow, source = createId("source") }) => sourceResult(await approveSource({ studioRoot: studio, sourceId: source, libraryId, allow: allow.split(",") })),
  },
  "source list": {
    operands: 0, needs: ["studio"], may: [],
    async run(_, { studio }) {
      const sources = await readSources(studio);
      return { code: 0, json: { sources }, lines: sources.length > 0 ? sources.map(sourceLine) : ["No source is approved."] };
    },
  },
  "source withdraw": {
    operands: 1, needs: ["studio"], may: [],
    check: ([source]) => isId("source", source),
    run: async ([sourceId], { studio }) => sourceResult(await withdrawSource({ studioRoot: studio, sourceId })),
  },
  "registry rebuild": {
    operands: 0, needs: ["studio"], may: ["verify"],
    async run(_, { studio, verify = false }) {
      const { resources, releases, problems, quarantined } = await rebuildRegistryIndex({ studioRoot: studio, store: openDiskStore(studio), verify });
      return {
        code: problems.length > 0 ? 3 : 0,
        json: { resources, releases, verified: verify, problems, quarantined },
        lines: [
          `The index holds ${count(releases, "release")} of ${count(resources, "resource")}.`,
          ...(quarantined ? [`The old index was damaged. It is now .studio/db/${quarantined}.`] : []),
          ...(verify && problems.length === 0 ? ["All content of these releases is there and sound."] : []),
          ...problemSection("Missing or damaged:", problems),
        ],
      };
    },
  },
  "registry search": {
    operands: 0, optional: 1, needs: ["studio"], may: ["kind", "library", "all"],
    check: (_, { kind, library }) => (kind === undefined || RESOURCE_KINDS.includes(kind)) && (library === undefined || isId("library", library)),
    async run([text], { studio, kind, library, all }) {
      const libraries = library === undefined ? await catalogLibraries(studio) : [library];
      const { resources, problems } = await searchRegistry({ studioRoot: studio, store: openDiskStore(studio), libraries, text, kind, all });
      return {
        code: problems.length > 0 ? 3 : 0,
        json: { resources, problems },
        lines: [...(resources.length > 0 ? resources.flatMap(foundLines) : ["No resource was found."]), ...problemSection("Not everything could be read, so there may be more:", problems)],
      };
    },
  },
};
const OPTIONS = {
  ...Object.fromEntries(["json", "preview", "irreversible", "verify", "all"].map((name) => [name, { type: "boolean" }])),
  ...Object.fromEntries(["name", "path", "studio", "source", "allow", "reason", "kind", "library"].map((name) => [name, { type: "string" }])),
};

function readCommandLine(args) {
  try {
    const { values: { json = false, ...options }, positionals } = parseArgs({ args, allowPositionals: true, options: OPTIONS });
    const words = Object.hasOwn(COMMANDS, positionals[0]) ? 1 : 2;
    const [name, operands] = [positionals.slice(0, words).join(" "), positionals.slice(words)];
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
    if (!command || operands.length < command.operands || operands.length > command.operands + (command.optional ?? 0) || operands.includes("") || Object.values(options).includes("")) return null;
    if (command.needs.some((option) => options[option] === undefined) || Object.keys(options).some((option) => ![...command.needs, ...command.may].includes(option))) return null;
    if (options.source !== undefined && !isId("source", options.source)) return null;
    if (command.check && !command.check(operands, options)) return null;
    return {
      json,
      async run() {
        // Everything below a mistyped path would be made as if it were a new Studio.
        if (options.studio !== undefined) await readStudio(options.studio);
        return command.run(operands, options);
      },
    };
  } catch {
    return null;
  }
}

/** Runs one command. What it prints goes through `out` and `err`, a finished text at a time; the result is the exit code. */
export async function main(args, { out, err }) {
  const request = readCommandLine(args);
  if (!request) {
    err(`${USAGE}\n`);
    return 2;
  }
  try {
    const { code, json, lines } = await request.run();
    out(visible(`${request.json ? JSON.stringify({ ok: code === 0, ...json }, null, 2) : lines.join("\n")}\n`));
    return code;
  } catch (error) {
    // The public form only: the cause may hold paths of this machine.
    const known = toStudioError(error).toPublic();
    if (request.json) out(visible(`${JSON.stringify({ ok: false, error: known }, null, 2)}\n`));
    else err(visible(`${known.code}: ${[known.message, ...(known.details.issues ?? []).map(({ pointer, rule }) => oneLine(`${pointer} ${rule}`.trim()))].join("\n  ")}\n`));
    return ["IDENTITY_CONFLICT", "DIRTY_CONFLICT"].includes(known.code) ? 1 : 3;
  }
}
