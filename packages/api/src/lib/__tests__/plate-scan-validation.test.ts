import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { setupTestDatabase, cleanupTestDatabase } from '../../__tests__/helpers/db-setup'
import {
  createTestArchivedContainer,
  createTestStorageType,
  createTestLocation,
  createTestMicronixPlate,
  createTestSpecimenType,
  createTestSpecimen,
  createTestUnit,
} from '../../__tests__/helpers/factories'
import { setScannerConfigurations } from '../settings'
import { validatePlateScan, inferPlateFromScan, inferPlateOrGetReport } from '../plate-scan-validation'
import { storageContainer } from '../../db/schema'
import { micronixTube } from '../../db/schema'
import type { Database } from '../../db/client'
import { utcNow } from '../datetime'

describe('plate-scan-validation', () => {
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

  it('throws when scanner configuration not found', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })

    await expect(
      validatePlateScan(testDb, {
        csvText: 'Well,Barcode\nA01,MT001',
        plateId: plate.id,
        scannerConfigurationId: 'nonexistent-config',
      })
    ).rejects.toThrow('Scanner configuration not found')
  })

  it('throws when plate not found', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    await expect(
      validatePlateScan(testDb, {
        csvText: 'Well,Barcode\nA01,MT001',
        plateId: 99999,
        scannerConfigurationId: 'test-config',
      })
    ).rejects.toThrow('Plate not found')
  })

  it('returns validation result with match when scan matches expected', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()
    const [container] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: specimen.id,
        unitId: unit.id,
        totalQuantity: 1.0,
        remainingQuantity: 1.0,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(micronixTube).values({
      id: container!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT001',
      plateId: plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.plate).toEqual({ id: plate.id, name: 'Plate1' })
    expect(result.summary.matched).toBe(1)
    expect(result.summary.totalExpected).toBe(1)
    expect(result.wells).toHaveLength(1)
    expect(result.wells[0].status).toBe('match')
    expect(result.wells[0].position).toBe('A01')
    expect(result.wells[0].expectedBarcode).toBe('MT001')
    expect(result.wells[0].scanBarcode).toBe('MT001')
  })

  it('returns missing_in_scan when well expected but not in scan', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()
    const [container] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: specimen.id,
        unitId: unit.id,
        totalQuantity: 1.0,
        remainingQuantity: 1.0,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(micronixTube).values({
      id: container!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\n',
      plateId: plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.summary.missingInScan).toBe(1)
    expect(result.wells[0].status).toBe('missing_in_scan')
  })

  it('returns extra_in_scan when scan has barcode at position not in plate', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })

    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\nA01,EXTRA',
      plateId: plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.summary.extraInScan).toBe(1)
    expect(result.wells[0].status).toBe('extra_in_scan')
    expect(result.wells[0].scanBarcode).toBe('EXTRA')
  })

  it('excludes archived tubes from expected wells, missingInScan, and unplaced', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [activeContainer] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: specimen.id,
        unitId: unit.id,
        totalQuantity: 1.0,
        remainingQuantity: 1.0,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(micronixTube).values({
      id: activeContainer!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MT-ARCH-1',
      specimenId: specimen.id,
      unitId: unit.id,
      archivedAt: '2026-01-15 12:00:00',
      archiveReason: 'consumed',
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: plate.id,
        collectionName: 'Plate1',
        position: 'A02',
      },
    })

    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT001',
      plateId: plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.summary).toMatchObject({
      totalExpected: 1,
      matched: 1,
      missingInScan: 0,
      extraInScan: 0,
      unplacedInScan: 0,
      archivedInScan: 0,
      mismatch: 0,
    })
    expect(result.wells).toHaveLength(1)
    expect(result.wells[0]!.position).toBe('A01')
    expect(result.unplaced).toEqual([])
  })

  it('classifies a scanned barcode belonging to an Archived container as archived_in_scan with metadata', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [activeContainer] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: specimen.id,
        unitId: unit.id,
        totalQuantity: 1.0,
        remainingQuantity: 1.0,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(micronixTube).values({
      id: activeContainer!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const archived = await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MT-ARCH-1',
      specimenId: specimen.id,
      unitId: unit.id,
      archivedAt: '2026-01-15 12:00:00',
      archiveReason: 'consumed',
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: plate.id,
        collectionName: 'Plate1',
        position: 'A02',
      },
    })

    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT001\nA02,MT-ARCH-1',
      plateId: plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.summary).toMatchObject({
      totalExpected: 1,
      matched: 1,
      missingInScan: 0,
      extraInScan: 0,
      unplacedInScan: 0,
      archivedInScan: 1,
      mismatch: 0,
    })
    const archivedWell = result.wells.find((w) => w.position === 'A02')!
    expect(archivedWell.status).toBe('archived_in_scan')
    expect(archivedWell.scanBarcode).toBe('MT-ARCH-1')
    expect(archivedWell.expectedBarcode).toBeNull()
    expect(archivedWell.scanBarcodeOrigin).toBeNull()
    expect(archivedWell.scanBarcodeArchive).toEqual({
      containerId: archived.id,
      archivedAt: '2026-01-15 12:00:00',
      archiveReason: 'consumed',
      archivedFromCollectionName: 'Plate1',
      archivedFromPosition: 'A02',
    })
  })

  it('classifies a scanned archived barcode at an expected well as archived_in_scan and preserves expectedBarcode', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [activeContainer] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: specimen.id,
        unitId: unit.id,
        totalQuantity: 1.0,
        remainingQuantity: 1.0,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(micronixTube).values({
      id: activeContainer!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const archived = await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MT-ARCH-2',
      specimenId: specimen.id,
      unitId: unit.id,
      archivedAt: '2026-02-01 09:30:00',
      archiveReason: null,
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionName: 'OldPlate',
        position: 'B03',
      },
    })

    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT-ARCH-2',
      plateId: plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.summary).toMatchObject({
      totalExpected: 1,
      matched: 0,
      missingInScan: 0,
      extraInScan: 0,
      unplacedInScan: 0,
      archivedInScan: 1,
      mismatch: 0,
    })
    expect(result.wells[0]).toMatchObject({
      position: 'A01',
      scanBarcode: 'MT-ARCH-2',
      expectedBarcode: 'MT001',
      status: 'archived_in_scan',
      scanBarcodeOrigin: null,
      scanBarcodeArchive: {
        containerId: archived.id,
        archivedAt: '2026-02-01 09:30:00',
        archiveReason: null,
        archivedFromCollectionName: 'OldPlate',
        archivedFromPosition: 'B03',
      },
    })
  })
})

