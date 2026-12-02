import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import type { Database } from '../../../db/client'
import {
  activityEvents,
  activityEventTargets,
  cryovialBox,
  cryovialTube,
  micronixPlate,
  micronixTube,
  paper,
  staticWell,
  storageContainer,
} from '../../../db/schema'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import { createTestUser } from '../../../__tests__/helpers/auth-helpers'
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
} from '../../../__tests__/helpers/factories'
import { MAX_SUMMARY_BYTES } from '../../activity/types'
import { deleteEmptyCollection } from '../../collections/collection-delete-empty'
import { ConflictError, NotFoundError } from '../../error-handler'
import { executeBulkArchive, previewBulkArchive } from '..'

const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

describe('bulk archive', () => {
  let db: Database
  let sqlite: Awaited<ReturnType<typeof setupTestDatabase>>['sqlite']
  let userId: number
  let locationId: number
  let unitId: number
  let specimenTypeId: number

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    const user = await createTestUser(db, { email: 'member@test.com', name: 'Member', role: 'member' })
    userId = user.id
    const storageType = await createTestStorageType(db, { name: 'Freezer' })
    const location = await createTestLocation(db, {
      name: 'Shelf 1',
      storageTypeId: String(storageType.id),
      path: 'Freezer A → Shelf 1',
    })
    locationId = location.id
    unitId = (await createTestUnit(db, { symbol: 'uL', name: 'microliter', category: 'volume' })).id
    specimenTypeId = (await createTestSpecimenType(db, { name: 'Whole blood' })).id
  })

  /** A Container on its own Specimen, sharing the test's unit and Specimen type. */
  async function newContainer() {
    const specimen = await createTestSpecimen(db, specimenTypeId)
    return createTestStorageContainer(db, { specimenId: specimen.id, unitId })
  }

  async function archivedContainer(data: Omit<Parameters<typeof createTestArchivedContainer>[1], 'specimenId' | 'unitId'>) {
    const specimen = await createTestSpecimen(db, specimenTypeId)
    return createTestArchivedContainer(db, { ...data, specimenId: specimen.id, unitId })
  }

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  async function tubeOn(plateId: number, barcode: string, position: string | null, remainingQuantity = 1) {
    const container = await newContainer()
    if (remainingQuantity !== 1) {
      await db.update(storageContainer).set({ remainingQuantity }).where(eq(storageContainer.id, container.id))
    }
    await createTestMicronixTube(db, { containerId: container.id, collectionId: plateId, barcode, position })
    return container
  }

  async function wellOn(plateId: number, position: string) {
    const container = await newContainer()
    await createTestStaticWell(db, { containerId: container.id, collectionId: plateId, position })
    return container
  }

  async function cryovialOn(boxId: number, barcode: string, position: string | null) {
    const container = await newContainer()
    await createTestCryovialTube(db, { containerId: container.id, collectionId: boxId, barcode, position })
    return container
  }

  /** A plate with two placed tubes, one placed static well, and two Unplaced tubes. */
  async function populatedPlate(name = 'Plate 7') {
    const plate = await createTestMicronixPlate(db, { name, locationId })
    const placedA = await tubeOn(plate.id, `${name}-A01`, 'A01')
    const placedB = await tubeOn(plate.id, `${name}-B02`, 'B02', 0)
    const well = await wellOn(plate.id, 'H12')
    const noPosition = await tubeOn(plate.id, `${name}-NOPOS`, null)
    // 'A1' normalizes to A01, which is taken, so this tube is Unplaced too.
    const duplicateCell = await tubeOn(plate.id, `${name}-DUP`, 'A1')
    return { plate, placedA, placedB, well, noPosition, duplicateCell }
  }

  async function allEvents() {
    return db.select().from(activityEvents).all()
  }

  async function eventTargets(eventId: number) {
    return db
      .select({ entityType: activityEventTargets.entityType, entityId: activityEventTargets.entityId, relation: activityEventTargets.relation })
      .from(activityEventTargets)
      .where(eq(activityEventTargets.eventId, eventId))
  }

  describe('previewBulkArchive', () => {
    it('counts every Container on a plate and changes nothing', async () => {
      const { plate, placedA, placedB, well, noPosition, duplicateCell } = await populatedPlate()
      const before = await db.select().from(storageContainer).all()

      const preview = await previewBulkArchive(db, {
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'all' } },
      })

      expect(preview.selectedCount).toBe(5)
      expect(preview.archivableCount).toBe(5)
      expect(preview.problems).toEqual([])
      expect(preview.sourceCollections).toEqual([{ type: 'micronix_plate', id: plate.id, name: 'Plate 7', count: 5 }])
      expect(preview.containers.map((c) => c.id).sort((a, b) => a - b)).toEqual(
        [placedA.id, placedB.id, well.id, noPosition.id, duplicateCell.id].sort((a, b) => a - b),
      )
      expect(preview.containers.find((c) => c.id === placedA.id)).toEqual({
        id: placedA.id,
        containerType: 'micronix_tube',
        identifier: 'Plate 7-A01',
        collection: { type: 'micronix_plate', id: plate.id, name: 'Plate 7' },
        position: 'A01',
      })
      expect(preview.containers.find((c) => c.id === well.id)).toEqual({
        id: well.id,
        containerType: 'static_well',
        collection: { type: 'micronix_plate', id: plate.id, name: 'Plate 7' },
        position: 'H12',
      })

      expect(await db.select().from(storageContainer).all()).toEqual(before)
      expect((await db.select().from(micronixTube).where(eq(micronixTube.collectionId, plate.id))).length).toBe(4)
      expect(await allEvents()).toEqual([])
    })

    it('selects only the Unplaced containers of a plate, as the plate page lists them', async () => {
      const { plate, noPosition, duplicateCell } = await populatedPlate()

      const preview = await previewBulkArchive(db, {
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'unplaced' } },
      })

      expect(preview.containers.map((c) => c.id).sort((a, b) => a - b)).toEqual([noPosition.id, duplicateCell.id].sort((a, b) => a - b))
      expect(preview.selectedCount).toBe(2)
      expect(preview.sourceCollections).toEqual([{ type: 'micronix_plate', id: plate.id, name: 'Plate 7', count: 2 }])
    })

    it('selects only the Unplaced containers of a cryovial box', async () => {
      const box = await createTestCryovialBox(db, { name: 'Box 3', locationId })
      await cryovialOn(box.id, 'CV-1', 'A1')
      const unplacedTube = await cryovialOn(box.id, 'CV-2', null)
      const offGrid = await cryovialOn(box.id, 'CV-3', 'Z99')

      const preview = await previewBulkArchive(db, {
        selection: { kind: 'collection', collection: { type: 'cryovial_box', id: box.id, scope: 'unplaced' } },
      })

      expect(preview.containers.map((c) => c.id).sort((a, b) => a - b)).toEqual([unplacedTube.id, offGrid.id])
    })

    it('reports missing, already archived and untyped Containers in an id selection', async () => {
      const { plate, placedA } = await populatedPlate()
      const archived = await archivedContainer({
        containerType: 'micronix_tube',
        barcode: 'MT-OLD',
        archivedAt: '2024-01-01 00:00:00',
      })
      const untyped = await newContainer()

      const preview = await previewBulkArchive(db, {
        selection: { kind: 'containers', containerIds: [placedA.id, archived.id, 99999, untyped.id, placedA.id] },
      })

      expect(preview.selectedCount).toBe(4)
      expect(preview.archivableCount).toBe(1)
      expect(preview.containers.map((c) => c.id)).toEqual([placedA.id])
      expect(preview.sourceCollections).toEqual([{ type: 'micronix_plate', id: plate.id, name: 'Plate 7', count: 1 }])
      expect(preview.problems).toEqual([
        { code: 'already_archived', containerId: archived.id, identifier: 'MT-OLD', message: expect.stringMatching(/already archived/i) },
        { code: 'not_found', containerId: 99999, message: expect.stringMatching(/not found/i) },
        { code: 'untyped', containerId: untyped.id, message: expect.stringMatching(/no type/i) },
      ])
    })

    it('rejects a Collection that does not exist', async () => {
      await expect(
        previewBulkArchive(db, { selection: { kind: 'collection', collection: { type: 'cryovial_box', id: 4242, scope: 'all' } } }),
      ).rejects.toBeInstanceOf(NotFoundError)
    })

    it('resolves micronix and cryovial tube barcodes case-insensitively, deduplicates, and reports unknown, ambiguous, and already-archived problems', async () => {
      const plate = await createTestMicronixPlate(db, { name: 'Plate B', locationId })
      const box = await createTestCryovialBox(db, { name: 'Box B', locationId })
      const paperBox = await createTestBox(db, { name: 'Paper Box', locationId })
      const sheetRow = await createTestSheet(db, { name: 'Sheet B', boxId: paperBox.id })

      const mt = await tubeOn(plate.id, 'MT-100', 'A01')
      const cv = await cryovialOn(box.id, 'CV-200', 'B2')
      const archived = await archivedContainer({
        containerType: 'micronix_tube',
        barcode: 'MT-ARCHIVED',
        archivedAt: '2024-06-01 00:00:00',
      })
      // Ambiguous: two cryovial tubes share a barcode
      const dupCv1 = await cryovialOn(box.id, 'DUP-CV', 'C1')
      const dupCv2 = await cryovialOn(box.id, 'dup-cv', 'C2')
      // Ambiguous across types: a micronix tube and a cryovial tube share a barcode
      const crossMt = await tubeOn(plate.id, 'CROSS-1', 'D01')
      const crossCv = await cryovialOn(box.id, 'CROSS-1', 'D1')
      // Paper sublabel should NOT be matched by a tube barcode selection
      const spot = await newContainer()
      await createTestPaper(db, { containerId: spot.id, sheetId: sheetRow.id, sublabel: 'PAPER-ONLY' })

      const before = await db.select().from(storageContainer).all()

      const preview = await previewBulkArchive(db, {
        selection: {
          kind: 'barcodes',
          barcodes: [
            ' mt-100 ',
            'MT-100', // duplicate after trim + case-fold
            'cv-200',
            'NO-SUCH-TUBE',
            'PAPER-ONLY',
            'mt-archived',
            'DUP-CV',
            'cross-1',
          ],
        },
      })

      expect(preview.selectedCount).toBe(7)
      expect(preview.archivableCount).toBe(2)
      expect(preview.containers).toEqual([
        {
          id: mt.id,
          containerType: 'micronix_tube',
          identifier: 'MT-100',
          collection: { type: 'micronix_plate', id: plate.id, name: 'Plate B' },
          position: 'A01',
        },
        {
          id: cv.id,
          containerType: 'cryovial_tube',
          identifier: 'CV-200',
          collection: { type: 'cryovial_box', id: box.id, name: 'Box B' },
          position: 'B2',
        },
      ])
      expect(preview.sourceCollections).toEqual([
        { type: 'micronix_plate', id: plate.id, name: 'Plate B', count: 1 },
        { type: 'cryovial_box', id: box.id, name: 'Box B', count: 1 },
      ])
      expect(preview.problems).toEqual([
        { code: 'unknown_barcode', identifier: 'NO-SUCH-TUBE', message: expect.stringMatching(/NO-SUCH-TUBE/) },
        { code: 'unknown_barcode', identifier: 'PAPER-ONLY', message: expect.stringMatching(/PAPER-ONLY/) },
        {
          code: 'already_archived',
          containerId: archived.id,
          identifier: 'MT-ARCHIVED',
          message: expect.stringMatching(/already archived/i),
        },
        {
          code: 'ambiguous_barcode',
          identifier: 'DUP-CV',
          message: expect.stringMatching(new RegExp(`DUP-CV.*2 tubes.*#${dupCv1.id}.*#${dupCv2.id}`)),
        },
        {
          code: 'ambiguous_barcode',
          identifier: 'cross-1',
          message: expect.stringMatching(new RegExp(`cross-1.*2 tubes.*#${crossMt.id}.*#${crossCv.id}`)),
        },
      ])
      expect(preview.problems[0].containerId).toBeUndefined()
      expect(preview.problems[3].containerId).toBeUndefined()

      expect(await db.select().from(storageContainer).all()).toEqual(before)
      expect(await allEvents()).toEqual([])
    })
  })

  describe('executeBulkArchive', () => {
    it('archives a whole plate atomically, snapshots each Container, and records one Activity event', async () => {
      const { plate, placedA, placedB, well, noPosition, duplicateCell } = await populatedPlate()
      const ids = [placedA.id, placedB.id, well.id, noPosition.id, duplicateCell.id]

      const result = await executeBulkArchive(db, {
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'all' } },
        reason: 'consumed',
        zeroRemainingQuantity: true,
        userId,
      })

      expect(result).toEqual({
        archivedCount: 5,
        // placedB already had nothing left.
        zeroedCount: 4,
        sourceCollections: [{ type: 'micronix_plate', id: plate.id, name: 'Plate 7', count: 5 }],
        skipped: [],
      })

      const rows = await db.select().from(storageContainer).where(inArray(storageContainer.id, ids))
      for (const row of rows) {
        expect(row.archivedAt).toMatch(UTC_TIMESTAMP)
        expect(row.archivedBy).toBe(userId)
        expect(row.updatedBy).toBe(userId)
        expect(row.archiveReason).toBe('consumed')
        expect(row.remainingQuantity).toBe(0)
        expect(row.archivedFromCollectionType).toBe('micronix_plate')
        expect(row.archivedFromCollectionId).toBe(plate.id)
        expect(row.archivedFromCollectionName).toBe('Plate 7')
        expect(row.archivedFromLocationPath).toBe('Freezer A → Shelf 1')
      }
      const byId = new Map(rows.map((row) => [row.id, row]))
      expect(byId.get(placedA.id)?.archivedFromPosition).toBe('A01')
      expect(byId.get(well.id)?.archivedFromPosition).toBe('H12')
      expect(byId.get(noPosition.id)?.archivedFromPosition).toBeNull()
      expect(byId.get(duplicateCell.id)?.archivedFromPosition).toBe('A1')

      const tubes = await db.select().from(micronixTube).where(inArray(micronixTube.id, ids))
      expect(tubes.every((t) => t.collectionId === null && t.position === null)).toBe(true)
      expect(tubes.map((t) => t.barcode).sort()).toEqual(['Plate 7-A01', 'Plate 7-B02', 'Plate 7-DUP', 'Plate 7-NOPOS'])
      expect(await db.select().from(staticWell).where(eq(staticWell.id, well.id)).get()).toEqual({
        id: well.id,
        collectionId: null,
        position: null,
      })

      const events = await allEvents()
      expect(events).toHaveLength(1)
      const [event] = events
      expect(event.action).toBe('container.archived')
      expect(event.category).toBe('move')
      expect(event.targetType).toBe('micronix_plate')
      expect(event.targetId).toBe(String(plate.id))
      expect(event.targetLabel).toBe('Plate 7')
      expect(event.summary).toEqual({
        archivedCount: 5,
        selection: 'collection',
        scope: 'all',
        containerTypes: ['micronix_tube', 'static_well'],
        reason: 'consumed',
        zeroedCount: 4,
        sourceCollections: [{ type: 'micronix_plate', id: plate.id, name: 'Plate 7' }],
      })

      const targets = await eventTargets(event.id)
      expect(targets).toEqual(
        expect.arrayContaining([
          ...ids.map((id) => ({ entityType: 'container', entityId: String(id), relation: 'moved' })),
          { entityType: 'micronix_plate', entityId: String(plate.id), relation: 'source_collection' },
        ]),
      )
      expect(targets.filter((t) => t.relation === 'specimen')).toHaveLength(5)
    })

    it('leaves the plate empty so empty-Collection delete succeeds', async () => {
      const { plate } = await populatedPlate()
      await expect(deleteEmptyCollection(db, { type: 'micronix_plate', id: plate.id })).rejects.toThrow()

      await executeBulkArchive(db, {
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'all' } },
        userId,
      })
      await deleteEmptyCollection(db, { type: 'micronix_plate', id: plate.id })

      expect(await db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()).toBeUndefined()
      const archivedRows = await db.select().from(storageContainer).all()
      expect(archivedRows).toHaveLength(5)
      expect(archivedRows.every((row) => row.archivedFromCollectionId === plate.id)).toBe(true)
    })

    it('leaves a cryovial box empty so empty-Collection delete succeeds', async () => {
      const box = await createTestCryovialBox(db, { name: 'Box 3', locationId })
      await cryovialOn(box.id, 'CV-1', 'A1')
      await cryovialOn(box.id, 'CV-2', null)

      const result = await executeBulkArchive(db, {
        selection: { kind: 'collection', collection: { type: 'cryovial_box', id: box.id, scope: 'all' } },
        reason: 'discarded',
        userId,
      })
      expect(result.archivedCount).toBe(2)
      expect(result.zeroedCount).toBe(0)

      await deleteEmptyCollection(db, { type: 'cryovial_box', id: box.id })
      expect(await db.select().from(cryovialBox).where(eq(cryovialBox.id, box.id)).get()).toBeUndefined()
      expect((await db.select().from(cryovialTube).all()).map((t) => t.barcode).sort()).toEqual(['CV-1', 'CV-2'])
    })

    it('archives only the Unplaced containers and keeps the grid', async () => {
      const { plate, placedA, noPosition, duplicateCell } = await populatedPlate()

      const result = await executeBulkArchive(db, {
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'unplaced' } },
        userId,
      })

      expect(result.archivedCount).toBe(2)
      const stillStored = await db.select().from(micronixTube).where(eq(micronixTube.collectionId, plate.id))
      expect(stillStored.map((t) => t.id).sort((a, b) => a - b)).toContain(placedA.id)
      expect(stillStored.map((t) => t.id)).not.toContain(noPosition.id)
      expect(stillStored.map((t) => t.id)).not.toContain(duplicateCell.id)
      const [event] = await allEvents()
      expect(event.summary).toMatchObject({ archivedCount: 2, selection: 'collection', scope: 'unplaced' })
    })

    it('archives every paper container on a Sheet', async () => {
      const paperBox = await createTestBox(db, { name: 'Paper box', locationId })
      const sheetRow = await createTestSheet(db, { name: 'Sheet 9', boxId: paperBox.id })
      const ids: number[] = []
      for (const sublabel of ['S-1', 'S-2']) {
        const container = await newContainer()
        await createTestPaper(db, { containerId: container.id, sheetId: sheetRow.id, sublabel })
        ids.push(container.id)
      }

      const result = await executeBulkArchive(db, {
        selection: { kind: 'collection', collection: { type: 'sheet', id: sheetRow.id, scope: 'all' } },
        userId,
      })

      expect(result.sourceCollections).toEqual([{ type: 'sheet', id: sheetRow.id, name: 'Sheet 9', count: 2 }])
      const spots = await db.select().from(paper).where(inArray(paper.id, ids))
      expect(spots.every((spot) => spot.sheetId === null)).toBe(true)
      const rows = await db.select().from(storageContainer).where(inArray(storageContainer.id, ids))
      expect(rows.every((row) => row.archivedFromLocationPath === 'Freezer A → Shelf 1 → Paper box')).toBe(true)
    })

    it('archives selected Containers across Collections and skips the problems the preview reported', async () => {
      const plateA = await createTestMicronixPlate(db, { name: 'Plate A', locationId })
      const plateB = await createTestMicronixPlate(db, { name: 'Plate B', locationId })
      const tubeA = await tubeOn(plateA.id, 'MT-A', 'A01', 0.5)
      const tubeB = await tubeOn(plateB.id, 'MT-B', 'B01', 0.25)
      const archived = await archivedContainer({ containerType: 'cryovial_tube', archivedAt: '2024-01-01 00:00:00' })

      const result = await executeBulkArchive(db, {
        selection: { kind: 'containers', containerIds: [tubeA.id, tubeB.id, archived.id, 99999] },
        reason: 'lost',
        userId,
      })

      expect(result.archivedCount).toBe(2)
      expect(result.zeroedCount).toBe(0)
      expect(result.skipped.map((problem) => problem.code)).toEqual(['already_archived', 'not_found'])
      expect(result.sourceCollections).toEqual([
        { type: 'micronix_plate', id: plateA.id, name: 'Plate A', count: 1 },
        { type: 'micronix_plate', id: plateB.id, name: 'Plate B', count: 1 },
      ])
      const rows = await db.select().from(storageContainer).where(inArray(storageContainer.id, [tubeA.id, tubeB.id]))
      expect(rows.map((row) => row.remainingQuantity).sort()).toEqual([0.25, 0.5])
      expect((await db.select().from(storageContainer).where(eq(storageContainer.id, archived.id)).get())?.archivedAt).toBe(
        '2024-01-01 00:00:00',
      )

      const [event] = await allEvents()
      expect(event.targetType).toBeNull()
      expect(event.targetId).toBeNull()
      expect(event.summary).toEqual({
        archivedCount: 2,
        selection: 'containers',
        containerTypes: ['micronix_tube'],
        reason: 'lost',
        skippedCount: 2,
        sourceCollections: [
          { type: 'micronix_plate', id: plateA.id, name: 'Plate A' },
          { type: 'micronix_plate', id: plateB.id, name: 'Plate B' },
        ],
      })
    })

    it('refuses a selection with nothing to archive and records nothing', async () => {
      const archived = await archivedContainer({ containerType: 'micronix_tube', archivedAt: '2024-01-01 00:00:00' })
      const emptyPlate = await createTestMicronixPlate(db, { name: 'Empty', locationId })

      await expect(
        executeBulkArchive(db, { selection: { kind: 'containers', containerIds: [archived.id] }, userId }),
      ).rejects.toBeInstanceOf(ConflictError)
      await expect(
        executeBulkArchive(db, {
          selection: { kind: 'collection', collection: { type: 'micronix_plate', id: emptyPlate.id, scope: 'all' } },
          userId,
        }),
      ).rejects.toBeInstanceOf(ConflictError)
      await expect(
        executeBulkArchive(db, {
          selection: { kind: 'collection', collection: { type: 'sheet', id: 777, scope: 'all' } },
          userId,
        }),
      ).rejects.toBeInstanceOf(NotFoundError)
      expect(await allEvents()).toEqual([])
    })

    it('rolls every Container back when one write fails', async () => {
      const { plate, placedA, well } = await populatedPlate()
      sqlite.exec(`
        CREATE TRIGGER fail_static_well_detach BEFORE UPDATE ON static_well
        WHEN NEW.id = ${well.id}
        BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;
      `)

      await expect(
        executeBulkArchive(db, {
          selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'all' } },
          zeroRemainingQuantity: true,
          userId,
        }),
      ).rejects.toThrow(/simulated failure/)

      const rows = await db.select().from(storageContainer).all()
      expect(rows.every((row) => row.archivedAt === null)).toBe(true)
      expect((await db.select().from(storageContainer).where(eq(storageContainer.id, placedA.id)).get())?.remainingQuantity).toBe(1)
      expect((await db.select().from(micronixTube).where(eq(micronixTube.collectionId, plate.id))).length).toBe(4)
      expect(await allEvents()).toEqual([])
    })

    it('keeps the event summary under 4 KB with capped source Collections and no identifiers', async () => {
      const ids: number[] = []
      const longName = (i: number) => `Retired plate ${String(i).padStart(3, '0')} ${'x'.repeat(100)}`
      for (let i = 0; i < 40; i++) {
        const plate = await createTestMicronixPlate(db, { name: longName(i), locationId })
        const tube = await tubeOn(plate.id, `SECRET-BARCODE-${i}`, 'A01')
        ids.push(tube.id)
      }

      const result = await executeBulkArchive(db, { selection: { kind: 'containers', containerIds: ids }, userId })

      expect(result.archivedCount).toBe(40)
      expect(result.sourceCollections).toHaveLength(40)
      const [event] = await allEvents()
      const serialized = JSON.stringify(event.summary)
      expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThan(MAX_SUMMARY_BYTES)
      expect(serialized).not.toContain('SECRET-BARCODE')
      expect(event.summary).toMatchObject({
        archivedCount: 40,
        sourceCollectionsTotal: 40,
        sourceCollectionsTruncated: true,
      })
      const summary = event.summary as { sourceCollections: unknown[] }
      expect(summary.sourceCollections.length).toBeLessThan(40)
      expect(summary.sourceCollections.length).toBeGreaterThan(0)

      const targets = await eventTargets(event.id)
      expect(targets.filter((t) => t.relation === 'moved')).toHaveLength(40)
      expect(targets.filter((t) => t.relation === 'source_collection')).toHaveLength(40)
    })

    it('archives matched tubes by barcode in one transaction, skips problem barcodes, and never stores barcodes in Activity', async () => {
      const plate = await createTestMicronixPlate(db, { name: 'Assay Plate', locationId })
      const box = await createTestCryovialBox(db, { name: 'Assay Box', locationId })
      const mt = await tubeOn(plate.id, 'ASSAY-MT-01', 'A01', 10)
      const cv = await cryovialOn(box.id, 'ASSAY-CV-02', 'B02')
      await cryovialOn(box.id, 'ASSAY-DUP', 'C01')
      await cryovialOn(box.id, 'ASSAY-DUP', 'C02')
      const archived = await archivedContainer({
        containerType: 'micronix_tube',
        barcode: 'ASSAY-OLD',
        archivedAt: '2024-02-01 00:00:00',
      })

      const result = await executeBulkArchive(db, {
        selection: {
          kind: 'barcodes',
          barcodes: ['assay-mt-01', 'ASSAY-CV-02', 'ASSAY-MISSING', 'ASSAY-DUP', 'ASSAY-OLD'],
        },
        reason: 'consumed',
        zeroRemainingQuantity: true,
        userId,
      })

      expect(result).toEqual({
        archivedCount: 2,
        zeroedCount: 2,
        sourceCollections: [
          { type: 'micronix_plate', id: plate.id, name: 'Assay Plate', count: 1 },
          { type: 'cryovial_box', id: box.id, name: 'Assay Box', count: 1 },
        ],
        skipped: [
          { code: 'unknown_barcode', identifier: 'ASSAY-MISSING', message: expect.any(String) },
          { code: 'ambiguous_barcode', identifier: 'ASSAY-DUP', message: expect.any(String) },
          { code: 'already_archived', containerId: archived.id, identifier: 'ASSAY-OLD', message: expect.any(String) },
        ],
      })

      const mtRow = await db.select().from(storageContainer).where(eq(storageContainer.id, mt.id)).get()
      expect(mtRow?.archivedAt).toMatch(UTC_TIMESTAMP)
      expect(mtRow?.remainingQuantity).toBe(0)
      expect(mtRow?.archivedFromCollectionName).toBe('Assay Plate')
      expect(mtRow?.archivedFromPosition).toBe('A01')
      expect((await db.select().from(micronixTube).where(eq(micronixTube.id, mt.id)).get())?.collectionId).toBeNull()

      const cvRow = await db.select().from(storageContainer).where(eq(storageContainer.id, cv.id)).get()
      expect(cvRow?.archivedAt).toMatch(UTC_TIMESTAMP)
      expect(cvRow?.remainingQuantity).toBe(0)
      expect(cvRow?.archivedFromCollectionName).toBe('Assay Box')
      expect((await db.select().from(cryovialTube).where(eq(cryovialTube.id, cv.id)).get())?.collectionId).toBeNull()

      const events = await allEvents()
      expect(events).toHaveLength(1)
      const [event] = events
      expect(event.action).toBe('container.archived')
      expect(event.targetType).toBeNull()
      expect(event.targetId).toBeNull()
      expect(event.targetLabel).toBeNull()
      expect(event.summary).toEqual({
        archivedCount: 2,
        selection: 'barcodes',
        containerTypes: ['micronix_tube', 'cryovial_tube'],
        reason: 'consumed',
        zeroedCount: 2,
        skippedCount: 3,
        sourceCollections: [
          { type: 'micronix_plate', id: plate.id, name: 'Assay Plate' },
          { type: 'cryovial_box', id: box.id, name: 'Assay Box' },
        ],
      })
      const serialized = JSON.stringify(event)
      for (const secret of ['ASSAY-MT-01', 'ASSAY-CV-02', 'ASSAY-MISSING', 'ASSAY-DUP', 'ASSAY-OLD']) {
        expect(serialized).not.toContain(secret)
      }

      const targets = await eventTargets(event.id)
      expect(targets).toEqual(
        expect.arrayContaining([
          { entityType: 'container', entityId: String(mt.id), relation: 'moved' },
          { entityType: 'container', entityId: String(cv.id), relation: 'moved' },
          { entityType: 'micronix_plate', entityId: String(plate.id), relation: 'source_collection' },
          { entityType: 'cryovial_box', entityId: String(box.id), relation: 'source_collection' },
        ]),
      )
    })

    it('refuses a barcode selection when every barcode is unknown, ambiguous, or already archived', async () => {
      const box = await createTestCryovialBox(db, { name: 'Box Dup', locationId })
      await cryovialOn(box.id, 'DUP-1', 'A1')
      await cryovialOn(box.id, 'DUP-1', 'A2')
      await archivedContainer({ containerType: 'micronix_tube', barcode: 'OLD-1', archivedAt: '2024-01-01 00:00:00' })

      await expect(
        executeBulkArchive(db, {
          selection: { kind: 'barcodes', barcodes: ['NOPE-1', 'DUP-1', 'OLD-1'] },
          userId,
        }),
      ).rejects.toBeInstanceOf(ConflictError)
      expect(await allEvents()).toEqual([])
    })
  })
})

