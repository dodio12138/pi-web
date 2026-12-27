// A backup of a whole Studio (M6-ADR-0077): a new folder in the one that the
// person picked, made while everybody else goes on working. What Studio wrote is
// copied as it is, damage included, and damage is named; so a disk that begins to
// fail is a reason for a backup and never one against it.

import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import { assertSupportedPlatform } from "#protocol/fs-path.ts";
import { formatResourceKey } from "#protocol/ids.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import type { BlobDigest } from "#protocol/schema/common.ts";
import { releasesIn } from "#backup/check.ts";
import { BackupContent, ContentWriter, VOLUME_BYTES, hashing } from "#backup/content.ts";
import { type DatabaseName, type Found, type Notes, type Problem, afterDatabases, beforeDatabases, databasePath, placeOf } from "#backup/inventory.ts";
import { type BackupList, LISTS, headOf, readList, writeList } from "#backup/list.ts";
import { assertOutsideStudio, assertRoom, firstFree, folderAt, goOn, nameWithTime, publicError, syncFolder } from "#backup/places.ts";
import { type BackupRecord, noteBackup } from "#backup/record.ts";
import { keptContext } from "#context/database.ts";
import { keptExecution } from "#execution/database.ts";
import { chunksOf } from "#registry/draft-files.ts";
import { readGrants } from "#registry/grants.ts";
import { readProjects } from "#registry/projects.ts";
import { readSources } from "#registry/sources.ts";
import { readStudio } from "#registry/studio.ts";
import { codeOf, statOrNull } from "#storage/files.ts";
import { type ReadHandle, type StudioDatabase, backupDatabase, copyAsItStands, manifestPath, openDatabase } from "#storage/index.ts";

/** How often a file that somebody is writing is read again. */
const TRIES = 5;
/** For the lists, whose length is not known before. */
const BYTES_PER_LINE = 600;

/** How far it is, in bytes of the whole work: each is written once and read back once. */
export type Progress = (done: number, total: number) => void;
export interface BackupStudioOptions {
  studioRoot: string;
  /** The folder in which the new one is made. */
  to: string;
  signal?: AbortSignal;
  onProgress?: Progress;
  volumeBytes?: number;
}
export interface StudioBackup extends BackupRecord, Pick<BackupList, "problems" | "leftOut"> {
  /** The new folder's name in the one that was picked. */
  name: string;
  /** Whether the Studio could write down where it is. If not, it does not know that there is one. */
  isNoted: boolean;
  files: number;
  counts: BackupList["end"]["counts"];
}

/** Reading the Studio went wrong, and not writing the backup. */
class SourceFailed extends Error {}
const isDamage = (error: unknown) => error instanceof StudioError && ["INTEGRITY_FAILED", "RECOVERY_REQUIRED", "INVALID_SCHEMA"].includes(error.code);

async function* fromSource(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reading = chunks[Symbol.asyncIterator]();
  for (;;) {
    const { done, value } = await reading.next().catch((cause: unknown) => { throw new SourceFailed("reading failed", { cause }); });
    if (done) return;
    yield value;
  }
}

/** Copies what stands in a Studio's folder, and writes down what it could not copy. */
class Copying {
  readonly files: BackupList["files"] = [];
  readonly folders: string[] = [];
  readonly notes: Notes = { problems: [], leftOut: [] };
  readonly #root: string;
  readonly #writer: ContentWriter;
  readonly #onBytes: (count: number) => void;
  readonly #signal?: AbortSignal;

  constructor(root: string, writer: ContentWriter, onBytes: (count: number) => void, signal?: AbortSignal) {
    this.#root = root;
    this.#writer = writer;
    this.#onBytes = onBytes;
    this.#signal = signal;
  }

