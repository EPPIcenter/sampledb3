import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database as DrizzleDatabase } from '../../db/client'
import { setupTestDatabase, cleanupTestDatabase } from '../../__tests__/helpers/db-setup'
import { withForeignKeysDisabled } from '../../db/apply-initial-schema'
import { migrateEmptyDatabaseToVersion } from '../../db/__tests__/fixtures/database-at-version'
import { createTestUser } from '../../__tests__/helpers/auth-helpers'
import {
  createTestArchivedContainer,
  createTestBox,
  createTestCryovialBox,
  createTestCryovialTube,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestPaper,
  createTestSheet,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStaticWell,
  createTestStorageContainer,
  createTestStorageType,
  createTestUnit,
} from '../../__tests__/helpers/factories'
import { cryovialTube, micronixTube, paper, staticWell, storageContainer } from '../../db/schema'
import { eq } from 'drizzle-orm'
import { checkDatabaseIntegrity } from '../check-integrity'

describe('checkDatabaseIntegrity', () => {
  let sqlite: SQLiteDatabase
  let db: DrizzleDatabase

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    sqlite = setup.sqlite
    db = setup.db
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  it('reports a clean database as clean', () => {
    expect(checkDatabaseIntegrity(sqlite).totalIssues).toBe(0)
  })

  it('reports orphaned tag links, which have no id column', async () => {
    await withForeignKeysDisabled(sqlite, () => {
      sqlite.exec('INSERT INTO storage_container_tag (storage_container_id, tag_id) VALUES (999, 998)')
    })

    const tables = checkDatabaseIntegrity(sqlite).issues.map((issue) => `${issue.table}.${issue.column}`)
    expect(tables).toContain('storage_container_tag.storage_container_id')
    expect(tables).toContain('storage_container_tag.tag_id')
  })

  it('reports qPCR wells pointing at missing containers', async () => {
    await withForeignKeysDisabled(sqlite, () => {
      sqlite.exec(`INSERT INTO qpcr_experiment_well (qpcr_experiment_id, well_position, storage_container_id) VALUES (999, 'A01', 998)`)
    })

    const tables = checkDatabaseIntegrity(sqlite).issues.map((issue) => `${issue.table}.${issue.column}`)
    expect(tables).toContain('qpcr_experiment_well.qpcr_experiment_id')
    expect(tables).toContain('qpcr_experiment_well.storage_container_id')
  })

  it('reports zero issues for legitimate Archived containers of every subtype', async () => {
    const user = await createTestUser(db, { email: 'arch@test.com', name: 'Archiver', password: 'password123', role: 'member' })
    const specType = await createTestSpecimenType(db, { name: 'STCheckArch' })
    const spec = await createTestSpecimen(db, specType.id)
    const unit = await createTestUnit(db, { symbol: 'uL-ca', name: 'microliter ca', category: 'volume' })

    await createTestArchivedContainer(db, {
      containerType: 'micronix_tube',
      barcode: 'CHK-ARCH-MX',
      specimenId: spec.id,
      unitId: unit.id,
      archivedBy: user.id,
      archiveReason: 'consumed',
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: 88888, // deleted plate — snapshot has no FK
        collectionName: 'OldPlate',
        position: 'A01',
        locationPath: 'Freezer 1',
      },
    })
    await createTestArchivedContainer(db, {
      containerType: 'cryovial_tube',
      barcode: 'CHK-ARCH-CV',
      specimenId: spec.id,
      unitId: unit.id,
      archivedBy: user.id,
      archiveReason: 'discarded',
      lastPlacement: { collectionType: 'cryovial_box', collectionId: 88887, collectionName: 'OldBox', position: 'B02' },
    })
    await createTestArchivedContainer(db, {
      containerType: 'static_well',
      specimenId: spec.id,
      unitId: unit.id,
      archivedBy: user.id,
      archiveReason: 'damaged',
    })
    await createTestArchivedContainer(db, {
      containerType: 'paper',
      sublabel: 'SPOT-CHK',
      specimenId: spec.id,
      unitId: unit.id,
      archivedBy: user.id,
      archiveReason: 'lost',
      lastPlacement: { collectionType: 'sheet', collectionId: 88886, collectionName: 'OldSheet' },
    })

    const report = checkDatabaseIntegrity(sqlite)
    expect(report.totalIssues).toBe(0)
    expect(report.issues).toEqual([])
  })

  it('reports Archived containers that still have a Collection or Grid position across all subtypes', async () => {
    const storageType = await createTestStorageType(db, { name: 'ShelfCI1', description: '' })
    const loc = await createTestLocation(db, { name: 'LocCI1', storageTypeId: String(storageType.id), canContainCollections: true })
    const plate = await createTestMicronixPlate(db, { name: 'PlateCI1', locationId: loc.id })
    const cvBox = await createTestCryovialBox(db, { name: 'BoxCI1', locationId: loc.id })
    const paperBox = await createTestBox(db, { name: 'PaperBoxCI1', locationId: loc.id })
    const sheetRec = await createTestSheet(db, { name: 'SheetCI1', boxId: paperBox.id })
    const specType = await createTestSpecimenType(db, { name: 'STCI1' })
    const spec = await createTestSpecimen(db, specType.id)
    const unit = await createTestUnit(db, { symbol: 'uL-ci1', name: 'microliter ci1', category: 'volume' })
    const archivedAt = '2026-01-15 10:00:00'

    const mx = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await createTestMicronixTube(db, { containerId: mx.id, collectionId: plate.id, barcode: 'CI-MX-1', position: 'A01' })
    await db.update(storageContainer).set({ archivedAt }).where(eq(storageContainer.id, mx.id))

    const mxPosOnly = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    sqlite.exec('PRAGMA ignore_check_constraints = ON')
    try {
      await db.insert(micronixTube).values({ id: mxPosOnly.id, collectionId: null, barcode: 'CI-MX-POS', position: 'B02' })
    } finally {
      sqlite.exec('PRAGMA ignore_check_constraints = OFF')
    }
    await db.update(storageContainer).set({ archivedAt }).where(eq(storageContainer.id, mxPosOnly.id))

    const cv = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await createTestCryovialTube(db, { containerId: cv.id, collectionId: cvBox.id, barcode: 'CI-CV-1', position: null })
    await db.update(storageContainer).set({ archivedAt }).where(eq(storageContainer.id, cv.id))

    const sw = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await createTestStaticWell(db, { containerId: sw.id, collectionId: plate.id, position: 'C03' })
    await db.update(storageContainer).set({ archivedAt }).where(eq(storageContainer.id, sw.id))

    const pp = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await createTestPaper(db, { containerId: pp.id, sheetId: sheetRec.id })
    await db.update(storageContainer).set({ archivedAt }).where(eq(storageContainer.id, pp.id))

    const report = checkDatabaseIntegrity(sqlite)
    const byKey = new Map(report.issues.map((i) => [`${i.table}.${i.column}`, i]))
    expect(byKey.get('micronix_tube.archived_with_placement')?.orphanedIds).toEqual([mx.id, mxPosOnly.id])
    expect(byKey.get('cryovial_tube.archived_with_placement')?.orphanedIds).toEqual([cv.id])
    expect(byKey.get('static_well.archived_with_placement')?.orphanedIds).toEqual([sw.id])
    expect(byKey.get('paper.archived_with_placement')?.orphanedIds).toEqual([pp.id])
  })

  it('reports non-archived typed Containers with no Collection across all subtypes and skips untyped containers', async () => {
    const specType = await createTestSpecimenType(db, { name: 'STCI2' })
    const spec = await createTestSpecimen(db, specType.id)
    const unit = await createTestUnit(db, { symbol: 'uL-ci2', name: 'microliter ci2', category: 'volume' })

    const mx = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await db.insert(micronixTube).values({ id: mx.id, collectionId: null, barcode: 'CI-UNARCH-MX', position: null })

    const cv = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await db.insert(cryovialTube).values({ id: cv.id, collectionId: null, barcode: 'CI-UNARCH-CV', position: null })

    const sw = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await db.insert(staticWell).values({ id: sw.id, collectionId: null, position: null })

    const pp = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await db.insert(paper).values({ id: pp.id, sheetId: null, sublabel: 'CI-UNARCH-PP' })

    // Untyped container (no subtype row) should not be flagged under unarchived_without_collection
    await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })

    const report = checkDatabaseIntegrity(sqlite)
    const byKey = new Map(report.issues.map((i) => [`${i.table}.${i.column}`, i]))
    expect(byKey.get('micronix_tube.unarchived_without_collection')?.orphanedIds).toEqual([mx.id])
    expect(byKey.get('cryovial_tube.unarchived_without_collection')?.orphanedIds).toEqual([cv.id])
    expect(byKey.get('static_well.unarchived_without_collection')?.orphanedIds).toEqual([sw.id])
    expect(byKey.get('paper.unarchived_without_collection')?.orphanedIds).toEqual([pp.id])
  })

  it('reports non-archived Containers carrying stale archive metadata and dangling archived_by references', async () => {
    const user = await createTestUser(db, { email: 'stale@test.com', name: 'Stale', password: 'password123', role: 'member' })
    const specType = await createTestSpecimenType(db, { name: 'STCI3' })
    const spec = await createTestSpecimen(db, specType.id)
    const unit = await createTestUnit(db, { symbol: 'uL-ci3', name: 'microliter ci3', category: 'volume' })

    const staleReason = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await db.update(storageContainer).set({ archiveReason: 'lost' }).where(eq(storageContainer.id, staleReason.id))

    const staleBy = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await db.update(storageContainer).set({ archivedBy: user.id }).where(eq(storageContainer.id, staleBy.id))

    const staleSnap = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unit.id })
    await db
      .update(storageContainer)
      .set({ archivedFromCollectionName: 'StalePlate' })
      .where(eq(storageContainer.id, staleSnap.id))

    const danglingArchivedBy = await createTestArchivedContainer(db, {
      containerType: 'micronix_tube',
      barcode: 'CI-DANGLE-BY',
      specimenId: spec.id,
      unitId: unit.id,
    })
    await withForeignKeysDisabled(sqlite, async () => {
      await db.update(storageContainer).set({ archivedBy: 99999 }).where(eq(storageContainer.id, danglingArchivedBy.id))
    })

    const report = checkDatabaseIntegrity(sqlite)
    const byKey = new Map(report.issues.map((i) => [`${i.table}.${i.column}`, i]))
    expect(byKey.get('storage_container.stale_archive_metadata')?.orphanedIds).toEqual([
      staleReason.id,
      staleBy.id,
      staleSnap.id,
    ])
    expect(byKey.get('storage_container.archived_by')?.orphanedIds).toEqual([danglingArchivedBy.id])
  })

  it('reports non-root Locations with is_external = 1 and ignores root External Locations and valid children', async () => {
    const storageType = await createTestStorageType(db, { name: 'ExtCI', description: '' })
    const onSiteRoot = await createTestLocation(db, {
      name: 'Freezer CI',
      storageTypeId: String(storageType.id),
      isExternal: false,
    })
    const externalRoot = await createTestLocation(db, {
      name: 'Shipped CI',
      storageTypeId: String(storageType.id),
      isExternal: true,
    })
    await createTestLocation(db, { name: 'Valid Child OnSite', parentId: onSiteRoot.id, isExternal: false })
    await createTestLocation(db, { name: 'Valid Child External', parentId: externalRoot.id, isExternal: false })

    const badChild1 = await createTestLocation(db, { name: 'Bad Child 1', parentId: onSiteRoot.id, isExternal: true })
    const badChild2 = await createTestLocation(db, { name: 'Bad Child 2', parentId: externalRoot.id, isExternal: true })

    const report = checkDatabaseIntegrity(sqlite)
    const byKey = new Map(report.issues.map((i) => [`${i.table}.${i.column}`, i]))
    expect(byKey.get('location.non_root_is_external')?.orphanedIds).toEqual([badChild1.id, badChild2.id])
    expect(byKey.get('location.non_root_is_external')?.orphanedCount).toBe(2)
  })

  it('gracefully skips the is_external check on a pre-v19 database', () => {
    const v18 = new SQLiteDatabase(':memory:')
    try {
      migrateEmptyDatabaseToVersion(v18, 18)
      const report = checkDatabaseIntegrity(v18)
      expect(report.totalIssues).toBe(0)
      expect(report.issues).toEqual([])
    } finally {
      v18.close()
    }
  })
})
