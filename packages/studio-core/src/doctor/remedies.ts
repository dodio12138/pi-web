// What puts a Studio right, as far as it can be said once for all findings
// (M6-ADR-0080): names that are free now, what the last backup still has, and
// the ways that several findings share.

import { lstatSync } from "node:fs";
import { access } from "node:fs/promises";
import { basename, join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import { releaseLog } from "#registry/catalog.ts";
import { readStudio } from "#registry/studio.ts";
import { formatResourceKey } from "#protocol/ids.ts";
import { type LostRelease } from "#doctor/library.ts";
import { type ComparedLog, compareLogs } from "#backup/lost.ts";
import { BackupContent } from "#backup/content.ts";
import { placeOf } from "#backup/inventory.ts";
import { type BackupList, readBackupList } from "#backup/list.ts";
import { type BackupRecord, lastBackup } from "#backup/record.ts";
import { assertRefused } from "#doctor/findings.ts";

const SUFFIXES = ["", "-wal", "-shm", "-journal", ".manifest.json"];
const isTaken = (path: string) => SUFFIXES.some((suffix) => lstatSync(`${path}${suffix}`, { throwIfNoEntry: false }) !== undefined);

/** The last backup, as far as it can be read now, beside what the Studio has. */
export class KeptBackup {
  readonly folder: string;
  readonly #list: BackupList;
  readonly #paths: Set<string>;
  readonly #logs: Map<string, ComparedLog>;

  constructor(folder: string, list: BackupList, logs: readonly ComparedLog[]) {
    this.folder = folder;
    this.#list = list;
    this.#paths = new Set(list.files.map(({ path }) => path));
    this.#logs = new Map(logs.map((log) => [log.area, log]));
  }

  has(path: string): boolean {
    return this.#paths.has(path);
  }
  /** Whether these logs are whole again once what is lost of them has been put back. */
  mends(...areas: string[]): boolean {
    const logs = areas.flatMap((area) => this.#logs.get(area) ?? []);
    return logs.some(({ missing, damaged }) => missing.length + damaged.length > 0) && logs.every(({ isOther, isBroken }) => !isOther && !isBroken);
  }
  /** Logs of which something is gone; `isOther`: or that hold something else since. */
  lost(isOther: boolean): ComparedLog[] {
    return [...this.#logs.values()].filter((log) => log.isOther === isOther && (isOther || log.missing.length > 0));
  }
  /** What the lost records of the library are about. */
  async lostReleases(): Promise<LostRelease[]> {
    const paths = this.lost(false).flatMap(({ missing }) => missing.filter((path) => placeOf(path)?.kind === "catalog"));
    if (paths.length === 0) return [];
    const content = new BackupContent(this.folder, this.#list);
    const read = async (path: string) => { try { return releaseLog.parse(await content.bytes(path, 64 * 1024)); } catch { return null; } };
    const found: LostRelease[] = [];
    try {
      for (const path of paths) {
        const place = placeOf(path)!;
        if (place.kind !== "catalog") continue;
        const entry = await read(place.isRelease ? path : `.studio/catalog/releases/${formatResourceKey(place.key)}/00000001.json`);
        const name = entry?.slug ?? formatResourceKey(place.key);
        found.push(place.isRelease && entry ? { key: `${formatResourceKey(place.key)}@${entry.record.version}`, name: `${name} ${entry.record.version}` } : { key: `${formatResourceKey(place.key)}@${path}`, name });
      }
    } finally {
      await content.close();
    }
    return found;
  }
}

export class Remedies {
  readonly root: string;
  readonly last: BackupRecord | null;
  readonly isThere: boolean;
  /** Null also when it is not certain that nobody has changed it: then nothing is compared with it, and no command goes to it. */
  readonly backup: KeptBackup | null;
  /** `unknown`: this Studio did not write down what it was like. Null when there is nothing to say. */
  readonly distrust: "changed" | "unknown" | null;
  readonly #names = new Map<string, string>();

  constructor(root: string, last: BackupRecord | null, isThere: boolean, backup: KeptBackup | null, distrust: "changed" | "unknown" | null = null) {
    [this.root, this.last, this.isThere, this.backup, this.distrust] = [root, last, isThere, backup, distrust];
  }

  /** The same thing gets the same name each time, and one that nobody has: what an earlier repair has kept stays. */
  free(wanted: string): string {
    const known = this.#names.get(wanted);
    if (known) return known;
    let path = wanted;
    for (let count = 2; isTaken(path); count += 1) path = wanted.endsWith(".sqlite") ? `${wanted.slice(0, -".sqlite".length)}-${count}.sqlite` : `${wanted}-${count}`;
    this.#names.set(wanted, path);
    return path;
  }
  /** Out of the Studio, where nobody looks for it any more. */
  moveOut(path: string): string[] {
    return ["mv", join(this.root, path), this.free(`${this.root}-${basename(path)}.damaged`)];
  }
  /** Whatever of this Studio is whole, in a new one beside it. */
  saveTheRest(): string[][] {
    const saved = this.free(`${this.root}-saved`);
    return [["mkdir", saved], ["studio", "backup", "--to", saved, "--studio", this.root], ["studio", "restore", saved, "--studio", this.root, "--to", this.free(`${this.root}-new`), "--partly", "--apply"]];
  }
  putBackLost(): string[][] {
    return [["studio", "restore", this.backup!.folder, "--lost", "--studio", this.root, "--apply"]];
  }
  /** The Studio as it was backed up last, beside this one. */
  asBackedUp(): string[][] {
    return [["studio", "restore", this.backup!.folder, "--studio", this.root, "--to", this.free(`${this.root}-as-backed-up`), "--apply"]];
  }
}

export async function remediesFor(root: string, signal?: AbortSignal): Promise<Remedies> {
  const last = await lastBackup(root).catch(() => null);
  const isThere = last !== null && await access(last.folder).then(() => true, () => false);
  if (!isThere) return new Remedies(root, last, false, null);
  try {
    const list = await readBackupList(last.folder);
    if (last.seal !== list.seal) return new Remedies(root, last, true, null, last.seal ? "changed" : "unknown");
    // Without its own file nobody can say whether it is the same, and the record of the backup is its own.
    const own = await readStudio(root).then(({ studioId }) => studioId, () => null);
    if (own !== null && own !== list.head.studioId) return new Remedies(root, last, true, null);
    return new Remedies(root, last, true, new KeptBackup(last.folder, list, await compareLogs(root, list, signal)));
  } catch (error) {
    if (signal?.aborted) throw error;
    // A backup that cannot be read helps nobody.
    if (!(error instanceof StudioError)) assertRefused(error);
    return new Remedies(root, last, true, null);
  }
}
