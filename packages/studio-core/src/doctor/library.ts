// The files of a Studio, its records and every release (M6-ADR-0080). What
// belongs in there is known by backup/inventory.ts, what a release consists of by
// backup/check.ts, and whether records hold together by those who read them.

import { readdir, lstat } from "node:fs/promises";
import { join } from "node:path";
import { readFileInsideRoot } from "#protocol/fs-path.ts";
import { type ResourceKey, formatResourceKey } from "#protocol/ids.ts";
import type { BlobDigest } from "#protocol/schema/common.ts";
import { decodeJson } from "#protocol/decode.ts";
import type { ResourceManifest } from "#protocol/manifest.ts";
import { readLockFile } from "#project/files.ts";
import { type ReleaseSource, releasesIn } from "#backup/check.ts";
import type { ListedFile } from "#backup/list.ts";
import { type Found, type Notes, afterDatabases, beforeDatabases, objectRef, placeOf } from "#backup/inventory.ts";
import { type BackupRecord, lastBackup } from "#backup/record.ts";
import { hasClosings } from "#context/closings.ts";
import { hasDeletions } from "#execution/deletions.ts";
import type { ContentStore } from "#registry/content-store.ts";
import { readGrants } from "#registry/grants.ts";
import { type ReleaseState, type ResourceHistory, readResource } from "#registry/lifecycle.ts";
import { type Project, readProjects } from "#registry/projects.ts";
import { readManifest, strangerOf } from "#registry/snapshot.ts";
import { type Source, readSources } from "#registry/sources.ts";
import { codeOf } from "#storage/files.ts";
import { type Finding, assertRefused, finding, isDamage, isNewer, several } from "#doctor/findings.ts";
import type { Remedies } from "#doctor/remedies.ts";

/** Nobody is stopped this often while publishing. */
const MANY = 3;
/** What stops something for a moment is not left behind. */
const LEFT_AFTER_MS = 3_600_000;

export interface Records {
  findings: Finding[];
  /** Null when they cannot be read. */
  projects: Project[] | null;
  sources: Source[] | null;
  backup: BackupRecord | null;
  /** Whether there is a list of what was deleted; null when it cannot be read. */
  hasLog: { context: boolean | null; execution: boolean | null };
}

const LOGS = { projects: "projects", sources: "sources", grants: "grants", sessions: "chats", tasks: "tasks" } as const;
/** `key`: of a release its resource and version. */
export interface LostRelease { key: string; name: string }

/** The logs that stand alone. */
export async function lookAtRecords(ways: Remedies): Promise<Records> {
  const { root, backup: kept } = ways;
  const findings: Finding[] = [];
  const read = async <T>(work: () => Promise<T>, path: string, damaged: () => Finding): Promise<T | null> => {
    try {
      return await work();
    } catch (error) {
      if (isDamage(error)) findings.push(damaged());
      else if (isNewer(error)) findings.push(finding("studio.newer"));
      else {
        assertRefused(error);
        findings.push(finding("path.unreadable", { name: path }));
      }
      return null;
    }
  };
  const records = <T>(what: "projects" | "sources" | "grants", work: () => Promise<T>) => read(work, `.studio/local/${what}`, () => finding("records.damaged", { what, commands: kept?.mends(`.studio/local/${what}`) ? ways.putBackLost() : ways.saveTheRest() }));
  const deletions = (what: "chats" | "tasks", path: string, area: "session" | "task", work: () => Promise<boolean>) =>
    read(work, path, () => finding("deletions.damaged", { what, commands: kept?.mends(path) ? ways.putBackLost() : [ways.moveOut(path), ["studio", area, "new-log", "--studio", root, "--apply"]] }));
  const projects = await records("projects", () => readProjects(root));
  const sources = await records("sources", () => readSources(root));
  // They name projects by what only the projects' records say.
  if (projects) await records("grants", () => readGrants(root));
  const hasLog = { context: await deletions("chats", ".studio/local/sessions", "session", () => hasClosings(root)), execution: await deletions("tasks", ".studio/local/tasks", "task", () => hasDeletions(root)) };
  const backup = await read(() => lastBackup(root), ".studio/local/backups", () => finding("backups.damaged", { commands: [ways.moveOut(".studio/local/backups")] }));
  for (const [name, what] of Object.entries(LOGS)) {
    const area = `.studio/local/${name}`;
    // One that is damaged as well says so itself.
    if (kept?.lost(false).some((log) => log.area === area && log.damaged.length === 0) && !findings.some((one) => one.what === what)) {
      findings.push(finding("records.lost", { what, commands: kept.mends(area) ? ways.putBackLost() : ways.saveTheRest() }));
    }
    // A list of what was deleted may have been begun anew by the person.
    if (["projects", "sources", "grants"].includes(name) && kept?.lost(true).some((log) => log.area === area)) findings.push(finding("records.other", { what, commands: ways.asBackedUp() }));
  }
  return { findings, projects, sources, backup, hasLog };
}

