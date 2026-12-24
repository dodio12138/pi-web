// Making a new Studio, and telling whether a directory is one (M1-ADR-0026).

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dump } from "js-yaml";
import { parseDocument, parseYamlDocument } from "#protocol/document.ts";
import { StudioError } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import { createId } from "#protocol/ids.ts";
import type { StudioManifest } from "#protocol/studio.ts";
import { ensureDirectory, fileError, publishFile, temporaryPath } from "#storage/files.ts";

const STUDIO_FILE = "studio.yaml";
const MAX_STUDIO_BYTES = 64 * 1024;
/** Section 4.1 of the specification. */
const LIBRARY_DIRECTORIES = ["assets", "knowledge", "skills", "templates", "bundles", "workflows"];

const alreadyThere = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "file.exists" }] }, { message: "There is a studio.yaml here already. Nothing was changed." });

export interface InitOptions {
  /** The directory of the new Studio. It may exist and hold other files; the one above it has to. */
  path: string;
  name: string;
}

/** Makes a Studio. studio.yaml comes last, so whatever stops this earlier, it can be done again. */
export async function initStudio({ path, name }: InitOptions): Promise<StudioManifest> {
  const studio = parseDocument("StudioManifest", { schemaVersion: 1, studioId: createId("studio"), name });
  const text = dump(studio);
  parseYamlDocument("StudioManifest", text);
  await mkdir(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw fileError(error); });
  if ((await resolveInsideRoot(path, STUDIO_FILE)).type !== "missing") throw alreadyThere();
  for (const directory of LIBRARY_DIRECTORIES) await ensureDirectory(path, `library/${directory}`);
  const target = join(path, STUDIO_FILE);
  const temporary = temporaryPath(target);
  try {
    await writeFile(temporary, text, { flag: "wx" });
    await publishFile(temporary, target);
  } catch (error) {
    // Only a file that stands there makes this INVALID_SCHEMA: another process was faster.
    throw error instanceof StudioError && error.code === "INVALID_SCHEMA" ? alreadyThere() : fileError(error);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
  return studio;
}

/** What studio.yaml says. A directory without one is not a Studio. */
export async function readStudio(studioRoot: string): Promise<StudioManifest> {
  const bytes = await readFileInsideRoot(studioRoot, STUDIO_FILE, MAX_STUDIO_BYTES).catch((error: unknown) => {
    if (!(error instanceof StudioError) || error.code !== "NOT_FOUND_OR_DENIED") throw error;
    throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: "This is not a Studio: there is no readable studio.yaml.", cause: error });
  });
  return parseYamlDocument("StudioManifest", bytes);
}
