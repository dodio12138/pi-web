// Making a result of what an attempt has left (M4-ADR-0059), and showing what it
// changes (M4-ADR-0061). Studio makes the commit itself; no hook, filter, key or
// setting of the repository has a part in it, and neither the person's branch,
// index and files nor those of the attempt change.
//
// The names and contents of files are the project's, so no error repeats them.

import { StudioError, invalid } from "#protocol/errors.ts";
import { canonicalBytes } from "#protocol/canonical.ts";
import { lockDigest } from "#protocol/digest.ts";
import { createId } from "#protocol/ids.ts";
import { digestOf } from "#protocol/sha256.ts";
import { readProjectFiles } from "#project/files.ts";
import { withStudioLock } from "#project/write-lock.ts";
import { assertReader, hidden } from "#registry/projects.ts";
import { join } from "node:path";
import { type AttemptRecord, attemptFor, now } from "#execution/attempt-records.ts";
import { type Attempt, type AttemptRequest, attemptOf, observe, writeOver } from "#execution/attempts.ts";
import type { Content } from "#execution/content.ts";
import { type MarkedChange, markedChanges } from "#execution/change-rules.ts";
import { keptExecution } from "#execution/database.ts";
import { commitTree, git, line, withSettings } from "#execution/git.ts";
import type { OwnPlace } from "#execution/own-place.ts";
import { type Change, RESULT_RULES, type RecordedResult, type Result, type Side, contentAt, keepCommit, ownCommitsIn, placeNow, repositoryWith, resultsOf, snapshotIn } from "#execution/result-records.ts";
import type { Snapshot } from "#execution/steps.ts";
import { assertPerson, taskFor } from "#execution/tasks.ts";
import { stateOfTree } from "#execution/work-tree.ts";

/** Nobody looks at more, and most of it would be what a tool has made. */
export const MAX_CHANGES = 20_000;

/**
 * - `notOver`: something may still write there, or a check is at work.  - `neverBegan`: nobody has worked there.
 * - `noTree`: its work tree is gone, or its repository does not know it.  - `noTask`: its task was deleted.
 * - `problems`: files that Git would have, but that cannot go into a result. Nothing is made without them.  - `tooMany`: more than MAX_CHANGES.
 */
export type NoResult = "notOver" | "neverBegan" | "noTree" | "noTask" | "problems" | "tooMany";
export interface Collecting {
  /** `unchanged`: the last result is what stands there now. */
  status: "changed" | "unchanged" | "refused";
  isWritten: boolean;
  why: NoResult | null;
  attempt: Attempt;
  /** Null when nothing was made. */
  result: RecordedResult | null;
  /** What was found. Null when nobody has looked. */
  content: Pick<Content, "problems" | "different" | Extract<keyof Content, keyof Result["leftOut"]>> | null;
}

type NotClosed = Exclude<NoResult, "problems" | "tooMany">;
type Closed = { record: AttemptRecord; attempt: Attempt } & ({ record: { place: OwnPlace }; snapshot: Snapshot; why: null } | { why: NotClosed });
/** An attempt whose work can be looked at: it is known that nothing of it writes any more. With `isWritten` that is written down, too. */
export async function closedAttempt(studioRoot: string, { attemptId, projectId }: Pick<AttemptRequest, "attemptId" | "projectId">, isWritten: boolean): Promise<Closed> {
  const read = async () => {
    const found = await keptExecution.read(studioRoot, (handle) => ({ record: attemptFor(handle, attemptId, projectId), snapshot: snapshotIn(handle, attemptId) }));
    if (!found) throw hidden();
    return found;
  };
  let { record, snapshot } = await read();
  let [seen] = await observe([record]);
  const no = (why: NotClosed): Closed => ({ record, attempt: attemptOf(seen), why });
  if (!record.attempt) return no("noTask");
  if (seen.standing !== "closed" && seen.standing !== "over") return no("notOver");
  if (!record.attempt.startedAt || !snapshot) return no("neverBegan");
  if (record.tree !== "ready" || !seen.tree.hasFolder) return no("noTree");
  if (seen.standing === "over" && isWritten) {
    await writeOver(studioRoot, seen);
    ({ record, snapshot } = await read());
    [seen] = await observe([record]);
    if (record.lease) return no("notOver");
  }
  const place = await placeNow(studioRoot, record.place);
  if (!(await stateOfTree(place)).isKnown) return no("noTree");
  return { record: { ...record, place }, attempt: attemptOf(seen), snapshot: snapshot!, why: null };
}

