import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Database } from '../../../db/client'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createTestArchivedContainer,
  createTestControlBatch,
  createTestControlDefinition,
  createTestLocation,
  createTestMicronixPlate,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestStrain,
  createTestUnit,
} from '../../../__tests__/helpers/factories'
import { NotFoundError } from '../../error-handler'
import { utcNow } from '../../datetime'
import { micronixTube, storageContainer } from '../../../db/schema'
import { getBloodControlBatchSummary } from '../batch-summary'

describe('batch-summary', () => {
  let testDb: Database
  let sqlite: Awaited<ReturnType<typeof setupTestDatabase>>['sqlite']

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    testDb = setup.db
    sqlite = setup.sqlite
  })

  afterEach(() => {
    if (sqlite) cleanupTestDatabase(sqlite)
  })

  it('getBloodControlBatchSummary returns empty specimens for batch with no specimens', async () => {
    const definition = await createTestControlDefinition(testDb, { controlType: 'blood' })
    const batch = await createTestControlBatch(testDb, definition.id, { name: 'Empty batch' })

    const result = await getBloodControlBatchSummary(testDb, batch.id)

    expect(result.batch.name).toBe('Empty batch')
    expect(result.specimens).toEqual([])
    expect(result.summary.totalSpecimens).toBe(0)
  })

  it('getBloodControlBatchSummary enriches specimens with containers', async () => {
    const strain = await createTestStrain(testDb, { name: 'Summary strain' })
    const definition = await createTestControlDefinition(testDb, {
      controlType: 'blood',
      properties: {
        strains: [{ id: strain.id, percentage: 100 }],
        targetDensity: 1000,
      },
    })
    const batch = await createTestControlBatch(testDb, definition.id, { name: 'Batch summary' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Control' })
    const spec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })
    const unit = await createTestUnit(testDb, {
      symbol: `uL-sum-${Date.now()}`,
      name: 'microliter',
      category: 'volume',
    })
    const container = await createTestStorageContainer(testDb, {
      specimenId: spec.id,
      unitId: unit.id,
    })
    const storageType = await createTestStorageType(testDb, { name: 'Lab' })
    const location = await createTestLocation(testDb, {
      name: 'Lab',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate', locationId: location.id })
    const now = utcNow()
    await testDb.insert(micronixTube).values({
      id: container.id,
      collectionId: plate.id,
      barcode: 'SUM-01',
      position: 'A01',
      created: now,
      lastUpdated: now,
    })

    const result = await getBloodControlBatchSummary(testDb, batch.id)

    expect(result.specimens).toHaveLength(1)
    expect(result.summary.totalSpecimens).toBe(1)
    expect(result.batch.definition?.name).toBe(definition.name)
  })

  it('throws NotFoundError for missing batch', async () => {
    await expect(getBloodControlBatchSummary(testDb, 99999)).rejects.toBeInstanceOf(NotFoundError)
  })

  it('excludes Archived containers from batch in-stock inventory while exposing archive fields on specimen containers', async () => {
    const definition = await createTestControlDefinition(testDb, { controlType: 'blood' })
    const batch = await createTestControlBatch(testDb, definition.id, { name: 'Archived batch' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Control' })
    const spec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })
    const unit = await createTestUnit(testDb, {
      symbol: `uL-archbatch-${Date.now()}`,
      name: 'microliter',
      category: 'volume',
    })
    const archived = await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      specimenId: spec.id,
      unitId: unit.id,
      remainingQuantity: 25,
      barcode: 'CTRL-ARCH-1',
      archiveReason: 'shipped',
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: 42,
        collectionName: 'Control Plate 1',
        position: 'C04',
        locationPath: 'Freezer 1',
      },
    })

    const result = await getBloodControlBatchSummary(testDb, batch.id)

    expect(result.summary.totalRemainingQuantity).toBe(0)
    expect(result.summary.inventory).toEqual([])
    expect(result.specimens).toHaveLength(1)
    expect(result.specimens[0]?.unitBreakdown).toEqual({})
    expect(result.specimens[0]?.containers).toEqual([
      expect.objectContaining({
        id: archived.id,
        type: 'micronix_tube',
        remainingQuantity: 25,
        archivedAt: archived.archivedAt,
        archiveReason: 'shipped',
        collectionName: undefined,
        collectionId: undefined,
        lastPlacement: {
          collectionType: 'micronix_plate',
          collectionId: 42,
          collectionName: 'Control Plate 1',
          position: 'C04',
          locationPath: 'Freezer 1',
        },
      }),
    ])
  })

  it('excludes off-site containers under an External Location from batch in-stock inventory', async () => {
    const definition = await createTestControlDefinition(testDb, { controlType: 'blood' })
    const batch = await createTestControlBatch(testDb, definition.id, { name: 'Off-site batch' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Control' })
    const spec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })
    const unit = await createTestUnit(testDb, {
      symbol: `uL-offbatch-${Date.now()}`,
      name: 'microliter',
      category: 'volume',
    })
    const storageType = await createTestStorageType(testDb, { name: 'Lab' })
    const freezer = await createTestLocation(testDb, {
      name: 'Freezer',
      storageTypeId: String(storageType.id),
      canContainCollections: true,
    })
    const shipped = await createTestLocation(testDb, {
      name: 'Shipped',
      storageTypeId: String(storageType.id),
      isExternal: true,
    })
    const collaborator = await createTestLocation(testDb, {
      name: 'Collaborator X',
      parentId: shipped.id,
      canContainCollections: true,
    })
    const homePlate = await createTestMicronixPlate(testDb, { name: 'Home plate', locationId: freezer.id })
    const awayPlate = await createTestMicronixPlate(testDb, { name: 'Away plate', locationId: collaborator.id })
    const now = utcNow()
    const onSite = await createTestStorageContainer(testDb, { specimenId: spec.id, unitId: unit.id, remainingQuantity: 5 })
    await testDb.insert(micronixTube).values({
      id: onSite.id,
      collectionId: homePlate.id,
      barcode: 'BATCH-HOME-1',
      position: 'A01',
      created: now,
      lastUpdated: now,
    })
    const offSite = await createTestStorageContainer(testDb, { specimenId: spec.id, unitId: unit.id, remainingQuantity: 20 })
    await testDb.insert(micronixTube).values({
      id: offSite.id,
      collectionId: awayPlate.id,
      barcode: 'BATCH-AWAY-1',
      position: 'A01',
      created: now,
      lastUpdated: now,
    })

    const result = await getBloodControlBatchSummary(testDb, batch.id)

    expect(result.summary.totalContainers).toBe(2)
    expect(result.summary.totalRemainingQuantity).toBe(5)
    expect(result.summary.inventory).toEqual([
      expect.objectContaining({ type: 'micronix_tube', remainingQuantity: 5, containerCount: 1, collections: ['Home plate'] }),
    ])
  })
})
