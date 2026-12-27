// Writing the resource.yaml of a directory that has none (M2-ADR-0028). It uses
// what the directory says, asks for what it does not say, and invents nothing.

import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { dump } from "js-yaml";
import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { DEFAULT_DECODE_LIMITS, decodeYaml } from "#protocol/decode.ts";
import { schemaIssues } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { readFileInsideRoot } from "#protocol/fs-path.ts";
import { createId, type StudioId } from "#protocol/ids.ts";
import { RESOURCE_KINDS, ResourceManifestSchema, type ResourceKind, type ResourceManifest } from "#protocol/manifest.ts";
import { LabelSchema, withRule } from "#protocol/schema/common.ts";
import { DEFAULT_DRAFT_LIMITS, DRAFT_MANIFEST, isReplaced, type Finding } from "#registry/draft-files.ts";
import { MAIN_ENTRY, parseDraftManifest } from "#registry/draft.ts";
import { createFile } from "#registry/studio.ts";
import { alreadyThere } from "#storage/files.ts";

const SKILL_FILE = "SKILL.md";
const LICENSE_FILE = /^(?:licen[sc]e|copying)(?:\.(?:md|txt))?$/i;

const isNotBlank = (text: string) => text.trim() !== "";
/** The fields that are used, with what a manifest can hold. Any others are ignored. */
const FrontMatterSchema = Type.Object({
  name: Type.Optional(withRule(LabelSchema, "text.blank", isNotBlank)),
  description: Type.Optional(withRule(ResourceManifestSchema.properties.metadata.properties.description, "text.blank", isNotBlank)),
  license: Type.Optional(withRule(LabelSchema, "text.blank", isNotBlank)),
});
export type FrontMatter = Static<typeof FrontMatterSchema>;
const frontMatterValidator = Compile(FrontMatterSchema);

/** The data between the `---` lines, which are where Pi's reader finds them: it is what will load the Skill. */
function decodeFrontMatter(bytes: Uint8Array): unknown {
  // In Latin-1 every byte is one character. So the decoder judges the encoding, and of this part alone.
  const text = Buffer.from(bytes).toString("latin1").replace(/^\u00ef\u00bb\u00bf/, "").replace(/\r\n?/g, "\n");
  if (!text.startsWith("---")) throw invalid([{ pointer: "", rule: "frontMatter.missing" }]);
  const end = text.indexOf("\n---", 3);
  if (end < 0) throw invalid([{ pointer: "", rule: "frontMatter.notClosed" }]);
  // Pi drops a fourth character, whatever it is. A line break stays here, so that the decoder counts the lines of SKILL.md.
  const start = text[3] === "\n" ? 3 : 4;
  try {
    return decodeYaml(Buffer.from(text.slice(start, end), "latin1"));
  } catch (error) {
    if (!(error instanceof StudioError) || error.code !== "INVALID_SCHEMA") throw error;
    const { issues } = (error as StudioError<"INVALID_SCHEMA">).details;
    throw invalid(issues.map((issue) => (issue.line === 1 && issue.column ? { ...issue, column: issue.column + start } : issue)), undefined, error);
  }
}

type Read = { said: FrontMatter; problems: Finding[] };
/** What a SKILL.md says about itself, and why the rest of it counts as not said. */
export function skillWords(bytes: Uint8Array): Read {
  const problemsOf = (issues: Omit<Finding, "path">[]) => issues.map((issue) => ({ path: SKILL_FILE, ...issue }));
  try {
    const fields = decodeFrontMatter(bytes);
    if (frontMatterValidator.Check(fields)) return { said: fields as FrontMatter, problems: [] };
    const issues = schemaIssues(frontMatterValidator.Errors(fields));
    const isSaid = ([field]: [string, unknown]) => !issues.some(({ pointer }) => pointer === "" || pointer === `/${field}`);
    return { said: Object.fromEntries(Object.entries(fields ?? {}).filter(isSaid)), problems: problemsOf(issues) };
  } catch (error) {
    if (!(error instanceof StudioError) || error.code !== "INVALID_SCHEMA") throw error;
    return { said: {}, problems: problemsOf((error as StudioError<"INVALID_SCHEMA">).details.issues) };
  }
}
async function readSkill(root: string): Promise<Read> {
  let bytes: Uint8Array;
  try {
    bytes = await readFileInsideRoot(root, SKILL_FILE, DEFAULT_DECODE_LIMITS.maxBytes, { refuseHardLinks: true });
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    if (error.code === "INVALID_SCHEMA") return { said: {}, problems: (error as StudioError<"INVALID_SCHEMA">).details.issues.map((issue) => ({ path: SKILL_FILE, ...issue })) };
    throw isReplaced(error) && !error.retryable ? new StudioError(error.code, error.details, { message: "SKILL.md cannot be read: it is a link, has another name elsewhere, or access to it is not allowed.", cause: error }) : error;
  }
  return skillWords(bytes);
}

