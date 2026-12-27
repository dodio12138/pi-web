// Putting a Studio back from its backup (M6-ADR-0077). A backup comes from
// outside and may be damaged, so it is looked at first; and it goes into a new
// folder only, which gets its name in one step when all of it is there.

import { link, mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { parseYamlDocument } from "#protocol/document.ts";
import { StudioError, invalid } from "#protocol/errors.ts";
import { assertSupportedPlatform } from "#protocol/fs-path.ts";
import { type ResourceKey, formatResourceKey } from "#protocol/ids.ts";
import { assertOutsideAttempt } from "#protocol/person.ts";
import type { Progress } from "#backup/backup.ts";
import { type Loss, lossesOf, releasesIn } from "#backup/check.ts";
import { BackupContent } from "#backup/content.ts";
import { DATABASES, type DatabaseName, STUDIO_FILE, databasePath, objectRef, placeOf } from "#backup/inventory.ts";
import { type BackupList, readBackupList } from "#backup/list.ts";
import { assertRoom, folderAt, goOn, newFolder, placeIn, publicError, syncFolder } from "#backup/places.ts";
import { noteBackup } from "#backup/record.ts";
import { carryClosings, hasClosings } from "#context/closings.ts";
import { keptContext } from "#context/database.ts";
import { layToRest } from "#execution/copies.ts";
import { keptExecution } from "#execution/database.ts";
import { carryDeletions, hasDeletions } from "#execution/deletions.ts";
import { noteStarted, startedAttempts } from "#execution/workflow-records.ts";
import { RELEASES_PATH } from "#registry/catalog.ts";
import type { ContentRef, ContentStore } from "#registry/content-store.ts";
import { openDiskStore } from "#registry/disk-store.ts";
import { readGrants, revokeGrant } from "#registry/grants.ts";
import { EVENTS_PATH, carryRevocations, readResource } from "#registry/lifecycle.ts";
import { readProjects } from "#registry/projects.ts";
import { isContentLost } from "#registry/snapshot.ts";
import { approveSource, readSources, withdrawSource } from "#registry/sources.ts";
import { createFile, readStudio, yamlOf } from "#registry/studio.ts";
import { codeOf, statOrNull, temporaryPath, writeVerified } from "#storage/files.ts";
import { type BackupManifest, manifestPath, migrateDatabase, restoreDatabase } from "#storage/index.ts";

const KEPT = { context: keptContext, execution: keptExecution };
const MAX_MANIFEST_BYTES = 64 * 1024;

export interface FoundBackup {
  folder: string;
  /** The folder's own name. */
  name: string;
  studioName: string;
  startedAt: string;
  sizeBytes: number;
  /** It is the folder that was asked for, and not one in it. */
  isItself: boolean;
}
const foundIn = (folder: string, { head, end }: BackupList, isItself = true): FoundBackup => ({ folder, isItself, name: basename(folder), studioName: head.name, startedAt: head.startedAt, sizeBytes: end.sizeBytes });

/** The backups in a folder, the newest first, or the folder itself if it is one. Those that were never finished are not among them. */
export async function findBackups(path: string): Promise<FoundBackup[]> {
  const folder = await folderAt(path);
  const own = await readBackupList(folder).catch(() => null);
  if (own) return [foundIn(folder, own)];
  const found: FoundBackup[] = [];
  const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => { throw publicError(error); });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const list = await readBackupList(join(folder, entry.name)).catch(() => null);
    if (list) found.push(foundIn(join(folder, entry.name), list, false));
  }
  return found.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
}

export interface LookAtBackupOptions {
  /** The backup's folder. */
  backup: string;
  /** The Studio that is used now, if there is one. When it is the same one, it knows what was deleted since. */
  beside?: string | null;
  signal?: AbortSignal;
  onProgress?: Progress;
}
export interface BackupLook extends FoundBackup, Pick<BackupList, "problems" | "leftOut"> {
  studioId: BackupList["head"]["studioId"];
  counts: BackupList["end"]["counts"];
  /** What the backup cannot give back, because it is damaged. */
  losses: Loss[];
  /** Whether the Studio beside is the same one, so that what was deleted or taken back there since stays so. */
  knowsSince: boolean;
}

