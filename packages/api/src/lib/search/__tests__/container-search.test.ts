import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Database } from '../../../db/client'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createTestArchivedContainer,
  createTestLocation,
  createTestMicronixPlate,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
} from '../../../__tests__/helpers/factories'
import { micronixTube } from '../../../db/schema'
import { searchContainers } from '../container-search'

describe('container-search', () => {
  let testDb: Database
  let sqlite: Awaited<ReturnType<typeof setupTestDatabase>>['sqlite']

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    testDb = setup.db
    sqlite = setup.sqlite
  })

  afterEach(() => {
    if (sqlite) {
      cleanupTestDatabase(sqlite)
    }
  })

  it('finds micronix containers by barcode', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Search Storage' })
    const loc = await createTestLocation(testDb, {
      name: 'Search Freezer',
      path: 'Search Freezer',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, {
      name: 'Search Plate',
      locationId: loc.id,
      barcode: 'PLATE-001',
    })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Search Type' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const container = await createTestStorageContainer(testDb, { specimenId: specimen.id })
    await testDb.insert(micronixTube).values({
      id: container.id,
      collectionId: plate.id,
      barcode: 'MX-SEARCH-42',
      position: 'C03',
    })

    const results = await searchContainers(testDb, 'MX-SEARCH')

    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      type: 'container',
      id: container.id,
      title: 'Micronix Tube: MX-SEARCH-42',
      subtitle: 'Plate: Search Plate, Position: C03 • Search Freezer',
      locationId: loc.id,
      locationPath: 'Search Freezer',
      url: `/containers/${container.id}`,
    })
  })

  it('finds an Archived container by barcode with an Archived subtitle and no placeholder Collection', async () => {
    const archived = await createTestArchivedContainer(testDb, { containerType: 'cryovial_tube', barcode: 'CV-GONE-1' })

    const results = await searchContainers(testDb, 'CV-GONE')

    expect(results).toEqual([
      expect.objectContaining({
        id: archived.id,
        title: 'Cryovial Tube: CV-GONE-1',
        subtitle: 'Archived',
        archived: true,
        locationId: null,
        locationPath: undefined,
      }),
    ])
  })

  it('includes last-known Collection name from snapshot in Archived container search subtitle', async () => {
    const archived = await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MX-SNAP-9',
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: 12,
        collectionName: 'Plate 9',
        position: 'B03',
        locationPath: 'Freezer 1',
      },
    })

    const results = await searchContainers(testDb, 'MX-SNAP')

    expect(results).toEqual([
      expect.objectContaining({
        id: archived.id,
        title: 'Micronix Tube: MX-SNAP-9',
        subtitle: 'Archived • Last in Plate 9 (B03)',
        archived: true,
        locationId: null,
        locationPath: undefined,
      }),
    ])
  })

  it('finds an Archived container by id with an Archived subtitle', async () => {
    const archived = await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MX-GONE-7',
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionName: 'Retired Plate',
      },
    })

    const results = await searchContainers(testDb, String(archived.id))

    expect(results).toEqual([
      expect.objectContaining({
        id: archived.id,
        title: `Micronix Tube #${archived.id}`,
        subtitle: 'Archived • Barcode: MX-GONE-7 • Last in Retired Plate',
        archived: true,
        locationId: null,
      }),
    ])
  })
})
