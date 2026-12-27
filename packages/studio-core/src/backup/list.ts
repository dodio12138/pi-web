// The list of a backup (M6-ADR-0077): JSON, one line for each thing, twice in
// the folder. It is written when all it names was read back and proved, and its
// last line is a digest of all before it. Without that line the backup was never
// finished, for whatever reason, and nothing ever makes it so.
//
//   {"schemaVersion":1,"kind":"studio-backup","studioId":…}     what it is, and what it is not
//   {"path":…,"sizeBytes":…,"digest":…}                          a file, in the order of the content
//   {"folder":…}   {"problem":…}   {"leftOut":…}
//   {"finishedAt":…,"files":…,"sizeBytes":…,"counts":…}
//   {"seal":"sha256:…"}
//
// It comes from outside, so nothing in it is believed before it was checked.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Compile } from "typebox/compile";
import { decodeJson } from "#protocol/decode.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { StudioIdSchema } from "#protocol/ids.ts";
import { type BlobDigest, BlobDigestSchema, LabelSchema, SchemaVersionSchema, UtcTimestampSchema } from "#protocol/schema/common.ts";
import { strictObject } from "#protocol/schema/strict-object.ts";
import { SCHEMA_VERSION, assessSchemaVersion } from "#protocol/version.ts";
import { placeOf } from "#backup/inventory.ts";
import { chunksOf } from "#registry/draft-files.ts";
import { codeOf, disk } from "#storage/files.ts";

/** Each is whole by itself. */
export const LISTS = ["backup.jsonl", "backup-2.jsonl"] as const;
/** So many problems, and things left out, are named. The rest is only counted. */
export const MAX_NAMED = 1000;
const MAX_LINE_BYTES = 64 * 1024;
const MAX_ENTRIES = 2_000_000;
/** What is no part of a Studio, and so never in its backup. */
const NOT_INCLUDED = ["projectFiles", "hostSessions", "workTrees"] as const;

const Count = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const Path = Type.String({ minLength: 1, maxLength: 4096 });
const HeadSchema = strictObject({
  schemaVersion: SchemaVersionSchema, kind: Type.Literal("studio-backup"), studioId: StudioIdSchema, name: LabelSchema,
  /** All that was done before this is in it. */
  startedAt: UtcTimestampSchema,
  /** The content is one row of bytes, cut into files of this length. */
  volumeBytes: Type.Integer({ minimum: 1, maximum: 2 ** 40 }),
  notIncluded: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 16 }),
});
const FileSchema = strictObject({ path: Path, sizeBytes: Count, digest: BlobDigestSchema, isExecutable: Type.Optional(Type.Literal(true)) });
const literals = <T extends string>(...values: T[]) => Type.Union(values.map((value) => Type.Literal(value)) as [ReturnType<typeof Type.Literal<T>>]);
const EndSchema = strictObject({
  finishedAt: UtcTimestampSchema, files: Count, sizeBytes: Count, problemCount: Count, leftOutCount: Count,
  /** Null for what could not be counted. Chats and tasks right before they were copied, so somebody may have changed one since. */
  counts: strictObject({ resources: Count, releases: Count, projects: Count, chats: Type.Union([Count, Type.Null()]), tasks: Type.Union([Count, Type.Null()]) }),
});
const LineSchema = Type.Union([
  FileSchema,
  strictObject({ folder: Path }),
  strictObject({ problem: strictObject({ path: Path, why: literals("missing", "damaged", "unreadable", "changing"), release: Type.Optional(Type.String({ maxLength: 512 })) }) }),
  strictObject({ leftOut: strictObject({ path: Path, why: literals("unknown", "oldCopies", "link", "special") }) }),
  EndSchema,
]);
const [headValidator, lineValidator, sealValidator] = [Compile(HeadSchema), Compile(LineSchema), Compile(strictObject({ seal: BlobDigestSchema }))];

export type ListedFile = Static<typeof FileSchema>;
type Line = Static<typeof LineSchema>;
type Named<K extends "problem" | "leftOut"> = Extract<Line, Record<K, unknown>>[K];
export interface BackupList {
  head: Static<typeof HeadSchema>;
  files: ListedFile[];
  /** Folders of the person's with nothing in them. */
  folders: string[];
  problems: Named<"problem">[];
  leftOut: Named<"leftOut">[];
  end: Static<typeof EndSchema>;
  /** The digest of all of it, as its last line says. Only of a list that was read. */
  seal?: BlobDigest;
}
export const headOf = (head: Pick<BackupList["head"], "studioId" | "name" | "startedAt" | "volumeBytes">): BackupList["head"] => ({ schemaVersion: SCHEMA_VERSION as 1, kind: "studio-backup", ...head, notIncluded: [...NOT_INCLUDED] });

function* linesOf({ head, files, folders, problems, leftOut, end }: BackupList): Generator<object> {
  yield head;
  yield* files;
  for (const folder of folders) yield { folder };
  for (const problem of problems.slice(0, MAX_NAMED)) yield { problem };
  for (const one of leftOut.slice(0, MAX_NAMED)) yield { leftOut: one };
  yield end;
}

