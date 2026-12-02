import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Database } from 'bun:sqlite'
import { resolve } from 'path'
import { applyInitialSchema } from '../../apply-initial-schema'
import { loadDataFix, runDataFix } from '../../data-fix'
import { getMonorepoRoot } from '../../open'
import { checkDatabaseIntegrity } from '../../../scripts/check-integrity'

/**
 * The EPPIcenter lab's one-time conversion of legacy `Archived` tags and the `Archived freezer`
 * root Location to Container custody (ADR 0015, #184) and External Locations (#185).
 */

const FIX = loadDataFix(resolve(getMonorepoRoot(), 'ops/data-fixes/2026-12-01-eppicenter-archive-custody.sql'))

function applyFix(sqlite: Database): ReturnType<typeof runDataFix> {
  return runDataFix(sqlite, FIX)
}

const NOW = '2024-07-01 22:33:38'

function productionShapedDatabase(): Database {
  const sqlite = new Database(':memory:')
  sqlite.exec('PRAGMA foreign_keys = ON')
  applyInitialSchema(sqlite)

  sqlite.exec(`INSERT INTO study (id, title, short_code, is_longitudinal, lead_person, created, last_updated)
    VALUES (3, 'Controls', 'CTRL', 0, 'Lab', '${NOW}', '${NOW}')`)
  sqlite.exec(`INSERT INTO study_subject (id, study_id, name, created, last_updated)
    VALUES (66537, 3, '3D7_0.05', '${NOW}', '${NOW}')`)
  sqlite.exec(`INSERT INTO specimen_type (id, name, created, last_updated)
    VALUES (1, 'DNA', '${NOW}', '${NOW}')`)
  sqlite.exec(`INSERT INTO specimen (id, study_subject_id, specimen_type_id, collection_date, created, last_updated)
    VALUES (10, 66537, 1, '2024-01-01', '${NOW}', '${NOW}')`)
  sqlite.exec(`INSERT INTO unit (id, symbol, name, category)
    VALUES (5, 'uL', 'microliter', 'volume')`)
  sqlite.exec(`INSERT INTO storage_type (id, name) VALUES (1, 'Freezer')`)

  sqlite.exec(`INSERT INTO location (id, parent_id, name, path, storage_type_id) VALUES
    (1, NULL, 'Archived freezer', 'Archived freezer', 1),
    (103, 1, 'DBS', 'Archived freezer → DBS', NULL),
    (2090, 103, 'Returned to collaborator', 'Archived freezer → DBS → Returned to collaborator', NULL),
    (10, NULL, 'Ron', 'Ron', 1),
    (107, 10, 'Basket59', 'Ron → Shelf 5 → Basket59', NULL),
    (4, NULL, 'DBSatRT', 'DBSatRT', 1),
    (40, 4, 'A', 'DBSatRT → DBSBOX1 → A', NULL)`)

  sqlite.exec(`INSERT INTO tag (id, name) VALUES
    (1, 'Bad'),
    (2, 'Missing'),
    (3, 'Shipped'),
    (4, 'Archived')`)

  sqlite.exec(`INSERT INTO micronix_plate (id, location_id, name, created, last_updated) VALUES
    (1761, 107, 'EXVIVO-27', '${NOW}', '${NOW}'),
    (210, 107, 'Zarchived 901', '${NOW}', '${NOW}')`)
  sqlite.exec(`INSERT INTO cryovial_box (id, location_id, name, created, last_updated) VALUES
    (900, 107, 'Cryo Box 1', '${NOW}', '${NOW}')`)
  sqlite.exec(`INSERT INTO box (id, location_id, name, created, last_updated) VALUES
    (2879, 40, 'Consolidated DBS Box - 514', '${NOW}', '${NOW}')`)
  sqlite.exec(`INSERT INTO bag (id, location_id, name, created, last_updated) VALUES
    (442, 2090, 'E8Zm 2nd DBS Amy courier', '${NOW}', '${NOW}')`)
  sqlite.exec(`INSERT INTO sheet (id, name, box_id, bag_id) VALUES
    (160, '2058336', 2879, NULL),
    (161, 'BAG-SHEET-1', NULL, 442)`)

  return sqlite
}

function addContainer(
  sqlite: Database,
  id: number,
  options: { remaining?: number; lastUpdated?: string; tags?: number[] } = {},
): void {
  const ts = options.lastUpdated ?? NOW
  sqlite
    .prepare(
      `INSERT INTO storage_container (id, specimen_id, total_quantity, remaining_quantity, unit_id, created, last_updated)
       VALUES (?, 10, 1.0, ?, 5, ?, ?)`,
    )
    .run(id, options.remaining ?? 0, ts, ts)
  for (const tagId of options.tags ?? []) {
    sqlite.prepare(`INSERT INTO storage_container_tag (storage_container_id, tag_id) VALUES (?, ?)`).run(id, tagId)
  }
}