/** Empty when nothing of the text can be in a slug. A letter with an accent stays, without it. */
export const slugOf = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 64).replace(/-$/, "");

interface Described {
  kind?: ResourceKind;
  entry?: string;
  name: string;
  /** Empty when nothing gives one. */
  slug: string;
  description?: string;
  license: Pick<ResourceManifest["license"], "expression" | "file">;
  /** The words of SKILL.md alone. */
  said: FrontMatter;
  /** Why something in SKILL.md counts as not said. */
  problems: Finding[];
}
/** What a directory says about itself. `files`: the names of those in it that count. `folder`: its name. */
export async function describeFiles(root: string, files: readonly string[], folder: string, given: Partial<Pick<Described, "kind" | "entry" | "name" | "slug" | "description">> = {}): Promise<Described> {
  const { said, problems } = files.includes(SKILL_FILE) ? await readSkill(root) : { said: {} as FrontMatter, problems: [] };
  const kinds = RESOURCE_KINDS.filter((candidate) => files.some((file) => file === MAIN_ENTRY[candidate]));
  const kind = given.kind ?? (kinds.length === 1 ? kinds[0] : undefined);
  const name = given.name ?? said.name ?? folder;
  const licenseFiles = files.filter((file) => LICENSE_FILE.test(file));
  return {
    kind, name, said, problems,
    entry: given.entry ?? (kind && MAIN_ENTRY[kind]) ?? (kind === "knowledge" && files.includes("index.md") ? "index.md" : undefined),
    slug: given.slug ?? (slugOf(name) || slugOf(folder)),
    description: given.description ?? said.description,
    license: { ...(said.license === undefined ? {} : { expression: said.license }), ...(licenseFiles.length === 1 ? { file: licenseFiles[0] } : {}) },
  };
}

export interface NewDraftOptions {
  /** An existing directory. Only resource.yaml is added to it. */
  directory: string;
  libraryId: StudioId<"library">;
  /** This and all below win over what the directory says. */
  kind?: ResourceKind;
  /** The path of the main entry in the directory. */
  entry?: string;
  name?: string;
  slug?: string;
  description?: string;
}

export type NewDraft = {
  /** Why something in SKILL.md counts as not said. */
  problems: Finding[];
} & (
  | {
      created: true;
      /** What resource.yaml says now. */
      manifest: Omit<ResourceManifest, "treeDigest">;
    }
  | {
      created: false;
      /** The options without which nothing is written. */
      missing: ("kind" | "entry" | "slug" | "description")[];
    }
);

/** Makes a draft of a directory, for a new resource. Whether it is valid is for `validateDraft` to say. */
export async function createDraft({ directory, libraryId, ...given }: NewDraftOptions): Promise<NewDraft> {
  let root: string;
  let files: string[];
  try {
    root = await realpath(directory);
    // A link counts: it is refused where it is read, instead of being overlooked.
    files = (await readdir(root, { withFileTypes: true })).filter((entry) => !entry.isDirectory()).map(({ name }) => name);
  } catch (error) {
    throw new StudioError("NOT_FOUND_OR_DENIED", {}, { cause: error });
  }
  // Whatever it is, even a link or damaged: its identity may be in use.
  if (await lstat(join(root, DRAFT_MANIFEST)).catch(() => null)) throw alreadyThere(DRAFT_MANIFEST);

  const { kind, entry, name, slug, description, license: terms, problems } = await describeFiles(root, files, basename(root), given);
  if (!kind || !entry || !slug || !description) {
    // Without a kind nobody can tell whether it needs an entry.
    const missing = [!kind && "kind", kind && !entry && "entry", !slug && "slug", !description && "description"] as const;
    return { created: false, missing: missing.filter((option) => typeof option === "string"), problems };
  }

  const manifest: Omit<ResourceManifest, "treeDigest"> = {
    schemaVersion: 1,
    identity: { libraryId, resourceId: createId("resource"), slug },
    kind,
    version: "1.0.0",
    metadata: { name, description, tags: [] },
    entrypoints: { [kind]: entry },
    dependencies: [],
    permissionsRequested: [],
    license: { status: Object.keys(terms).length > 0 ? "declared" : "unknown", ...terms },
  };
  const text = dump(manifest);
  // Checks every value, and that the file reads back.
  parseDraftManifest(text, DEFAULT_DRAFT_LIMITS.maxManifestBytes);
  await createFile(root, DRAFT_MANIFEST, text);
  return { created: true, manifest, problems };
}