const isSame = async (beside: string | null | undefined, studioId: string): Promise<boolean> => Boolean(beside) && readStudio(beside!).then((studio) => studio.studioId === studioId, () => false);

/** Refuses what says two things about itself, and what only a newer version can read, before anybody waits for the rest. */
async function assertReadable(content: BackupContent, studioId: string): Promise<void> {
  const own = await content.bytes(STUDIO_FILE, MAX_MANIFEST_BYTES).then((bytes) => parseYamlDocument("StudioManifest", bytes), () => null);
  if (own && own.studioId !== studioId) throw new StudioError("INTEGRITY_FAILED", { reason: "corruptRecord" }, { message: "What this backup says about itself does not hold together." });
  for (const name of DATABASES) {
    const path = manifestPath(databasePath(name));
    if (!content.file(path)) continue;
    // Damage is told like any other.
    const found = await content.bytes(path, MAX_MANIFEST_BYTES).then((bytes) => (JSON.parse(Buffer.from(bytes).toString()) as Partial<BackupManifest>).databaseVersion, () => undefined);
    const supported = KEPT[name].definition.migrations.length;
    if (typeof found === "number" && Number.isSafeInteger(found) && found > supported) {
      throw new StudioError("UNSUPPORTED_VERSION", { documentType: `Database:${name}`, found, supported, direction: "newer" }, { message: "A newer version of Studio made this backup, and only such a one can read it." });
    }
  }
}

interface Opened { folder: string; list: BackupList; content: BackupContent; paths: string[] }
async function opened<T>(backup: string, signal: AbortSignal | undefined, work: (from: Opened) => Promise<T>): Promise<T> {
  assertOutsideAttempt();
  let content: BackupContent | null = null;
  try {
    const folder = await folderAt(backup);
    const list = await readBackupList(folder);
    content = new BackupContent(folder, list);
    await assertReadable(content, list.head.studioId);
    return await work({ folder, list, content, paths: list.files.map(({ path }) => path) });
  } catch (error) {
    throw publicError(error, signal);
  } finally {
    await content?.close();
  }
}

/** Reads all of a backup, and says what it is and what of it is lost. Writes nothing. */
export async function lookAtBackup({ backup, beside, signal, onProgress = () => {} }: LookAtBackupOptions): Promise<BackupLook> {
  return opened(backup, signal, async ({ folder, list, content, paths }) => {
    const { head, end, problems, leftOut } = list;
    const bad = new Set<string>();
    let done = 0;
    for (const path of paths) {
      goOn(signal);
      if (!await content.isSound(path, (count) => onProgress(done += count, end.sizeBytes))) bad.add(path);
    }
    const found = await releasesIn(content, paths, (path) => bad.has(path), signal);
    return { ...foundIn(folder, list), studioId: head.studioId, counts: end.counts, problems, leftOut, losses: lossesOf(paths, bad, found).losses, knowsSince: await isSame(beside, head.studioId) };
  });
}

export interface RestoreStudioOptions extends LookAtBackupOptions {
  /** A folder that is not there yet, or has nothing in it; or, with `isParent`, one that gets a new folder unless it is empty itself. */
  to: string;
  isParent?: boolean;
  /** The person has seen what is lost, and wants the rest. */
  isPartly?: boolean;
}
export interface RestoredStudio extends Pick<BackupLook, "studioId" | "studioName" | "startedAt" | "losses" | "knowsSince"> {
  /** Where it is now. */
  studioRoot: string;
  /** What the Studio beside could not tell, because it is damaged itself: some of what was deleted or taken back since may be back. */
  untold: ("chats" | "tasks" | "grants" | "releases" | "sources" | "attempts")[];
}