  /** One reading of a file. Null when it was changed meanwhile. */
  async #copyOnce(path: string, from: string): Promise<BackupList["files"][number] | null> {
    const reading = <T>(work: Promise<T>) => work.catch((cause: unknown) => { throw new SourceFailed("reading failed", { cause }); });
    const handle = await reading(open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));
    try {
      const before = await reading(handle.stat({ bigint: true }));
      if (!before.isFile()) throw new SourceFailed("no file", { cause: Object.assign(new Error("no file"), { code: "ELOOP" }) });
      let [digest, sizeBytes, left] = ["", 0, Number(before.size)];
      for await (const chunk of hashing(fromSource(chunksOf(handle, Number(before.size))), (...found) => { [digest, sizeBytes] = found; })) {
        goOn(this.#signal);
        // One that grows as fast as it is read would never end.
        if ((left -= chunk.length) < 0) return null;
        await this.#writer.write(chunk);
        this.#onBytes(chunk.length);
      }
      const after = await reading(handle.stat({ bigint: true }));
      if (after.mtimeNs !== before.mtimeNs || after.size !== before.size || BigInt(sizeBytes) !== before.size) return null;
      return { path, sizeBytes, digest: digest as BlobDigest, ...(placeOf(path)!.kind === "own" && (Number(before.mode) & 0o100) !== 0 ? { isExecutable: true as const } : {}) };
    } finally {
      await handle.close();
    }
  }

  /** `from`: where it is, if that is not its place in the Studio. */
  async copy({ path, isFolder }: Found, from = join(this.#root, path)): Promise<void> {
    goOn(this.#signal);
    if (isFolder) return void this.folders.push(path);
    const start = this.#writer.position;
    let why: Problem["why"] = "changing";
    try {
      for (let tries = 0; tries < TRIES; tries += 1) {
        const file = await this.#copyOnce(path, from);
        if (file) {
          this.files.push(file);
          const place = placeOf(path)!;
          if (place.kind === "object" && place.digest !== file.digest) this.notes.problems.push({ path, why: "damaged" });
          return;
        }
        this.#writer.position = start;
      }
    } catch (error) {
      if (!(error instanceof SourceFailed)) throw error;
      this.#writer.position = start;
      const code = codeOf(error.cause);
      // A name that is no text cannot be found again by what the system says it is.
      const isUnnamed = path.includes("\ufffd");
      // The person has just deleted it, which is not so for a record.
      if (code === "ENOENT" && placeOf(path)!.kind === "own" && !isUnnamed) return;
      why = code === "ENOENT" && !isUnnamed ? "missing" : code === "ELOOP" || code === "EISDIR" ? "damaged" : "unreadable";
    }
    this.notes.problems.push({ path, why });
  }
}

interface KeptOne {
  name: DatabaseName;
  kept: typeof keptContext | typeof keptExecution;
  /** Where the log stands of what was deleted. */
  log: string;
  count: (handle: ReadHandle) => number;
}
const counting = (sql: string) => (handle: ReadHandle) => handle.get<{ count: number }>(sql)!.count;
const KEPT: KeptOne[] = [
  // The tasks first. Neither names anything of the other.
  { name: "execution", kept: keptExecution, log: ".studio/local/tasks", count: counting("SELECT count(*) AS count FROM tasks") },
  { name: "context", kept: keptContext, log: ".studio/local/sessions", count: counting("SELECT count(*) AS count FROM sessions WHERE ended_at IS NULL") },
];

/**
 * A copy of a database at one moment, in a folder of the system's own: SQLite
 * needs links and locks, which a stick may not have, and nothing old may lie in
 * the Studio. How many rows there are is null when it is of another version.
 */
async function copyOfDatabase(root: string, { name, kept, log, count }: KeptOne, studioId: Parameters<typeof backupDatabase>[0]["studioId"], place: string, notes: Notes): Promise<{ file: string | null; count: number | null }> {
  const path = join(root, databasePath(name));
  // A journal alone is what is left of a lost database.
  if (await statOrNull(path) === null && await statOrNull(`${path}-wal`) === null) return { file: null, count: 0 };
  let found: number | null = null;
  const isLogSound = await kept.readLog(root).then(() => true, (error: unknown) => {
    if (!isDamage(error)) throw error;
    notes.problems.push({ path: log, why: "damaged" });
    return false;
  });
  const file = join(place, `${name}.sqlite`);
  try {
    // Brings it in line first: a deletion that was stopped is not carried on in the backup.
    if (isLogSound) found = await (kept as typeof keptExecution).read(root, count).catch((error: unknown) => {
      if (error instanceof StudioError && error.code === "UNSUPPORTED_VERSION" && (error as StudioError<"UNSUPPORTED_VERSION">).details.direction === "older") return null;
      throw error;
    });
    await backupDatabase({ path, definition: kept.definition, target: file, studioId });
    return { file, count: found };
  } catch (reason) {
    let error = reason;
    // SQLite needs room beside a database, also for reading. A disk that is full or can only be read is a reason for a backup, so then it is done elsewhere.
    if (error instanceof StudioError && error.code === "SOURCE_UNAVAILABLE" && ["storageFull", "unreachable"].includes((error as StudioError<"SOURCE_UNAVAILABLE">).details.reason)) {
      try {
        const copy = join(place, `${name}-as-it-stands.sqlite`);
        await copyAsItStands(path, copy);
        if (isLogSound) found = countInLine(copy, kept as typeof keptExecution, await (kept as typeof keptExecution).readLog(root), count);
        await backupDatabase({ path: copy, definition: kept.definition, target: file, studioId });
        return { file, count: found };
      } catch (another) {
        error = another;
      }
    }
    if (!isDamage(error)) throw error;
    notes.problems.push({ path: databasePath(name), why: "damaged" });
    return { file: null, count: null };
  }
}

/** Takes out of a copy what the list says is gone, and counts what is left. Null for one of an older version. */
function countInLine(path: string, { definition, settle, differences }: typeof keptExecution, log: Awaited<ReturnType<(typeof keptExecution)["readLog"]>>, count: KeptOne["count"]): number | null {
  let db: StudioDatabase;
  try {
    db = openDatabase({ path, definition });
  } catch (error) {
    if (error instanceof StudioError && error.code === "UNSUPPORTED_VERSION" && (error as StudioError<"UNSUPPORTED_VERSION">).details.direction === "older") return null;
    throw error;
  }
  try {
    if (db.read((handle) => differences(handle, log)) !== null) {
      settle(db, log);
      db.compact();
    }
    return db.read(count);
  } finally {
    db.close();
  }
}

/** How much there is to copy, as things stand now. */
async function measure(root: string, signal?: AbortSignal): Promise<{ files: number; bytes: number }> {
  const notes: Notes = { problems: [], leftOut: [] };
  let [files, bytes] = [0, 0];
  const add = async (path: string) => {
    const { size } = await lstat(join(root, path)).catch(() => ({ size: 0 }));
    files += 1;
    bytes += size;
  };
  for (const { name } of KEPT) for (const suffix of ["", "-wal"]) await add(`${databasePath(name)}${suffix}`);
  for (const list of [beforeDatabases, afterDatabases]) for await (const { path } of list(root, notes)) {
    goOn(signal);
    await add(path);
  }
  return { files, bytes };
}

/** What is wrong with the records themselves, apart from the files that could not be copied. */
async function problemsOfRecords(root: string): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const [name, read] of [["projects", readProjects], ["sources", readSources], ["grants", readGrants]] as const) {
    await read(root).catch((error: unknown) => {
      if (!isDamage(error)) throw error;
      problems.push({ path: `.studio/local/${name}`, why: "damaged" });
    });
  }
  return problems;
}

