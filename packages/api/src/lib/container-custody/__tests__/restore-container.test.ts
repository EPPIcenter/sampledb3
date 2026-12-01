import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import type { Database } from '../../../db/client'
import {
  activityEvents,
  activityEventTargets,
  cryovialTube,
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
import { ConflictError, NotFoundError, ValidationError } from '../../error-handler'
import { restoreContainer } from '..'

const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
const OLD_TIMESTAMP = '2020-01-01 00:00:00'

describe('restoreContainer', () => {
  let db: Database
  let sqlite: Awaited<ReturnType<typeof setupTestDatabase>>['sqlite']
  let userId: number
  let locationId: number
  let unitId: number
  let specimenId: number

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
    const u = await createTestUnit(db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
    unitId = u.id
    const specType = await createTestSpecimenType(db, { name: 'Whole Blood' })
    const spec = await createTestSpecimen(db, specType.id)
    specimenId = spec.id
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  async function storedRow(id: number) {
    return db.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
  }

  async function seedArchived(
    containerType: 'micronix_tube' | 'cryovial_tube' | 'static_well' | 'paper',
    overrides: Partial<{
      barcode: string
      sublabel: string | null
      totalQuantity: number
      remainingQuantity: number
    }> = {},
  ) {
    const container = await createTestArchivedContainer(db, {
      containerType,
      specimenId,
      unitId,
      barcode: overrides.barcode,
      sublabel: overrides.sublabel,
      archivedAt: OLD_TIMESTAMP,
      archivedBy: userId,
      archiveReason: 'consumed',
      lastPlacement: {
        collectionType:
          containerType === 'cryovial_tube' ? 'cryovial_box' : containerType === 'paper' ? 'sheet' : 'micronix_plate',
        collectionId: 77,
        collectionName: 'Old Collection',
        position: containerType === 'paper' ? null : 'C04',
        locationPath: 'Freezer A → Shelf 1',
      },
    })
    await db
      .update(storageContainer)
      .set({
        lastUpdated: OLD_TIMESTAMP,
        totalQuantity: overrides.totalQuantity ?? 1,
        remainingQuantity: overrides.remainingQuantity ?? 0,
      })
      .where(eq(storageContainer.id, container.id))
    return container
  }

  it('returns an Archived micronix tube to a plate at a normalized Grid position and clears all archive and snapshot fields', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 5', locationId })
    const container = await seedArchived('micronix_tube', { barcode: 'MT-500', totalQuantity: 1, remainingQuantity: 0 })

    const restored = await restoreContainer(db, {
      containerId: container.id,
      collection: { type: 'micronix_plate', id: plate.id },
      position: 'b3',
      remainingQuantity: 0.6,
      userId,
    })

    expect(restored.id).toBe(container.id)
    const row = await storedRow(container.id)
    expect(row?.archivedAt).toBeNull()
    expect(row?.archivedBy).toBeNull()
    expect(row?.archiveReason).toBeNull()
    expect(row?.archivedFromCollectionType).toBeNull()
    expect(row?.archivedFromCollectionId).toBeNull()
    expect(row?.archivedFromCollectionName).toBeNull()
    expect(row?.archivedFromPosition).toBeNull()
    expect(row?.archivedFromLocationPath).toBeNull()
    expect(row?.remainingQuantity).toBe(0.6)
    expect(row?.lastUpdated).not.toBe(OLD_TIMESTAMP)
    expect(row?.lastUpdated).toMatch(UTC_TIMESTAMP)
    expect(row?.updatedBy).toBe(userId)

    const tube = await db.select().from(micronixTube).where(eq(micronixTube.id, container.id)).get()
    expect(tube).toEqual({ id: container.id, collectionId: plate.id, barcode: 'MT-500', position: 'B03' })
  })

  it('returns an Archived cryovial tube to a cryovial box without a position (Unplaced)', async () => {
    const cryoBox = await createTestCryovialBox(db, { name: 'Cryo Box 2', locationId })
    const container = await seedArchived('cryovial_tube', { barcode: 'CV-20', remainingQuantity: 0.5 })

    await restoreContainer(db, {
      containerId: container.id,
      collection: { type: 'cryovial_box', id: cryoBox.id },
      userId,
    })

    const row = await storedRow(container.id)
    expect(row?.archivedAt).toBeNull()
    expect(row?.remainingQuantity).toBe(0.5)
    const tube = await db.select().from(cryovialTube).where(eq(cryovialTube.id, container.id)).get()
    expect(tube).toEqual({ id: container.id, collectionId: cryoBox.id, barcode: 'CV-20', position: null })
  })

  it('returns an Archived static well to a micronix plate', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Static Plate', locationId })
    const container = await seedArchived('static_well')

    await restoreContainer(db, {
      containerId: container.id,
      collection: { type: 'micronix_plate', id: plate.id },
      position: 'H12',
      userId,
    })

    const well = await db.select().from(staticWell).where(eq(staticWell.id, container.id)).get()
    expect(well).toEqual({ id: container.id, collectionId: plate.id, position: 'H12' })
  })

  it('returns an Archived paper container to an existing Sheet', async () => {
    const paperBox = await createTestBox(db, { name: 'Paper Box', locationId })
    const sheetRow = await createTestSheet(db, { name: 'Sheet 10', boxId: paperBox.id })
    const container = await seedArchived('paper', { sublabel: 'Spot-A' })

    await restoreContainer(db, {
      containerId: container.id,
      collection: { type: 'sheet', id: sheetRow.id },
      userId,
    })

    const spot = await db.select().from(paper).where(eq(paper.id, container.id)).get()
    expect(spot).toEqual({ id: container.id, sheetId: sheetRow.id, sublabel: 'Spot-A' })
  })

  it('records one container.restored event linked to the Container, target Collection, and Specimen', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 5', locationId })
    const container = await seedArchived('micronix_tube', { barcode: 'MT-500', remainingQuantity: 0 })

    await restoreContainer(db, {
      containerId: container.id,
      collection: { type: 'micronix_plate', id: plate.id },
      position: 'A1',
      remainingQuantity: 0.75,
      userId,
    })

    const events = await db.select().from(activityEvents).all()
    expect(events).toHaveLength(1)
    const [event] = events
    expect(event.action).toBe('container.restored')
    expect(event.category).toBe('move')
    expect(event.targetType).toBe('container')
    expect(event.targetId).toBe(String(container.id))
    expect(event.targetLabel).toBe('MT-500')
    expect(event.summary).toEqual({
      containerType: 'micronix_tube',
      targetCollection: { type: 'micronix_plate', id: plate.id, name: 'Plate 5' },
      targetPosition: 'A01',
      remainingQuantity: { from: 0, to: 0.75 },
    })

    const targets = await db
      .select({
        entityType: activityEventTargets.entityType,
        entityId: activityEventTargets.entityId,
        relation: activityEventTargets.relation,
      })
      .from(activityEventTargets)
      .where(eq(activityEventTargets.eventId, event.id))
    expect(targets).toEqual(
      expect.arrayContaining([
        { entityType: 'container', entityId: String(container.id), relation: 'moved' },
        { entityType: 'micronix_plate', entityId: String(plate.id), relation: 'target_collection' },
        { entityType: 'specimen', entityId: String(container.specimenId), relation: 'specimen' },
      ]),
    )
  })

  it('omits remainingQuantity and targetPosition from the event summary when unchanged or unplaced', async () => {
    const cryoBox = await createTestCryovialBox(db, { name: 'Cryo Box 2', locationId })
    const container = await seedArchived('cryovial_tube', { barcode: 'CV-20', remainingQuantity: 0.5 })

    await restoreContainer(db, {
      containerId: container.id,
      collection: { type: 'cryovial_box', id: cryoBox.id },
      remainingQuantity: 0.5,
      userId,
    })

    const [event] = await db.select().from(activityEvents).all()
    expect(event.summary).toEqual({
      containerType: 'cryovial_tube',
      targetCollection: { type: 'cryovial_box', id: cryoBox.id, name: 'Cryo Box 2' },
    })
  })

  it('rejects a missing Container with NotFoundError', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 1', locationId })
    await expect(
      restoreContainer(db, { containerId: 9999, collection: { type: 'micronix_plate', id: plate.id }, userId }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  it('rejects an already-stored Container with ConflictError and changes nothing', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 1', locationId })
    const container = await createTestStorageContainer(db, { specimenId, unitId })
    await createTestMicronixTube(db, { containerId: container.id, collectionId: plate.id, barcode: 'MT-STORED', position: 'A01' })

    await expect(
      restoreContainer(db, {
        containerId: container.id,
        collection: { type: 'micronix_plate', id: plate.id },
        position: 'A02',
        userId,
      }),
    ).rejects.toBeInstanceOf(ConflictError)

    const tube = await db.select().from(micronixTube).where(eq(micronixTube.id, container.id)).get()
    expect(tube?.position).toBe('A01')
    expect(await db.select().from(activityEvents).all()).toEqual([])
  })

  it('rejects a Container with no subtype with ValidationError', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 1', locationId })
    const container = await createTestStorageContainer(db, { specimenId, unitId })
    await db.update(storageContainer).set({ archivedAt: OLD_TIMESTAMP }).where(eq(storageContainer.id, container.id))

    await expect(
      restoreContainer(db, { containerId: container.id, collection: { type: 'micronix_plate', id: plate.id }, userId }),
    ).rejects.toBeInstanceOf(ValidationError)

    expect((await storedRow(container.id))?.archivedAt).toBe(OLD_TIMESTAMP)
  })

  it('rejects an incompatible Collection type with ConflictError', async () => {
    const cryoBox = await createTestCryovialBox(db, { name: 'Cryo Box', locationId })
    const plate = await createTestMicronixPlate(db, { name: 'Plate 1', locationId })
    const paperBox = await createTestBox(db, { name: 'Paper Box', locationId })
    const sheetRow = await createTestSheet(db, { name: 'Sheet 1', boxId: paperBox.id })

    const mTube = await seedArchived('micronix_tube', { barcode: 'MT-BAD-COL' })
    const cTube = await seedArchived('cryovial_tube', { barcode: 'CV-BAD-COL' })
    const sWell = await seedArchived('static_well')
    const pSpot = await seedArchived('paper', { sublabel: 'P-BAD-COL' })

    await expect(
      restoreContainer(db, { containerId: mTube.id, collection: { type: 'cryovial_box', id: cryoBox.id }, userId }),
    ).rejects.toBeInstanceOf(ConflictError)
    await expect(
      restoreContainer(db, { containerId: cTube.id, collection: { type: 'micronix_plate', id: plate.id }, userId }),
    ).rejects.toBeInstanceOf(ConflictError)
    await expect(
      restoreContainer(db, { containerId: sWell.id, collection: { type: 'sheet', id: sheetRow.id }, userId }),
    ).rejects.toBeInstanceOf(ConflictError)
    await expect(
      restoreContainer(db, { containerId: pSpot.id, collection: { type: 'micronix_plate', id: plate.id }, userId }),
    ).rejects.toBeInstanceOf(ConflictError)

    expect((await storedRow(mTube.id))?.archivedAt).toBe(OLD_TIMESTAMP)
    expect(await db.select().from(activityEvents).all()).toEqual([])
  })

  it('rejects a missing target Collection with NotFoundError', async () => {
    const mTube = await seedArchived('micronix_tube', { barcode: 'MT-MISS' })
    const cTube = await seedArchived('cryovial_tube', { barcode: 'CV-MISS' })
    const pSpot = await seedArchived('paper', { sublabel: 'P-MISS' })

    await expect(
      restoreContainer(db, { containerId: mTube.id, collection: { type: 'micronix_plate', id: 9999 }, userId }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      restoreContainer(db, { containerId: cTube.id, collection: { type: 'cryovial_box', id: 9999 }, userId }),
    ).rejects.toBeInstanceOf(NotFoundError)
    await expect(
      restoreContainer(db, { containerId: pSpot.id, collection: { type: 'sheet', id: 9999 }, userId }),
    ).rejects.toBeInstanceOf(NotFoundError)
  })

  it('rejects an invalid Grid position or a position on a Sheet with ValidationError', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 1', locationId })
    const paperBox = await createTestBox(db, { name: 'Paper Box', locationId })
    const sheetRow = await createTestSheet(db, { name: 'Sheet 1', boxId: paperBox.id })

    const mTube = await seedArchived('micronix_tube', { barcode: 'MT-POS' })
    const pSpot = await seedArchived('paper', { sublabel: 'P-POS' })

    await expect(
      restoreContainer(db, {
        containerId: mTube.id,
        collection: { type: 'micronix_plate', id: plate.id },
        position: 'Z99',
        userId,
      }),
    ).rejects.toBeInstanceOf(ValidationError)

    await expect(
      restoreContainer(db, {
        containerId: pSpot.id,
        collection: { type: 'sheet', id: sheetRow.id },
        position: 'A01',
        userId,
      }),
    ).rejects.toBeInstanceOf(ValidationError)
  })

  it('rejects an occupied Grid cell on a plate or cryovial box with ConflictError', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 1', locationId })
    const occupant = await createTestStorageContainer(db, { specimenId, unitId })
    await createTestStaticWell(db, { containerId: occupant.id, collectionId: plate.id, position: 'B03' })

    const mTube = await seedArchived('micronix_tube', { barcode: 'MT-OCC' })
    await expect(
      restoreContainer(db, {
        containerId: mTube.id,
        collection: { type: 'micronix_plate', id: plate.id },
        position: 'b3',
        userId,
      }),
    ).rejects.toBeInstanceOf(ConflictError)

    const cryoBox = await createTestCryovialBox(db, { name: 'Box 1', locationId })
    const cryoOccupant = await createTestStorageContainer(db, { specimenId, unitId })
    await createTestCryovialTube(db, {
      containerId: cryoOccupant.id,
      collectionId: cryoBox.id,
      barcode: 'CV-OCC-1',
      position: 'J10',
    })

    const cTube = await seedArchived('cryovial_tube', { barcode: 'CV-OCC-2' })
    await expect(
      restoreContainer(db, {
        containerId: cTube.id,
        collection: { type: 'cryovial_box', id: cryoBox.id },
        position: 'J10',
        userId,
      }),
    ).rejects.toBeInstanceOf(ConflictError)

    expect((await storedRow(mTube.id))?.archivedAt).toBe(OLD_TIMESTAMP)
    expect((await storedRow(cTube.id))?.archivedAt).toBe(OLD_TIMESTAMP)
  })

  it('rejects a duplicate Paper Sheet+sublabel combination with ConflictError, but allows unlabeled Papers', async () => {
    const paperBox = await createTestBox(db, { name: 'Paper Box', locationId })
    const sheetRow = await createTestSheet(db, { name: 'Sheet 1', boxId: paperBox.id })

    const existing = await createTestStorageContainer(db, { specimenId, unitId })
    await createTestPaper(db, { containerId: existing.id, sheetId: sheetRow.id, sublabel: 'Spot-1' })

    const duplicate = await seedArchived('paper', { sublabel: 'Spot-1' })
    await expect(
      restoreContainer(db, {
        containerId: duplicate.id,
        collection: { type: 'sheet', id: sheetRow.id },
        userId,
      }),
    ).rejects.toBeInstanceOf(ConflictError)
    expect((await storedRow(duplicate.id))?.archivedAt).toBe(OLD_TIMESTAMP)

    const existingUnlabeled = await createTestStorageContainer(db, { specimenId, unitId })
    await createTestPaper(db, { containerId: existingUnlabeled.id, sheetId: sheetRow.id, sublabel: null })
    const archivedUnlabeled = await seedArchived('paper', { sublabel: null })
    await expect(
      restoreContainer(db, {
        containerId: archivedUnlabeled.id,
        collection: { type: 'sheet', id: sheetRow.id },
        userId,
      }),
    ).resolves.toMatchObject({ id: archivedUnlabeled.id, archivedAt: null })
  })

  it('rejects out-of-bounds remainingQuantity with ValidationError', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 1', locationId })
    const container = await seedArchived('micronix_tube', { barcode: 'MT-QTY', totalQuantity: 10, remainingQuantity: 0 })

    await expect(
      restoreContainer(db, {
        containerId: container.id,
        collection: { type: 'micronix_plate', id: plate.id },
        remainingQuantity: -1,
        userId,
      }),
    ).rejects.toBeInstanceOf(ValidationError)

    await expect(
      restoreContainer(db, {
        containerId: container.id,
        collection: { type: 'micronix_plate', id: plate.id },
        remainingQuantity: 11,
        userId,
      }),
    ).rejects.toBeInstanceOf(ValidationError)

    expect((await storedRow(container.id))?.archivedAt).toBe(OLD_TIMESTAMP)
  })
})