/** Store and logs need a second name for a file, which a stick does not have. */
async function assertLinks(folder: string): Promise<void> {
  const [one, other] = ["one", "other"].map((name) => join(folder, `.link-${name}`));
  await writeFile(one, "");
  await link(one, other).catch((cause: unknown) => {
    throw codeOf(cause) === "ENOSPC" ? cause : new StudioError("UNSUPPORTED_CAPABILITY", { capability: "filesystem.hardLinks" }, { message: "A Studio cannot work on this disk. Choose a folder on this computer's own.", cause });
  });
  for (const name of [one, other]) await rm(name);
}

const MODES = { studio: 0o644, own: 0o644, database: 0o600, log: 0o644, started: 0o644, catalog: 0o644, object: 0o444 };

/** Writes every file that is whole into `folder`, and gives those that are not. */
async function writeFiles(folder: string, staging: string, { list: { files, folders }, content }: Opened, isPartly: boolean, onBytes: (count: number) => void, signal?: AbortSignal): Promise<Set<string>> {
  const bad = new Set<string>();
  const made = new Set<string>();
  const ensure = async (path: string) => {
    if (made.has(path)) return;
    await mkdir(path, { recursive: true });
    for (let above = path; above.startsWith(folder) && !made.has(above); above = dirname(above)) made.add(above);
  };
  async function* counted(path: string): AsyncGenerator<Uint8Array> {
    for await (const chunk of content.readFile(path)) {
      goOn(signal);
      onBytes(chunk.length);
      yield chunk;
    }
  }
  for (const { path, sizeBytes, digest, isExecutable } of files) {
    goOn(signal);
    const { kind } = placeOf(path)!;
    // It comes last: without it the folder is no Studio.
    const target = kind === "studio" ? join(staging, STUDIO_FILE) : kind === "database" ? join(staging, basename(path)) : join(folder, path);
    const mode = isExecutable && kind === "own" ? 0o755 : MODES[kind];
    try {
      const isFree = await ensure(dirname(target)).then(async () => await statOrNull(target) === null, (error: unknown) => {
        // A file stands where this one needs a folder.
        if (["EEXIST", "ENOTDIR"].includes(codeOf(error))) return false;
        throw error;
      }).catch((error: unknown) => {
        if (codeOf(error) !== "ENAMETOOLONG") throw error;
        throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "path.tooLong" }] }, { message: `This disk does not take a name as long as this one of the backup: ${JSON.stringify(path).slice(0, 300)}` });
      });
      if (!isFree) throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "path.collision" }] }, { message: `On this disk two files of the backup would have the same name: ${JSON.stringify(path).slice(0, 300)}` });
      await writeVerified(target, { digest, sizeBytes }, counted(path), 0o600, { exactMode: mode });
    } catch (error) {
      const code = error instanceof StudioError ? error.code : null;
      if (code === "INTEGRITY_FAILED") await rm(target, { force: true });
      if (!(code === "INTEGRITY_FAILED" || (code === "DIRTY_CONFLICT" && isPartly))) throw error;
      bad.add(path);
    }
  }
  for (const path of folders) await ensure(join(folder, path));
  for (const path of made) await syncFolder(path);
  return bad;
}

/** Puts a database back, in this version. False when it is not what it should be. */
async function putDatabase(folder: string, staging: string, name: DatabaseName, studioId: BackupList["head"]["studioId"]): Promise<boolean> {
  const { definition } = KEPT[name];
  const target = join(folder, databasePath(name));
  await mkdir(dirname(target), { recursive: true });
  try {
    await restoreDatabase({ backup: join(staging, basename(target)), definition, target, studioId });
    // The backup is still there, so this needs none of its own.
    await migrateDatabase({ path: target, definition: { ...definition, authority: "rebuildable" } });
    return true;
  } catch (error) {
    if (!(error instanceof StudioError) || !["INTEGRITY_FAILED", "INVALID_SCHEMA", "SOURCE_INCOMPLETE", "RECOVERY_REQUIRED"].includes(error.code)) throw error;
    return false;
  }
}

