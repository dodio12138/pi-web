// What a Studio had when it was backed up and has no more (M6-ADR-0080). Its
// records only grow and its store loses nothing, so whatever the backup lists
// and is not there was lost, and can be put back just as it was.

import { link, readFile, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { decodeJson } from "#protocol/decode.ts";
import { StudioError } from "#protocol/errors.ts";
import { blobDigest } from "#protocol/digest.ts";
import type { Progress } from "#backup/backup.ts";
import type { BackupContent } from "#backup/content.ts";
import { objectRef, placeOf } from "#backup/inventory.ts";
import type { BackupList } from "#backup/list.ts";
import { folderAt, goOn } from "#backup/places.ts";
import { trustIn } from "#backup/record.ts";
import { opened } from "#backup/restore.ts";
import { REVOKED_NAME } from "#registry/catalog.ts";
import type { ContentRef, ContentStore } from "#registry/content-store.ts";
import { openDiskStore } from "#registry/disk-store.ts";
import { entryName, isSealedEntry } from "#registry/numbered-log.ts";
import { isContentLost } from "#registry/snapshot.ts";
import { readStudio } from "#registry/studio.ts";
import { codeOf, disk, ensureDirectory, fileError, publishFile, replaceFile, temporaryPath, writeVerified } from "#storage/files.ts";

/** One numbered log of a backup, beside the same one in the Studio. */
export interface ComparedLog {
  /** Its folder in the Studio. */
  area: string;
  /** Entries of the backup that are not there, and those that nobody can read. */
  missing: string[];
  damaged: string[];
  /** Another entry stands under a number of the backup: something else was written after a loss, or the log was begun anew. Then nothing can be put in between. */
  isOther: boolean;
  /** Nor can everything be put right with this backup: an entry that came after it is missing or damaged, too. */
  isBroken: boolean;
}
const readOrNull = (path: string) => readFile(path).catch((error: unknown) => { if (["ENOENT", "ENOTDIR"].includes(codeOf(error))) return null; throw fileError(error); });
const sequenceOf = (path: string) => Number(/^(\d{8})\.json$/.exec(basename(path))?.[1] ?? 0);
const isMark = (path: string) => REVOKED_NAME.test(basename(path));

export async function compareLogs(root: string, { files }: Pick<BackupList, "files">, signal?: AbortSignal): Promise<ComparedLog[]> {
  const logs = new Map<string, ComparedLog & { last: number }>();
  for (const { path, digest } of files) {
    const kind = placeOf(path)?.kind;
    if (kind !== "log" && kind !== "catalog") continue;
    goOn(signal);
    const area = dirname(path);
    const log = logs.get(area) ?? { area, missing: [], damaged: [], isOther: false, isBroken: false, last: 0 };
    logs.set(area, log);
    const bytes = await readOrNull(join(root, path));
    if (isMark(path)) {
      // It is written once and never another one. One that is only gone is told by itself, and is written again.
      if (bytes !== null && blobDigest(bytes) !== digest) log.damaged.push(path);
      continue;
    }
    log.last = Math.max(log.last, sequenceOf(path));
    if (bytes === null) log.missing.push(path);
    else if (blobDigest(bytes) !== digest) {
      if (isSealedEntry(bytes, sequenceOf(path))) log.isOther = true;
      else log.damaged.push(path);
    }
  }
  for (const log of logs.values()) {
    if (log.missing.length + log.damaged.length === 0) continue;
    const names = await readdir(join(root, log.area)).catch((error: unknown) => { if (["ENOENT", "ENOTDIR"].includes(codeOf(error))) return []; throw fileError(error); });
    for (let sequence = Math.max(0, ...names.map(sequenceOf)); sequence > log.last; sequence -= 1) {
      const bytes = await readOrNull(join(root, log.area, entryName(sequence)));
      if (!bytes || !isSealedEntry(bytes, sequence)) log.isBroken = true;
    }
  }
  return [...logs.values()];
}

export interface LostRestoring {
  isWritten: boolean;
  /** Objects of releases that are missing here, or are not what they should be, and that the backup has. */
  files: number;
  /** Records that are missing here or damaged, and that the backup has. */
  records: number;
  /** Those of both that the backup has not either, because it is damaged itself. */
  lost: number;
  /** Folders of records in which something else was written since, so that nothing can be put back there. */
  others: string[];
  /** Whether it is the last backup of this Studio, just as it was made. Any other one is applied only by a person who has seen `adds`, and says so with `seal`. */
  isKnown: boolean;
  seal: string;
  /** What it would add to what counts here, by name, unless it `isKnown`. */
  adds: AddedByBackup[];
}
/** One record. `name`: the release, the folder of the project, or nothing. `ids`: whom it is about. */
export interface AddedByBackup { what: "project" | "source" | "sourceWithdrawn" | "grant" | "grantWithdrawn" | "release" | "lifecycle" | "deleted"; name: string; ids: string[] }
interface Entry { registration?: { projectId: string; root: string }; change?: { action: string; sourceId?: string; libraryId?: string; projectId?: string; allow?: string[]; grantId?: string; grant?: { subjectId: string; scopeId: string } }; slug?: string; record?: { libraryId: string; resourceId: string; version: string; releaseId: string }; event?: { state?: string; releaseId?: string } }
function addedBy(path: string, bytes: Uint8Array, projectOf: ReadonlyMap<string, string>): AddedByBackup {
  const { registration, change, slug, record } = decodeJson(bytes) as unknown as Entry;
  if (registration) return { what: "project", name: registration.root, ids: [registration.projectId] };
  if (record && slug) return { what: "release", name: `${slug} ${record.version}`, ids: [`${record.libraryId}/${record.resourceId}`] };
  if (path.startsWith(".studio/catalog/")) return { what: "lifecycle", name: "", ids: [dirname(path).split("/").slice(-2).join("/")] };
  if (change?.grant) return { what: "grant", name: "", ids: [change.grant.subjectId, change.grant.scopeId].map((id) => projectOf.get(id) ?? id) };
  if (change?.grantId) return { what: "grantWithdrawn", name: "", ids: [change.grantId] };
  if (change?.sourceId) return change.libraryId ? { what: "source", name: (change.allow ?? []).join(", "), ids: [change.sourceId, change.libraryId, ...(change.projectId ? [change.projectId] : [])] } : { what: "sourceWithdrawn", name: "", ids: [change.sourceId] };
  return { what: "deleted", name: "", ids: [path] };
}
/** The projects of a backup, by the IDs under which grants know them. */
async function projectsIn({ files }: BackupList, content: BackupContent): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const { path } of files) {
    if (!path.startsWith(".studio/local/projects/") || !await content.isSound(path)) continue;
    const { registration } = decodeJson(await content.bytes(path, 64 * 1024)) as unknown as { registration?: { projectId: string; scopeId: string; actorId: string } };
    if (registration) for (const id of [registration.scopeId, registration.actorId]) found.set(id, registration.projectId);
  }
  return found;
}
const notSeen = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "/digest", rule: "backup.notKnown" }] }, { message: "This is not the last backup of this Studio as it was made, so somebody may have put something into it. Look at what it would add, and name its digest." });
/** Whoever is named comes before whoever names it, as when they were written. */
const ORDER = ["/projects", "/sources", "/catalog/releases/", "/catalog/events/", "/grants", "/sessions", "/tasks"];
const rankOf = (area: string) => ORDER.findIndex((part) => area.includes(part));

