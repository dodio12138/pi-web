import type { MessageKey, Translate } from "@/lib/i18n/types";
import type { BackupLooked, BackupMade, BackupRestored } from "@/lib/studio-backup";
import { formatBytes } from "../debug-panel-state";
import type { BackupJobView, ClientError } from "./studio-client";
import { errorText } from "./studio-view";

// What the settings say about backups (M6-ADR-0077): no requests and no state here.

const OLD_AFTER_MS = 30 * 86_400_000;
/** One that is this old looks old. It reminds nobody. */
export const isOld = (startedAt: string, now = Date.now()): boolean => now - Date.parse(startedAt) > OLD_AFTER_MS;
export const sizeOf = (bytes: number): string => (bytes < 2 ** 30 ? formatBytes(bytes) : `${(bytes / 2 ** 30).toFixed(1)} GB`);

const RUNNING: Record<BackupJobView["kind"], MessageKey> = { backup: "settings.backupMaking", look: "settings.backupLooking", restore: "settings.backupRestoring" };
export const runningText = ({ kind, state }: BackupJobView, t: Translate): string => t(state === "stopping" ? "settings.backupStopping" : RUNNING[kind]);

type Loss = BackupLooked["losses"]["shown"][number];
/** One that the person would know by its name, and one for all of a kind. */
export const lossText = ({ what, name }: Loss, t: Translate): string => (name === null ? t(`settings.backupLoss.${what}` as MessageKey) : what === "release" ? t("settings.backupLoss.release", { name }) : name);

export interface NamedList { title: MessageKey; names: string[]; more: number }
const listOf = <T>(title: MessageKey, { shown, count }: { shown: T[]; count: number }, one: (item: T) => string): NamedList[] => (count > 0 ? [{ title, names: shown.map(one), more: count - shown.length }] : []);
/** What a person has to know of a backup or a new Studio, each kind once. Nothing for one in order. */
export function listsOf(answer: BackupMade | BackupLooked | BackupRestored, t: Translate): NamedList[] {
  const problems = "problems" in answer ? listOf("settings.backupProblems", answer.problems, ({ name }) => name) : [];
  if (answer.kind === "backup") return [...problems, ...listOf("settings.backupLeftOut", answer.leftOut, ({ name }) => name)];
  return [...listOf("settings.backupLosses", answer.losses, (loss) => lossText(loss, t)), ...problems];
}
/** Whether how it ended says anything that the line above does not. */
export const isWorthSaying = ({ state, answer }: BackupJobView, t: Translate): boolean => state === "failed" || (state === "done" && !(answer?.kind === "backup" && answer.isNoted && listsOf(answer, t).length === 0));

const ERRORS: Record<string, MessageKey> = {
  "backup.insideStudio": "settings.backupError.insideStudio", "backup.insideBackup": "settings.backupError.insideStudio", "filesystem.hardLinks": "settings.backupError.disk",
  "path.collision": "settings.backupError.sameName", "path.tooLong": "settings.backupError.longName", "file.exists": "settings.backupError.notEmpty", storageFull: "settings.backupError.noRoom", missingContent: "settings.backupError.noFolder", metadata: "settings.backupError.none",
  busy: "settings.backupError.busy", newer: "settings.backupError.newer", requested: "settings.backupError.ended",
};
/** The same error means something else here than in a project: by its rule or reason, then for which work it is. */
export function backupError(error: ClientError, kind: BackupJobView["kind"], t: Translate): string {
  const { reason, direction, capability, issues } = (error.details ?? {}) as { reason?: string; direction?: string; capability?: string; issues?: { rule: string }[] };
  const known = [issues?.[0]?.rule, capability, reason, direction].find((name) => name !== undefined && Object.hasOwn(ERRORS, name));
  if (known !== undefined) return t(ERRORS[known]);
  // From here nobody could have written, or read what is no backup's any more.
  if (error.code === "INTEGRITY_FAILED") return t(kind === "backup" && reason === "digestMismatch" ? "settings.backupError.badDisk" : kind === "backup" ? "studio.error.damaged" : "settings.backupError.damaged");
  if (error.code === "SOURCE_UNAVAILABLE" && reason === "unreachable") return t("settings.backupError.unreachable");
  const { text, detail } = errorText(error, t);
  return detail ? `${text} ${detail}` : text;
}