const LISTS_OF_DELETED: Record<DatabaseName, string> = { context: ".studio/local/sessions", execution: ".studio/local/tasks" };
/** The files of every group of records that nobody can read, though each file may be as it was when the backup was made. */
async function closedIn(folder: string, paths: readonly string[]): Promise<Set<string>> {
  const closed = new Set<string>();
  const check = async (areas: readonly string[], read: () => Promise<unknown>) => {
    const isClosed = await read().then(() => false, (error: unknown) => {
      if (error instanceof StudioError && error.code === "INTEGRITY_FAILED") return true;
      throw error;
    });
    if (isClosed) for (const path of paths) if (areas.some((area) => path.startsWith(`${area}/`))) closed.add(path);
  };
  const logs = { projects: readProjects, sources: readSources, ...(paths.some((path) => path.startsWith(`${LISTS_OF_DELETED.context}/`)) ? { sessions: hasClosings } : {}), ...(paths.some((path) => path.startsWith(`${LISTS_OF_DELETED.execution}/`)) ? { tasks: hasDeletions } : {}) };
  for (const [name, read] of Object.entries(logs)) await check([`.studio/local/${name}`], () => read(folder));
  // They go with the projects anyway.
  if (![...closed].some((path) => path.startsWith(".studio/local/projects/"))) await check([".studio/local/grants"], () => readGrants(folder));
  const keys = new Map(paths.flatMap((path) => { const place = placeOf(path); return place?.kind === "catalog" ? [[formatResourceKey(place.key) as string, place.key] as const] : []; }));
  for (const [name, key] of keys) await check([`${RELEASES_PATH}/${name}`, `${EVENTS_PATH}/${name}`], () => readResource(folder, key));
  return closed;
}

/** A record that was damaged already when the backup was made comes back like that, and is no reason to give nothing back. */
const asItWas = (work: Promise<unknown>) => work.catch((error: unknown) => { if (!(error instanceof StudioError) || error.code !== "INTEGRITY_FAILED") throw error; });

/** What was deleted, revoked or withdrawn in the other copy since stays so here. Gives what that one could not tell. */
async function carryOver(from: string, to: string, keys: readonly ResourceKey[]): Promise<RestoredStudio["untold"]> {
  const untold = new Set<RestoredStudio["untold"][number]>();
  const carry = async (what: RestoredStudio["untold"][number], work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof StudioError) || !["INTEGRITY_FAILED", "INVALID_SCHEMA", "UNSUPPORTED_VERSION"].includes(error.code)) throw error;
      untold.add(what);
    }
  };
  const has = async (path: string) => await statOrNull(join(from, path)) !== null;
  // Without a database nothing was ever deleted from it.
  if (await has(".studio/local/sessions") || await has(databasePath("context"))) await carry("chats", () => carryClosings(from, to));
  if (await has(".studio/local/tasks") || await has(databasePath("execution"))) await carry("tasks", () => carryDeletions(from, to));
  await carry("grants", async () => {
    const withdrawn = new Set((await readGrants(from)).filter(({ status }) => status === "withdrawn").map(({ grantId }) => grantId));
    for (const { grantId, status } of await readGrants(to)) if (status !== "withdrawn" && withdrawn.has(grantId)) await revokeGrant({ studioRoot: to, grantId });
  });
  for (const key of keys) await carry("releases", () => carryRevocations(from, to, key));
  await carry("sources", async () => {
    const since = new Map((await readSources(from)).map((source) => [source.sourceId, source]));
    for (const { status, allow, sourceId, libraryId, type, projectId } of await readSources(to)) {
      const now = since.get(sourceId);
      if (!now || status === "withdrawn" || allow.every((action) => now.allow.includes(action))) continue;
      const left = allow.filter((action) => now.allow.includes(action));
      await (left.length > 0 ? approveSource({ studioRoot: to, sourceId, libraryId, type, projectId, allow: left }) : withdrawSource({ studioRoot: to, sourceId }));
    }
  });
  // What a workflow has begun since, so that nobody pays for it twice.
  await carry("attempts", async () => { for (const attempt of await startedAttempts(from)) await noteStarted(to, attempt); });
  return [...untold];
}