describe('inferPlateFromScan', () => {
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

  beforeEach(async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)
  })

  it('throws when scanner configuration not found', async () => {
    await expect(
      inferPlateFromScan(testDb, {
        csvText: 'Well,Barcode\nA01,MT001',
        scannerConfigurationId: 'nonexistent-config',
      })
    ).rejects.toThrow('Scanner configuration not found')
  })

  it('throws when scan has no barcodes', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })

    await expect(
      inferPlateFromScan(testDb, {
        csvText: 'Well,Barcode\nA01,\nA02,',
        scannerConfigurationId: 'test-config',
      })
    ).rejects.toThrow('Cannot infer plate: scan has no barcodes')
  })

  it('throws when a barcode is not in DB', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })

    await expect(
      inferPlateFromScan(testDb, {
        csvText: 'Well,Barcode\nA01,UNKNOWN_BARCODE',
        scannerConfigurationId: 'test-config',
      })
    ).rejects.toThrow(/Unknown barcode/)
  })

  it('throws an archived barcode error instead of unknown barcode when scan contains an Archived container', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MT-ARCH-INF',
      specimenId: specimen.id,
      unitId: unit.id,
      archivedAt: '2026-01-15 12:00:00',
      archiveReason: 'discarded',
    })

    await expect(
      inferPlateFromScan(testDb, {
        csvText: 'Well,Barcode\nA01,MT001\nA02,MT-ARCH-INF',
        scannerConfigurationId: 'test-config',
      })
    ).rejects.toThrow(/Archived barcode\(s\): MT-ARCH-INF/)
  })

  it('throws when barcodes belong to more than one plate', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate1 = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const plate2 = await createTestMicronixPlate(testDb, { name: 'Plate2', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate1.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const [c2] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c2!.id,
      collectionId: plate2.id,
      barcode: 'MT002',
      position: 'A01',
    })

    await expect(
      inferPlateFromScan(testDb, {
        csvText: 'Well,Barcode\nA01,MT001\nA02,MT002',
        scannerConfigurationId: 'test-config',
      })
    ).rejects.toThrow(/multiple plates/)
  })

  it('returns single plate when all barcodes from same plate', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const result = await inferPlateFromScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT001',
      scannerConfigurationId: 'test-config',
    })

    expect(result.plate).toEqual({ id: plate.id, name: 'Plate1' })
  })

  it('ignores empty wells in scan for inference', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const result = await inferPlateFromScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT001\nA02,\nA03,',
      scannerConfigurationId: 'test-config',
    })

    expect(result.plate).toEqual({ id: plate.id, name: 'Plate1' })
  })

  it('infer then validate yields full result with inferred plate (route contract)', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const inferred = await inferPlateFromScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT001',
      scannerConfigurationId: 'test-config',
    })
    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT001',
      plateId: inferred.plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.plate).toEqual({ id: plate.id, name: 'Plate1' })
    expect(result.summary).toBeDefined()
    expect(result.wells).toBeDefined()
    expect(result.wells.length).toBeGreaterThan(0)
    // Route returns { ...result, inferredPlate: true } when plate was inferred
    const response = { ...result, inferredPlate: true }
    expect(response.inferredPlate).toBe(true)
  })
})