export interface LibraryOptions {
  ways: Remedies;
  store: ContentStore;
  sources: Source[] | null;
  projects: readonly Project[] | null;
  /** What the index holds, which was made of the records at some time. */
  indexed: readonly LostRelease[];
  /** Every byte, and not only whether all is there and as long as it should be. */
  verify: boolean;
  /** What was read before and is as it should be. It is not read again, and more is added to it. */
  sound: Set<string>;
  /** Manifests that no record named when this was looked at before; null the first time. */
  nameless: { found: Set<string> | null };
  signal?: AbortSignal;
  onBytes?: (done: number, total: number) => void;
}

const nameOf = ({ libraryId, resourceId }: ResourceKey, names: ReadonlyMap<string, string>) => names.get(resourceId) ?? formatResourceKey({ libraryId, resourceId });

export async function lookAtLibrary({ ways, store, sources, projects, indexed, verify, sound, nameless, signal, onBytes = () => {} }: LibraryOptions): Promise<{ findings: Finding[]; releases: number }> {
  const { root, backup: kept } = ways;
  const findings: Finding[] = [];
  const notes: Notes = { problems: [], leftOut: [] };
  const files = new Map<string, ListedFile>();
  const bad = new Set<string>();
  const resources = new Map<string, ResourceKey>();
  // In the order of a backup: what names something is listed before that is.
  for (const list of [beforeDatabases, afterDatabases]) for await (const { path, isFolder } of list(root, notes) as AsyncGenerator<Found>) {
    signal?.throwIfAborted();
    const place = isFolder ? null : placeOf(path);
    if (place?.kind === "catalog") resources.set(formatResourceKey(place.key), place.key);
    if (place?.kind !== "catalog" && place?.kind !== "object") continue;
    const stat = await lstat(join(root, path)).catch((error: unknown) => { assertRefused(error); return null; });
    if (stat?.isFile()) files.set(path, { path, sizeBytes: stat.size, digest: (place.kind === "object" ? place.digest : "") as BlobDigest });
    else bad.add(path);
  }

  const histories: ResourceHistory[] = [];
  const closed = new Set<string>();
  let isNewerThanThis = false;
  for (const [name, key] of resources) {
    signal?.throwIfAborted();
    try {
      histories.push(await readResource(root, key));
    } catch (error) {
      closed.add(name);
      if (isNewer(error)) isNewerThanThis = true;
      else if (!isDamage(error)) {
        assertRefused(error);
        findings.push(finding("path.unreadable", { name: `.studio/catalog/releases/${name}` }));
        resources.delete(name);
      }
    }
  }
  if (isNewerThanThis) findings.push(finding("studio.newer"));

  if (verify) {
    const objects = [...files.values()].filter(({ digest }) => digest !== "");
    const total = objects.reduce((sum, { sizeBytes }) => sum + sizeBytes, 0);
    let done = 0;
    for (const { path, sizeBytes } of objects) {
      if (sound.has(path)) continue;
      try {
        for await (const chunk of store.read(objectRef(path, sizeBytes)!)) {
          signal?.throwIfAborted();
          onBytes(done += chunk.length, total);
        }
        sound.add(path);
      } catch (error) {
        signal?.throwIfAborted();
        assertRefused(error);
        bad.add(path);
      }
    }
  }
  const source: ReleaseSource = { file: (path) => files.get(path) ?? null, bytes: (path, maxBytes) => readFileInsideRoot(root, path, maxBytes), read: (ref) => store.read(ref) };
  const isClosed = (path: string) => { const place = placeOf(path); return place?.kind === "catalog" && closed.has(formatResourceKey(place.key)); };
  const { releases, names } = await releasesIn(source, [...files.keys(), ...bad], (path) => bad.has(path) || isClosed(path), signal);

  if (!isNewerThanThis) for (const name of closed) if (resources.has(name)) {
    const commands = kept?.mends(`.studio/catalog/releases/${name}`, `.studio/catalog/events/${name}`) ? ways.putBackLost() : ways.saveTheRest();
    findings.push(finding("resource.damaged", { name: nameOf(resources.get(name)!, names), commands }));
  }
  const lost = await lostReleases();
  if (lost.length > 0) {
    const commands = kept && kept.lost(false).some(({ area }) => area.startsWith(".studio/catalog/")) ? ways.putBackLost() : [["studio", "resource", "publish", "<the folder that it was published from>", "--studio", root, "--source", sources?.find(({ libraryId }) => lost[0].key.startsWith(`${libraryId}/`))?.sourceId ?? "<source>"]];
    findings.push(finding("release.lost", { ...several(lost.map((one) => one.name)), commands }));
  }
  if (kept) for (const { area } of kept.lost(true)) {
    const place = placeOf(`${area}/00000001.json`);
    if (place?.kind === "catalog") findings.push(finding("records.other", { what: "resource", name: nameOf(place.key, names), commands: ways.asBackedUp() }));
  }

  const states = new Map(histories.flatMap(({ releases: all }) => all.map((state) => [state.entry.record.releaseId, state])));
  for (const { key, name, lacks, releaseId } of releases) {
    const state = states.get(releaseId);
    // Nobody may use it any more, so it lacks nothing.
    if (lacks.length === 0 || !state || state.lifecycle === "revoked") continue;
    findings.push(finding("release.content", { name, commands: kept && lacks.every((path) => kept.has(path)) ? ways.putBackLost() : [await sameAgain(root, store, state, key, sources)] }));
  }
  for (const { releases: all, heads } of histories) for (const [index, state] of all.entries()) {
    const { entry: { record: { libraryId, resourceId, version }, slug }, lifecycle, events } = state;
    const name = `${slug} ${version}`;
    // Sources that the backup brings back need no other approval.
    const stranger = sources && !kept?.mends(".studio/local/sources") && strangerOf(sources, state);
    if (stranger) findings.push(finding("release.stranger", { name, commands: [["studio", "source", "approve", libraryId, "--source", stranger, "--allow", "publish,lifecycle", ...await whose(libraryId), "--studio", root]] }));
    const last = events.at(-1);
    if (lifecycle === "revoked" && last && !heads.revoked.includes(index + 1)) {
      findings.push(finding("release.unmarked", { name, commands: [["studio", "resource", "lifecycle", `${libraryId}/${resourceId}@${version}`, "revoked", "--irreversible", "--studio", root, "--source", last.event.sourceId]] }));
    }
  }

  for (const { path, why } of notes.problems) if (["unreadable", "damaged"].includes(why)) findings.push(finding("path.unreadable", { name: path }));
  const unknown = notes.leftOut.filter(({ why }) => why !== "oldCopies");
  if (unknown.length > 0) findings.push(finding("files.unknown", { name: unknown.slice(0, 3).map(({ path }) => path).join(", "), count: unknown.length }));
  const left = await leftBehind(root);
  if (left.count > 0) findings.push(finding("files.left", left));
  return { findings, releases: releases.length };

  /**
   * Who may read a library whose sources are lost. Its first approval settles
   * that for good, so only what everything agrees on is filled in: each release
   * says that it comes from the same project, and no other one uses it.
   */
  async function whose(libraryId: string): Promise<string[]> {
    const named = new Set<string | undefined>();
    for (const { releases: all } of histories) for (const { entry } of all) {
      if (entry.record.libraryId === libraryId) named.add(await readManifest(store, entry).then(({ provenance }) => provenance?.sourceProjectId, () => undefined));
    }
    for (const project of projects ?? []) {
      const lock = await readLockFile(project).then((file) => file?.lock, () => null);
      if (lock?.instances.some((instance) => instance.libraryId === libraryId)) named.add(project.projectId);
    }
    const [owner, ...others] = named;
    return owner && others.length === 0 && projects?.some(({ projectId }) => projectId === owner) ? ["--project", owner] : ["<--project and its ID, or --shared>"];
  }
  /**
   * Releases of which something speaks and no record: the last backup, the
   * index, the lock of a project, and the store itself. Whoever is stopped while
   * publishing leaves a manifest without a record, too, so those alone only say
   * something when most of them have none.
   */
  async function lostReleases(): Promise<LostRelease[]> {
    const there = new Set(histories.flatMap(({ releases: all }) => all.map(({ entry: { record } }) => `${record.libraryId}/${record.resourceId}@${record.version}`)));
    const isLost = ({ key }: LostRelease) => !there.has(key) && !closed.has(key.split("@")[0]);
    const found = new Map<string, string>();
    for (const one of [...await kept?.lostReleases() ?? [], ...indexed]) if (isLost(one)) found.set(one.key, one.name);

    const named = new Set(histories.flatMap(({ releases: all }) => all.map(({ entry }) => entry.record.revisionDigest as string)));
    const without = new Map<string, LostRelease>();
    for (const { path, digest } of files.values()) {
      if (!path.startsWith(".studio/store/manifests/") || named.has(digest) || bad.has(path) || (nameless.found && !nameless.found.has(digest))) continue;
      const { identity, version } = await source.bytes(path, 16 * 1024 * 1024).then((bytes) => decodeJson(bytes) as unknown as Partial<ResourceManifest>, () => ({} as Partial<ResourceManifest>));
      if (!identity) continue;
      const one = { key: `${formatResourceKey(identity)}@${version}`, name: `${identity.slug} ${version}` };
      if (isLost(one) || there.has(one.key)) without.set(digest, one);
    }
    nameless.found = new Set(without.keys());
    for (const project of projects ?? []) {
      const lock = await readLockFile(project).then((file) => file?.lock, () => null);
      for (const { libraryId, resourceId, version, revisionDigest } of lock?.instances ?? []) {
        const one = { key: `${libraryId}/${resourceId}@${version}`, name: "" };
        if (isLost(one)) found.set(one.key, found.get(one.key) ?? without.get(revisionDigest)?.name ?? (names.has(resourceId) ? `${names.get(resourceId)} ${version}` : one.key));
      }
    }
    const rest = [...without.values()].filter(({ key }) => !found.has(key));
    if (rest.length >= MANY && rest.length > there.size) for (const one of rest) found.set(one.key, one.name);
    else if (rest.length > 0) findings.push(finding("release.nameless", several(rest.map(({ name }) => name))));
    return [...found].map(([key, name]) => ({ key, name }));
  }
}

