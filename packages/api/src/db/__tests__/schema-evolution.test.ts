import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Database } from 'bun:sqlite'
import { existsSync, readFileSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'
import {
  CURRENT_SCHEMA_VERSION,
  evolveOperationalSchema,
  getRecordedSchemaVersion,
  hasSchemaVersionTable,
  isEmptyOperationalDatabase,
} from '../schema-evolution'
import { openOperationalDatabase } from '../open'
import {
  SchemaMigrationError,
  listNumberedMigrations,
  runSqlMigration,
  runSqlMigrationStatements,
  splitSqlStatements,
} from '../migration-runner'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import * as schema from '../schema'
import { migrateEmptyDatabaseToVersion } from './fixtures/database-at-version'
import { listContainersWithInvalidGridPosition, listSpecimensWithNonIsoCollectionDate } from '../../lib/data-audit'

/** Tables that migrations 004+ alter, so older-version fixtures can migrate to current. */
function createTablesForLaterMigrations(sqlite: Database): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS micronix_tube (
    id INTEGER PRIMARY KEY,
    collection_id INTEGER NOT NULL,
    barcode TEXT,
    position TEXT
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS cryovial_tube (
    id INTEGER PRIMARY KEY,
    collection_id INTEGER NOT NULL,
    barcode TEXT,
    position TEXT
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS static_well (
    id INTEGER PRIMARY KEY,
    collection_id INTEGER NOT NULL,
    position TEXT
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS study_subject (
    id INTEGER PRIMARY KEY,
    study_id INTEGER NOT NULL,
    name TEXT NOT NULL
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS sheet (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    box_id INTEGER,
    bag_id INTEGER
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS specimen (
    id INTEGER PRIMARY KEY,
    study_subject_id INTEGER,
    specimen_type_id INTEGER NOT NULL,
    collection_date DATE
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT NOT NULL, created TEXT, approved_at TEXT)`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id),
    expires_at INTEGER NOT NULL
  )`)
  sqlite.exec(`CREATE TABLE IF NOT EXISTS settings (
    key TEXT NOT NULL,
    user_id INTEGER,
    value TEXT NOT NULL,
    PRIMARY KEY (key, user_id)
  )`)
  // Migration 011 indexes these columns. Some tests create a bare `study (id)` first.
  ensureColumns(sqlite, 'study', ['title TEXT', 'short_code TEXT'])
  ensureColumns(sqlite, 'specimen', ['control_batch_id INTEGER'])
  ensureColumns(sqlite, 'storage_container', ['specimen_id INTEGER'])
  ensureColumns(sqlite, 'storage_container_tag', ['storage_container_id INTEGER', 'tag_id INTEGER'])
  ensureColumns(sqlite, 'control_batch', ['control_definition_id INTEGER', 'properties TEXT'])
  ensureColumns(sqlite, 'location', ['parent_id INTEGER', 'path TEXT'])
  ensureColumns(sqlite, 'micronix_plate', ['location_id INTEGER'])
  ensureColumns(sqlite, 'cryovial_box', ['location_id INTEGER'])
  ensureColumns(sqlite, 'bag', ['location_id INTEGER'])
  // Before version 3, migration 003 renames barcode to sublabel (and its preflight creates the
  // table if missing), so only a database already past 003 gets paper in its later shape.
  const version = hasSchemaVersionTable(sqlite) ? getRecordedSchemaVersion(sqlite) : null
  if (version != null && version >= 3) ensureColumns(sqlite, 'paper', ['sheet_id INTEGER', 'sublabel TEXT'])
}

/** Create `table` with `columns`, or add the ones an existing `table` lacks. */
function ensureColumns(sqlite: Database, table: string, columns: string[]): void {
  sqlite.exec(`CREATE TABLE IF NOT EXISTS ${table} (id INTEGER PRIMARY KEY)`)
  const existing = new Set(
    sqlite
      .query<{ name: string }, []>(`SELECT name FROM pragma_table_info('${table}')`)
      .all()
      .map((row) => row.name),
  )
  for (const column of columns) {
    if (!existing.has(column.split(' ')[0])) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`)
  }
}

describe('schema evolution', () => {
  let testDbPath: string

  beforeEach(() => {
    testDbPath = join(tmpdir(), `evolution-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sqlite`)
  })

  afterEach(() => {
    if (existsSync(testDbPath)) {
      try {
        unlinkSync(testDbPath)
      } catch {
        // ignore cleanup errors
      }
    }
  })

  it('reports empty database before bootstrap', () => {
    const sqlite = new Database(testDbPath)
    expect(isEmptyOperationalDatabase(sqlite)).toBe(true)
    expect(getRecordedSchemaVersion(sqlite)).toBeNull()
    sqlite.close()
  })

  it('applies snapshot on empty file and records CURRENT_SCHEMA_VERSION', () => {
    const sqlite = new Database(testDbPath)
    evolveOperationalSchema(sqlite)
    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    const study = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='study'")
      .get()
    expect(study).toBeDefined()
    sqlite.close()
  })

  it('openOperationalDatabase on empty file reaches current version', () => {
    const { sqlite } = openOperationalDatabase(testDbPath)
    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    sqlite.close()
  })

  it('openOperationalDatabase enables foreign keys on empty and reconnect', () => {
    const first = openOperationalDatabase(testDbPath)
    const emptyFk = first.sqlite.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }
    expect(emptyFk.foreign_keys).toBe(1)
    first.sqlite.close()

    const second = openOperationalDatabase(testDbPath)
    const reconnectFk = second.sqlite.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }
    expect(reconnectFk.foreign_keys).toBe(1)
    second.sqlite.close()
  })

  it('legacy unversioned database gains error_logs and schema_version 1 then upgrades to current', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE study (id INTEGER PRIMARY KEY)')
    sqlite.exec(
      'CREATE TABLE settings (key TEXT, user_id INTEGER, value TEXT, PRIMARY KEY (key, user_id))',
    )
    sqlite.exec('CREATE TABLE storage_container (id INTEGER PRIMARY KEY)')
    sqlite.exec('CREATE TABLE sheet (id INTEGER PRIMARY KEY, name TEXT, box_id INTEGER, bag_id INTEGER)')
    sqlite.exec(`CREATE TABLE paper (
      id INTEGER PRIMARY KEY REFERENCES storage_container(id),
      sheet_id INTEGER NOT NULL REFERENCES sheet(id),
      barcode TEXT,
      position TEXT
    )`)
    createTablesForLaterMigrations(sqlite)
    sqlite.close()

    const { sqlite: opened } = openOperationalDatabase(testDbPath)
    expect(getRecordedSchemaVersion(opened)).toBe(CURRENT_SCHEMA_VERSION)
    const errorLogs = opened
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='error_logs'")
      .get()
    expect(errorLogs).toBeDefined()
    opened.close()
  })

  it('applies pending migrations when database is at version 1 with legacy paper table', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (1)')
    sqlite.exec('CREATE TABLE study (id INTEGER PRIMARY KEY)')
    sqlite.exec('CREATE TABLE storage_container (id INTEGER PRIMARY KEY)')
    sqlite.exec('CREATE TABLE sheet (id INTEGER PRIMARY KEY, name TEXT, box_id INTEGER, bag_id INTEGER)')
    sqlite.exec(`CREATE TABLE paper (
      id INTEGER PRIMARY KEY REFERENCES storage_container(id),
      sheet_id INTEGER NOT NULL REFERENCES sheet(id),
      barcode TEXT,
      position TEXT
    )`)
    createTablesForLaterMigrations(sqlite)
    evolveOperationalSchema(sqlite)
    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    sqlite.close()
  })

  it('applies migration 003 when database is at version 2', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (2)')
    sqlite.exec(`CREATE TABLE storage_container (id INTEGER PRIMARY KEY)`)
    sqlite.exec(`CREATE TABLE sheet (id INTEGER PRIMARY KEY, name TEXT, box_id INTEGER, bag_id INTEGER)`)
    sqlite.exec(`CREATE TABLE paper (
      id INTEGER PRIMARY KEY REFERENCES storage_container(id),
      sheet_id INTEGER NOT NULL REFERENCES sheet(id),
      barcode TEXT,
      position TEXT
    )`)
    createTablesForLaterMigrations(sqlite)
    evolveOperationalSchema(sqlite)
    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    const columns = sqlite
      .prepare(`PRAGMA table_info(paper)`)
      .all() as Array<{ name: string }>
    expect(columns.map((c) => c.name).sort()).toEqual(['id', 'sheet_id', 'sublabel'])
    sqlite.close()
  })

  it('creates legacy paper stub before migration 003 when paper table is missing', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (2)')
    createTablesForLaterMigrations(sqlite)
    evolveOperationalSchema(sqlite)
    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    const paperTable = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='paper'")
      .get()
    expect(paperTable).toBeDefined()
    const columns = sqlite
      .prepare(`PRAGMA table_info(paper)`)
      .all() as Array<{ name: string }>
    expect(columns.map((c) => c.name).sort()).toEqual(['id', 'sheet_id', 'sublabel'])
    sqlite.close()
  })

  it('migration 003 aborts when paper.position has non-empty values', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (2)')
    sqlite.exec(`CREATE TABLE storage_container (id INTEGER PRIMARY KEY)`)
    sqlite.exec(`CREATE TABLE sheet (id INTEGER PRIMARY KEY, name TEXT, box_id INTEGER, bag_id INTEGER)`)
    sqlite.exec(`CREATE TABLE paper (
      id INTEGER PRIMARY KEY REFERENCES storage_container(id),
      sheet_id INTEGER NOT NULL REFERENCES sheet(id),
      barcode TEXT,
      position TEXT
    )`)
    sqlite.exec(`INSERT INTO storage_container (id) VALUES (1)`)
    sqlite.exec(`INSERT INTO sheet (id, name) VALUES (1, 'S1')`)
    sqlite.exec(`INSERT INTO paper (id, sheet_id, barcode, position) VALUES (1, 1, 'P1', 'A01')`)

    expect(() => evolveOperationalSchema(sqlite)).toThrow(SchemaMigrationError)
    expect(getRecordedSchemaVersion(sqlite)).toBe(2)
    sqlite.close()
  })

  it('applies migration 004 unique indexes when database is at version 3', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (3)')
    createTablesForLaterMigrations(sqlite)
    evolveOperationalSchema(sqlite)
    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    const names = sqlite
      .prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND name LIKE '%collection_position%'`,
      )
      .all() as Array<{ name: string }>
    expect(names.map((row) => row.name).sort()).toEqual([
      'cryovial_tube_collection_position_idx',
      'micronix_tube_collection_position_idx',
      'static_well_collection_position_idx',
    ])
    sqlite.close()
  })

  it('migration 004 aborts when duplicate occupied grid positions exist', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (3)')
    createTablesForLaterMigrations(sqlite)
    sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (1, 1, 'A', 'A01')`)
    sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (2, 1, 'B', 'A01')`)

    expect(() => evolveOperationalSchema(sqlite)).toThrow(SchemaMigrationError)
    expect(getRecordedSchemaVersion(sqlite)).toBe(3)
    sqlite.close()
  })

  it('migration 005 trims subject names and adds a unique (study_id, name) index', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (4)')
    createTablesForLaterMigrations(sqlite)
    sqlite.exec(`INSERT INTO study_subject (id, study_id, name) VALUES (1, 1, ' S1 '), (2, 1, 's1'), (3, 2, 'S1')`)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    const names = sqlite.prepare('SELECT name FROM study_subject ORDER BY id').all() as Array<{ name: string }>
    expect(names.map((r) => r.name)).toEqual(['S1', 's1', 'S1'])
    expect(() => sqlite.exec(`INSERT INTO study_subject (id, study_id, name) VALUES (4, 1, 'S1')`)).toThrow(/UNIQUE/)
    sqlite.close()
  })

  it('migration 005 aborts when two subjects in a study match after trimming', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (4)')
    createTablesForLaterMigrations(sqlite)
    sqlite.exec(`INSERT INTO study_subject (id, study_id, name) VALUES (1, 1, 'S1'), (2, 1, 'S1 ')`)

    expect(() => evolveOperationalSchema(sqlite)).toThrow(/Merge or rename them first/)
    expect(getRecordedSchemaVersion(sqlite)).toBe(4)
    const names = sqlite.prepare('SELECT name FROM study_subject ORDER BY id').all() as Array<{ name: string }>
    expect(names.map((r) => r.name)).toEqual(['S1', 'S1 '])
    sqlite.close()
  })

  it('migration 006 makes sheet names unique per box but not per bag', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (5)')
    createTablesForLaterMigrations(sqlite)
    sqlite.exec(`INSERT INTO sheet (id, name, box_id, bag_id) VALUES (1, 'S1', 1, NULL), (2, 'S1', NULL, 7), (3, 'S1', NULL, 7)`)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(() => sqlite.exec(`INSERT INTO sheet (id, name, box_id) VALUES (4, 'S1', 1)`)).toThrow(/UNIQUE/)
    sqlite.exec(`INSERT INTO sheet (id, name, bag_id) VALUES (5, 'S1', 7)`)
    sqlite.close()
  })

  it('migration 006 aborts when a box has two sheets with the same name', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (5)')
    createTablesForLaterMigrations(sqlite)
    sqlite.exec(`INSERT INTO sheet (id, name, box_id) VALUES (1, 'S1', 1), (2, 'S1', 1)`)

    expect(() => evolveOperationalSchema(sqlite)).toThrow(/Rename one of them first/)
    expect(getRecordedSchemaVersion(sqlite)).toBe(5)
    sqlite.close()
  })

  it('migration 008 rewrites M/D/YY and M/D/YYYY collection dates as YYYY-MM-DD', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (7)')
    createTablesForLaterMigrations(sqlite)
    const values: Array<[number, string | null]> = [
      [1, '5/7/26'],
      [2, '9/14/20'],
      [3, '12/24/2024'],
      [4, '07/04/2024'],
      [5, '2023-08-21'],
      [6, null],
      [7, '   '],
      [8, ' 3/17/22 '],
      [9, '1970-01-01'],
    ]
    const insert = sqlite.prepare('INSERT INTO specimen (id, specimen_type_id, collection_date) VALUES (?, 1, ?)')
    for (const [id, date] of values) insert.run(id, date)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    const rows = sqlite.prepare('SELECT collection_date AS date FROM specimen ORDER BY id').all() as Array<{ date: string | null }>
    expect(rows.map((r) => r.date)).toEqual([
      '2026-05-07',
      '2020-09-14',
      '2024-12-24',
      '2024-07-04',
      '2023-08-21',
      null,
      null,
      '2022-03-17',
      '1970-01-01',
    ])
    sqlite.close()
  })

  it('migration 008 leaves a collection date it cannot read as it is, converts the rest, and the integrity report lists it', async () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (7)')
    createTablesForLaterMigrations(sqlite)
    const unreadable = ['13/2/2024', '2/30/2024', '2024-02-30', '5/7', '7 Apr 2024', '2024/05/07', '5/7/124', ' 2/30/24 ']
    const insert = sqlite.prepare('INSERT INTO specimen (id, specimen_type_id, collection_date) VALUES (?, 1, ?)')
    insert.run(1, '5/7/26')
    unreadable.forEach((value, i) => insert.run(i + 2, value))
    insert.run(100, ' 12/24/2024 ')

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    const rows = sqlite.prepare('SELECT collection_date AS date FROM specimen ORDER BY id').all() as Array<{ date: string }>
    expect(rows.map((r) => r.date)).toEqual(['2026-05-07', ...unreadable, '2024-12-24'])
    const temp = sqlite.prepare(`SELECT name FROM sqlite_temp_master WHERE name LIKE '__migration_008%'`).all()
    expect(temp).toEqual([])
    const leftovers = await listSpecimensWithNonIsoCollectionDate(drizzle(sqlite, { schema }))
    expect(leftovers).toEqual(unreadable.map((collectionDate, i) => ({ id: i + 2, collectionDate })))
    sqlite.close()
  })

  const SUBJECT_DATE_INDEX = 'idx_specimen_study_subject_type_date'
  const CONTROL_BATCH_DATE_INDEX = 'idx_specimen_control_batch_type_date'

  /**
   * A database created from the version 1 snapshot, which has both unique collection-date
   * indexes, without the ones in `withoutIndexes`. Holds Subjects 1 and 2, control batches 1
   * and 2, and Specimen types 1 to 3.
   */
  function version1Install(withoutIndexes: string[] = []): Database {
    const sqlite = new Database(testDbPath)
    const snapshot = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'initial_schema_v1.sql')
    for (const statement of splitSqlStatements(readFileSync(snapshot, 'utf-8'))) sqlite.exec(statement)
    for (const index of withoutIndexes) sqlite.exec(`DROP INDEX ${index}`)
    const now = '2024-01-01 00:00:00'
    sqlite.exec(`INSERT INTO study (id, title, short_code, is_longitudinal, lead_person, created, last_updated) VALUES (1, 'Study', 'ST', 0, 'Lab', '${now}', '${now}')`)
    sqlite.exec(`INSERT INTO study_subject (id, study_id, name, created, last_updated) VALUES (1, 1, 'S1', '${now}', '${now}'), (2, 1, 'S2', '${now}', '${now}')`)
    sqlite.exec(`INSERT INTO control_definition (id, name, control_type) VALUES (1, 'Control', 'blood')`)
    sqlite.exec(`INSERT INTO control_batch (id, control_definition_id, name) VALUES (1, 1, 'Batch 1'), (2, 1, 'Batch 2')`)
    sqlite.exec(`INSERT INTO specimen_type (id, name, created, last_updated) VALUES (1, 'DBS', '${now}', '${now}'), (2, 'WB', '${now}', '${now}'), (3, 'Plasma', '${now}', '${now}')`)
    return sqlite
  }

  type DatedSpecimen = [id: number, ownerId: number, specimenTypeId: number, collectionDate: string | null]

  function insertSpecimens(sqlite: Database, ownerColumn: string, specimens: DatedSpecimen[]): void {
    const insert = sqlite.prepare(`INSERT INTO specimen (id, ${ownerColumn}, specimen_type_id, collection_date) VALUES (?, ?, ?, ?)`)
    for (const specimen of specimens) insert.run(...specimen)
  }

  function collectionDates(sqlite: Database): Array<[number, string | null]> {
    const rows = sqlite.prepare('SELECT id, collection_date AS date FROM specimen ORDER BY id').all() as Array<{ id: number; date: string | null }>
    return rows.map((r) => [r.id, r.date])
  }

  /** Specimens 5 to 9 collide with nothing: another owner, another Specimen type, another date, and blanks. */
  const NOT_COLLIDING: DatedSpecimen[] = [
    [5, 2, 1, '1/2/24'],
    [6, 1, 3, '1/2/24'],
    [7, 1, 1, ' 3/4/2024 '],
    [8, 1, 1, ''],
    [9, 1, 1, '  '],
  ]
  const NOT_COLLIDING_MIGRATED: Array<[number, string | null]> = [
    [5, '2024-01-02'],
    [6, '2024-01-02'],
    [7, '2024-03-04'],
    [8, null],
    [9, null],
  ]

  for (const [owner, ownerColumn] of [
    ['Subject', 'study_subject_id'],
    ['control batch', 'control_batch_id'],
  ] as const) {
    it(`migration 008 leaves a date as it is when another Specimen of the ${owner} and type already stores its rewrite`, async () => {
      const sqlite = version1Install()
      insertSpecimens(sqlite, ownerColumn, [[1, 1, 1, '2024-01-02'], [2, 1, 1, '1/2/24'], ...NOT_COLLIDING])

      evolveOperationalSchema(sqlite)

      expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
      expect(collectionDates(sqlite)).toEqual([[1, '2024-01-02'], [2, '1/2/24'], ...NOT_COLLIDING_MIGRATED])
      const leftovers = await listSpecimensWithNonIsoCollectionDate(drizzle(sqlite, { schema }))
      expect(leftovers).toEqual([{ id: 2, collectionDate: '1/2/24' }])
      const temp = sqlite.prepare(`SELECT name FROM sqlite_temp_master WHERE name LIKE '__migration_008%'`).all()
      expect(temp).toEqual([])
      sqlite.close()
    })

    it(`migration 008 leaves every date as it is when two Specimens of the ${owner} and type would be rewritten to one date`, async () => {
      const sqlite = version1Install()
      insertSpecimens(sqlite, ownerColumn, [[1, 1, 1, ' 2024-01-02 '], [2, 1, 1, '01/02/2024'], [3, 1, 1, '1/2/24'], ...NOT_COLLIDING])

      evolveOperationalSchema(sqlite)

      expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
      expect(collectionDates(sqlite)).toEqual([[1, ' 2024-01-02 '], [2, '01/02/2024'], [3, '1/2/24'], ...NOT_COLLIDING_MIGRATED])
      const leftovers = await listSpecimensWithNonIsoCollectionDate(drizzle(sqlite, { schema }))
      expect(leftovers).toEqual([
        { id: 1, collectionDate: ' 2024-01-02 ' },
        { id: 2, collectionDate: '01/02/2024' },
        { id: 3, collectionDate: '1/2/24' },
      ])
      sqlite.close()
    })
  }

  /** Spellings of one date on the Specimens of one Subject and type, and of one control batch and type. */
  function insertCollidingSubjectAndControlBatchSpecimens(sqlite: Database): void {
    insertSpecimens(sqlite, 'study_subject_id', [[1, 1, 1, '2024-01-02'], [2, 1, 1, '1/2/24'], [3, 1, 2, ' 2024-01-02 '], [4, 1, 2, '01/02/2024']])
    insertSpecimens(sqlite, 'control_batch_id', [[11, 1, 1, '2024-01-02'], [12, 1, 1, '1/2/24'], [13, 1, 2, ' 2024-01-02 '], [14, 1, 2, '01/02/2024']])
  }

  it('migration 008 rewrites every readable date on a database without the unique collection-date indexes', () => {
    const sqlite = version1Install([SUBJECT_DATE_INDEX, CONTROL_BATCH_DATE_INDEX])
    insertCollidingSubjectAndControlBatchSpecimens(sqlite)
    insertSpecimens(sqlite, 'study_subject_id', NOT_COLLIDING)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(collectionDates(sqlite)).toEqual([
      [1, '2024-01-02'], [2, '2024-01-02'], [3, '2024-01-02'], [4, '2024-01-02'],
      ...NOT_COLLIDING_MIGRATED,
      [11, '2024-01-02'], [12, '2024-01-02'], [13, '2024-01-02'], [14, '2024-01-02'],
    ])
    sqlite.close()
  })

  it('migration 008 skips a rewrite only for the owner whose unique collection-date index exists', () => {
    const sqlite = version1Install([CONTROL_BATCH_DATE_INDEX])
    insertCollidingSubjectAndControlBatchSpecimens(sqlite)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(collectionDates(sqlite)).toEqual([
      [1, '2024-01-02'], [2, '1/2/24'], [3, ' 2024-01-02 '], [4, '01/02/2024'],
      [11, '2024-01-02'], [12, '2024-01-02'], [13, '2024-01-02'], [14, '2024-01-02'],
    ])
    sqlite.close()
  })

  /** The CREATE TABLE text SQLite stored for qpcr_well_result. */
  function qpcrWellResultDdl(sqlite: Database): string {
    const row = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='qpcr_well_result'").get() as
      | { sql: string }
      | null
    return row?.sql ?? ''
  }

  it('names the qPCR well result unique constraint as the Drizzle schema does, fresh or migrated', () => {
    const fresh = new Database(testDbPath)
    evolveOperationalSchema(fresh)
    expect(qpcrWellResultDdl(fresh)).toContain('CONSTRAINT qpcr_well_result_run_well_target_unique UNIQUE')
    fresh.close()
    unlinkSync(testDbPath)

    const migrated = new Database(testDbPath)
    migrated.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    migrated.exec('INSERT INTO schema_version (version) VALUES (6)')
    createTablesForLaterMigrations(migrated)
    evolveOperationalSchema(migrated)
    expect(getRecordedSchemaVersion(migrated)).toBe(CURRENT_SCHEMA_VERSION)
    expect(qpcrWellResultDdl(migrated)).toContain('CONSTRAINT qpcr_well_result_run_well_target_unique UNIQUE')
    migrated.close()
  })

  it('migration 007 leaves an existing qpcr_well_result table and its unnamed UNIQUE as they are', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (6)')
    const existing = `CREATE TABLE qpcr_well_result (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      qpcr_run_id INTEGER NOT NULL,
      well_position TEXT NOT NULL,
      target_name TEXT,
      UNIQUE (qpcr_run_id, well_position, target_name)
    )`
    sqlite.exec(existing)
    createTablesForLaterMigrations(sqlite)

    evolveOperationalSchema(sqlite)

    expect(qpcrWellResultDdl(sqlite)).toBe(existing)
    sqlite.exec(`INSERT INTO qpcr_well_result (qpcr_run_id, well_position, target_name) VALUES (1, 'A01', 'T')`)
    expect(() =>
      sqlite.exec(`INSERT INTO qpcr_well_result (qpcr_run_id, well_position, target_name) VALUES (1, 'A01', 'T')`),
    ).toThrow(/UNIQUE/)
    sqlite.close()
  })

  it('migration 009 drops sessions stored by cookie value and stores sessions by token hash', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (7)')
    createTablesForLaterMigrations(sqlite)
    sqlite.exec(`INSERT INTO users (id, email) VALUES (1, 'a@test.com')`)
    sqlite.exec(`INSERT INTO sessions (id, user_id, expires_at) VALUES ('raw-cookie-value', 1, 9999999999)`)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 })
    const columns = (sqlite.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string; notnull: number }>)
      .map((column) => `${column.name}${column.notnull ? ' NOT NULL' : ''}`)
    expect(columns).toEqual(['id', 'token_hash NOT NULL', 'user_id NOT NULL', 'expires_at NOT NULL'])
    sqlite.exec(`INSERT INTO sessions (id, token_hash, user_id, expires_at) VALUES ('p1', 'h1', 1, 1)`)
    expect(() =>
      sqlite.exec(`INSERT INTO sessions (id, token_hash, user_id, expires_at) VALUES ('p2', 'h1', 1, 1)`),
    ).toThrow(/UNIQUE/)
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN SELECT id FROM sessions WHERE token_hash = 'h1'`)
      .all() as Array<{ detail: string }>
    expect(plan.map((row) => row.detail).join(' ')).toContain('sessions_token_hash_idx')
    sqlite.close()
  })

  /** A database at version 9 with grid tables, ready for migration 010. */
  function databaseBeforeMigration010(): Database {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (9)')
    createTablesForLaterMigrations(sqlite)
    return sqlite
  }

  function positions(sqlite: Database, table: string): Array<[number, string | null]> {
    const rows = sqlite.prepare(`SELECT id, position FROM ${table} ORDER BY id`).all() as Array<{ id: number; position: string | null }>
    return rows.map((r) => [r.id, r.position])
  }

  it('migration 010 strips dashes, clears barcode-shaped and NA positions, and leaves valid ones', () => {
    const sqlite = databaseBeforeMigration010()
    sqlite.exec(`INSERT INTO cryovial_tube (id, collection_id, barcode, position) VALUES
      (1, 790, 'C1', '--A01'), (2, 790, 'C2', '-F02'), (3, 790, 'C3', 'G01'), (4, 84, 'C4', 'NA01'),
      (5, 84, 'C5', 'na05'), (6, 84, NULL, NULL), (7, 84, 'C7', 'b3'), (8, 84, 'C8', ' J10 ')`)
    sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES
      (11, 254, '1145854300', 'A1145854300'), (12, 254, '1106665111', 'A1106665111'), (13, 254, 'MX3', NULL), (14, 1, 'MX4', 'H12')`)
    sqlite.exec(`INSERT INTO static_well (id, collection_id, position) VALUES (21, 1, '-a1')`)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(positions(sqlite, 'cryovial_tube')).toEqual([
      [1, 'A01'], [2, 'F02'], [3, 'G01'], [4, null], [5, null], [6, null], [7, 'B03'], [8, 'J10'],
    ])
    expect(positions(sqlite, 'micronix_tube')).toEqual([[11, null], [12, null], [13, null], [14, 'H12']])
    expect(positions(sqlite, 'static_well')).toEqual([[21, 'A01']])
    const temp = sqlite.prepare(`SELECT name FROM sqlite_temp_master WHERE name LIKE '__migration_010%'`).all()
    expect(temp).toEqual([])
    sqlite.close()
  })

  it('migration 010 leaves a repair that would collide with a stored position as it is, and repairs the rest', () => {
    const sqlite = databaseBeforeMigration010()
    sqlite.exec(`INSERT INTO cryovial_tube (id, collection_id, barcode, position) VALUES (1, 790, 'C1', '--A01'), (2, 790, 'C2', 'A01'), (3, 790, 'C3', '-B01')`)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(positions(sqlite, 'cryovial_tube')).toEqual([[1, '--A01'], [2, 'A01'], [3, 'B01']])
    sqlite.close()
  })

  it('migration 010 leaves every repair that lands in one position as it is, and repairs the rest', () => {
    const sqlite = databaseBeforeMigration010()
    sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (1, 5, 'M1', '--C04'), (3, 5, 'M3', '-d5')`)
    sqlite.exec(`INSERT INTO static_well (id, collection_id, position) VALUES (2, 5, 'c4')`)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(positions(sqlite, 'micronix_tube')).toEqual([[1, '--C04'], [3, 'D05']])
    expect(positions(sqlite, 'static_well')).toEqual([[2, 'c4']])
    sqlite.close()
  })

  it('migration 010 allows a collision of the same position in different Collections', () => {
    const sqlite = databaseBeforeMigration010()
    sqlite.exec(`INSERT INTO cryovial_tube (id, collection_id, barcode, position) VALUES (1, 790, 'C1', '--A01'), (2, 794, 'C2', 'A01')`)

    evolveOperationalSchema(sqlite)

    expect(positions(sqlite, 'cryovial_tube')).toEqual([[1, 'A01'], [2, 'A01']])
    sqlite.close()
  })

  it('migration 010 leaves a position it cannot repair as it is, repairs the rest, and the integrity report lists what is left', async () => {
    const sqlite = databaseBeforeMigration010()
    sqlite.exec(`INSERT INTO cryovial_tube (id, collection_id, barcode, position) VALUES
      (1, 1, 'X1', '--A02'), (2, 1, 'X2', 'K01'), (3, 1, 'X3', '--A11'), (4, 1, 'X4', ' NA01 '), (5, 1, 'X5', '--A03'), (6, 1, 'X6', 'A03')`)
    sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES
      (11, 2, 'M1', 'I01'), (12, 2, 'M2', 'A001'), (13, 2, 'M3', 'hello'), (14, 2, 'M4', 'b7')`)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(positions(sqlite, 'cryovial_tube')).toEqual([[1, 'A02'], [2, 'K01'], [3, '--A11'], [4, null], [5, '--A03'], [6, 'A03']])
    expect(positions(sqlite, 'micronix_tube')).toEqual([[11, 'I01'], [12, 'A001'], [13, 'hello'], [14, 'B07']])
    const temp = sqlite.prepare(`SELECT name FROM sqlite_temp_master WHERE name LIKE '__migration_010%'`).all()
    expect(temp).toEqual([])
    const leftovers = await listContainersWithInvalidGridPosition(drizzle(sqlite, { schema }))
    expect(leftovers).toEqual([
      { id: 11, containerType: 'micronix_tube', collectionId: 2, position: 'I01' },
      { id: 12, containerType: 'micronix_tube', collectionId: 2, position: 'A001' },
      { id: 13, containerType: 'micronix_tube', collectionId: 2, position: 'hello' },
      { id: 2, containerType: 'cryovial_tube', collectionId: 1, position: 'K01' },
      { id: 3, containerType: 'cryovial_tube', collectionId: 1, position: '--A11' },
      { id: 5, containerType: 'cryovial_tube', collectionId: 1, position: '--A03' },
    ])
    sqlite.close()
  })

  /** A database at version 11 with control batches, ready for migration 012. */
  function databaseBeforeMigration012(): Database {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (11)')
    createTablesForLaterMigrations(sqlite)
    const insert = sqlite.prepare('INSERT INTO control_batch (id, control_definition_id, properties) VALUES (?, 1, ?)')
    const object = { legacy_study_id: 94, lead_person: 'Ann', nested: { strains: [1, 2] } }
    insert.run(1, JSON.stringify(object))
    insert.run(2, JSON.stringify(JSON.stringify(object)))
    insert.run(3, null)
    insert.run(4, JSON.stringify(JSON.stringify({})))
    insert.run(5, '{}')
    return sqlite
  }

  function storedProperties(sqlite: Database): Array<[number, string | null, string | null]> {
    const rows = sqlite
      .prepare(`SELECT id, properties, json_type(properties) AS type FROM control_batch ORDER BY id`)
      .all() as Array<{ id: number; properties: string | null; type: string | null }>
    return rows.map((r) => [r.id, r.properties, r.type])
  }

  const MIGRATED_PROPERTIES: Array<[number, string | null, string | null]> = [
    [1, '{"legacy_study_id":94,"lead_person":"Ann","nested":{"strains":[1,2]}}', 'object'],
    [2, '{"legacy_study_id":94,"lead_person":"Ann","nested":{"strains":[1,2]}}', 'object'],
    [3, null, null],
    [4, '{}', 'object'],
    [5, '{}', 'object'],
  ]

  it('migration 012 stores double-encoded control batch properties once and leaves single-encoded ones alone', () => {
    const sqlite = databaseBeforeMigration012()

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(storedProperties(sqlite)).toEqual(MIGRATED_PROPERTIES)
    sqlite.close()
  })

  it('migration 012 changes nothing when run again', () => {
    const sqlite = databaseBeforeMigration012()
    evolveOperationalSchema(sqlite)
    const migration = listNumberedMigrations().find((m) => m.version === 12)
    expect(migration).toBeDefined()

    runSqlMigration(sqlite, 12, migration!.path)

    expect(storedProperties(sqlite)).toEqual(MIGRATED_PROPERTIES)
    sqlite.close()
  })

  it('migration 012 leaves a JSON string property that does not hold an object as it is', () => {
    const sqlite = databaseBeforeMigration012()
    sqlite.prepare('INSERT INTO control_batch (id, control_definition_id, properties) VALUES (6, 1, ?)').run(JSON.stringify('not json {'))
    sqlite.prepare('INSERT INTO control_batch (id, control_definition_id, properties) VALUES (7, 1, ?)').run(JSON.stringify('[1,2]'))

    evolveOperationalSchema(sqlite)

    const rows = storedProperties(sqlite)
    expect(rows.slice(0, 5)).toEqual(MIGRATED_PROPERTIES)
    expect(rows.slice(5)).toEqual([
      [6, '"not json {"', 'text'],
      [7, '"[1,2]"', 'text'],
    ])
    sqlite.close()
  })

  it('migration 013 creates empty oauth_clients, oauth_authorization_codes, and connected_apps tables with hash indexes', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (12)')
    createTablesForLaterMigrations(sqlite)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(13)

    const tables = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('oauth_clients', 'oauth_authorization_codes', 'connected_apps') ORDER BY name`)
      .all() as Array<{ name: string }>
    expect(tables.map((t) => t.name)).toEqual([
      'connected_apps',
      'oauth_authorization_codes',
      'oauth_clients',
    ])

    for (const table of ['oauth_clients', 'oauth_authorization_codes', 'connected_apps']) {
      const count = sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }
      expect(count.n).toBe(0)
    }

    const migration = listNumberedMigrations().find((m) => m.version === 13)
    expect(migration).toBeDefined()
    // Re-running migration 013 must be a safe no-op
    runSqlMigration(sqlite, 13, migration!.path)
    sqlite.close()
  })

  it('migration 014 creates empty transfers table with token_hash unique index and lookup indexes', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (13)')
    createTablesForLaterMigrations(sqlite)
    // Migration 013 tables exist on a v13 database (transfers references connected_apps)
    const m13 = listNumberedMigrations().find((m) => m.version === 13)!
    runSqlMigration(sqlite, 13, m13.path)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(14)

    const table = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'transfers'`)
      .get() as { name: string } | null
    expect(table?.name).toBe('transfers')

    const count = sqlite.prepare('SELECT COUNT(*) AS n FROM transfers').get() as { n: number }
    expect(count.n).toBe(0)

    const indexes = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'transfers' ORDER BY name`)
      .all() as Array<{ name: string }>
    expect(indexes.map((i) => i.name)).toContain('transfers_token_hash_idx')
    expect(indexes.map((i) => i.name)).toContain('transfers_expires_at_idx')

    const migration = listNumberedMigrations().find((m) => m.version === 14)
    expect(migration).toBeDefined()
    // Re-running migration 014 must be a safe no-op
    runSqlMigration(sqlite, 14, migration!.path)
    sqlite.close()
  })

  it('migration 015 creates connected_app_rotated_refresh_tokens and backfills previous_refresh_token_hash', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (14)')
    createTablesForLaterMigrations(sqlite)
    const m13 = listNumberedMigrations().find((m) => m.version === 13)!
    const m14 = listNumberedMigrations().find((m) => m.version === 14)!
    runSqlMigration(sqlite, 13, m13.path)
    runSqlMigration(sqlite, 14, m14.path)

    sqlite.exec(`INSERT INTO users (id, email) VALUES (1, 'a@b.c')`)
    sqlite.exec(`INSERT INTO oauth_clients (id, name, redirect_uris) VALUES ('c1', 'App', '["http://127.0.0.1/cb"]')`)
    sqlite.exec(
      `INSERT INTO connected_apps (id, user_id, client_id, access_token_hash, access_token_expires_at, refresh_token_hash, previous_refresh_token_hash)
       VALUES ('conn_1', 1, 'c1', 'ah1', 9999999999, 'rh2', 'rh1')`,
    )

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(15)

    const rows = sqlite
      .prepare('SELECT token_hash, connected_app_id FROM connected_app_rotated_refresh_tokens')
      .all() as Array<{ token_hash: string; connected_app_id: string }>
    expect(rows).toEqual([{ token_hash: 'rh1', connected_app_id: 'conn_1' }])

    const migration = listNumberedMigrations().find((m) => m.version === 15)
    expect(migration).toBeDefined()
    // Re-running migration 015 must be a safe no-op
    runSqlMigration(sqlite, 15, migration!.path)
    sqlite.close()
  })

  it('migration 016 creates activity_events, activity_event_targets, indexes, and writes activity_tracking_started_at once', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (15)')
    createTablesForLaterMigrations(sqlite)

    evolveOperationalSchema(sqlite)

    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
    expect(CURRENT_SCHEMA_VERSION).toBeGreaterThanOrEqual(16)

    const eventCols = (
      sqlite.prepare('PRAGMA table_info(activity_events)').all() as Array<{ name: string }>
    ).map((col) => col.name)
    expect(eventCols).toEqual([
      'id',
      'occurred_at',
      'category',
      'action',
      'outcome',
      'actor_type',
      'actor_user_id',
      'actor_name',
      'actor_role',
      'channel',
      'connected_app_id',
      'connected_app_name',
      'target_type',
      'target_id',
      'target_label',
      'request_id',
      'summary',
      'redacted_at',
      'redacted_by',
      'count',
    ])

    const targetCols = (
      sqlite.prepare('PRAGMA table_info(activity_event_targets)').all() as Array<{ name: string; pk: number }>
    )
    expect(targetCols.map((c) => c.name)).toEqual(['event_id', 'entity_type', 'entity_id', 'relation'])
    // Composite primary key covers (entity_type, entity_id, event_id, relation)
    expect(targetCols.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name)).toEqual([
      'entity_type',
      'entity_id',
      'event_id',
      'relation',
    ])

    // Foreign keys: connected_app_id must NOT have a foreign key so Connected app pruning works.
    const eventFks = sqlite
      .prepare('PRAGMA foreign_key_list(activity_events)')
      .all() as Array<{ from: string; table: string }>
    expect(eventFks.map((fk) => `${fk.from}->${fk.table}`).sort()).toEqual([
      'actor_user_id->users',
      'redacted_by->users',
    ])

    const targetFks = sqlite
      .prepare('PRAGMA foreign_key_list(activity_event_targets)')
      .all() as Array<{ from: string; table: string; on_delete: string }>
    expect(targetFks).toEqual([
      expect.objectContaining({ from: 'event_id', table: 'activity_events', on_delete: 'CASCADE' }),
    ])

    const eventIndexes = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activity_events' ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((i) => i.name)
    expect(eventIndexes).toEqual([
      'idx_activity_events_action_occurred',
      'idx_activity_events_actor_occurred',
      'idx_activity_events_category_occurred',
      'idx_activity_events_connected_app',
      'idx_activity_events_occurred_at_id',
      'idx_activity_events_request_id',
    ])

    const targetIndexes = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'activity_event_targets' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((i) => i.name)
    expect(targetIndexes).toEqual(['idx_activity_event_targets_event_id'])

    // activity_tracking_started_at is written once as a JSON UTC timestamp string
    const startedRows = sqlite
      .prepare(`SELECT value FROM settings WHERE key = 'activity_tracking_started_at' AND user_id IS NULL`)
      .all() as Array<{ value: string }>
    expect(startedRows).toHaveLength(1)
    const parsedStartedAt = JSON.parse(startedRows[0].value) as string
    expect(parsedStartedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

    // Preserves an existing value and stays single-row when migration 016 is re-run
    sqlite
      .prepare(`UPDATE settings SET value = ? WHERE key = 'activity_tracking_started_at' AND user_id IS NULL`)
      .run(JSON.stringify('2025-01-01 00:00:00'))
    const migration = listNumberedMigrations().find((m) => m.version === 16)
    expect(migration).toBeDefined()
    runSqlMigration(sqlite, 16, migration!.path)

    const afterRerun = sqlite
      .prepare(`SELECT value FROM settings WHERE key = 'activity_tracking_started_at' AND user_id IS NULL`)
      .all() as Array<{ value: string }>
    expect(afterRerun).toHaveLength(1)
    expect(JSON.parse(afterRerun[0].value)).toBe('2025-01-01 00:00:00')
    sqlite.close()
  })

  it('fresh database from initial_schema.sql includes activity tables and activity_tracking_started_at', () => {
    const { sqlite } = openOperationalDatabase(testDbPath)
    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)

    const tables = (
      sqlite
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('activity_events', 'activity_event_targets') ORDER BY name`)
        .all() as Array<{ name: string }>
    ).map((t) => t.name)
    expect(tables).toEqual(['activity_event_targets', 'activity_events'])

    const startedRows = sqlite
      .prepare(`SELECT value FROM settings WHERE key = 'activity_tracking_started_at' AND user_id IS NULL`)
      .all() as Array<{ value: string }>
    expect(startedRows).toHaveLength(1)
    expect(JSON.parse(startedRows[0].value)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    sqlite.close()
  })

  it('migration 017 upgrades a v16 database by adding api_tokens and its indexes idempotently', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (16)')
    sqlite.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT NOT NULL)`)
    createTablesForLaterMigrations(sqlite)

    evolveOperationalSchema(sqlite)
    expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)

    const table = sqlite
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'api_tokens'`)
      .get() as { name: string } | null
    expect(table?.name).toBe('api_tokens')

    const indexes = (
      sqlite
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'api_tokens' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name`,
        )
        .all() as Array<{ name: string }>
    ).map((i) => i.name)
    expect(indexes).toEqual(['api_tokens_created_by_idx', 'api_tokens_token_hash_idx'])

    // Re-running migration 017 stays idempotent
    const migration = listNumberedMigrations().find((m) => m.version === 17)
    expect(migration).toBeDefined()
    runSqlMigration(sqlite, 17, migration!.path)
    expect(getRecordedSchemaVersion(sqlite)).toBe(17)
    sqlite.close()
  })

  describe('migration 018 (nullable Container placement, archive columns)', () => {
    /** A version 1 install brought to version 17 by the numbered migrations, before 018 runs. */
    function openVersion17Database(): Database {
      const sqlite = new Database(testDbPath)
      migrateEmptyDatabaseToVersion(sqlite, 17)
      expect(getRecordedSchemaVersion(sqlite)).toBe(17)
      return sqlite
    }

    /** Seed one stored Container of each type, plus a micronix tube whose plate no longer exists. */
    function seedVersion17Containers(sqlite: Database): void {
      sqlite.exec(`INSERT INTO location (id, name, storage_type_id, path) VALUES (1, 'Freezer', 'freezer', 'Freezer')`)
      sqlite.exec(`INSERT INTO micronix_plate (id, location_id, name, created, last_updated) VALUES (1, 1, 'P1', 'x', 'x')`)
      sqlite.exec(`INSERT INTO cryovial_box (id, location_id, name, created, last_updated) VALUES (1, 1, 'B1', 'x', 'x')`)
      sqlite.exec(`INSERT INTO box (id, location_id, name, created, last_updated) VALUES (1, 1, 'Box1', 'x', 'x')`)
      sqlite.exec(`INSERT INTO sheet (id, name, box_id) VALUES (1, 'S1', 1)`)
      sqlite.exec(`INSERT INTO specimen_type (id, name, created, last_updated) VALUES (1, 'Blood', 'x', 'x')`)
      sqlite.exec(`INSERT INTO study (id, title, short_code, is_longitudinal, lead_person, created, last_updated)
        VALUES (1, 'Study', 'ST', 0, 'Lead', 'x', 'x')`)
      sqlite.exec(`INSERT INTO study_subject (id, study_id, name, created, last_updated) VALUES (1, 1, 'S-1', 'x', 'x')`)
      sqlite.exec(`INSERT INTO specimen (id, study_subject_id, specimen_type_id) VALUES (1, 1, 1)`)
      sqlite.exec(`INSERT INTO unit (id, symbol, name, category) VALUES (1, 'uL', 'microliter', 'volume')`)
      for (const id of [1, 2, 3, 4, 5]) {
        sqlite.exec(`INSERT INTO storage_container (id, specimen_id, unit_id) VALUES (${id}, 1, 1)`)
      }
      sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (1, 1, 'M1', 'A01')`)
      sqlite.exec(`INSERT INTO cryovial_tube (id, collection_id, barcode, position) VALUES (2, 1, 'C1', 'B02')`)
      sqlite.exec(`INSERT INTO static_well (id, collection_id, position) VALUES (3, 1, 'C03')`)
      sqlite.exec(`INSERT INTO paper (id, sheet_id, sublabel) VALUES (4, 1, 'spot-1')`)
      // A legacy install can hold a tube whose plate row is gone.
      sqlite.exec('PRAGMA foreign_keys = OFF')
      sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (5, 999, 'M-DANGLING', NULL)`)
      sqlite.exec('PRAGMA foreign_keys = ON')
    }

    const subtypeIndexNames = (sqlite: Database) =>
      (
        sqlite
          .prepare(
            `SELECT name FROM sqlite_master WHERE type = 'index'
             AND tbl_name IN ('micronix_tube', 'cryovial_tube', 'static_well', 'paper') ORDER BY name`,
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name)

    it('upgrades a v17 database with a dangling collection_id, keeping every row and all 12 subtype indexes', () => {
      const sqlite = openVersion17Database()
      seedVersion17Containers(sqlite)
      const indexesBefore = subtypeIndexNames(sqlite)
      expect(indexesBefore).toHaveLength(12)

      evolveOperationalSchema(sqlite)

      expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
      expect(sqlite.prepare('SELECT id, collection_id, barcode, position FROM micronix_tube ORDER BY id').all()).toEqual([
        { id: 1, collection_id: 1, barcode: 'M1', position: 'A01' },
        { id: 5, collection_id: 999, barcode: 'M-DANGLING', position: null },
      ])
      expect(sqlite.prepare('SELECT id, collection_id, barcode, position FROM cryovial_tube').all()).toEqual([
        { id: 2, collection_id: 1, barcode: 'C1', position: 'B02' },
      ])
      expect(sqlite.prepare('SELECT id, collection_id, position FROM static_well').all()).toEqual([
        { id: 3, collection_id: 1, position: 'C03' },
      ])
      expect(sqlite.prepare('SELECT id, sheet_id, sublabel FROM paper').all()).toEqual([
        { id: 4, sheet_id: 1, sublabel: 'spot-1' },
      ])
      expect(subtypeIndexNames(sqlite)).toEqual(indexesBefore)
      sqlite.close()
    })

    it('makes the subtype Collection columns nullable and adds the archive columns to storage_container', () => {
      const sqlite = openVersion17Database()
      evolveOperationalSchema(sqlite)

      const notNull = (table: string, column: string) =>
        (sqlite.prepare(`SELECT "notnull" AS n FROM pragma_table_info('${table}') WHERE name = ?`).get(column) as { n: number }).n
      expect(notNull('micronix_tube', 'collection_id')).toBe(0)
      expect(notNull('cryovial_tube', 'collection_id')).toBe(0)
      expect(notNull('static_well', 'collection_id')).toBe(0)
      expect(notNull('paper', 'sheet_id')).toBe(0)

      const containerColumns = (
        sqlite.prepare(`SELECT name FROM pragma_table_info('storage_container')`).all() as Array<{ name: string }>
      ).map((row) => row.name)
      expect(containerColumns).toEqual(
        expect.arrayContaining([
          'archived_at',
          'archived_by',
          'archive_reason',
          'archived_from_collection_type',
          'archived_from_collection_id',
          'archived_from_collection_name',
          'archived_from_position',
          'archived_from_location_path',
        ]),
      )
      const containerForeignKeys = sqlite
        .prepare(`SELECT "from", "table" FROM pragma_foreign_key_list('storage_container')`)
        .all() as Array<{ from: string; table: string }>
      expect(containerForeignKeys).toContainEqual({ from: 'archived_by', table: 'users' })
      // The snapshot names a Collection without a foreign key, so the Collection can be deleted.
      expect(containerForeignKeys.map((fk) => fk.from)).not.toContain('archived_from_collection_id')

      const archivedIndex = sqlite
        .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'storage_container_archived_at_idx'`)
        .get() as { sql: string } | null
      expect(archivedIndex?.sql).toContain('WHERE archived_at IS NOT NULL')
      sqlite.close()
    })

    it.each([
      ['micronix_tube', `INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (10, NULL, 'M10', ?)`],
      ['cryovial_tube', `INSERT INTO cryovial_tube (id, collection_id, barcode, position) VALUES (10, NULL, 'C10', ?)`],
      ['static_well', `INSERT INTO static_well (id, collection_id, position) VALUES (10, NULL, ?)`],
    ])('%s rejects a Grid position without a Collection and accepts a Container with neither', (_table, insert) => {
      const sqlite = openVersion17Database()
      seedVersion17Containers(sqlite)
      evolveOperationalSchema(sqlite)
      sqlite.exec(`INSERT INTO storage_container (id, specimen_id, unit_id) VALUES (10, 1, 1)`)

      expect(() => sqlite.prepare(insert).run('A01')).toThrow(/CHECK constraint failed/)
      expect(() => sqlite.prepare(insert).run(null)).not.toThrow()
      sqlite.close()
    })

    it('fresh databases from initial_schema.sql enforce the same Grid position CHECK', () => {
      const { sqlite } = openOperationalDatabase(testDbPath)
      for (const table of ['micronix_tube', 'cryovial_tube', 'static_well']) {
        const tableSql = (
          sqlite.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as { sql: string }
        ).sql
        expect(tableSql.replace(/\s+/g, ' ')).toContain('CHECK (collection_id IS NOT NULL OR position IS NULL)')
      }
      sqlite.close()
    })
  })

  describe('migration 019 (External Location flag)', () => {
    it('upgrades a v18 database by adding location.is_external, 0 on every existing Location', () => {
      const sqlite = new Database(testDbPath)
      migrateEmptyDatabaseToVersion(sqlite, 18)
      expect(getRecordedSchemaVersion(sqlite)).toBe(18)
      sqlite.exec(`INSERT INTO location (id, name, storage_type_id, path) VALUES (1, 'Freezer', 'freezer', 'Freezer')`)
      sqlite.exec(`INSERT INTO location (id, parent_id, name, path) VALUES (2, 1, 'Shelf', 'Freezer → Shelf')`)

      evolveOperationalSchema(sqlite)

      expect(getRecordedSchemaVersion(sqlite)).toBe(CURRENT_SCHEMA_VERSION)
      const column = sqlite
        .prepare(`SELECT type, "notnull" AS required, dflt_value AS dflt FROM pragma_table_info('location') WHERE name = 'is_external'`)
        .get() as { type: string; required: number; dflt: string } | null
      expect(column).toEqual({ type: 'INTEGER', required: 1, dflt: '0' })
      expect(sqlite.prepare('SELECT id, is_external FROM location ORDER BY id').all()).toEqual([
        { id: 1, is_external: 0 },
        { id: 2, is_external: 0 },
      ])
      sqlite.close()
    })
  })

  it('fail-hard: invalid migration leaves schema_version unchanged', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (1)')

    expect(() =>
      runSqlMigrationStatements(sqlite, 99, 'NOT VALID SQL SYNTAX HERE;'),
    ).toThrow(SchemaMigrationError)

    expect(getRecordedSchemaVersion(sqlite)).toBe(1)
    sqlite.close()
  })

  it('SchemaMigrationError includes migration version', () => {
    const sqlite = new Database(testDbPath)
    sqlite.exec('CREATE TABLE schema_version (version INTEGER NOT NULL)')
    sqlite.exec('INSERT INTO schema_version (version) VALUES (1)')

    try {
      runSqlMigrationStatements(sqlite, 42, 'BOGUS;')
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaMigrationError)
      expect((error as SchemaMigrationError).migrationVersion).toBe(42)
      expect((error as Error).message).toContain('42')
    }
    sqlite.close()
  })
})

describe('database client module', () => {
  it('does not export a module-level database singleton', async () => {
    const clientModule = await import('../client')
    expect(clientModule).not.toHaveProperty('db')
    expect(clientModule).not.toHaveProperty('sqlite')
    expect(typeof clientModule.openOperationalDatabase).toBe('function')
  })
})
