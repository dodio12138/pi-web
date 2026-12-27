// The databases of a Studio and the attempts that one of them tells of
// (M6-ADR-0080). They are looked into without leaving a trace beside them, so
// nothing here goes by the ways that bring them in line first.

import { dirname, join } from "node:path";
import { StudioError } from "#protocol/errors.ts";
import type { StudioId } from "#protocol/ids.ts";
import { DATABASES, type DatabaseName, databasePath } from "#backup/inventory.ts";
import type { BackupRecord } from "#backup/record.ts";
import { readClosings } from "#context/closings.ts";
import { keptContext } from "#context/database.ts";
import { type AttemptRecord, attemptRecords } from "#execution/attempt-records.ts";
import { observe } from "#execution/attempts.ts";
import { keptExecution } from "#execution/database.ts";
import { readDeletions } from "#execution/deletions.ts";
import { unknownTrees } from "#execution/reconcile.ts";
import { currentTasks } from "#execution/tasks.ts";
import { isLocked } from "#project/write-lock.ts";
import { registryIndex } from "#registry/registry-index.ts";
import type { Project } from "#registry/projects.ts";
import { type DatabaseDefinition, type ReadHandle, lookIntoDatabase } from "#storage/index.ts";
import { type Finding, assertRefused, finding, isDamage, isNewer, isOlder } from "#doctor/findings.ts";
import { type Records, moveOut, saveTheRest } from "#doctor/library.ts";

const WORDS = { context: { what: "chats", area: "session" }, execution: { what: "tasks", area: "task" } } as const;
export interface Tasks {
  attempts: AttemptRecord[];
  /** What each is called. */
  titles: Map<string, string>;
  /** Every project that a task is of. */
  projects: Set<string>;
}

function readTasks(handle: ReadHandle): Tasks {
  const tasks = [...currentTasks(handle, null).values()];
  return { attempts: attemptRecords(handle, null), titles: new Map(tasks.map(({ taskId, content }) => [taskId, content.title])), projects: new Set(tasks.map(({ projectId }) => projectId)) };
}

/** `backup`: the last one, if its folder is there now. */
export async function lookAtDatabases(root: string, { hasLog }: Pick<Records, "hasLog">, backup: BackupRecord | null): Promise<{ findings: Finding[]; tasks: Tasks | null }> {
  const findings: Finding[] = [];
  let tasks: Tasks | null = null;
  for (const name of DATABASES) {
    const { what, area } = WORDS[name];
    // From a backup only this one database is taken, and all else stays as it is now.
    const putBack = () => (backup ? [["studio", area, "restore", backup.folder, "--replaced", `${root}-${name}-replaced.sqlite`, "--studio", root, "--apply"]] : saveTheRest(root));
    try {
      const found = await (name === "context" ? lookIntoContext(root, hasLog.context) : lookIntoExecution(root, hasLog.execution));
      if (found === null) {
        // The list begins right before the database is made, so only whoever was stopped in between has one without the other.
        if (hasLog[name]) findings.push(finding("database.missing", { what, commands: backup ? putBack() : [] }));
        continue;
      }
      if (hasLog[name] === false) findings.push(finding("deletions.missing", { what, commands: [["studio", area, "new-log", "--studio", root, "--apply"]] }));
      if (found.isBehind) findings.push(finding("database.behind", { what, commands: [["studio", area, "list", "--studio", root]] }));
      if (found.tasks) tasks = found.tasks;
    } catch (error) {
      if (isOlder(error)) findings.push(finding("database.older", { what, commands: [["studio", area, "upgrade", "--to", dirname(root), "--studio", root, "--apply"]] }));
      else if (isNewer(error)) findings.push(finding("studio.newer"));
      else if (isDamage(error)) findings.push(finding("database.damaged", { what, commands: putBack() }));
      else {
        assertRefused(error);
        findings.push(finding("path.unreadable", { name: databasePath(name) }));
      }
    }
  }
  return { findings, tasks };
}
interface Looked { isBehind: boolean; tasks: Tasks | null }
const at = (root: string, name: DatabaseName) => join(root, databasePath(name));
/** A list that is lost or damaged says nothing, and is told by itself. */
async function lookIntoContext(root: string, hasLog: boolean | null): Promise<Looked | null> {
  const log = hasLog ? await readClosings(root) : null;
  return lookIntoDatabase({ path: at(root, "context"), definition: keptContext.definition, work: (handle) => ({ isBehind: log !== null && keptContext.differences(handle, log) !== null, tasks: null }) });
}
async function lookIntoExecution(root: string, hasLog: boolean | null): Promise<Looked | null> {
  const log = hasLog ? await readDeletions(root) : null;
  return lookIntoDatabase({ path: at(root, "execution"), definition: keptExecution.definition, work: (handle) => ({ isBehind: log !== null && keptExecution.differences(handle, log) !== null, tasks: readTasks(handle) }) });
}

