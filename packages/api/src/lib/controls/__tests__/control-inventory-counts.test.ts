import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Database } from '../../../db/client'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createTestArchivedContainer,
  createTestBox,
  createTestControlBatch,
  createTestControlDefinition,
  createTestCryovialBox,
  createTestLocation,
  createTestMicronixPlate,
  createTestSheet,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageType,
  createTestUnit,
} from '../../../__tests__/helpers/factories'
import {
  buildControlInventoryCountSubqueries,
  controlInventoryCountSelectFields,
  type BuildControlInventoryCountSubqueriesOptions,
} from '../control-inventory-counts'
import {
  controlBatch,
  controlDefinition,
  cryovialTube,
  micronixTube,
  paper,
  staticWell,
  storageContainer,
} from '../../../db/schema'
import { eq } from 'drizzle-orm'
import { utcNow } from '../../datetime'

describe('buildControlInventoryCountSubqueries', () => {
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

  async function createMicronixContainer(
    specimenId: number,
    remainingQuantity: number,
    unitId: number,
  ) {
    const now = utcNow()
    const [container] = await testDb
      .insert(storageContainer)
      .values({
        specimenId,
        unitId,
        totalQuantity: 1,
        remainingQuantity,
        created: now,
        lastUpdated: now,
      })
      .returning()

    const storageType = await createTestStorageType(testDb, { name: `Lab-${container!.id}` })
    const location = await createTestLocation(testDb, {
      name: `Lab-${container!.id}`,
      storageTypeId: String(storageType.id),
    })
    const plate = await createTestMicronixPlate(testDb, {
      name: `Plate-${container!.id}`,
      locationId: location.id,
    })
    await testDb.insert(micronixTube).values({
      id: container!.id,
      collectionId: plate.id,
      barcode: `MX-${container!.id}`,
      position: 'A01',
    })

    return container!
  }

  async function queryBatchCounts(
    batchId: number,
    options: BuildControlInventoryCountSubqueriesOptions,
  ) {
    const subqueries = buildControlInventoryCountSubqueries(testDb, options)
    const fields = controlInventoryCountSelectFields(subqueries)

    return testDb
      .select(fields)
      .from(controlBatch)
      .leftJoin(subqueries.specimenCounts, eq(controlBatch.id, subqueries.specimenCounts.batchId))
      .leftJoin(subqueries.spotCounts, eq(controlBatch.id, subqueries.spotCounts.batchId))
      .leftJoin(subqueries.micronixCounts, eq(controlBatch.id, subqueries.micronixCounts.batchId))
      .leftJoin(subqueries.cryovialCounts, eq(controlBatch.id, subqueries.cryovialCounts.batchId))
      .leftJoin(subqueries.staticWellCounts, eq(controlBatch.id, subqueries.staticWellCounts.batchId))
      .leftJoin(subqueries.tubeCounts, eq(controlBatch.id, subqueries.tubeCounts.batchId))
      .where(eq(controlBatch.id, batchId))
      .get()
  }

  async function queryDefinitionCounts(
    definitionId: number,
    options: BuildControlInventoryCountSubqueriesOptions,
  ) {
    const subqueries = buildControlInventoryCountSubqueries(testDb, options)
    const fields = controlInventoryCountSelectFields(subqueries)

    return testDb
      .select(fields)
      .from(controlDefinition)
      .leftJoin(
        subqueries.specimenCounts,
        eq(controlDefinition.id, subqueries.specimenCounts.definitionId),
      )
      .leftJoin(subqueries.spotCounts, eq(controlDefinition.id, subqueries.spotCounts.definitionId))
      .leftJoin(subqueries.micronixCounts, eq(controlDefinition.id, subqueries.micronixCounts.definitionId))
      .leftJoin(subqueries.cryovialCounts, eq(controlDefinition.id, subqueries.cryovialCounts.definitionId))
      .leftJoin(
        subqueries.staticWellCounts,
        eq(controlDefinition.id, subqueries.staticWellCounts.definitionId),
      )
      .leftJoin(subqueries.tubeCounts, eq(controlDefinition.id, subqueries.tubeCounts.definitionId))
      .where(eq(controlDefinition.id, definitionId))
      .get()
  }

  it('counts all micronix tubes when countScope is all', async () => {
    const unit = await createTestUnit(testDb, {
      symbol: `uL-all-${Date.now()}`,
      name: 'microliter',
      category: 'volume',
    })
    const definition = await createTestControlDefinition(testDb, { name: 'Def All' })
    const batch = await createTestControlBatch(testDb, definition.id, { name: 'Batch All' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Control specimen' })
    const inStockSpecimen = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })
    const depletedSpecimen = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })

    await createMicronixContainer(inStockSpecimen.id, 1, unit.id)
    await createMicronixContainer(depletedSpecimen.id, 0, unit.id)

    const counts = await queryBatchCounts(batch.id, { groupBy: 'batch', countScope: 'all' })

    expect(counts).toMatchObject({
      specimenCount: 2,
      micronixCount: 2,
      tubeCount: 2,
      inventoryTotal: 2,
    })
  })

  it('counts only in-stock micronix tubes when countScope is in_stock', async () => {
    const unit = await createTestUnit(testDb, {
      symbol: `uL-stock-${Date.now()}`,
      name: 'microliter',
      category: 'volume',
    })
    const definition = await createTestControlDefinition(testDb, { name: 'Def Stock' })
    const batch = await createTestControlBatch(testDb, definition.id, { name: 'Batch Stock' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Control specimen' })
    const inStockSpecimen = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })
    const depletedSpecimen = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })

    await createMicronixContainer(inStockSpecimen.id, 1, unit.id)
    await createMicronixContainer(depletedSpecimen.id, 0, unit.id)

    const counts = await queryBatchCounts(batch.id, { groupBy: 'batch', countScope: 'in_stock' })

    expect(counts).toMatchObject({
      specimenCount: 2,
      micronixCount: 1,
      tubeCount: 1,
      inventoryTotal: 1,
    })
  })

  it('aggregates definition-level counts across batches', async () => {
    const unit = await createTestUnit(testDb, {
      symbol: `uL-agg-${Date.now()}`,
      name: 'microliter',
      category: 'volume',
    })
    const definition = await createTestControlDefinition(testDb, { name: 'Def Agg' })
    const batchA = await createTestControlBatch(testDb, definition.id, { name: 'Batch A' })
    const batchB = await createTestControlBatch(testDb, definition.id, { name: 'Batch B' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Control specimen' })

    const specimenA = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batchA.id })
    const specimenB = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batchB.id })

    await createMicronixContainer(specimenA.id, 1, unit.id)
    await createMicronixContainer(specimenB.id, 0, unit.id)

    const counts = await queryDefinitionCounts(definition.id, {
      groupBy: 'definition',
      countScope: 'in_stock',
    })

    expect(counts).toMatchObject({
      specimenCount: 2,
      micronixCount: 1,
      tubeCount: 1,
    })
  })

  it('excludes Archived containers from batch and definition in_stock counts even with remainingQuantity > 0', async () => {
    const unit = await createTestUnit(testDb, {
      symbol: `uL-arch-${Date.now()}`,
      name: 'microliter',
      category: 'volume',
    })
    const definition = await createTestControlDefinition(testDb, { name: 'Def Archived' })
    const batch = await createTestControlBatch(testDb, definition.id, { name: 'Batch Archived' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Control specimen' })
    const storedSpec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })
    const archivedSpec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })

    // Stored in-stock micronix tube + stored paper with 3 spots
    await createMicronixContainer(storedSpec.id, 1, unit.id)
    const storageType = await createTestStorageType(testDb, { name: 'Paper Storage' })
    const location = await createTestLocation(testDb, {
      name: 'Paper Freezer',
      storageTypeId: String(storageType.id),
    })
    const paperBox = await createTestBox(testDb, { name: 'Paper Box', locationId: location.id })
    const paperSheet = await createTestSheet(testDb, { name: 'Sheet 1', boxId: paperBox.id })
    const now = utcNow()
    const [storedPaper] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: storedSpec.id,
        unitId: unit.id,
        totalQuantity: 3,
        remainingQuantity: 3,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(paper).values({
      id: storedPaper!.id,
      sheetId: paperSheet.id,
      sublabel: 'S1',
    })

    // Stored cryovial & static well just to confirm non-archived still count if needed,
    // plus Archived containers of every subtype with remainingQuantity > 0:
    await createTestArchivedContainer(testDb, {
      containerType: 'micronix_tube',
      specimenId: archivedSpec.id,
      unitId: unit.id,
      remainingQuantity: 5,
      barcode: 'ARCH-MX-1',
    })
    await createTestArchivedContainer(testDb, {
      containerType: 'cryovial_tube',
      specimenId: archivedSpec.id,
      unitId: unit.id,
      remainingQuantity: 5,
      barcode: 'ARCH-CV-1',
    })
    await createTestArchivedContainer(testDb, {
      containerType: 'static_well',
      specimenId: archivedSpec.id,
      unitId: unit.id,
      remainingQuantity: 5,
    })
    await createTestArchivedContainer(testDb, {
      containerType: 'paper',
      specimenId: archivedSpec.id,
      unitId: unit.id,
      remainingQuantity: 10,
      sublabel: 'ARCH-P1',
    })

    // Ensure cryovialBox & staticWell imports stay clean by seeding a stored cryovial + static well as controls
    const cryoBox = await createTestCryovialBox(testDb, { name: 'Cryo Box', locationId: location.id })
    const [storedCryo] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: storedSpec.id,
        unitId: unit.id,
        totalQuantity: 1,
        remainingQuantity: 1,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(cryovialTube).values({
      id: storedCryo!.id,
      collectionId: cryoBox.id,
      barcode: 'CV-STORED-1',
      position: 'A01',
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'SW Plate', locationId: location.id })
    const [storedSw] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: storedSpec.id,
        unitId: unit.id,
        totalQuantity: 1,
        remainingQuantity: 1,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(staticWell).values({
      id: storedSw!.id,
      collectionId: plate.id,
      position: 'B02',
    })

    const batchCounts = await queryBatchCounts(batch.id, { groupBy: 'batch', countScope: 'in_stock' })
    expect(batchCounts).toMatchObject({
      specimenCount: 2,
      spotCount: 3,
      micronixCount: 1,
      cryovialCount: 1,
      staticWellCount: 1,
      tubeCount: 3,
      inventoryTotal: 6,
    })

    const defCounts = await queryDefinitionCounts(definition.id, {
      groupBy: 'definition',
      countScope: 'in_stock',
    })
    expect(defCounts).toMatchObject({
      specimenCount: 2,
      spotCount: 3,
      micronixCount: 1,
      cryovialCount: 1,
      staticWellCount: 1,
      tubeCount: 3,
      inventoryTotal: 6,
    })
  })

  it('excludes off-site containers under an External Location from in_stock counts but keeps them in all counts', async () => {
    const unit = await createTestUnit(testDb, {
      symbol: `uL-offsite-${Date.now()}`,
      name: 'microliter',
      category: 'volume',
    })
    const definition = await createTestControlDefinition(testDb, { name: 'Def Off-site' })
    const batch = await createTestControlBatch(testDb, definition.id, { name: 'Batch Off-site' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Control specimen' })
    const spec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })

    // One on-site micronix tube in a freezer.
    await createMicronixContainer(spec.id, 1, unit.id)

    // Off-site: every subtype under an External root (directly or through a child Location).
    const storageType = await createTestStorageType(testDb, { name: 'Shipping' })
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
    const plate = await createTestMicronixPlate(testDb, { name: 'Shipped plate', locationId: collaborator.id })
    const cryoBox = await createTestCryovialBox(testDb, { name: 'Shipped box', locationId: collaborator.id })
    const paperBox = await createTestBox(testDb, { name: 'Shipped card box', locationId: collaborator.id })
    const paperSheet = await createTestSheet(testDb, { name: 'Shipped sheet', boxId: paperBox.id })
    const now = utcNow()
    const addContainer = async (remainingQuantity: number) => {
      const [container] = await testDb
        .insert(storageContainer)
        .values({ specimenId: spec.id, unitId: unit.id, totalQuantity: remainingQuantity, remainingQuantity, created: now, lastUpdated: now })
        .returning()
      return container!
    }
    const offSiteTube = await addContainer(1)
    await testDb.insert(micronixTube).values({ id: offSiteTube.id, collectionId: plate.id, barcode: 'OFF-MX-1', position: 'A01' })
    const offSiteVial = await addContainer(1)
    await testDb.insert(cryovialTube).values({ id: offSiteVial.id, collectionId: cryoBox.id, barcode: 'OFF-CV-1', position: 'A01' })
    const offSiteWell = await addContainer(1)
    await testDb.insert(staticWell).values({ id: offSiteWell.id, collectionId: plate.id, position: 'B01' })
    const offSitePaper = await addContainer(4)
    await testDb.insert(paper).values({ id: offSitePaper.id, sheetId: paperSheet.id, sublabel: 'OFF-P1' })

    const inStock = { specimenCount: 1, spotCount: 0, micronixCount: 1, cryovialCount: 0, staticWellCount: 0, tubeCount: 1, inventoryTotal: 1 }
    expect(await queryBatchCounts(batch.id, { groupBy: 'batch', countScope: 'in_stock' })).toMatchObject(inStock)
    expect(await queryDefinitionCounts(definition.id, { groupBy: 'definition', countScope: 'in_stock' })).toMatchObject(inStock)

    expect(await queryBatchCounts(batch.id, { groupBy: 'batch', countScope: 'all' })).toMatchObject({
      spotCount: 4,
      micronixCount: 2,
      cryovialCount: 1,
      staticWellCount: 1,
      tubeCount: 4,
      inventoryTotal: 8,
    })
  })
})
