// One writer per project (M2-ADR-0030): whoever changes a project's files holds
// .studio/write-lock.sqlite in an exclusive transaction. Nothing is ever written
// to that database. It is there because the operating system takes its lock away
// from a process that dies, so none can be left behind.

import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { StudioError } from "#protocol/errors.ts";
import { resolveInsideRoot } from "#protocol/fs-path.ts";
import { aboutFile } from "#project/files.ts";
import { disk, ensureDirectory, replaceFile, statOrNull } from "#storage/files.ts";
import { SIDECARS, isBusy, nodeSqliteDriver, type SqlConnection } from "#storage/index.ts";

export const STUDIO_DIRECTORY = ".studio";
const IGNORE_FILE = ".gitignore";
const LOCK_FILE = "write-lock.sqlite";
const DEFAULT_WAIT_MS = 5000;
const POLL_MS = 25;

/** What `withProjectLock` hands to its work: the right to change this project, until that work ends. */
export class ProjectWriter {
  /** The project's directory, without links in its path. */
  readonly root: string;
  #running: Promise<unknown> | null = null;
  #isOver = false;

  constructor(root: string) {
    this.root = root;
  }

  /** Runs one operation. A second one meanwhile would take the first for an interrupted one. */
  async exclusively<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#isOver) throw new TypeError("The project's lock was given back already");
    if (this.#running) throw new TypeError("One change of a project at a time");
    const running = operation();
    this.#running = running;
    try {
      return await running;
    } finally {
      this.#running = null;
    }
  }

  /** Nothing can begin after this, and what nobody waited for has ended. */
  async end(): Promise<void> {
    this.#isOver = true;
    await this.#running?.catch(() => {});
  }
}

/**
 * What stands there, when Studio cannot have made it, and nothing otherwise. Its lock is an empty file with nothing
 * beside it, and stays so. SQLite would do what others say: roll back a journal
 * that lies there, which can name any file of the disk as one to be removed.
 */
async function strangersAt(path: string): Promise<string[]> {
  const places = ["", ...SIDECARS].map((suffix) => `${path}${suffix}`);
  const [stat, ...beside] = await disk(Promise.all(places.map((place) => statOrNull(place))));
  return beside.some(Boolean) || (stat?.isFile() === true && Number(stat.size) > 0) ? places.filter((_, index) => [stat, ...beside][index]) : [];
}
/** The same for the lock of a project, or of a Studio. With any of these, nobody can change anything there. */
export const strangeLock = (root: string): Promise<string[]> => strangersAt(join(root, STUDIO_DIRECTORY, LOCK_FILE));
const foreign = () => new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: `Studio did not make the ${LOCK_FILE} in ${STUDIO_DIRECTORY}, or what lies beside it, so nothing was opened or changed. Look at these files, and move them away.` });

/** Null when somebody else still holds it after the wait. */
async function acquire(path: string, waitMs: number): Promise<SqlConnection | null> {
  if ((await strangersAt(path)).length > 0) throw foreign();
  // SQLite itself must not wait: it would stop this whole process, and with it a holder in the same one.
  const connection = nodeSqliteDriver.open(path, { readOnly: false, busyTimeoutMs: 0 });
  for (const start = performance.now(); ; await delay(POLL_MS)) {
    try {
      // In memory, or there would be a journal file next to it.
      connection.exec("PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE");
      return connection;
    } catch (error) {
      if (isBusy(error) && performance.now() - start < waitMs) continue;
      connection.close();
      if (isBusy(error)) return null;
      throw error;
    }
  }
}

/** The project's .studio/, made on first need and hidden from Git without touching a .gitignore of the person's. */
async function studioDirectory(root: string): Promise<string> {
  const directory = await ensureDirectory(root, STUDIO_DIRECTORY);
  const isMissing = async (name: string) => (await resolveInsideRoot(directory, name)).type === "missing";
  // Not with a link, which some file systems do not have: the lock works there, too.
  if (await isMissing(IGNORE_FILE)) await replaceFile(join(directory, IGNORE_FILE), Buffer.from("*\n"), 0o644, async () => {});
  // SQLite would follow a link.
  await isMissing(LOCK_FILE);
  return directory;
}

export interface ProjectLockOptions {
  /** How long to wait for another writer, in milliseconds. */
  waitMs?: number;
}

/**
 * Runs `work` as the project's only writer, in this process and among all. When
 * somebody else still is one after the wait, that is SOURCE_UNAVAILABLE (busy)
 * and nothing was done. Programs other than Studio know nothing of this lock.
 */
export async function withProjectLock<T>(root: string, work: (writer: ProjectWriter) => Promise<T>, { waitMs = DEFAULT_WAIT_MS }: ProjectLockOptions = {}): Promise<T> {
  const directory = await aboutFile(STUDIO_DIRECTORY, () => studioDirectory(root), "The project's directory is not there.");
  const connection = await aboutFile(`${STUDIO_DIRECTORY}/${LOCK_FILE}`, () => acquire(join(directory, LOCK_FILE), waitMs));
  if (!connection) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "Something else is changing this project. Do it again when that is done.", retryable: true });
  const writer = new ProjectWriter(dirname(directory));
  try {
    return await work(writer);
  } finally {
    await writer.end();
    connection.close();
  }
}

/** Whether somebody holds the lock of a project, or of a Studio, right now. Makes nothing and takes nothing. One that Studio did not make is held by nobody. */
export async function isLocked(root: string): Promise<boolean> {
  const { type, absolutePath } = await resolveInsideRoot(root, `${STUDIO_DIRECTORY}/${LOCK_FILE}`);
  if (type !== "file" || (await strangersAt(absolutePath)).length > 0) return false;
  const connection = nodeSqliteDriver.open(absolutePath, { readOnly: true, busyTimeoutMs: 0 });
  try {
    connection.get("SELECT count(*) AS count FROM sqlite_schema");
    return false;
  } catch (error) {
    if (isBusy(error)) return true;
    throw error;
  } finally {
    connection.close();
  }
}

/**
 * Runs `work` as the only one that changes something of a Studio outside of its
 * databases, such as work trees (M4-ADR-0049). The same kind of lock, on a file
 * of the same name in the Studio's own .studio/, and nothing else is put there.
 */
export async function withStudioLock<T>(studioRoot: string, work: () => Promise<T>, { waitMs = DEFAULT_WAIT_MS }: ProjectLockOptions = {}): Promise<T> {
  const directory = await ensureDirectory(studioRoot, STUDIO_DIRECTORY);
  await resolveInsideRoot(directory, LOCK_FILE);
  const connection = await acquire(join(directory, LOCK_FILE), waitMs);
  if (!connection) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "Another command of this Studio is just making or removing a work tree. Do it again when that is done.", retryable: true });
  try {
    return await work();
  } finally {
    connection.close();
  }
}