/** Publishing the same content once more puts back what was lost of it. */
async function sameAgain(root: string, store: ContentStore, { entry }: ReleaseState, key: ResourceKey, sources: Source[] | null): Promise<string[]> {
  const provenance = await readManifest(store, entry).then((manifest) => manifest.provenance, () => undefined);
  if (provenance?.sourceProjectId && provenance.sourceFiles?.length) {
    // Their names come from the project, and one may begin like an option.
    return ["studio", "resource", "keep", "--project", provenance.sourceProjectId, "--target", formatResourceKey(key), "--version", entry.record.version, "--studio", root, "--", ...provenance.sourceFiles];
  }
  return ["studio", "resource", "publish", "<the folder that it was published from>", "--studio", root, "--source", sources?.find(({ libraryId }) => libraryId === key.libraryId)?.sourceId ?? "<source>"];
}

/** Files that a stopped process was writing, and what stood in the place of an object and was not that. */
async function leftBehind(root: string): Promise<{ count: number; sizeBytes: number }> {
  let [count, sizeBytes] = [0, 0];
  const entries = await readdir(join(root, ".studio"), { recursive: true, withFileTypes: true }).catch((error: unknown) => { if (codeOf(error) === "ENOENT") return []; assertRefused(error); return []; });
  for (const entry of entries) {
    const isLeft = /\.tmp-[0-9a-f-]{36}|\.damaged-/.test(entry.name) || /[/\\]store[/\\](incoming|quarantine)$/.test(entry.parentPath);
    if (!isLeft || !entry.isFile()) continue;
    const stat = await lstat(join(entry.parentPath, entry.name)).catch(() => null);
    if (!stat || Date.now() - stat.mtimeMs < LEFT_AFTER_MS) continue;
    count += 1;
    sizeBytes += stat.size;
  }
  return { count, sizeBytes };
}
