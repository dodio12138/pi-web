// A backup that somebody else has made anew from a real one, whole in itself.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blobDigest } from "../../src/index.ts";
import { BackupContent } from "../../src/backup/content.ts";
import { databasePath } from "../../src/backup/inventory.ts";
import { LISTS, readBackupList, writeList } from "../../src/backup/list.ts";
import { manifestPath } from "../../src/storage/index.ts";

/** `change`: the bytes of a file, by its path, or the same ones. */
export async function remade(folder, to, change) {
  const list = await readBackupList(folder);
  const content = new BackupContent(folder, list);
  const parts = [];
  const files = [];
  for (const file of list.files) {
    const bytes = Buffer.from(change(file.path, Buffer.from(await content.bytes(file.path, 64 * 1024 * 1024))));
    parts.push(bytes);
    files.push({ ...file, sizeBytes: bytes.length, digest: blobDigest(bytes) });
  }
  await content.close();
  const all = Buffer.concat(parts);
  mkdirSync(to);
  writeFileSync(join(to, "content-0001.bin"), all);
  for (const name of LISTS) await writeList(to, name, { ...list, files, end: { ...list.end, sizeBytes: all.length } });
  return to;
}
/** The same with another database of the tasks, and a manifest that fits it. */
export function withTasks(folder, to, database) {
  const path = databasePath("execution");
  return remade(folder, to, (name, bytes) => name === path ? database : name === manifestPath(path) ? JSON.stringify({ ...JSON.parse(bytes), sizeBytes: database.length, digest: blobDigest(database) }) : bytes);
}
