// Making a new Studio, and telling whether a directory is one (M1-ADR-0026).

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dump } from "js-yaml";
import { parseDocument, parseYamlDocument, type DocumentOf, type DocumentType } from "#protocol/document.ts";
import { StudioError } from "#protocol/errors.ts";
import { readFileInsideRoot, resolveInsideRoot } from "#protocol/fs-path.ts";
import { type StudioId, createId } from "#protocol/ids.ts";
import type { StudioManifest } from "#protocol/studio.ts";
import { identityByProjects } from "#registry/projects.ts";
import { alreadyThere, ensureDirectory, fileError, publishFile, temporaryPath } from "#storage/files.ts";

const STUDIO_FILE = "studio.yaml";
const MAX_STUDIO_BYTES = 64 * 1024;
/** Section 4.1 of the specification. */
const LIBRARY_DIRECTORIES = ["assets", "knowledge", "skills", "templates", "bundles", "workflows"];

async function assertFree(directory: string, name: string): Promise<void> {
  if ((await resolveInsideRoot(directory, name)).type !== "missing") throw alreadyThere(name);
}

/** A document as YAML that reads back. */
export function yamlOf<T extends DocumentType>(type: T, document: DocumentOf<T>): string {
  const text = dump(document);
  parseYamlDocument(type, text);
  return text;
}

/** Writes a new file in one step. One that stands there already is DIRTY_CONFLICT. */
export async function createFile(directory: string, name: string, text: string): Promise<void> {
  await assertFree(directory, name);
  const target = join(directory, name);
  const temporary = temporaryPath(target);
  try {
    await writeFile(temporary, text, { flag: "wx" });
    await publishFile(temporary, target);
  } catch (error) {
    // Only a file that stands there makes this INVALID_SCHEMA: another process was faster.
    throw error instanceof StudioError && error.code === "INVALID_SCHEMA" ? alreadyThere(name) : fileError(error);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** A document's file, or an error with this message when there is none. */
export async function readDocumentFile<T extends DocumentType>(type: T, directory: string, name: string, maxBytes: number, missing: string): Promise<DocumentOf<T>> {
  const bytes = await readFileInsideRoot(directory, name, maxBytes).catch((error: unknown) => {
    if (!(error instanceof StudioError) || error.code !== "NOT_FOUND_OR_DENIED") throw error;
    throw new StudioError("NOT_FOUND_OR_DENIED", {}, { message: missing, cause: error });
  });
  return parseYamlDocument(type, bytes);
}

export interface InitOptions {
  /** The directory of the new Studio. It may exist and hold other files; the one above it has to. */
  path: string;
  name: string;
  /** Which one it is, when it has lost only studio.yaml and something else than its projects can say so. It is asked first. */
  identity?: (studioRoot: string) => Promise<StudioId<"studio"> | null>;
}

/** Makes a Studio. studio.yaml comes last, so whatever stops this earlier, it can be done again. One that has lost only that file gets it back. */
export async function initStudio({ path, name, identity = async () => null }: InitOptions): Promise<StudioManifest> {
  const fresh = parseDocument("StudioManifest", { schemaVersion: 1, studioId: createId("studio"), name });
  yamlOf("StudioManifest", fresh);
  await mkdir(path).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw fileError(error); });
  await assertFree(path, STUDIO_FILE);
  const studio = { ...fresh, studioId: await identity(path) ?? await identityByProjects(path) ?? fresh.studioId };
  for (const directory of LIBRARY_DIRECTORIES) await ensureDirectory(path, `library/${directory}`);
  await createFile(path, STUDIO_FILE, yamlOf("StudioManifest", studio));
  return studio;
}

/** What studio.yaml says. A directory without one is not a Studio. */
export async function readStudio(studioRoot: string): Promise<StudioManifest> {
  return readDocumentFile("StudioManifest", studioRoot, STUDIO_FILE, MAX_STUDIO_BYTES, "This is not a Studio: there is no readable studio.yaml.");
}
