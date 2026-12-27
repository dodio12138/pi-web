// What the outbox says has to happen outside of the database: making work trees
// and taking them away (M4-ADR-0049). One process at a time does so, in the order
// in which it was written down. It is marked as done afterwards, so a kill in
// between means that it is done again, and each of them can be.

import { StudioError, toStudioError } from "#protocol/errors.ts";
import { createId, type StudioId } from "#protocol/ids.ts";
import type { PreviewApplyOptions } from "#project/apply.ts";
import { readProject } from "#registry/projects.ts";
import { readStudio } from "#registry/studio.ts";
import { ATTEMPT_RULES } from "#execution/attempt-rules.ts";
import { type AttemptRecord, type Topic, attemptRecords, endAttemptRecord, enqueue, finish, isLive, now, release, setTree } from "#execution/attempt-records.ts";
import { type WriteHandle, keptExecution } from "#execution/database.ts";
import type { Basis } from "#execution/git.ts";
import { ownPlace } from "#execution/own-place.ts";
import { dropResults, isHeld } from "#execution/result-records.ts";
import { type MadeTree, type Work, makeTree, readMark, removeTree } from "#execution/work-tree.ts";

export type StepOptions = Pick<PreviewApplyOptions, "studioRoot" | "store">;

export interface StepResult {
  attemptId: StudioId<"attempt">;
  topic: Topic;
  /** `waiting`: it could not be done now, and is still to do. `refused`: it cannot be done, and what depended on it was taken back. */
  status: "done" | "waiting" | "refused";
  /** Why it is not done. */
  error?: StudioError;
  /** What kept a work tree from being removed. */
  work?: Work;
}

const isBusy = (error: StudioError) => error.code === "SOURCE_UNAVAILABLE" && (error as StudioError<"SOURCE_UNAVAILABLE">).details.reason === "busy";

/** What an attempt started from. Written once, when its work tree is complete, and never changed. */
export interface Snapshot extends MadeTree {
  schemaVersion: 1;
  snapshotId: StudioId<"snapshot">;
  attemptId: StudioId<"attempt">;
  projectId: StudioId<"project">;
  taskId: StudioId<"task">;
  taskRevision: number;
  createdAt: string;
  /** Git's names of the commit and of all its files. */
  commit: string;
  tree: string;
  /** Of project.yaml in the commit. */
  manifestDigest: string;
  limits: Record<string, number>;
  /** Which rules and programs all of this was made with. */
  rules: { attempt: number; git: string; node: string };
  /** What was in the person's folder and is not in the attempt. It is named, and kept nowhere: nothing here brings it back. */
  notRecorded: Pick<Basis, "changed" | "untracked" | "ignored" | "submodules" | "isSparse" | "lfsPointers" | "hooks">;
}
function snapshotOf({ place: { attemptId, projectId }, attempt }: AttemptRecord, made: MadeTree): Snapshot {
  const { taskId, revision: taskRevision, reservations, basis: { commit, tree, manifestDigest, changed, untracked, ignored, submodules, isSparse, lfsPointers, hooks, git } } = attempt!;
  return {
    schemaVersion: 1, snapshotId: createId("snapshot"), attemptId, projectId, taskId, taskRevision, createdAt: now(), commit, tree, manifestDigest, ...made,
    limits: Object.fromEntries(reservations.map(({ dimension, reserved }) => [dimension, reserved])), rules: { attempt: ATTEMPT_RULES, git, node: process.versions.node },
    notRecorded: { changed, untracked, ignored, submodules, isSparse, lfsPointers, hooks },
  };
}