function seedProductionRows(sqlite: Database): void {
  // 1. Micronix tube: Archived only (placed)
  addContainer(sqlite, 1001, { remaining: 0, lastUpdated: '2024-09-23 22:10:51', tags: [4] })
  sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (1001, 210, 'M-1001', 'A01')`)

  // 2. Micronix tube: Archived + Shipped (unplaced)
  addContainer(sqlite, 1002, { remaining: 0, lastUpdated: '2024-07-01 22:33:38', tags: [4, 3] })
  sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (1002, 1761, 'M-1002', NULL)`)

  // 3. Micronix tube: Archived + Missing (unplaced)
  addContainer(sqlite, 1003, { remaining: 0, lastUpdated: '2024-07-12 10:00:00', tags: [4, 2] })
  sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (1003, 1761, 'M-1003', NULL)`)

  // 4. Cryovial tube: Archived + Bad (unplaced)
  addContainer(sqlite, 1004, { remaining: 0, lastUpdated: '2025-01-15 08:00:00', tags: [4, 1] })
  sqlite.exec(`INSERT INTO cryovial_tube (id, collection_id, barcode, position) VALUES (1004, 900, 'C-1004', NULL)`)

  // 5. Paper in a box: Archived only
  addContainer(sqlite, 1005, { remaining: 0, lastUpdated: '2024-09-25 18:42:17', tags: [4] })
  sqlite.exec(`INSERT INTO paper (id, sheet_id, sublabel) VALUES (1005, 160, 'spot-1')`)

  // 6. Active untagged containers that must NOT be archived (including qty=0 exhausted tube and bag 442 paper)
  addContainer(sqlite, 2001, { remaining: 1.0 })
  sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (2001, 1761, 'M-ACTIVE', 'B02')`)

  addContainer(sqlite, 2002, { remaining: 0 })
  sqlite.exec(`INSERT INTO micronix_tube (id, collection_id, barcode, position) VALUES (2002, 1761, 'M-EXHAUSTED', 'B03')`)

  addContainer(sqlite, 2003, { remaining: 1.0 })
  sqlite.exec(`INSERT INTO paper (id, sheet_id, sublabel) VALUES (2003, 161, 'returned-spot')`)
}

