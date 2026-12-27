// Backing up the whole Studio and putting it back, for the page (fork only,
// M6-ADR-0077). Runs beside the server, in a process of its own for each time:
// see `runStudioJob()` in lib/studio-tasks.ts.

import { join } from "node:path";
// @ts-expect-error TS5097: Node needs the extension.
import { backupStudio, findBackups, lookAtBackup, restoreStudio, type BackupLook, type FoundBackup, type LeftOut, type Loss, type Problem, type RestoredStudio, type StudioBackup } from "../packages/studio-core/src/backup/index.ts";
// @ts-expect-error TS5097: Node needs the extension.
import { seenName } from "./studio-seen.ts";

/** `folder`: the one that the person picked. `name`: which of the backups in it, if it is not one itself. */
interface FromBackup { folder: string; name?: string }
export type BackupRequest =
  | { job: "backup"; studioRoot: string; to: string }
  /** `studioRoot`: the Studio of the settings, whatever has become of it. */
  | ({ job: "look"; studioRoot: string | null } & FromBackup)
  /** `into`: the picked folder, which becomes the Studio if it is empty, or gets a new one. */
  | ({ job: "restore"; studioRoot: string | null; into: string; isPartly: boolean } & FromBackup);
export interface BackupProgress { done: number; total: number }

/** A long list as its beginning and its length. */
export interface Several<T> { shown: T[]; count: number }
export type NamedProblem = Pick<Problem, "why"> & { name: string };
export interface BackupMade extends Pick<StudioBackup, "startedAt" | "sizeBytes"> {
  kind: "backup";
  /** Whether the Studio knows of it: not when its own disk is full. */
  isNoted: boolean;
  /** Of the Studio itself, which was damaged already. */
  problems: Several<NamedProblem>;
  /** Without the old copies that Studio itself has made: those are nothing to look after. */
  leftOut: Several<Pick<LeftOut, "why"> & { name: string }>;
}
/** Several in one folder: the person has to say which. */
export interface BackupsFound { kind: "found"; backups: Omit<FoundBackup, "folder" | "isItself">[] }
export interface BackupLooked extends Pick<BackupLook, "studioName" | "startedAt" | "sizeBytes" | "counts" | "knowsSince"> {
  kind: "look";
  name?: string;
  losses: Several<Loss>;
  problems: Several<NamedProblem>;
}
export interface BackupRestored extends Pick<RestoredStudio, "studioName" | "startedAt" | "knowsSince" | "untold"> {
  kind: "restored";
  /** The new Studio: the picked folder, or the new one in it. */
  folder: string;
  losses: Several<Loss>;
}
export type BackupAnswer = BackupMade | BackupsFound | BackupLooked | BackupRestored;

const MAX_SHOWN = 20;
const several = <T, R>(items: readonly T[], one: (item: T) => R): Several<R> => ({ shown: items.slice(0, MAX_SHOWN).map(one), count: items.length });
const problemOf = ({ path, why, release }: Problem): NamedProblem => ({ name: seenName(release ?? path), why });
const lossOf = ({ what, name }: Loss): Loss => ({ what, name: name === null ? null : seenName(name) });

/** The page asks once in a while, so more often is of no use. */
const PAUSE_MS = 200;
export function atTimes(say: (progress: BackupProgress) => void): (done: number, total: number) => void {
  let last = 0;
  return (done, total) => {
    if (Date.now() - last < PAUSE_MS) return;
    last = Date.now();
    say({ done, total });
  };
}

export const isBackupRequest = (request: object): request is BackupRequest => "job" in request;

export async function backupWork(request: BackupRequest, signal: AbortSignal, say: (progress: BackupProgress) => void): Promise<BackupAnswer> {
  const onProgress = atTimes(say);
  if (request.job === "backup") {
    const { startedAt, sizeBytes, isNoted, problems, leftOut } = await backupStudio({ studioRoot: request.studioRoot, to: request.to, signal, onProgress });
    return { kind: "backup", startedAt, sizeBytes, isNoted, problems: several(problems, problemOf), leftOut: several(leftOut.filter(({ why }) => why !== "oldCopies"), ({ path, why }) => ({ name: seenName(path), why })) };
  }
  const { folder, studioRoot: beside } = request;
  let { name } = request;
  if (request.job === "look" && name === undefined) {
    const found = await findBackups(folder);
    if (found.length > 1) return { kind: "found", backups: found.map(({ name: own, studioName, startedAt, sizeBytes }) => ({ name: own, studioName, startedAt, sizeBytes })) };
    if (found[0]?.isItself === false) name = found[0].name;
  }
  const backup = name === undefined ? folder : join(folder, name);
  if (request.job === "look") {
    const { studioName, startedAt, sizeBytes, counts, knowsSince, losses, problems } = await lookAtBackup({ backup, beside, signal, onProgress });
    return { kind: "look", ...(name === undefined ? {} : { name }), studioName, startedAt, sizeBytes, counts, knowsSince, losses: several(losses, lossOf), problems: several(problems, problemOf) };
  }
  const { studioName, startedAt, knowsSince, untold, losses, studioRoot } = await restoreStudio({ backup, to: request.into, isParent: true, beside, isPartly: request.isPartly, signal, onProgress });
  return { kind: "restored", folder: studioRoot, studioName, startedAt, knowsSince, untold, losses: several(losses, lossOf) };
}