const KINDS: Record<string, Change["kind"]> = { A: "added", D: "deleted", M: "changed", T: "type" };
/** What is different between two trees. By Git's own machinery for scripts, which knows neither the person's taste nor any program. */
export async function changesBetween(directory: string, before: string, after: string, scripts: ReadonlySet<string>): Promise<Change[]> {
  const parts = (await git(directory, ["diff-tree", "-r", "-z", "--raw", "--numstat", "--no-renames", "--full-index", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", before, after])).split("\0");
  const changes = new Map<string, Change>();
  const side = (mode: string, id: string): Side | null => (/^0+$/.test(mode) ? null : { mode, id });
  let at = 0;
  for (; parts[at]?.startsWith(":"); at += 2) {
    const [oldMode, mode, oldId, id, kind] = parts[at].slice(1).split(" ");
    const path = parts[at + 1];
    changes.set(path, { path, kind: KINDS[kind[0]], before: side(oldMode, oldId), after: side(mode, id), added: null, removed: null, isScript: scripts.has(path) });
  }
  for (const entry of parts.slice(at).filter(Boolean)) {
    const [added, removed, ...path] = entry.split("\t");
    const change = changes.get(path.join("\t"));
    if (change && added !== "-") Object.assign(change, { added: Number(added), removed: Number(removed) });
  }
  return [...changes.values()];
}

/** Made by Studio, at the time at which the attempt began: so the same files give the same commit, however often it is made. */
async function commitFor(directory: string, { place: { attemptId }, attempt }: AttemptRecord, base: string, tree: string): Promise<string> {
  const date = attempt!.claimedAt;
  const who = { GIT_AUTHOR_NAME: "Studio", GIT_AUTHOR_EMAIL: "studio@localhost", GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: "Studio", GIT_COMMITTER_EMAIL: "studio@localhost", GIT_COMMITTER_DATE: date };
  return line(await git(directory, ["commit-tree", "--no-gpg-sign", "-p", base, tree], `Work of ${attemptId}\n\nMade by Studio from the work tree of this attempt at ${attempt!.taskId}.\n`, undefined, { ...who, ...withSettings([["i18n.commitEncoding", "UTF-8"]]) }));
}

/**
 * Makes a result of what stands in the work tree of an attempt that is over, or
 * says what would keep it from that. What Git ignores is not in it, and is
 * named. Commits that the agent made are kept, but the result does not have
 * them: they can hold what is in no file any more.
 */
export async function collectResult({ studioRoot, projectId, attemptId, by, apply = false }: AttemptRequest & { by: "human"; apply?: boolean }): Promise<Collecting> {
  assertPerson(by);
  await assertReader(studioRoot, projectId);
  const work = async (): Promise<Collecting> => {
    const closed = await closedAttempt(studioRoot, { attemptId, projectId }, apply);
    if (closed.why) return { status: "refused", isWritten: false, why: closed.why, attempt: closed.attempt, result: null, content: null };
    const { record, snapshot, attempt } = closed;
    const { place } = record;
    const { basis, taskId, revision: taskRevision } = record.attempt!;
    const last = (await keptExecution.read(studioRoot, (handle) => resultsOf(handle, attemptId)))!.at(-1) ?? null;
    const own = await ownCommitsIn(place, basis.commit);
    const keepOwn = async () => { for (const commit of own.tips) await keepCommit(place.repository, attemptId, commit); };

    if (last) {
      const same = await contentAt(place, snapshot, last.commit, false);
      if (same.problems.length === 0 && same.different.length === 0) {
        if (apply) {
          await keepCommit(place.repository, attemptId, last.commit);
          await keepOwn();
        }
        return { status: "unchanged", isWritten: false, why: null, attempt, result: last, content: same };
      }
    }
    const content = await contentAt(place, snapshot, basis.commit, apply);
    const answer = (more: Partial<Collecting>): Collecting => ({ status: "refused", isWritten: false, why: null, attempt, result: null, content, ...more });
    if (content.problems.length > 0) return answer({ why: "problems" });
    if (!apply) return answer({ status: "changed" });

    const base = basis.goesOn?.base ?? basis.commit;
    const changes = await changesBetween(place.repository, await commitTree(place.repository, base), content.tree!, new Set(content.scripts));
    if (changes.length > MAX_CHANGES) return answer({ why: "tooMany" });
    const commit = await commitFor(place.repository, record, base, content.tree!);
    const lock = await readProjectFiles(studioRoot, place.projectId, join(place.path, place.prefix)).then(({ lock: found }) => found && lockDigest(found), () => "unreadable");
    const { ignored, studio, studioGone, system, submodules, notHere } = content;
    const result: Result = {
      schemaVersion: 1, attemptId, projectId: place.projectId, taskId, taskRevision, prefix: place.prefix, base, commit, tree: content.tree!, lockDigest: lock, isLockApplied: lock === snapshot.lockDigest,
      changes, leftOut: { ignored, studio, studioGone, system, submodules, notHere }, ownCommits: own.count, rules: { result: RESULT_RULES, git: basis.git },
    };
    await keepCommit(place.repository, attemptId, commit);
    await keepOwn();
    if (last?.commit === commit) return answer({ status: "unchanged", result: last });
    // The last one counts, so an earlier one that stands there again is written down once more. What was proved for it still holds.
    const recorded: RecordedResult = { ...result, resultId: createId("artifact"), digest: digestOf(canonicalBytes(result)), recordedAt: now() };
    await keptExecution.change(studioRoot, (handle) => {
      const { lease } = attemptFor(handle, attemptId, projectId);
      if (lease) throw new StudioError("SOURCE_UNAVAILABLE", { reason: "busy" }, { message: "Something has begun to work in this work tree meanwhile. Do it again when that has ended.", retryable: true });
      handle.run("INSERT INTO results (result_id, attempt_id, commit_id, recorded_at, digest, content) VALUES (?, ?, ?, ?, ?, ?)", recorded.resultId, attemptId, commit, recorded.recordedAt, recorded.digest, JSON.stringify(result));
    });
    return answer({ status: "changed", isWritten: true, result: recorded });
  };
  return apply ? withStudioLock(studioRoot, work) : work();
}

const MAX_SHOWN_FILES = 300;
const MAX_BLOB_BYTES = 1024 * 1024;
const [MAX_PATCH, MAX_PATCHES] = [64 * 1024, 1024 * 1024];
export interface ShownChange extends MarkedChange {
  /** Git's words for it, without the lines that name the file. Null when it is not shown. */
  patch: string | null;
  /** `binary`: no text in UTF-8.  `tooLarge`: more than a megabyte.  `cut`: only its beginning is here.  `notShown`: there is too much; ask for this file alone. */
  missing: "binary" | "tooLarge" | "cut" | "notShown" | null;
}
/** What a result changes, the first ones first, with as much of the text as fits. `path`: only this file, and all of it up to a megabyte. */
export async function readChanges({ studioRoot, projectId, attemptId, path }: AttemptRequest & { path?: string }): Promise<{ result: RecordedResult; changes: ShownChange[] }> {
  await assertReader(studioRoot, projectId);
  const found = await keptExecution.read(studioRoot, (handle) => {
    const { place, attempt } = attemptFor(handle, attemptId, projectId);
    const result = resultsOf(handle, attemptId).at(-1);
    return { place, result, task: attempt && taskFor(handle, attempt.taskId, projectId).task.content };
  });
  if (!found) throw hidden();
  if (!found.result || !found.task) throw noResult();
  const { place, result } = found;
  const all = markedChanges(result, found.task);
  const wanted = path === undefined ? all : all.filter((change) => change.path === path);
  if (wanted.length === 0 && path !== undefined) throw invalid([{ pointer: "/path", rule: "change.none" }], "Changes");
  const directory = await repositoryWith(studioRoot, place, result.commit);
  const sizes = await sizesOf(directory, wanted.slice(0, MAX_SHOWN_FILES));
  const shown = new Map<string, Pick<ShownChange, "patch" | "missing">>();
  const small = wanted.slice(0, MAX_SHOWN_FILES).filter((change) => {
    if (![change.before, change.after].some((side) => side && (sizes.get(side.id) ?? 0) > MAX_BLOB_BYTES)) return true;
    shown.set(change.path, { patch: null, missing: "tooLarge" });
    return false;
  });
  let room = MAX_PATCHES;
  const patches = await patchesOf(directory, result, small);
  for (const { path: name } of small) {
    const patch = patches.get(name)!;
    const most = path === undefined ? Math.min(MAX_PATCH, room) : MAX_PATCHES;
    // What is no UTF-8 was replaced by this character when it was read.
    if (/[\0\ufffd]/.test(patch)) shown.set(name, { patch: null, missing: "binary" });
    else if (patch.length <= most) shown.set(name, { patch, missing: null });
    else if (most < 1024) shown.set(name, { patch: null, missing: "notShown" });
    else shown.set(name, { patch: patch.slice(0, patch.lastIndexOf("\n", most) + 1), missing: "cut" });
    room -= shown.get(name)!.patch?.length ?? 0;
  }
  return { result, changes: wanted.map((change) => ({ ...change, ...shown.get(change.path) ?? { patch: null, missing: "notShown" } })) };
}
export const noResult = () => new StudioError("DIRTY_CONFLICT", { issues: [{ pointer: "", rule: "result.none" }] }, { message: "There is no result of this attempt yet. First: studio task collect" });

async function sizesOf(directory: string, changes: readonly Change[]): Promise<Map<string, number>> {
  const ids = [...new Set(changes.flatMap(({ before, after }) => [before, after].flatMap((side) => (side && side.mode !== "160000" ? [side.id] : []))))];
  if (ids.length === 0) return new Map();
  return new Map((await git(directory, ["cat-file", "--batch-check=%(objectname) %(objectsize)"], ids.map((id) => `${id}\n`).join(""))).split("\n").filter(Boolean).map((text) => { const [id, size] = text.split(" "); return [id, Number(size)]; }));
}
/** Every file is taken for text: a repository can say of any that it is none, and so hide it. */
async function patchesOf(directory: string, { base, tree }: Result, changes: readonly Change[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (changes.length === 0) return found;
  const args = ["diff-tree", "-r", "-p", "--text", "--no-renames", "--no-color", "--full-index", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--submodule=short", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/"];
  const text = await git(directory, ["--literal-pathspecs", ...args, `${base}^{tree}`, tree, "--", ...changes.map(({ path }) => path)]);
  // Only a line feed ends a line of Git's. A file can have a carriage return, and these words after it.
  const parts = `\n${text}`.split("\ndiff --git ").slice(1).map((part, at, all) => (at < all.length - 1 ? `${part}\n` : part));
  // They come in Git's own order, by the bytes of their names. Another kind of file is one that goes and one that comes.
  for (const { path, kind } of [...changes].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)))) {
    const own = parts.splice(0, kind === "type" ? 2 : 1);
    found.set(path, own.map(withoutNames).join(""));
  }
  if (parts.length > 0) throw new StudioError("UNKNOWN", {}, { message: "What Git said about these changes could not be read." });
  return found;
}
/** The names stand beside the patch already. Modes stay: they are a part of the change. */
function withoutNames(part: string): string {
  const lines = part.split("\n").slice(1);
  const begin = lines.findIndex((text) => text.startsWith("@@"));
  const head = begin < 0 ? lines : lines.slice(0, begin);
  return [...head.filter((text) => !/^(index|---|\+\+\+) /.test(text)), ...lines.slice(head.length)].join("\n");
}
