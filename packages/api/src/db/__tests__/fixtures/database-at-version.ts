import type { Database } from 'bun:sqlite'
import { readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { listNumberedMigrations, runSqlMigration, splitSqlStatements } from '../../migration-runner'

/** initial_schema.sql as of schema version 1, the first versioned snapshot. Never edit it. */
export const VERSION_1_SNAPSHOT = join(dirname(fileURLToPath(import.meta.url)), 'initial_schema_v1.sql')

/**
 * Bring an empty database to `version` the way a real install got there: the version 1 snapshot,
 * then each numbered migration up to `version`. Use it for a database "one version behind" instead
 * of rewinding `schema_version` on a current one, which would re-run a migration over its own result.
 */
export function migrateEmptyDatabaseToVersion(sqlite: Database, version: number): void {
  for (const statement of splitSqlStatements(readFileSync(VERSION_1_SNAPSHOT, 'utf-8'))) {
    sqlite.exec(statement)
  }
  for (const migration of listNumberedMigrations()) {
    if (migration.version >= 2 && migration.version <= version) {
      runSqlMigration(sqlite, migration.version, migration.path)
    }
  }
}