/**
 * Puts back what a Studio has lost since the backup, and nothing else: what was
 * written since stays. An object is what its digest says, and an entry of a log
 * is never another one, so there is nothing to decide. That holds for the last
 * backup as it was made. Any other may say what was never here, such as a grant.
 */
export async function restoreLost({ backup, studioRoot, digest, apply = false, signal, onProgress = () => {} }: { backup: string; studioRoot: string; /** The seal that a preview gave. */ digest?: string; apply?: boolean; signal?: AbortSignal; onProgress?: Progress }): Promise<LostRestoring> {
  return opened(backup, signal, async ({ folder, list, content }) => {
    const { head, files } = list;
    const root = await folderAt(studioRoot);
    if ((await readStudio(root)).studioId !== head.studioId) throw new StudioError("PERMISSION_DENIED", { reason: "policy" }, { message: "This is the backup of another Studio." });
    const isKnown = await trustIn(root, folder, list.seal) === "same";
    if ((apply || digest !== undefined) && !isKnown && digest !== list.seal) throw notSeen();
    const projectOf = isKnown ? new Map<string, string>() : await projectsIn(list, content);
    const store = openDiskStore(root);
    const objects = files.flatMap(({ path, sizeBytes }) => { const ref = objectRef(path, sizeBytes); return ref ? [{ path, ref }] : []; });
    const total = objects.reduce((sum, { ref }) => sum + ref.sizeBytes, 0);
    const result: LostRestoring = { isWritten: false, files: 0, records: 0, lost: 0, others: [], isKnown, seal: list.seal!, adds: [] };
    let done = 0;
    for (const { path, ref } of objects) {
      goOn(signal);
      if (!await isStored(store, ref)) {
        // Read before anything is written: what the backup itself has lost brings nothing back.
        if (!await content.isSound(path)) result.lost += 1;
        else {
          result.files += 1;
          if (apply) await store.put(ref, content.readFile(path));
        }
      }
      onProgress(done += ref.sizeBytes, total);
    }
    const logs = (await compareLogs(root, list, signal)).filter(({ missing, damaged, isOther }) => isOther || missing.length + damaged.length > 0).sort((a, b) => rankOf(a.area) - rankOf(b.area));
    for (const { area, missing, damaged, isOther } of logs) {
      if (isOther) {
        // A list of what was deleted may have been begun anew by the person.
        if (!/\/(sessions|tasks)$/.test(area)) result.others.push(area);
        continue;
      }
      for (const path of [...missing, ...damaged].sort()) {
        goOn(signal);
        const bytes = await content.isSound(path) ? await content.bytes(path, 64 * 1024) : null;
        if (!bytes || (!isMark(path) && !isSealedEntry(bytes, sequenceOf(path)))) { result.lost += 1; continue; }
        result.records += 1;
        if (!isKnown && !isMark(path)) result.adds.push(addedBy(path, bytes, projectOf));
        if (apply) await putEntry(root, path, bytes, damaged.includes(path));
      }
    }
    // The second name of an event that revoked a release, once both are there.
    if (apply) for (const { path, digest, sizeBytes } of files) {
      if (!isMark(path) || await readOrNull(join(root, path)) || !await content.isSound(path)) continue;
      const events = dirname(path).replace("/releases/", "/events/");
      const names = await readdir(join(root, events)).catch(() => []);
      if (!(await Promise.all(names.map((name) => readOrNull(join(root, events, name))))).some((bytes) => bytes && blobDigest(bytes) === digest)) continue;
      await putNew(root, path, { digest, sizeBytes }, content);
    }
    return { ...result, isWritten: apply && result.files + result.records > 0 };
  });
}

async function putNew(root: string, path: string, file: { digest: string; sizeBytes: number }, content: BackupContent): Promise<void> {
  const target = join(await ensureDirectory(root, dirname(path)), basename(path));
  const temporary = temporaryPath(target);
  await writeVerified(temporary, file, content.readFile(path), 0o644);
  await publishFile(temporary, target);
}
async function putEntry(root: string, path: string, bytes: Uint8Array, isDamaged: boolean): Promise<void> {
  const target = join(await ensureDirectory(root, dirname(path)), basename(path));
  if (isDamaged) {
    // What stood there is kept where damaged objects are.
    const aside = await ensureDirectory(root, ".studio/store/quarantine");
    await disk(link(target, join(aside, `record-${randomUUID()}`)));
    return replaceFile(target, bytes, 0o644, async () => {});
  }
  const temporary = temporaryPath(target);
  await writeVerified(temporary, { digest: blobDigest(bytes), sizeBytes: bytes.length }, (async function* () { yield bytes; })(), 0o644);
  // A link never replaces a file: somebody else may just have written here.
  await publishFile(temporary, target);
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
