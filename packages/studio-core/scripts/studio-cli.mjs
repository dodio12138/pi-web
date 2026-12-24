// The Studio command line, as far as it exists:
//
//   resource validate <dir> [--json]
//   resource publish <dir> --preview --studio <root> [--json]
//
// Exit codes: 0 the draft is valid, and publishing it would work or change
// nothing; 1 the draft is not valid, or conflicts with what is published;
// 2 the command line is wrong; 3 there is no answer, and the error says why.
import { parseArgs } from "node:util";
import { StudioError, toStudioError } from "../src/index.ts";
import { previewPublish, validateDraft } from "../src/registry/index.ts";

const USAGE = `Usage:
  studio resource validate <dir> [--json]
  studio resource publish <dir> --preview --studio <root> [--json]`;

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

const OUTCOMES = {
  new: () => "Publishing would add this version.",
  identical: ({ record }) => `This version is already published with the same content (${record.releaseId}). Publishing would change nothing.`,
  conflict: ({ reason, record }) => (reason === "kind"
    ? `Conflict: this resource is already published as another kind (${record.version}, ${record.releaseId}).`
    : `Conflict: this version is already published with other content (${record.revisionDigest}).`),
};

async function run(command, directory, options) {
  if (command === "validate") {
    const report = await validateDraft(directory);
    return { code: report.ok ? 0 : 1, json: { report }, lines: reportLines(report) };
  }
  if (!options.preview) {
    throw new StudioError("UNSUPPORTED_CAPABILITY", { capability: "resource.publish" }, { message: "Publishing is not available on the command line yet: nothing says which sources may publish to a library. Use --preview." });
  }
  const { report, outcome } = await previewPublish({ draft: directory, studioRoot: options.studio });
  return {
    code: report.ok && outcome.status !== "conflict" ? 0 : 1,
    json: { report, outcome },
    lines: [...reportLines(report), ...(outcome ? [OUTCOMES[outcome.status](outcome)] : []), "Preview only: nothing was written."],
  };
}

function readCommandLine(args) {
  try {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { json: { type: "boolean" }, preview: { type: "boolean" }, studio: { type: "string" } } });
    const [noun, command, directory, ...rest] = positionals;
    if (noun !== "resource" || !["validate", "publish"].includes(command) || !directory || rest.length > 0) return null;
    if (command === "validate" && (values.preview || values.studio !== undefined)) return null;
    if (values.preview && !values.studio) return null;
    return { command, directory, options: values };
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
  const { command, directory, options } = request;
  try {
    const { code, json, lines } = await run(command, directory, options);
    out(visible(`${options.json ? JSON.stringify({ ok: code === 0, ...json }, null, 2) : lines.join("\n")}\n`));
    return code;
  } catch (error) {
    // The public form only: the cause may hold paths of this machine.
    const known = toStudioError(error).toPublic();
    if (options.json) out(visible(`${JSON.stringify({ ok: false, error: known }, null, 2)}\n`));
    else err(visible(`${known.code}: ${known.message}\n`));
    return 3;
  }
}