/** Of a release that lacks something it says so once, by its name, instead of once for each object. */
function withReleases(problems: readonly Problem[], releases: Awaited<ReturnType<typeof releasesIn>>): Problem[] {
  const known = new Map(problems.map((problem) => [problem.path, problem]));
  const ofReleases = releases.releases.flatMap(({ name, lacks }): Problem[] => (lacks.length === 0 ? [] : [{ path: lacks[0], why: known.get(lacks[0])?.why ?? "missing", release: name }]));
  const named = new Set(releases.releases.flatMap(({ lacks }) => lacks));
  return [...problems.filter(({ path }) => !named.has(path)), ...releases.unreadable.map((path): Problem => ({ path, why: "damaged" })), ...ofReleases];
}

/** Takes away what a backup that did not come to its end has written. Without its list it is none, also if this fails. */
async function remove(folder: string, volumes: readonly string[]): Promise<void> {
  for (const name of [...LISTS, ...volumes]) await rm(join(folder, name), { force: true }).catch(() => {});
  await rmdir(folder).catch(() => {});
}

/** Backs up the whole Studio into a new folder, and proves what was written before that counts as a backup. The Studio itself only gets a record of where it is. */
export async function backupStudio({ studioRoot, to, signal, onProgress = () => {}, volumeBytes = VOLUME_BYTES }: BackupStudioOptions): Promise<StudioBackup> {
  assertOutsideAttempt();
  assertSupportedPlatform();
  const root = await folderAt(studioRoot);
  const { studioId, name: studioName } = await readStudio(root);
  const above = await folderAt(to);
  await assertOutsideStudio(above);
  const expected = await measure(root, signal);
  await assertRoom(above, expected.bytes + 2 * BYTES_PER_LINE * (expected.files + 100));

  const startedAt = new Date();
  /** Copying is the first half, however much it was in the end, and reading back the second. */
  const half = (part: 0 | 1, ofBytes: number) => {
    let done = 0;
    return (count: number) => onProgress(expected.bytes * (part + Math.min(1, (done += count) / Math.max(1, ofBytes))), 2 * expected.bytes);
  };
  let folder = "";
  let staging = "";
  let writer: ContentWriter | null = null;
  let content: BackupContent | null = null;
  try {
    const name = await firstFree(nameWithTime(studioName, startedAt), (next) => mkdir(join(above, next), { mode: 0o700 }).then(() => true, (error: unknown) => {
      if (codeOf(error) === "EEXIST") return false;
      throw error;
    }));
    folder = join(above, name);
    writer = new ContentWriter(folder, volumeBytes);
    const copying = new Copying(root, writer, half(0, expected.bytes), signal);
    const { files, folders, notes } = copying;
    for await (const found of beforeDatabases(root, notes)) await copying.copy(found);
    const rows: Partial<Record<DatabaseName, number | null>> = {};
    staging = await mkdtemp(join(tmpdir(), "studio-backup-"));
    for (const one of KEPT) {
      goOn(signal);
      const { file, count } = await copyOfDatabase(root, one, studioId, staging, notes);
      rows[one.name] = count;
      if (file) for (const [path, from] of [[databasePath(one.name), file], [manifestPath(databasePath(one.name)), manifestPath(file)]]) await copying.copy({ path }, from);
    }
    for await (const found of afterDatabases(root, notes)) await copying.copy(found);
    await writer.finish();

    // What was written is read back, all of it, before anything says that it is a backup.
    const sizeBytes = writer.position;
    const head = headOf({ studioId, name: studioName, startedAt: startedAt.toISOString(), volumeBytes });
    content = new BackupContent(folder, { head, files });
    const onRead = half(1, sizeBytes);
    for (const { path } of files) {
      goOn(signal);
      if (!await content.isSound(path, onRead)) throw notAsWritten();
    }
    const damaged = new Set(notes.problems.map(({ path }) => path));
    const found = await releasesIn(content, files.map(({ path }) => path), (path) => damaged.has(path), signal);
    const problems = withReleases([...notes.problems, ...await problemsOfRecords(root)], found);
    const projects = files.filter(({ path }) => path.startsWith(".studio/local/projects/")).length;
    const list: BackupList = {
      head, files, folders, problems, leftOut: notes.leftOut,
      end: {
        finishedAt: new Date().toISOString(), files: files.length, sizeBytes, problemCount: problems.length, leftOutCount: notes.leftOut.length,
        counts: { resources: new Set(found.releases.map(({ key }) => formatResourceKey(key))).size, releases: found.releases.length, projects: await readProjects(root).then((all) => all.length, () => projects), chats: rows.context ?? null, tasks: rows.execution ?? null },
      },
    };
    goOn(signal);
    let seal: BackupRecord["seal"];
    for (const listName of LISTS) {
      seal = await writeList(folder, listName, list);
      if (typeof await readList(folder, listName) !== "object") throw notAsWritten();
    }
    await syncFolder(folder);
    await syncFolder(above);
    const record = { folder, startedAt: head.startedAt, sizeBytes };
    // It is a backup all the same if the Studio's own disk is full.
    const isNoted = await noteBackup(root, { ...record, seal }).then(() => true, () => false);
    return { ...record, isNoted, name, files: files.length, counts: list.end.counts, problems, leftOut: notes.leftOut };
  } catch (error) {
    await writer?.abandon().catch(() => {});
    await content?.close();
    if (folder) await remove(folder, writer?.names() ?? []);
    throw publicError(error, signal);
  } finally {
    await content?.close();
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

const notAsWritten = () => new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" }, { message: "What was read back from the backup is not what was written. This disk cannot be trusted with it." });