describe('EPPIcenter legacy archive-tag & external-location data fix (2026-12-01)', () => {
  let sqlite: Database

  beforeEach(() => {
    sqlite = productionShapedDatabase()
  })

  afterEach(() => {
    sqlite.close()
  })

  it('archives all Archived-tagged containers with placement snapshots and mapped reasons, drops retired tags, and marks Archived freezer external', () => {
    seedProductionRows(sqlite)

    const result = applyFix(sqlite)
    expect(result.status).toBe('applied')

    // All 5 archived containers have expected metadata & snapshots
    const archivedRows = sqlite
      .prepare(
        `SELECT id, archived_at, archived_by, archive_reason,
                archived_from_collection_type, archived_from_collection_id, archived_from_collection_name,
                archived_from_position, archived_from_location_path
         FROM storage_container
         WHERE archived_at IS NOT NULL
         ORDER BY id`,
      )
      .all()

    expect(archivedRows).toEqual([
      {
        id: 1001,
        archived_at: '2024-09-23 22:10:51',
        archived_by: null,
        archive_reason: null,
        archived_from_collection_type: 'micronix_plate',
        archived_from_collection_id: 210,
        archived_from_collection_name: 'Zarchived 901',
        archived_from_position: 'A01',
        archived_from_location_path: 'Ron → Shelf 5 → Basket59',
      },
      {
        id: 1002,
        archived_at: '2024-07-01 22:33:38',
        archived_by: null,
        archive_reason: 'shipped',
        archived_from_collection_type: 'micronix_plate',
        archived_from_collection_id: 1761,
        archived_from_collection_name: 'EXVIVO-27',
        archived_from_position: null,
        archived_from_location_path: 'Ron → Shelf 5 → Basket59',
      },
      {
        id: 1003,
        archived_at: '2024-07-12 10:00:00',
        archived_by: null,
        archive_reason: 'lost',
        archived_from_collection_type: 'micronix_plate',
        archived_from_collection_id: 1761,
        archived_from_collection_name: 'EXVIVO-27',
        archived_from_position: null,
        archived_from_location_path: 'Ron → Shelf 5 → Basket59',
      },
      {
        id: 1004,
        archived_at: '2025-01-15 08:00:00',
        archived_by: null,
        archive_reason: 'other',
        archived_from_collection_type: 'cryovial_box',
        archived_from_collection_id: 900,
        archived_from_collection_name: 'Cryo Box 1',
        archived_from_position: null,
        archived_from_location_path: 'Ron → Shelf 5 → Basket59',
      },
      {
        id: 1005,
        archived_at: '2024-09-25 18:42:17',
        archived_by: null,
        archive_reason: null,
        archived_from_collection_type: 'sheet',
        archived_from_collection_id: 160,
        archived_from_collection_name: '2058336',
        archived_from_position: null,
        archived_from_location_path: 'DBSatRT → DBSBOX1 → A → Consolidated DBS Box - 514',
      },
    ])

    // Subtype rows detached for archived containers, untouched for active/exhausted ones
    expect(
      sqlite.prepare('SELECT id, collection_id, position FROM micronix_tube ORDER BY id').all(),
    ).toEqual([
      { id: 1001, collection_id: null, position: null },
      { id: 1002, collection_id: null, position: null },
      { id: 1003, collection_id: null, position: null },
      { id: 2001, collection_id: 1761, position: 'B02' },
      { id: 2002, collection_id: 1761, position: 'B03' },
    ])
    expect(
      sqlite.prepare('SELECT id, collection_id, position FROM cryovial_tube ORDER BY id').all(),
    ).toEqual([{ id: 1004, collection_id: null, position: null }])
    expect(sqlite.prepare('SELECT id, sheet_id FROM paper ORDER BY id').all()).toEqual([
      { id: 1005, sheet_id: null },
      { id: 2003, sheet_id: 161 },
    ])

    // Legacy tags 2, 3, 4 removed; Bad (1) kept with its link on 1004
    expect(sqlite.prepare('SELECT id, name FROM tag ORDER BY id').all()).toEqual([{ id: 1, name: 'Bad' }])
    expect(sqlite.prepare('SELECT storage_container_id, tag_id FROM storage_container_tag').all()).toEqual([
      { storage_container_id: 1004, tag_id: 1 },
    ])

    // Root Location 1 marked External; all other locations stay 0
    expect(sqlite.prepare('SELECT id, is_external FROM location WHERE is_external = 1').all()).toEqual([
      { id: 1, is_external: 1 },
    ])

    // Passes all FK and integrity checks (including custody & external-location invariants)
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    const report = checkDatabaseIntegrity(sqlite)
    expect(report.totalIssues).toBe(0)

    // Idempotent second run
    expect(applyFix(sqlite).status).toBe('already-applied')
  })

  const notEppicenter: Array<[string, (db: Database) => void]> = [
    ['Subject 66537 has another name', (db) => db.exec(`UPDATE study_subject SET name = 'Other' WHERE id = 66537`)],
    ['plate 1761 has another name', (db) => db.exec(`UPDATE micronix_plate SET name = 'Other' WHERE id = 1761`)],
    ['Location 1 is not named Archived freezer', (db) => db.exec(`UPDATE location SET name = 'Other' WHERE id = 1`)],
    ['Location 1 is no longer a root Location', (db) => db.exec(`UPDATE location SET parent_id = 10, storage_type_id = NULL WHERE id = 1`)],
    ['Tag 4 is not named Archived', (db) => db.exec(`UPDATE tag SET name = 'Other' WHERE id = 4`)],
  ]

  for (const [situation, change] of notEppicenter) {
    it(`aborts, changing nothing, when ${situation}`, () => {
      seedProductionRows(sqlite)
      change(sqlite)
      const before = sqlite.serialize()

      expect(() => applyFix(sqlite)).toThrow(/not the EPPIcenter database/)
      expect(Buffer.from(sqlite.serialize()).equals(Buffer.from(before))).toBe(true)
    })
  }

  const reviewAborts: Array<[string, (db: Database) => void, RegExp]> = [
    [
      'a Shipped-tagged container does not carry the Archived tag',
      (db) => db.exec(`INSERT INTO storage_container_tag (storage_container_id, tag_id) VALUES (2001, 3)`),
      /Shipped.*Missing.*without the Archived/,
    ],
    [
      'a Missing-tagged container does not carry the Archived tag',
      (db) => db.exec(`INSERT INTO storage_container_tag (storage_container_id, tag_id) VALUES (2001, 2)`),
      /Shipped.*Missing.*without the Archived/,
    ],
    [
      'an Archived-tagged container has conflicting secondary tags',
      (db) => db.exec(`INSERT INTO storage_container_tag (storage_container_id, tag_id) VALUES (1002, 1)`),
      /carries more than one of Shipped/,
    ],
    [
      'an Archived-tagged container still has remaining_quantity > 0',
      (db) => db.exec(`UPDATE storage_container SET remaining_quantity = 0.5 WHERE id = 1001`),
      /remaining_quantity > 0/,
    ],
    [
      'an Archived-tagged container is already archived',
      (db) =>
        db.exec(
          `UPDATE storage_container SET archived_at = '${NOW}' WHERE id = 1001;
           UPDATE micronix_tube SET collection_id = NULL, position = NULL WHERE id = 1001`,
        ),
      /already archived/,
    ],
    [
      'an Archived-tagged container has no typed subtype row',
      (db) => {
        addContainer(db, 1099, { remaining: 0, tags: [4] })
      },
      /no typed subtype/,
    ],
  ]

  for (const [situation, change, pattern] of reviewAborts) {
    it(`aborts, changing nothing, when ${situation}`, () => {
      seedProductionRows(sqlite)
      change(sqlite)
      const before = sqlite.serialize()

      expect(() => applyFix(sqlite)).toThrow(pattern)
      expect(Buffer.from(sqlite.serialize()).equals(Buffer.from(before))).toBe(true)
    })
  }
})