/** Puts a Studio back into a new folder, all of it or, when the person said so, all that is whole. Nothing that is there already is changed. */
export async function restoreStudio({ backup, to, isParent = false, beside, isPartly = false, signal, onProgress = () => {} }: RestoreStudioOptions): Promise<RestoredStudio> {
  assertSupportedPlatform();
  return opened(backup, signal, async (from) => {
    const { folder: backupFolder, list: { head, end, files }, content, paths } = from;
    const target = await newFolder(isParent ? await placeIn(to, head.name) : to);
    if (`${target}/`.startsWith(`${backupFolder}/`)) throw invalid([{ pointer: "", rule: "backup.insideBackup" }], "RestorePath");
    const above = dirname(target);
    const databases = files.filter(({ path }) => placeOf(path)!.kind === "database").reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
    // Small files take whole blocks, and a database is there twice for a moment.
    await assertRoom(above, end.sizeBytes + databases + files.length * 4096);

    const folder = temporaryPath(target);
    const staging = join(folder, ".restoring");
    try {
      await mkdir(folder, { mode: 0o755 });
      await assertLinks(folder);
      await mkdir(staging, { mode: 0o700 });
      let done = 0;
      const bad = await writeFiles(folder, staging, from, isPartly, (count) => onProgress(done += count, end.sizeBytes), signal);
      const isWhole = (name: DatabaseName) => [databasePath(name), manifestPath(databasePath(name))].every((path) => content.file(path) && !bad.has(path));
      for (const name of DATABASES) if (isWhole(name) && !await putDatabase(folder, staging, name, head.studioId)) bad.add(databasePath(name));

      // What was damaged before the backup was made comes back as it was. Whoever wants only what is whole does not want that either.
      const closed = isPartly ? await closedIn(folder, paths) : new Set<string>();
      const isBad = (path: string) => bad.has(path) || closed.has(path);
      const found = await releasesIn(content, paths, isBad, signal);
      const { losses, without } = lossesOf(paths, new Set([...bad, ...closed]), found);
      // Its list alone says that there was one. It begins anew, and that is said.
      const begun = DATABASES.filter((name) => isPartly && !isWhole(name) && paths.some((path) => path.startsWith(`${LISTS_OF_DELETED[name]}/`) && !isBad(path)));
      for (const name of begun) if (!content.file(databasePath(name))) losses.push({ what: name === "context" ? "chats" : "tasks", name: null });
      if (losses.length > 0 && !isPartly) throw new StudioError("INTEGRITY_FAILED", { reason: "digestMismatch" }, { message: "A part of this backup is damaged. Nothing was restored." });
      // A file that is not whole was not kept, and on some disks another one answers to its name.
      for (const path of without) if (!bad.has(path) && placeOf(path)!.kind !== "database") await rm(join(folder, path), { force: true });

      // A database without the log of what was deleted would not open. What is deleted in it is gone from it already.
      for (const name of DATABASES) if (isWhole(name)) await asItWas(KEPT[name].beginLog(folder));
      for (const name of begun) await KEPT[name].change(folder, () => null);
      const knowsSince = await isSame(beside, head.studioId);
      goOn(signal);
      const untold = knowsSince ? await carryOver(await folderAt(beside!), folder, [...new Map(found.releases.filter(({ path }) => !without.has(path)).map(({ key }) => [key.resourceId, key])).values()]) : [];
      // Now both databases leave out what the logs say is gone.
      await asItWas(keptContext.read(folder, () => null));
      await asItWas(layToRest(folder));

      if (losses.length === 0) await noteBackup(folder, { folder: backupFolder, startedAt: head.startedAt, sizeBytes: end.sizeBytes });
      if (!content.file(STUDIO_FILE) || bad.has(STUDIO_FILE)) await createFile(folder, STUDIO_FILE, yamlOf("StudioManifest", { schemaVersion: 1, studioId: head.studioId, name: head.name }));
      else await rename(join(staging, STUDIO_FILE), join(folder, STUDIO_FILE));
      await rm(staging, { recursive: true });
      await syncFolder(folder);
      goOn(signal);
      await putInPlace(folder, target);
      return { studioRoot: target, studioId: head.studioId, studioName: head.name, startedAt: head.startedAt, losses, knowsSince, untold };
    } catch (error) {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  });
}

/** One database of a backup as a file of its own, with its manifest beside it, while `work` runs: for putting back only that one. */
export async function withDatabaseOf<T>({ backup, name, signal }: { backup: string; name: DatabaseName; signal?: AbortSignal }, work: (path: string) => Promise<T>): Promise<T> {
  const place = await mkdtemp(join(tmpdir(), "studio-database-")).catch((error: unknown) => { throw publicError(error); });
  try {
    const path = join(place, basename(databasePath(name)));
    await opened(backup, signal, async ({ content }) => {
      for (const [from, to] of [[databasePath(name), path], [manifestPath(databasePath(name)), manifestPath(path)]]) {
        const file = content.file(from);
        if (!file) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "missingContent" }, { message: "This backup does not hold these records: there were none then, or they were damaged already." });
        await writeVerified(to, file, content.readFile(from), 0o600, { isFlushed: false });
      }
    });
    return await work(path);
  } finally {
    await rm(place, { recursive: true, force: true }).catch(() => {});
  }
}

