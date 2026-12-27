// Storage API, apart from the protocol's: importing the protocol must not bring
// a database along. The schemas in proof/ are not part of it.
export { type BackupManifest, type BackupOptions, type RestoreOptions, backupDatabase, manifestPath, restoreDatabase } from "#storage/backup.ts";
export {
  type OpenDatabaseOptions, type ReadHandle, type StorageRuntime, type StudioDatabase, type WriteHandle,
  SIDECARS, hasWalResetBug, openDatabase, probeStorage,
} from "#storage/connection.ts";
export { type DatabaseDefinition, type Migration, defineDatabase, migrationChecksum } from "#storage/definition.ts";
export { type SqlConnection, type SqlDriver, type SqlRow, type SqlValue, nodeSqliteDriver } from "#storage/driver.ts";
export { isBusy, isConstraint } from "#storage/errors.ts";
export {
  type NewLog, type RestoreKeptOptions, type Upgrade, type UpgradeOptions, backupKept, beginNewLog, restoreKept, upgradeKept,
} from "#storage/kept-copies.ts";
export { type LookOptions, copyAsItStands, lookIntoDatabase } from "#storage/look.ts";
export { ATTEMPTS, DATABASE_DIRECTORY, type Differences, type KeptDatabase, type Keeping, keptDatabase, unfinished } from "#storage/kept-database.ts";
export { type MigrateOptions, type MigrationResult, type RebuildOptions, type ReplaceOptions, migrateDatabase, rebuildDatabase, replaceDatabase } from "#storage/migrate.ts";
export { type Place, containsSymbols, indexText, matchQuery, textFinder } from "#storage/search-text.ts";
