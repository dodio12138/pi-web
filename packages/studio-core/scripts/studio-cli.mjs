// The Studio command line, as far as it exists; USAGE lists it.
//
// Exit codes: 0 it is done, or the draft is valid and publishing it would work
// or change nothing; 1 the draft is not valid, or the request conflicts with
// what is recorded; 2 the command line is wrong; 3 there is no answer or no
// permission, and the error says why.
import { parseArgs } from "node:util";
import { createId, isId, parseResourceKey, toStudioError } from "../src/index.ts";
import { approveSource, changeLifecycle, openDiskStore, previewPublish, publishDraft, readSources, validateDraft, withdrawSource } from "../src/registry/index.ts";

const USAGE = `Usage:
  studio resource validate <dir>
  studio resource publish <dir> --studio <root> --source <id>
  studio resource publish <dir> --preview --studio <root> [--source <id>]
  studio resource lifecycle <library>/<resource>@<version> <state> --studio <root> --source <id> [--reason <text>]
      <state>: published, deprecated, yanked, archived, or revoked, which is final and needs --irreversible
  studio source approve <library> --allow publish,lifecycle --studio <root> [--source <id>]
  studio source list --studio <root>
  studio source withdraw <id> --studio <root>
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

/** Each: its operands, the options it needs and may have, what else must hold, and what it does. */
const COMMANDS = {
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
};
const OPTIONS = {
  json: { type: "boolean" }, preview: { type: "boolean" }, irreversible: { type: "boolean" },
  studio: { type: "string" }, source: { type: "string" }, allow: { type: "string" }, reason: { type: "string" },
};

function readCommandLine(args) {
  try {
    const { values: { json = false, ...options }, positionals: [noun, verb, ...operands] } = parseArgs({ args, allowPositionals: true, options: OPTIONS });
    const name = `${noun} ${verb}`;
    const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
    if (!command || operands.length !== command.operands || operands.includes("") || Object.values(options).includes("")) return null;
    if (command.needs.some((option) => options[option] === undefined) || Object.keys(options).some((option) => ![...command.needs, ...command.may].includes(option))) return null;
    if (options.source !== undefined && !isId("source", options.source)) return null;
    if (command.check && !command.check(operands, options)) return null;
    return { json, run: () => command.run(operands, options) };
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
    return known.code === "IDENTITY_CONFLICT" ? 1 : 3;
  }
}
