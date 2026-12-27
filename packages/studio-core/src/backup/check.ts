// What the files of a backup come to for a person: the releases with all that
// they consist of, and what is lost when some of the files are (M6-ADR-0077).

import { decodeJson } from "#protocol/decode.ts";
import { formatResourceKey, type ResourceKey, type StudioId } from "#protocol/ids.ts";
import type { ResourceManifest } from "#protocol/manifest.ts";
import type { TreeDigest } from "#protocol/schema/common.ts";
import type { ListedFile } from "#backup/list.ts";
import { type DatabaseName, databasePath, placeOf } from "#backup/inventory.ts";
import { type ReleaseEntry, releaseLog } from "#registry/catalog.ts";
import { type ContentReader, readTree } from "#registry/content-store.ts";
import { objectPath } from "#registry/disk-store.ts";
import { readManifest } from "#registry/snapshot.ts";

const MAX_ENTRY_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const inStore = (ref: Parameters<typeof objectPath>[0]) => `.studio/store/${objectPath(ref)}`;

export interface KeptRelease {
  /** Of its record. */
  path: string;
  key: ResourceKey;
  releaseId: StudioId<"release">;
  /** By the name and version that a person knows. */
  name: string;
  /** Paths of the objects that it needs and that are not there as they should be. */
  lacks: string[];
}

export interface FoundReleases {
  releases: KeptRelease[];
  /** Records that nobody can read, though they are as they were written. */
  unreadable: string[];
  /** What a resource is called, by its ID. */
  names: Map<string, string>;
}

/** Where the files are: a backup's content, or a Studio as it stands. */
export interface ReleaseSource extends ContentReader {
  file(path: string): ListedFile | null;
  bytes(path: string, maxBytes: number): Promise<Uint8Array>;
}

/** Every release in there. `isBad` says of which files something is wrong already. */
export async function releasesIn(content: ReleaseSource, paths: readonly string[], isBad: (path: string) => boolean, signal?: AbortSignal): Promise<FoundReleases> {
  const [releases, unreadable, names]: [KeptRelease[], string[], Map<string, string>] = [[], [], new Map()];
  const isThere = (path: string, digest: string, sizeBytes?: number) => {
    const file = content.file(path);
    return file !== null && !isBad(path) && file.digest === digest && (sizeBytes === undefined || file.sizeBytes === sizeBytes);
  };
  const trees = new Map<string, string[]>();
  const lacksOfTree = async (digest: TreeDigest): Promise<string[]> => {
    const path = inStore({ kind: "tree", digest });
    if (!isThere(path, digest)) return [path];
    const tree = await readTree(content, digest).catch(() => null);
    if (!tree) return [path];
    return [...new Set(tree.entries.flatMap((entry) => {
      if (entry.type !== "file") return [];
      const blob = inStore({ kind: "blob", digest: entry.blobDigest });
      return isThere(blob, entry.blobDigest, entry.sizeBytes) ? [] : [blob];
    }))];
  };
  let isNameless = false;
  for (const path of paths) {
    signal?.throwIfAborted();
    const place = placeOf(path);
    if (place?.kind !== "catalog" || !place.isRelease) continue;
    if (isBad(path)) {
      isNameless ||= !names.has(place.key.resourceId);
      continue;
    }
    let entry: ReleaseEntry;
    try {
      entry = releaseLog.parse(await content.bytes(path, MAX_ENTRY_BYTES));
    } catch {
      unreadable.push(path);
      continue;
    }
    names.set(place.key.resourceId, entry.slug);
    const manifestPath = inStore({ kind: "manifest", digest: entry.record.revisionDigest });
    const manifest = isThere(manifestPath, entry.record.revisionDigest) ? await readManifest(content, entry).catch(() => null) : null;
    if (manifest && !trees.has(manifest.treeDigest)) trees.set(manifest.treeDigest, await lacksOfTree(manifest.treeDigest));
    releases.push({ path, key: place.key, releaseId: entry.record.releaseId, name: `${entry.slug} ${entry.record.version}`, lacks: manifest ? trees.get(manifest.treeDigest)! : [manifestPath] });
  }
  // Without its record a resource still says in its manifest what it is called.
  if (isNameless) for (const path of paths) {
    signal?.throwIfAborted();
    if (!path.startsWith(".studio/store/manifests/") || isBad(path)) continue;
    const { identity } = await content.bytes(path, MAX_MANIFEST_BYTES).then((bytes) => decodeJson(bytes) as unknown as Partial<ResourceManifest>, () => ({ identity: undefined }));
    if (typeof identity?.resourceId === "string" && typeof identity.slug === "string" && !names.has(identity.resourceId)) names.set(identity.resourceId, identity.slug.slice(0, 128));
  }
  return { releases, unreadable, names };
}

/** Something that a damaged backup cannot give back. */
export interface Loss {
  /**
   * - `release`: its record comes back, its content does not. Publishing the same again repairs it.
   * - `resource`: nothing of it comes back. With a part of its records a revoked release could look like a good one.
   * - `sources`, `projects`, `grants`: every approval to publish, every registration, every grant: likewise all or nothing.
   * - `deletions`: the list of what was deleted. It begins anew.
   */
  what: "file" | "release" | "resource" | "chats" | "tasks" | "sources" | "projects" | "grants" | "deletions";
  /** Of a file its path, of a release and a resource its name; else null. */
  name: string | null;
}

const DATABASE_LOSS: Record<DatabaseName, Loss["what"]> = { context: "chats", execution: "tasks" };
const LOG_LOSS: Record<string, Loss["what"]> = { sessions: "deletions", tasks: "deletions", sources: "sources", projects: "projects", grants: "grants" };

/** What is lost with these files, and every file that has to stay out with them. */
export function lossesOf(paths: readonly string[], bad: ReadonlySet<string>, { releases, names }: FoundReleases): { losses: Loss[]; without: Set<string> } {
  const losses = new Map<string, Loss>();
  const lose = (what: Loss["what"], name: string | null = null) => losses.set(`${what} ${name}`, { what, name });
  const without = new Set(bad);
  const resources = new Set<string>();
  const logs = new Set<string>();
  for (const path of bad) {
    const place = placeOf(path);
    if (place?.kind === "own") lose("file", path);
    if (place?.kind === "database") {
      lose(DATABASE_LOSS[place.name]);
      for (const file of [databasePath(place.name), `${databasePath(place.name)}.manifest.json`]) without.add(file);
    }
    if (place?.kind === "catalog") resources.add(formatResourceKey(place.key));
    if (place?.kind === "log") logs.add(place.name);
  }
  // A grant names projects by what only their registration says.
  if (logs.has("projects")) logs.add("grants");
  for (const name of logs) lose(LOG_LOSS[name]);
  for (const key of resources) lose("resource", names.get(key.split("/")[1]) ?? key.split("/")[1]);
  for (const path of paths) {
    const place = placeOf(path);
    if ((place?.kind === "log" && logs.has(place.name)) || (place?.kind === "catalog" && resources.has(formatResourceKey(place.key)))) without.add(path);
  }
  for (const { key, name, lacks } of releases) if (!resources.has(formatResourceKey(key)) && lacks.some((path) => bad.has(path))) lose("release", name);
  return { losses: [...losses.values()], without };
}
