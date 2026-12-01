import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { setupTestDatabase, cleanupTestDatabase } from '../../__tests__/helpers/db-setup'
import type { Database } from '../../db/client'
import {
  createTestStudy,
  createTestStudySubject,
  createTestSpecimenType,
  createTestSpecimen,
  createTestStorageType,
  createTestLocation,
  createTestMicronixPlate,
  createTestUnit,
  createTestTag,
  createTestStorageContainer,
  createTestMicronixTube,
} from '../../__tests__/helpers/factories'
import { micronixTube, storageContainer, storageContainerTag } from '../../db/schema'
import { utcNow } from '../datetime'
import { loadContainerReadViews, loadContainerReadViewsByIds } from '../container-read-view'

describe('Container read view', () => {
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

  it('assembles placement, Tags, Specimen summary, and Source in one view', async () => {
    const study = await createTestStudy(testDb, {
      title: 'Read View Study',
      shortCode: 'RVS1',
      leadPerson: 'Dr. Read',
    })
    const subject = await createTestStudySubject(testDb, { studyId: study.id, name: 'RV-001' })
    const specimenType = await createTestSpecimenType(testDb, { name: 'Whole Blood' })
    const spec = await createTestSpecimen(testDb, specimenType.id, { studySubjectId: subject.id })
    const unit = await createTestUnit(testDb, { symbol: 'uL-rv', name: 'microliter', category: 'volume' })
    const storageType = await createTestStorageType(testDb, { name: 'Freezer' })
    const loc = await createTestLocation(testDb, {
      name: 'Slot RV',
      storageTypeId: String(storageType.id),
      canContainCollections: true,
      path: 'Freezer/Slot RV',
    })
    const plate = await createTestMicronixPlate(testDb, { name: 'RV-Plate', locationId: loc.id })
    const now = utcNow()
    const [container] = await testDb
      .insert(storageContainer)
      .values({
        specimenId: spec.id,
        unitId: unit.id,
        totalQuantity: 1,
        remainingQuantity: 1,
        created: now,
        lastUpdated: now,
      })
      .returning()
    await testDb.insert(micronixTube).values({
      id: container.id,
      collectionId: plate.id,
      barcode: 'RV-MT-1',
      position: 'A01',
    })
    const tag = await createTestTag(testDb, { name: 'priority' })
    await testDb.insert(storageContainerTag).values({
      storageContainerId: container.id,
      tagId: tag.id,
    })

    const [view] = await loadContainerReadViews(testDb, [container])

    expect(view.containerType).toBe('micronix_tube')
    expect(view.collection?.name).toBe('RV-Plate')
    expect(view.micronixTube?.barcode).toBe('RV-MT-1')
    expect(view.tags.map((t) => t.name)).toEqual(['priority'])
    expect(view.specimen?.id).toBe(spec.id)
    expect(view.specimen?.specimenType?.name).toBe('Whole Blood')
    expect(view.source).toMatchObject({
      type: 'subject',
      name: 'RV-001',
      study: { code: 'RVS1', title: 'Read View Study' },
    })
  })

  it('marks the Location effectiveIsExternal when its root is an External Location', async () => {
    const specimenType = await createTestSpecimenType(testDb, { name: 'Whole Blood' })
    const spec = await createTestSpecimen(testDb, specimenType.id)
    const unit = await createTestUnit(testDb, { symbol: 'uL-ext', name: 'microliter', category: 'volume' })
    const shipment = await createTestStorageType(testDb, { name: 'Shipment' })
    const freezerType = await createTestStorageType(testDb, { name: 'Freezer' })
    const shipped = await createTestLocation(testDb, { name: 'Shipped', storageTypeId: String(shipment.id), isExternal: true })
    const collaborator = await createTestLocation(testDb, { name: 'Collaborator X', parentId: shipped.id, canContainCollections: true })
    const freezer = await createTestLocation(testDb, { name: 'Freezer 1', storageTypeId: String(freezerType.id), canContainCollections: true })
    const offSitePlate = await createTestMicronixPlate(testDb, { name: 'Off-site plate', locationId: collaborator.id })
    const onSitePlate = await createTestMicronixPlate(testDb, { name: 'On-site plate', locationId: freezer.id })
    const offSite = await createTestStorageContainer(testDb, { specimenId: spec.id, unitId: unit.id })
    const onSite = await createTestStorageContainer(testDb, { specimenId: spec.id, unitId: unit.id })
    await createTestMicronixTube(testDb, { containerId: offSite.id, collectionId: offSitePlate.id, barcode: 'EXT-1', position: 'A01' })
    await createTestMicronixTube(testDb, { containerId: onSite.id, collectionId: onSitePlate.id, barcode: 'EXT-2', position: 'A01' })

    const views = await loadContainerReadViewsByIds(testDb, [offSite.id, onSite.id])

    expect(views.get(offSite.id)?.location).toMatchObject({ id: collaborator.id, effectiveIsExternal: true })
    expect(views.get(onSite.id)?.location).toMatchObject({ id: freezer.id, effectiveIsExternal: false })
  })

  it('omits missing ids from the map form', async () => {
    const views = await loadContainerReadViewsByIds(testDb, [99999])
    expect(views.size).toBe(0)
  })
})
