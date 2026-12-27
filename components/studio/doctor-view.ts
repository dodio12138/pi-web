import type { SeenFinding } from "@/lib/studio-doctor";
import type { MessageKey, Translate } from "@/lib/i18n/types";

// What the settings say about what is wrong with a Studio (M6-ADR-0080): no requests and no state here.

/** By the buttons for backups, which stand right below. */
const BY_BACKUP: MessageKey = "settings.doctor.bySaving";
type Said = MessageKey | ((finding: SeenFinding) => MessageKey);
const ofBackup = (yes: MessageKey, no: MessageKey): Said => ({ commands }) => (commands.length === 1 ? yes : no);

/** The last backup still has it, and nothing newer is touched. */
const isPutBack = (commands: readonly string[]) => commands.length === 1 && commands[0].includes(" --lost ");
const orLost = (no: MessageKey): Said => ({ commands }) => (isPutBack(commands) ? "settings.doctor.fromBackup" : no);

/** Every kind that the page can get. What harms nothing is for the command line alone. */
export const WORDS: Partial<Record<SeenFinding["rule"], Said>> = {
  "studio.empty": "settings.doctor.empty", "studio.missing": "settings.doctor.studioFile", "studio.damaged": "settings.doctor.studioFile", "studio.newer": "settings.doctor.newer", "path.unreadable": "settings.doctor.unreadable",
  "disk.full": "settings.doctor.full", "disk.readOnly": "settings.doctor.readOnly",
  "records.damaged": orLost("settings.doctor.lost"), "records.lost": orLost("settings.doctor.lost"), "records.other": "settings.doctor.other",
  "deletions.damaged": orLost("settings.doctor.deletions"), "deletions.missing": orLost("settings.doctor.deletions"), "backups.damaged": "settings.doctor.backups",
  "resource.damaged": ({ commands }) => (isPutBack(commands) ? "settings.doctor.resourceBack" : "settings.doctor.resource"), "release.lost": ({ commands }) => (isPutBack(commands) ? "settings.doctor.releasesBack" : "settings.doctor.releases"), "release.content": "settings.doctor.content", "release.stranger": "settings.doctor.stranger", "release.unmarked": "settings.doctor.unmarked",
  "database.damaged": ofBackup("settings.doctor.fromBackup", "settings.doctor.lost"), "database.missing": ({ commands }) => (commands.length > 0 ? "settings.doctor.fromBackup" : "settings.doctor.gone"),
  "database.older": "settings.doctor.older", "database.behind": "settings.doctor.behind", "index.damaged": "settings.doctor.index",
  "project.gone": "settings.doctor.projectGone", "project.damaged": ({ commands }) => (commands.length > 1 ? "settings.doctor.projectMistake" : commands.length > 0 ? "settings.doctor.projectFile" : "settings.doctor.projectFileLost"),
  "project.lock": ({ commands }) => (commands[0]?.startsWith("mv ") ? "settings.doctor.lockAnew" : "settings.doctor.lock"), "project.interrupted": "settings.doctor.interrupted", "project.leftBehind": "settings.doctor.leftBehind",
  "lock.strange": "settings.doctor.strangeLock", "project.records": "settings.doctor.records", "project.resources": "settings.doctor.putBack", "project.files": "settings.doctor.putBack", "project.unknown": "settings.doctor.projectUnknown", "project.repository": "settings.doctor.repository",
  "backups.changed": "settings.doctor.backupChanged", "backups.unknown": "settings.doctor.backupUnknown", "attempt.elsewhere": "settings.doctor.elsewhere",
  "attempt.over": "settings.doctor.undone", "attempt.undone": "settings.doctor.undone", "tree.unknown": "settings.doctor.undone", "attempt.unsure": "settings.doctor.unsure",
  "node.unfit": "settings.doctor.node", "git.missing": "settings.doctor.git", "solver.broken": "settings.doctor.solver",
};

/** Each name in a sentence keeps its own direction, by marks that nobody sees. */
const apart = (name: string) => `\u2068${name}\u2069`;
/** `isQuiet`: nothing is wrong. */
export interface ShownFinding { key: string; isBroken: boolean; isQuiet: boolean; text: string; commands: string[] }
export function shownFinding(finding: SeenFinding, t: Translate): ShownFinding {
  const { rule, name, names, what, count, severity, at } = finding;
  const said = WORDS[rule];
  const key = typeof said === "function" ? said(finding) : said;
  const isBySaving = finding.commands.some((command) => command.includes(" --partly "));
  const text = key === undefined ? `${rule} ${name ?? ""}`.trim() : t(key, { name: names ? `${names.map(apart).join(", ")}${(count ?? 0) > names.length ? "…" : ""}` : apart(name ?? ""), at: at?.line ? `${at.line}:${at.column}` : apart(at?.pointer ?? "?"), what: what === undefined ? "" : t(`settings.backupLoss.${what}` as MessageKey), count: count ?? 0 });
  return { key: `${rule} ${name} ${what}`, isBroken: severity === "broken", isQuiet: severity === "note", text: finding.isAfter ? `${text} ${t("settings.doctor.after")}` : isBySaving ? `${text} ${t(BY_BACKUP)}` : text, commands: isBySaving ? [] : finding.commands };
}