async function make(options: StepOptions, record: AttemptRecord, isFirst: boolean): Promise<StepResult> {
  const { studioRoot } = options;
  const { place, attempt } = record;
  const { attemptId, projectId } = place;
  const topic = "tree.make";
  // Given up or deleted meanwhile, it stays as that left it.
  const done = (work: (handle: WriteHandle) => void) => keptExecution.change(studioRoot, (handle) => {
    if (finish(handle, topic, attemptId) && isLive(attemptRecords(handle, projectId, "workspaces.attempt_id = ?", attemptId)[0])) work(handle);
  });
  // Its task was deleted at that very moment. What becomes of the place is for reconciling.
  if (!attempt || !isLive(record)) {
    await done(() => {});
    return { attemptId, topic, status: "done" };
  }
  try {
    // Somebody was let in already, so this database is older than what happened. Nothing is written there.
    if (await readMark(place) !== null) {
      await done((handle) => setTree(handle, attemptId, "ready"));
      return { attemptId, topic, status: "done" };
    }
    const [{ studioId }, { root }] = [await readStudio(studioRoot), await readProject(studioRoot, projectId)];
    const made = await makeTree({ ...options, place, owner: { studioId, projectId, attemptId, fence: attempt.fence }, commit: attempt.basis.commit, projectRoot: root, isFirst });
    await done((handle) => {
      setTree(handle, attemptId, "ready");
      handle.run("INSERT INTO snapshots (attempt_id, content) VALUES (?, ?)", attemptId, JSON.stringify(snapshotOf(record, made)));
    });
    return { attemptId, topic, status: "done" };
  } catch (reason) {
    const error = toStudioError(reason);
    if (isBusy(error)) return { attemptId, topic, status: "waiting", error };
    // The attempt does not begin, and nobody was ever let in.
    await done((handle) => {
      endAttemptRecord(handle, record, "interrupted", null);
      release(handle, attemptId);
      setTree(handle, attemptId, "removing");
      enqueue(handle, "tree.remove", attemptId);
    });
    return { attemptId, topic, status: "refused", error };
  }
}

async function remove({ studioRoot }: StepOptions, { place, attempt }: AttemptRecord, topic: "tree.remove" | "tree.discard"): Promise<StepResult> {
  const { attemptId } = place;
  try {
    const wasMade = !attempt || await readMark(place) !== null || await keptExecution.read(studioRoot, (handle) => handle.get("SELECT 1 FROM snapshots WHERE attempt_id = ?", attemptId) !== undefined);
    const work = await removeTree(studioRoot, place, { isDiscarded: topic === "tree.discard", wasNeverMade: !wasMade, isHeld: (own) => isHeld(studioRoot, own) });
    await keptExecution.change(studioRoot, (handle) => { if (finish(handle, topic, attemptId)) setTree(handle, attemptId, work ? "ready" : "removed"); });
    return { attemptId, topic, ...(work ? { status: "refused", work } : { status: "done" }) };
  } catch (reason) {
    return { attemptId, topic, status: "waiting", error: toStudioError(reason) };
  }
}

/** Takes away what kept the results of an attempt whose task was deleted. Only inside of `withStudioLock`. The commits themselves go when Git next cleans up. */
export async function letGo(studioRoot: string, { place }: Pick<AttemptRecord, "place">): Promise<StepResult> {
  const { attemptId } = place;
  try {
    await dropResults(studioRoot, await ownPlace(studioRoot, place));
    await keptExecution.change(studioRoot, (handle) => finish(handle, "refs.drop", attemptId));
    return { attemptId, topic: "refs.drop", status: "done" };
  } catch (reason) {
    return { attemptId, topic: "refs.drop", status: "waiting", error: toStudioError(reason) };
  }
}

/** Does what is still to do, for one attempt or for all. Only inside of `withStudioLock`. */
export async function carryOut(options: StepOptions, attemptId?: StudioId<"attempt">): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (let last = 0; ;) {
    const next = await keptExecution.read(options.studioRoot, (handle) => handle.get<{ seq: number; topic: Topic; attempt_id: StudioId<"attempt"> }>(
      "SELECT seq, topic, attempt_id FROM outbox WHERE done_at IS NULL AND seq > ? AND (? IS NULL OR attempt_id = ?) ORDER BY seq LIMIT 1", last, attemptId ?? null, attemptId ?? null) ?? null);
    if (!next) return results;
    last = next.seq;
    const { record, tries } = await keptExecution.change(options.studioRoot, (handle) => ({
      tries: handle.get<{ tries: number }>("UPDATE outbox SET tries = tries + 1 WHERE seq = ? RETURNING tries", next.seq)!.tries, record: attemptRecords(handle, null, "workspaces.attempt_id = ?", next.attempt_id)[0],
    }));
    results.push(await (next.topic === "tree.make" ? make(options, record, tries === 1) : next.topic === "refs.drop" ? letGo(options.studioRoot, record) : remove(options, record, next.topic)));
  }
}
