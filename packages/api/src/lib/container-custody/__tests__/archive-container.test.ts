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
  createTestStaticWell,
  createTestStorageContainer,
  createTestStorageType,
} from '../../../__tests__/helpers/factories'
import { ConflictError, NotFoundError, ValidationError } from '../../error-handler'
import { archiveContainer } from '..'

const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/
const OLD_TIMESTAMP = '2020-01-01 00:00:00'

describe('archiveContainer', () => {
  let db: Database
  let sqlite: Awaited<ReturnType<typeof setupTestDatabase>>['sqlite']
  let userId: number
  let locationId: number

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
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  async function storedMicronixTube(position: string | null = 'B03') {
    const plate = await createTestMicronixPlate(db, { name: 'Plate 4', locationId })
    const container = await createTestStorageContainer(db)
    await db
      .update(storageContainer)
      .set({ lastUpdated: OLD_TIMESTAMP, remainingQuantity: 0.4 })
      .where(eq(storageContainer.id, container.id))
    await createTestMicronixTube(db, { containerId: container.id, collectionId: plate.id, barcode: 'MT-100', position })
    return { plate, container }
  }

  async function storedRow(id: number) {
    return db.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
  }

  it('detaches a micronix tube from its plate and keeps its barcode, quantity and placement snapshot', async () => {
    const { plate, container } = await storedMicronixTube()

    const archived = await archiveContainer(db, { containerId: container.id, reason: 'lost', userId })

    expect(archived.id).toBe(container.id)
    const row = await storedRow(container.id)
    expect(row?.archivedAt).toMatch(UTC_TIMESTAMP)
    expect(row?.archivedBy).toBe(userId)
    expect(row?.archiveReason).toBe('lost')
    expect(row?.remainingQuantity).toBe(0.4)
    expect(row?.archivedFromCollectionType).toBe('micronix_plate')
    expect(row?.archivedFromCollectionId).toBe(plate.id)
    expect(row?.archivedFromCollectionName).toBe('Plate 4')
    expect(row?.archivedFromPosition).toBe('B03')
    expect(row?.archivedFromLocationPath).toBe('Freezer A → Shelf 1')
    expect(row?.lastUpdated).not.toBe(OLD_TIMESTAMP)
    expect(row?.lastUpdated).toMatch(UTC_TIMESTAMP)
    expect(row?.updatedBy).toBe(userId)

    const tube = await db.select().from(micronixTube).where(eq(micronixTube.id, container.id)).get()
    expect(tube).toEqual({ id: container.id, collectionId: null, barcode: 'MT-100', position: null })
  })

  it('sets remaining quantity to zero when asked', async () => {
    const { container } = await storedMicronixTube()

    await archiveContainer(db, { containerId: container.id, reason: 'consumed', zeroRemainingQuantity: true, userId })

    const row = await storedRow(container.id)
    expect(row?.remainingQuantity).toBe(0)
    expect(row?.totalQuantity).toBe(1)
  })

  it('archives without a reason or a user', async () => {
    const { container } = await storedMicronixTube()

    await archiveContainer(db, { containerId: container.id })

    const row = await storedRow(container.id)
    expect(row?.archivedAt).toMatch(UTC_TIMESTAMP)
    expect(row?.archiveReason).toBeNull()
    expect(row?.archivedBy).toBeNull()
  })

  it('snapshots an Unplaced cryovial tube with no position', async () => {
    const cryoBox = await createTestCryovialBox(db, { name: 'Box 2', locationId })
    const container = await createTestStorageContainer(db)
    await createTestCryovialTube(db, { containerId: container.id, collectionId: cryoBox.id, barcode: 'CV-1' })

    await archiveContainer(db, { containerId: container.id, reason: 'shipped', userId })

    const row = await storedRow(container.id)
    expect(row?.archivedFromCollectionType).toBe('cryovial_box')
    expect(row?.archivedFromCollectionId).toBe(cryoBox.id)
    expect(row?.archivedFromCollectionName).toBe('Box 2')
    expect(row?.archivedFromPosition).toBeNull()
    const tube = await db.select().from(cryovialTube).where(eq(cryovialTube.id, container.id)).get()
    expect(tube).toEqual({ id: container.id, collectionId: null, barcode: 'CV-1', position: null })
  })

  it('detaches a static well from its plate', async () => {
    const plate = await createTestMicronixPlate(db, { name: 'Static plate', locationId })
    const container = await createTestStorageContainer(db)
    await createTestStaticWell(db, { containerId: container.id, collectionId: plate.id, position: 'H12' })

    await archiveContainer(db, { containerId: container.id, userId })

    const row = await storedRow(container.id)
    expect(row?.archivedFromCollectionType).toBe('micronix_plate')
    expect(row?.archivedFromPosition).toBe('H12')
    const well = await db.select().from(staticWell).where(eq(staticWell.id, container.id)).get()
    expect(well).toEqual({ id: container.id, collectionId: null, position: null })
  })

  it('detaches a paper container from its Sheet and snapshots the Sheet and its box path', async () => {
    const paperBox = await createTestBox(db, { name: 'Paper box', locationId })
    const sheetRow = await createTestSheet(db, { name: 'Sheet 9', boxId: paperBox.id })
    const container = await createTestStorageContainer(db)
    await createTestPaper(db, { containerId: container.id, sheetId: sheetRow.id, sublabel: 'S-1' })

    await archiveContainer(db, { containerId: container.id, reason: 'discarded', userId })

    const row = await storedRow(container.id)
    expect(row?.archivedFromCollectionType).toBe('sheet')
    expect(row?.archivedFromCollectionId).toBe(sheetRow.id)
    expect(row?.archivedFromCollectionName).toBe('Sheet 9')
    expect(row?.archivedFromPosition).toBeNull()
    expect(row?.archivedFromLocationPath).toBe('Freezer A → Shelf 1 → Paper box')
    const spot = await db.select().from(paper).where(eq(paper.id, container.id)).get()
    expect(spot).toEqual({ id: container.id, sheetId: null, sublabel: 'S-1' })
  })

  it('records one container.archived event linked to the Container, source Collection and Specimen', async () => {
    const { plate, container } = await storedMicronixTube()

    await archiveContainer(db, { containerId: container.id, reason: 'consumed', zeroRemainingQuantity: true, userId })

    const events = await db.select().from(activityEvents).all()
    expect(events).toHaveLength(1)
    const [event] = events
    expect(event.action).toBe('container.archived')
    expect(event.category).toBe('move')
    expect(event.targetType).toBe('container')
    expect(event.targetId).toBe(String(container.id))
    expect(event.targetLabel).toBe('MT-100')
    expect(event.summary).toEqual({
      containerType: 'micronix_tube',
      reason: 'consumed',
      remainingQuantity: { from: 0.4, to: 0 },
      sourceCollection: { type: 'micronix_plate', id: plate.id, name: 'Plate 4' },
      sourcePosition: 'B03',
    })

    const targets = await db
      .select({ entityType: activityEventTargets.entityType, entityId: activityEventTargets.entityId, relation: activityEventTargets.relation })
      .from(activityEventTargets)
      .where(eq(activityEventTargets.eventId, event.id))
    expect(targets).toEqual(
      expect.arrayContaining([
        { entityType: 'container', entityId: String(container.id), relation: 'moved' },
        { entityType: 'micronix_plate', entityId: String(plate.id), relation: 'source_collection' },
        { entityType: 'specimen', entityId: String(container.specimenId), relation: 'specimen' },
      ]),
    )
  })

  it('leaves remaining quantity out of the event summary when it is kept', async () => {
    const { container } = await storedMicronixTube(null)

    await archiveContainer(db, { containerId: container.id, userId })

    const [event] = await db.select().from(activityEvents).all()
    expect(event.summary).toEqual({
      containerType: 'micronix_tube',
      sourceCollection: expect.objectContaining({ type: 'micronix_plate', name: 'Plate 4' }),
    })
  })

  it('rejects an Archived container with a conflict and changes nothing', async () => {
    const archived = await createTestArchivedContainer(db, {
      containerType: 'micronix_tube',
      archivedAt: OLD_TIMESTAMP,
      archiveReason: 'lost',
    })

    await expect(archiveContainer(db, { containerId: archived.id, reason: 'consumed', userId })).rejects.toBeInstanceOf(
      ConflictError,
    )

    const row = await storedRow(archived.id)
    expect(row?.archivedAt).toBe(OLD_TIMESTAMP)
    expect(row?.archiveReason).toBe('lost')
    expect(await db.select().from(activityEvents).all()).toEqual([])
  })

  it('rejects a missing Container with NotFoundError', async () => {
    await expect(archiveContainer(db, { containerId: 9999, userId })).rejects.toBeInstanceOf(NotFoundError)
  })

  it('rejects a Container with no type, which has no Collection to leave', async () => {
    const container = await createTestStorageContainer(db)

    await expect(archiveContainer(db, { containerId: container.id, userId })).rejects.toBeInstanceOf(ValidationError)

    expect((await storedRow(container.id))?.archivedAt).toBeNull()
  })
})
