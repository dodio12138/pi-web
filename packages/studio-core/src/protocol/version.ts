// What to do with a document of another schema major. Majors are positive
// integers unrelated to any resource's SemVer.

export const SCHEMA_VERSION = 1;

export type VersionStatus = "invalid" | "current" | "migratable" | "older" | "newer";

/**
 * | status     | read                      | write back or execute                  |
 * |------------|---------------------------|----------------------------------------|
 * | current    | yes                       | yes                                    |
 * | migratable | a migrated copy in memory | only after a shown, confirmed migration |
 * | older      | raw text for display only | never                                  |
 * | newer      | raw text for display only | never                                  |
 * | invalid    | no                        | never                                  |
 *
 * Version 1 is the first, so nothing is migratable or older yet. A build that
 * raises `current` lists the older majors it ships a tested migrator for.
 */
export function assessSchemaVersion(
  found: unknown,
  support: { current: number; migratableFrom: readonly number[] } = { current: SCHEMA_VERSION, migratableFrom: [] },
): VersionStatus {
  if (typeof found !== "number" || !Number.isSafeInteger(found) || found < 1) return "invalid";
  if (found === support.current) return "current";
  if (found > support.current) return "newer";
  return support.migratableFrom.includes(found) ? "migratable" : "older";
}