/** The index is made again by whoever searches. Only one that stands in the way of that, or that nobody has searched since it was damaged, is worth a word. */
export async function lookAtIndex(root: string, definition: DatabaseDefinition = registryIndex): Promise<Finding[]> {
  try {
    await lookIntoDatabase({ path: join(root, ".studio/db/registry-index.sqlite"), definition, work: () => true });
  } catch (error) {
    // Making it was stopped, and the next one who searches begins anew.
    if (error instanceof StudioError && error.code === "RECOVERY_REQUIRED") return [];
    if (isDamage(error)) return [finding("index.damaged", { commands: [["studio", "registry", "rebuild", "--studio", root]] })];
    if (!isNewer(error) && !isOlder(error)) {
      assertRefused(error);
      return [finding("index.damaged", { commands: [moveOut(root, ".studio/db/registry-index.sqlite"), ["studio", "registry", "rebuild", "--studio", root]] })];
    }
  }
  return [];
}

/** Attempts of which nobody can say who drives them, steps that nobody finished, and work trees and records that do not belong together. */
export async function lookAtAttempts(root: string, { attempts, titles, projects: ofTasks }: Tasks, projects: readonly Project[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  const reconcile = [["studio", "task", "reconcile", "--studio", root, "--apply"]];
  const known = new Set<string>(projects.map(({ projectId }) => projectId));
  for (const projectId of ofTasks) if (!known.has(projectId)) findings.push(finding("project.unknown", { name: projectId, commands: [["studio", "project", "register", "--root", "<its folder>", "--studio", root]] }));
  // Whoever makes or removes a work tree holds this, and what is not finished then is only not finished yet.
  if (await isLocked(root)) return findings;
  const ofProject = Map.groupBy(attempts, ({ place }) => place.projectId);
  const { unknown, unread } = await unknownTrees(root, async (projectId: StudioId<"project">) => (ofProject.get(projectId) ?? []).map(({ place }) => place.attemptId));
  for (const { place } of unknown) findings.push(finding("tree.unknown", { name: place.path, commands: reconcile }));
  for (const { projectId, error } of unread) if (!["UNSUPPORTED_CAPABILITY", "NOT_FOUND_OR_DENIED"].includes(error.code)) findings.push(finding("project.repository", { name: projects.find((project) => project.projectId === projectId)?.root ?? projectId }));
  for (const { record, standing, tree } of await observe(attempts)) {
    const { place: { attemptId }, attempt, pending } = record;
    const title = attempt && titles.get(attempt.taskId);
    const name = title ? `${title} (${attempt.number})` : attemptId;
    if (standing === "over") findings.push(finding("attempt.over", { name, commands: reconcile }));
    else if (standing === "quarantined") findings.push(finding("attempt.unsure", { name, commands: [["studio", "task", "give-up", attemptId, "--processes-gone", "--studio", root]] }));
    else if (standing === "preparing" || pending.length > 0) findings.push(finding("attempt.undone", { name, commands: reconcile }));
    else if (record.tree === "ready" && !tree.hasFolder) findings.push(finding("tree.gone", { name, commands: standing === "closed" ? [["studio", "task", "remove-tree", attemptId, "--studio", root, "--apply"]] : [["studio", "task", "give-up", attemptId, "--studio", root, "--apply"]] }));
  }
  return findings;
}
