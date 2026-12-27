// Which Studio a folder is that has lost its studio.yaml: its last backup says it,
// when that is still the one that was made (M6-ADR-0081).

import { readBackupList } from "#backup/list.ts";
import { lastBackup, trustIn } from "#backup/record.ts";
import type { StudioId } from "#protocol/ids.ts";

/** Null when there is no such backup, or it cannot be read now. */
export async function identityByBackup(studioRoot: string): Promise<StudioId<"studio"> | null> {
  const last = await lastBackup(studioRoot).catch(() => null);
  const list = last && await readBackupList(last.folder).catch(() => null);
  return list && await trustIn(studioRoot, last.folder, list.seal) === "same" ? list.head.studioId : null;
}