export interface ContentRestoring {
  isWritten: boolean;
  /** Objects that are missing here, or are not what they should be, and that the backup has. */
  found: number;
  /** Those that the backup has not either, because it is damaged itself. */
  lost: number;
}
/**
 * Puts back what the store of a Studio has lost since the backup, and nothing
 * else. Each object is what its digest says, here as there, so there is nothing
 * to decide. Nothing is ever deleted from a store, so whatever is missing was lost.
 */
export async function restoreContent({ backup, studioRoot, apply = false, signal, onProgress = () => {} }: { backup: string; studioRoot: string; apply?: boolean; signal?: AbortSignal; onProgress?: Progress }): Promise<ContentRestoring> {
  return opened(backup, signal, async ({ list: { head, files }, content }) => {
    const root = await folderAt(studioRoot);
    if ((await readStudio(root)).studioId !== head.studioId) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This is the backup of another Studio." });
    const store = openDiskStore(root);
    const objects = files.flatMap(({ path, sizeBytes }) => { const ref = objectRef(path, sizeBytes); return ref ? [{ path, ref }] : []; });
    const total = objects.reduce((sum, { ref }) => sum + ref.sizeBytes, 0);
    let [found, lost, done] = [0, 0, 0];
    for (const { path, ref } of objects) {
      goOn(signal);
      if (!await isStored(store, ref)) {
        // Read before anything is written: what the backup itself has lost brings nothing back.
        if (!await content.isSound(path)) lost += 1;
        else {
          found += 1;
          if (apply) await store.put(ref, content.readFile(path));
        }
      }
      onProgress(done += ref.sizeBytes, total);
    }
    return { isWritten: apply && found > 0, found, lost };
  });
}
async function isStored(store: ContentStore, ref: ContentRef): Promise<boolean> {
  try {
    for await (const chunk of store.read(ref)) void chunk;
    return true;
  } catch (error) {
    if (error instanceof StudioError && isContentLost(error)) return false;
    throw error;
  }
}

/** Gives the finished folder its name, in one step. One that is there and empty makes way. */
async function putInPlace(folder: string, target: string): Promise<void> {
  await rm(join(target, ".DS_Store"), { force: true }).catch(() => {});
  await rename(folder, target).catch((error: unknown) => {
    if (!["ENOTEMPTY", "EEXIST", "ENOTDIR"].includes(codeOf(error))) throw error;
    throw new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "file.exists" }] }, { message: "Something came into this folder meanwhile. Nothing was written there." });
  });
  // It is there. Should it be gone after a power failure, so is all of it, and the backup is not.
  await syncFolder(dirname(target)).catch(() => {});
}