/** Writes one copy of the list, and flushes it. Gives its seal. */
export async function writeList(directory: string, name: string, list: BackupList): Promise<BlobDigest> {
  const handle = await disk(open(join(directory, name), "wx", 0o600));
  try {
    const hash = createHash("sha256");
    let text = "";
    const flush = async () => {
      hash.update(text);
      await disk(handle.writeFile(text));
      text = "";
    };
    for (const line of linesOf(list)) {
      text += `${JSON.stringify(line)}\n`;
      if (text.length >= MAX_LINE_BYTES) await flush();
    }
    await flush();
    const seal = `sha256:${hash.digest("hex")}` as BlobDigest;
    await disk(handle.writeFile(`${JSON.stringify({ seal })}\n`));
    await disk(handle.sync());
    return seal;
  } finally {
    await handle.close();
  }
}

/** A regular file of a backup, or null for anything else by that name. No link is followed, and a pipe does not hang. */
export async function openPart(directory: string, name: string): Promise<FileHandle | null> {
  let handle: FileHandle;
  try {
    handle = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // Whatever it is, it is not there to be read. A disk that fails is damage to a backup, too.
    if (codeOf(error)) return null;
    throw error;
  }
  if ((await handle.stat()).isFile()) return handle;
  await handle.close();
  return null;
}

async function* textLines(handle: FileHandle): AsyncGenerator<Buffer> {
  let rest = Buffer.alloc(0);
  for await (const chunk of chunksOf(handle, Number.MAX_SAFE_INTEGER)) {
    let from = 0;
    const bytes = Buffer.concat([rest, chunk]);
    for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, from)) {
      yield bytes.subarray(from, end + 1);
      from = end + 1;
    }
    rest = bytes.subarray(from);
    if (rest.length > MAX_LINE_BYTES) break;
  }
  if (rest.length > 0) yield rest;
}

const notAList = (rule: string) => invalid([{ pointer: "", rule }], "StudioBackup");
/** Takes the lines in, one after the other, and throws at the first that does not belong there. */
class Collector {
  readonly list: Omit<BackupList, "head" | "end"> & Partial<Pick<BackupList, "head" | "end">> = { files: [], folders: [], problems: [], leftOut: [] };
  readonly #paths = new Set<string>();
  #sizeBytes = 0;

  #assertPath(path: string, isFolder: boolean): void {
    const place = placeOf(path);
    if (!place || (isFolder && place.kind !== "own")) throw notAList("backup.path");
    if (this.#paths.has(path)) throw notAList("path.duplicate");
    if (this.#paths.size >= MAX_ENTRIES) throw new StudioError("BUDGET_EXCEEDED", { dimension: "backup.entries" });
    this.#paths.add(path);
  }

  add(value: unknown): void {
    const { list } = this;
    if (!list.head) {
      const found = (value as { schemaVersion?: unknown } | null)?.schemaVersion;
      if (assessSchemaVersion(found) === "newer") throw new StudioError("UNSUPPORTED_VERSION", { documentType: "StudioBackup", found: found as number, supported: SCHEMA_VERSION, direction: "newer" });
      if (!headValidator.Check(value)) throw notAList("backup.list");
      list.head = value;
      return;
    }
    if (list.end || !lineValidator.Check(value)) throw notAList("backup.list");
    if ("path" in value) {
      this.#assertPath(value.path, false);
      list.files.push(value);
      this.#sizeBytes += value.sizeBytes;
    } else if ("folder" in value) {
      this.#assertPath(value.folder, true);
      list.folders.push(value.folder);
    } else if ("problem" in value) list.problems.push(value.problem);
    else if ("leftOut" in value) list.leftOut.push(value.leftOut);
    else {
      if (value.files !== list.files.length || value.sizeBytes !== this.#sizeBytes || !Number.isSafeInteger(this.#sizeBytes)) throw notAList("backup.list");
      list.end = value;
    }
  }
}

/** One copy of the list. `unfinished`: there is none, or it has no last line. */
export async function readList(directory: string, name: string): Promise<BackupList | "unfinished" | "damaged"> {
  const handle = await openPart(directory, name);
  if (!handle) return "unfinished";
  try {
    const hash = createHash("sha256");
    const collector = new Collector();
    let failure: unknown = null;
    for await (const line of textLines(handle)) {
      let value: unknown;
      try {
        value = line.length > MAX_LINE_BYTES ? null : decodeJson(line);
      } catch { /* It says nothing. */ }
      if (sealValidator.Check(value)) {
        if (value.seal !== `sha256:${hash.digest("hex")}`) return "damaged";
        // It is as it was written, so what is wrong with it was wrong then.
        if (failure !== null) throw failure;
        if (!collector.list.end) throw notAList("backup.list");
        return { ...collector.list as BackupList, seal: value.seal };
      }
      hash.update(line);
      if (failure === null) try { collector.add(value); } catch (error) { failure = error; }
    }
    return "unfinished";
  } catch (error) {
    // The disk does not give it.
    if (codeOf(error) && !(error instanceof StudioError)) return "damaged";
    throw error;
  } finally {
    await handle.close();
  }
}

/** The list of a backup, from whichever copy is sound. */
export async function readBackupList(directory: string): Promise<BackupList> {
  const states = [];
  for (const name of LISTS) {
    const found = await readList(directory, name);
    if (typeof found === "object") return found;
    states.push(found);
  }
  if (states.includes("damaged")) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" }, { message: "Both lists of this backup are damaged, so nothing says what is in it." });
  throw new StudioError("SOURCE_INCOMPLETE", { reason: "metadata" }, { message: "This is no backup of a Studio, or one that was never finished." });
}