describe('inferPlateOrGetReport', () => {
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

  beforeEach(async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)
  })

  it('throws when scan has no barcodes', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })

    await expect(
      inferPlateOrGetReport(testDb, {
        csvText: 'Well,Barcode\nA01,\nA02,',
        scannerConfigurationId: 'test-config',
      })
    ).rejects.toThrow('Cannot infer plate: scan has no barcodes')
  })

  it('returns inferenceReport with unknownBarcodes when a barcode is not in DB', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })

    const result = await inferPlateOrGetReport(testDb, {
      csvText: 'Well,Barcode\nA01,UNKNOWN_BARCODE',
      scannerConfigurationId: 'test-config',
    })

    expect(result).toHaveProperty('inferenceReport')
    expect(result).not.toHaveProperty('plate')
    const report = (result as { inferenceReport: { unknownBarcodes: string[]; plateBreakdown: unknown[] } }).inferenceReport
    expect(report.unknownBarcodes).toContain('UNKNOWN_BARCODE')
    expect(report.unknownBarcodes).toHaveLength(1)
    expect(report.plateBreakdown).toEqual([])
  })

  it('returns inferenceReport with plateBreakdown when barcodes span two plates', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate1 = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const plate2 = await createTestMicronixPlate(testDb, { name: 'Plate2', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate1.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const [c2] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c2!.id,
      collectionId: plate2.id,
      barcode: 'MT002',
      position: 'A02',
    })

    const result = await inferPlateOrGetReport(testDb, {
      csvText: 'Well,Barcode\nA01,MT001\nA02,MT002',
      scannerConfigurationId: 'test-config',
    })

    expect(result).toHaveProperty('inferenceReport')
    expect(result).not.toHaveProperty('plate')
    const report = (result as { inferenceReport: { unknownBarcodes: string[]; plateBreakdown: Array<{ plateId: number; plateName: string; tubeCount: number; inExpectedPositionCount: number }> } }).inferenceReport
    expect(report.unknownBarcodes).toEqual([])
    expect(report.plateBreakdown).toHaveLength(2)
    const p1 = report.plateBreakdown.find((p) => p.plateId === plate1.id)
    const p2 = report.plateBreakdown.find((p) => p.plateId === plate2.id)
    expect(p1).toEqual({ plateId: plate1.id, plateName: 'Plate1', tubeCount: 1, inExpectedPositionCount: 1 })
    expect(p2).toEqual({ plateId: plate2.id, plateName: 'Plate2', tubeCount: 1, inExpectedPositionCount: 1 })
  })

  it('returns inferenceReport with correct inExpectedPositionCount when tube is not at expected position', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate1 = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const plate2 = await createTestMicronixPlate(testDb, { name: 'Plate2', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate1.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const [c2] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c2!.id,
      collectionId: plate2.id,
      barcode: 'MT002',
      position: 'A02',
    })

    const result = await inferPlateOrGetReport(testDb, {
      csvText: 'Well,Barcode\nA01,MT002\nA02,MT001',
      scannerConfigurationId: 'test-config',
    })

    expect(result).toHaveProperty('inferenceReport')
    const report = (result as { inferenceReport: { plateBreakdown: Array<{ plateId: number; tubeCount: number; inExpectedPositionCount: number }> } }).inferenceReport
    expect(report.plateBreakdown).toHaveLength(2)
    const p1 = report.plateBreakdown.find((p) => p.plateId === plate1.id)
    const p2 = report.plateBreakdown.find((p) => p.plateId === plate2.id)
    expect(p1?.tubeCount).toBe(1)
    expect(p1?.inExpectedPositionCount).toBe(0)
    expect(p2?.tubeCount).toBe(1)
    expect(p2?.inExpectedPositionCount).toBe(0)
  })

  it('returns inferenceReport with both unknownBarcodes and plateBreakdown when mix', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate1 = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const plate2 = await createTestMicronixPlate(testDb, { name: 'Plate2', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate1.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const [c2] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c2!.id,
      collectionId: plate2.id,
      barcode: 'MT002',
      position: 'A02',
    })

    const result = await inferPlateOrGetReport(testDb, {
      csvText: 'Well,Barcode\nA01,MT001\nA02,UNKNOWN\nA03,MT002',
      scannerConfigurationId: 'test-config',
    })

    expect(result).toHaveProperty('inferenceReport')
    const report = (result as { inferenceReport: { unknownBarcodes: string[]; plateBreakdown: unknown[] } }).inferenceReport
    expect(report.unknownBarcodes).toContain('UNKNOWN')
    expect(report.unknownBarcodes).toHaveLength(1)
    expect(report.plateBreakdown).toHaveLength(2)
  })

  it('returns plate when single plate and all barcodes known', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate.id,
      barcode: 'MT001',
      position: 'A01',
    })

    const result = await inferPlateOrGetReport(testDb, {
      csvText: 'Well,Barcode\nA01,MT001',
      scannerConfigurationId: 'test-config',
    })

    expect(result).toHaveProperty('plate')
    expect(result).not.toHaveProperty('inferenceReport')
    expect((result as { plate: { id: number; name: string } }).plate).toEqual({ id: plate.id, name: 'Plate1' })
  })

  it('reports archived barcodes in archivedBarcodes instead of unknownBarcodes', async () => {
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })

    await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MT-ARCH-ONLY',
      specimenId: specimen.id,
      unitId: unit.id,
      archivedAt: '2026-01-20 10:00:00',
      archiveReason: 'lost',
    })

    const result = await inferPlateOrGetReport(testDb, {
      csvText: 'Well,Barcode\nA01,MT-ARCH-ONLY',
      scannerConfigurationId: 'test-config',
    })

    expect(result).toEqual({
      inferenceReport: {
        unknownBarcodes: [],
        archivedBarcodes: ['MT-ARCH-ONLY'],
        plateBreakdown: [],
      },
    })
  })

  it('separates archivedBarcodes from unknownBarcodes and plateBreakdown in mixed scans', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate1 = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate1.id,
      barcode: 'MT001',
      position: 'A01',
    })

    await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MT-ARCH-MIX',
      specimenId: specimen.id,
      unitId: unit.id,
      archivedAt: '2026-01-20 10:00:00',
      archiveReason: 'consumed',
    })

    const result = await inferPlateOrGetReport(testDb, {
      csvText: 'Well,Barcode\nA01,MT001\nA02,MT-ARCH-MIX\nA03,UNKNOWN_X',
      scannerConfigurationId: 'test-config',
    })

    expect(result).toEqual({
      inferenceReport: {
        unknownBarcodes: ['UNKNOWN_X'],
        archivedBarcodes: ['MT-ARCH-MIX'],
        plateBreakdown: [
          {
            plateId: plate1.id,
            plateName: 'Plate1',
            tubeCount: 1,
            inExpectedPositionCount: 1,
          },
        ],
      },
    })
  })

  it('returns inferenceReport instead of inferring a plate when an archived barcode accompanies a single plate', async () => {
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate1 = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const now = utcNow()

    const [c1] = await testDb.insert(storageContainer).values({
      specimenId: specimen.id,
      unitId: unit.id,
      totalQuantity: 1.0,
      remainingQuantity: 1.0,
      created: now,
      lastUpdated: now,
    }).returning()
    await testDb.insert(micronixTube).values({
      id: c1!.id,
      collectionId: plate1.id,
      barcode: 'MT001',
      position: 'A01',
    })

    await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      barcode: 'MT-ARCH-SINGLE',
      specimenId: specimen.id,
      unitId: unit.id,
      archivedAt: '2026-01-20 10:00:00',
    })

    const result = await inferPlateOrGetReport(testDb, {
      csvText: 'Well,Barcode\nA01,MT001\nA02,MT-ARCH-SINGLE',
      scannerConfigurationId: 'test-config',
    })

    expect(result).toEqual({
      inferenceReport: {
        unknownBarcodes: [],
        archivedBarcodes: ['MT-ARCH-SINGLE'],
        plateBreakdown: [
          {
            plateId: plate1.id,
            plateName: 'Plate1',
            tubeCount: 1,
            inExpectedPositionCount: 1,
          },
        ],
      },
    })
  })

  it('counts unplaced tubes of the plate as expected, not as extras', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const tubes: Array<[string, string | null, number]> = [
      ['MT-PLACED', 'A01', 1],
      ['MT-NULL-1', null, 1],
      ['MT-NULL-2', null, 0],
      ['MT-BAD-POS', 'A1145868849', 1],
    ]
    for (const [barcode, position, remainingQuantity] of tubes) {
      const now = utcNow()
      const [container] = await testDb
        .insert(storageContainer)
        .values({
          specimenId: specimen.id,
          unitId: unit.id,
          totalQuantity: 1.0,
          remainingQuantity,
          created: now,
          lastUpdated: now,
        })
        .returning()
      await testDb.insert(micronixTube).values({ id: container!.id, collectionId: plate.id, barcode, position })
    }

    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT-PLACED\nB01,MT-NULL-1\nC01,MT-NULL-2\nD01,STRANGER',
      plateId: plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.summary).toMatchObject({
      totalExpected: 4,
      matched: 1,
      unplacedInScan: 2,
      extraInScan: 1,
      missingInScan: 1,
      mismatch: 0,
      exhaustedCount: 1,
    })
    expect(result.wells.map((w) => [w.position, w.status])).toEqual([
      ['A01', 'match'],
      ['B01', 'unplaced_in_scan'],
      ['C01', 'unplaced_in_scan'],
      ['D01', 'extra_in_scan'],
    ])
    const c01 = result.wells.find((w) => w.position === 'C01')!
    expect(c01.exhausted).toBe(true)
    expect(c01.scanBarcodeOrigin).toEqual({ plateId: plate.id, plateName: 'Plate1', position: '' })
    expect(result.unplaced).toEqual([
      { barcode: 'MT-NULL-1', storedPosition: null, scannedPosition: 'B01' },
      { barcode: 'MT-NULL-2', storedPosition: null, scannedPosition: 'C01' },
      { barcode: 'MT-BAD-POS', storedPosition: 'A1145868849', scannedPosition: null },
    ])
  })

  it('still reports a mismatch when an unplaced tube sits where a placed tube is expected', async () => {
    await setScannerConfigurations(testDb, {
      configurations: [
        {
          id: 'test-config',
          name: 'Test',
          barcodeColumn: 'Barcode',
          positionType: 'single',
          positionColumn: 'Well',
          skipRows: 0,
        },
      ],
    }, null)

    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const location = await createTestLocation(testDb, {
      name: 'Loc',
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'Plate1', locationId: location.id })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Blood' })
    const specimen = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    for (const [barcode, position] of [['MT-A01', 'A01'], ['MT-NULL', null]] as const) {
      const now = utcNow()
      const [container] = await testDb
        .insert(storageContainer)
        .values({ specimenId: specimen.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: now, lastUpdated: now })
        .returning()
      await testDb.insert(micronixTube).values({ id: container!.id, collectionId: plate.id, barcode, position })
    }

    const result = await validatePlateScan(testDb, {
      csvText: 'Well,Barcode\nA01,MT-NULL',
      plateId: plate.id,
      scannerConfigurationId: 'test-config',
    })

    expect(result.wells.map((w) => [w.position, w.status])).toEqual([['A01', 'mismatch']])
    expect(result.summary).toMatchObject({ totalExpected: 2, mismatch: 1, unplacedInScan: 1, extraInScan: 0, missingInScan: 0 })
    expect(result.unplaced).toEqual([{ barcode: 'MT-NULL', storedPosition: null, scannedPosition: 'A01' }])
  })
})
