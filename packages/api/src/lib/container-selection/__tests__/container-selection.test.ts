import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { count } from 'drizzle-orm'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import { SQL_IN_CHUNK_SIZE } from '../../sql-helpers'
import {
  createTestArchivedContainer,
  createTestControlBatch,
  createTestControlDefinition,
  createTestCryovialBox,
  createTestContainerTags,
  createTestCryovialTube,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestStaticWell,
  createTestPaper,
  createTestSheet,
  createTestBox,
  createTestBag,
  createTestStudy,
  createTestStudySubject,
  createTestTag,
  createTestUnit,
} from '../../../__tests__/helpers/factories'
import type { Database } from '../../../db/client'
import { sheet as sheetTable, storageContainer as storageContainerTable } from '../../../db/schema'
import {
  containerHasAllTags,
  containerHasCustody,
  containerTypesFilter,
  parseCustodyQueryParam,
  readCustodyQueryParams,
  selectContainers,
  selectContainerSelectionTypes,
  type ContainerSelection,
  type ContainerSelectionFilters,
} from '..'
import { ValidationError } from '../../error-handler'

describe('selectContainers', () => {
  let db: Database
  let sqlite: SQLiteDatabase
  let unitId: number
  let specimenTypeId: number
  let plateId: number
  let cryovialBoxId: number
  let storageTypeId: string
  let barcodeCount = 0

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    unitId = (await createTestUnit(db, { symbol: 'uL', name: 'microliter', category: 'volume' })).id as number
    specimenTypeId = (await createTestSpecimenType(db, { name: 'Blood' })).id
    storageTypeId = String((await createTestStorageType(db, { name: 'Freezer -80' })).id)
    const freezer = await createTestLocation(db, { name: 'Freezer', storageTypeId, canContainCollections: true })
    plateId = (await createTestMicronixPlate(db, { name: 'Plate', locationId: freezer.id })).id
    cryovialBoxId = (await createTestCryovialBox(db, { name: 'Box', locationId: freezer.id })).id
  })

  afterEach(() => cleanupTestDatabase(sqlite))

  async function seedSubject(studyId: number, name: string) {
    return createTestStudySubject(db, { studyId, name })
  }

  async function seedSpecimen(
    source: { studySubjectId: number } | { controlBatchId: number },
    fields: { collectionDate?: string; created?: string; specimenTypeId?: number } = {},
  ) {
    return createTestSpecimen(db, fields.specimenTypeId ?? specimenTypeId, {
      ...source,
      collectionDate: fields.collectionDate,
      created: fields.created,
    })
  }

  type ContainerKind = 'micronix_tube' | 'cryovial_tube' | 'unknown'

  async function seedContainer(
    specimenId: number,
    options: { kind?: ContainerKind; created?: string; collectionId?: number; barcode?: string } = {},
  ) {
    const container = await createTestStorageContainer(db, { specimenId, unitId, created: options.created })
    const kind = options.kind ?? 'micronix_tube'
    if (kind === 'micronix_tube') {
      barcodeCount += 1
      await createTestMicronixTube(db, {
        containerId: container.id,
        collectionId: options.collectionId ?? plateId,
        barcode: options.barcode ?? `MX${barcodeCount}`,
      })
    } else if (kind === 'cryovial_tube') {
      await createTestCryovialTube(db, { containerId: container.id, collectionId: options.collectionId ?? cryovialBoxId })
    }
    return container
  }

  const ids = (rows: Array<{ id: number }>) => rows.map((row) => row.id)

  describe('study selection', () => {
    it("returns the Study's Containers, their Specimens and each Container's type", async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const other = await createTestStudy(db, { title: 'Other', shortCode: 'S2' })
      const subject = await seedSubject(study.id, 'P1')
      const otherSubject = await seedSubject(other.id, 'Q1')
      const specimen = await seedSpecimen({ studySubjectId: subject.id })
      const tube = await seedContainer(specimen.id, { kind: 'micronix_tube' })
      const vial = await seedContainer(specimen.id, { kind: 'cryovial_tube' })
      await seedContainer((await seedSpecimen({ studySubjectId: otherSubject.id })).id)

      const result = await selectContainers(db, { kind: 'study', studyId: study.id })

      expect(ids(result.containers)).toEqual([tube.id, vial.id])
      expect(ids(result.specimens)).toEqual([specimen.id])
      expect(result.containerTypes).toEqual(
        new Map([
          [tube.id, 'micronix_tube'],
          [vial.id, 'cryovial_tube'],
        ]),
      )
    })

    it('includes Specimens without Containers when no Container-level filter is set', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const stored = await seedSpecimen({ studySubjectId: subject.id })
      await seedContainer(stored.id)
      const unstored = await seedSpecimen({ studySubjectId: subject.id })

      const result = await selectContainers(db, { kind: 'study', studyId: study.id })

      expect(ids(result.specimens)).toEqual([stored.id, unstored.id])
      expect(result.containers).toHaveLength(1)
      expect(result.hasContainerLevelFilter).toBe(false)
    })

    it('matches nothing for an unknown Study id', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      await seedContainer((await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id })).id)

      const result = await selectContainers(db, { kind: 'study', studyId: study.id + 999 })

      expect(result).toEqual({ containers: [], specimens: [], containerTypes: new Map(), hasContainerLevelFilter: false })
    })
  })

  const selectionKinds: Array<
    [string, (studyId: number, subjectId: number, filters: ContainerSelectionFilters) => ContainerSelection]
  > = [
    ['study', (studyId, _subjectId, filters) => ({ kind: 'study', studyId, filters })],
    ['subject-list', (studyId, subjectId, filters) => ({ kind: 'subjects', subjects: [{ studyId, subjectId }], filters })],
    ['whole-database', (_studyId, _subjectId, filters) => ({ kind: 'database', filters })],
    ['Subject-only whole-database', (_studyId, _subjectId, filters) => ({ kind: 'database', sourceType: 'subject', filters })],
  ]

  describe.each(selectionKinds)('filters on a %s selection', (_kind, select) => {
    it('keeps Specimens of the listed specimen types', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const plasmaTypeId = (await createTestSpecimenType(db, { name: 'Plasma' })).id
      const dbsTypeId = (await createTestSpecimenType(db, { name: 'DBS' })).id
      const blood = await seedSpecimen({ studySubjectId: subject.id })
      const plasma = await seedSpecimen({ studySubjectId: subject.id }, { specimenTypeId: plasmaTypeId })
      await seedSpecimen({ studySubjectId: subject.id }, { specimenTypeId: dbsTypeId })
      const bloodTube = await seedContainer(blood.id)
      const plasmaTube = await seedContainer(plasma.id)

      const result = await selectContainers(db, select(study.id, subject.id, { specimenTypeIds: [specimenTypeId, plasmaTypeId] }))

      expect(ids(result.specimens)).toEqual([blood.id, plasma.id])
      expect(ids(result.containers)).toEqual([bloodTube.id, plasmaTube.id])
    })

    it('keeps Specimens collected inside the collection date range, both ends inclusive', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      await seedSpecimen({ studySubjectId: subject.id }, { collectionDate: '2024-01-31' })
      const first = await seedSpecimen({ studySubjectId: subject.id }, { collectionDate: '2024-02-01' })
      const last = await seedSpecimen({ studySubjectId: subject.id }, { collectionDate: '2024-02-29' })
      await seedSpecimen({ studySubjectId: subject.id }, { collectionDate: '2024-03-01' })
      await seedSpecimen({ studySubjectId: subject.id })

      const result = await selectContainers(db, select(study.id, subject.id, { collectionDate: { from: '2024-02-01', to: '2024-02-29' } }))

      expect(ids(result.specimens)).toEqual([first.id, last.id])
    })

    it('filters Specimen created on the Specimen, not on its Containers', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const january = await seedSpecimen({ studySubjectId: subject.id }, { created: '2024-01-15 10:00:00' })
      const januaryTube = await seedContainer(january.id, { created: '2024-06-01 09:00:00' })
      const june = await seedSpecimen({ studySubjectId: subject.id }, { created: '2024-06-01 09:00:00' })
      await seedContainer(june.id, { created: '2024-01-15 10:00:00' })

      const result = await selectContainers(db, select(study.id, subject.id, { specimenCreated: { from: '2024-01-01', to: '2024-01-31' } }))

      expect(ids(result.specimens)).toEqual([january.id])
      expect(ids(result.containers)).toEqual([januaryTube.id])
    })

    it('filters Container created on the Container, keeping only Specimens with a matching Container', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const january = await seedSpecimen({ studySubjectId: subject.id }, { created: '2024-06-01 09:00:00' })
      const januaryTube = await seedContainer(january.id, { created: '2024-01-31 23:59:59' })
      await seedContainer(january.id, { created: '2024-02-01 00:00:00' })
      const june = await seedSpecimen({ studySubjectId: subject.id }, { created: '2024-01-15 10:00:00' })
      await seedContainer(june.id, { created: '2024-06-01 09:00:00' })
      await seedSpecimen({ studySubjectId: subject.id }, { created: '2024-01-15 10:00:00' })

      const result = await selectContainers(db, select(study.id, subject.id, { containerCreated: { from: '2024-01-01', to: '2024-01-31' } }))

      expect(ids(result.containers)).toEqual([januaryTube.id])
      expect(ids(result.specimens)).toEqual([january.id])
      expect(result.hasContainerLevelFilter).toBe(true)
    })

    it('keeps Containers of the listed container types, and only their Specimens', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const both = await seedSpecimen({ studySubjectId: subject.id })
      await seedContainer(both.id, { kind: 'micronix_tube' })
      const vial = await seedContainer(both.id, { kind: 'cryovial_tube' })
      const tubeOnly = await seedSpecimen({ studySubjectId: subject.id })
      await seedContainer(tubeOnly.id, { kind: 'micronix_tube' })
      const untypedOnly = await seedSpecimen({ studySubjectId: subject.id })
      const untyped = await seedContainer(untypedOnly.id, { kind: 'unknown' })

      const vials = await selectContainers(db, select(study.id, subject.id, { containerTypes: containerTypesFilter(['cryovial_tube', 'not_a_type']) }))
      const unknown = await selectContainers(db, select(study.id, subject.id, { containerTypes: ['unknown'] }))

      expect(ids(vials.containers)).toEqual([vial.id])
      expect(ids(vials.specimens)).toEqual([both.id])
      expect(vials.containerTypes).toEqual(new Map([[vial.id, 'cryovial_tube']]))
      expect(ids(unknown.containers)).toEqual([untyped.id])
      expect(ids(unknown.specimens)).toEqual([untypedOnly.id])
    })

    it('matches nothing when every listed container type is unrecognised', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      await seedContainer((await seedSpecimen({ studySubjectId: subject.id })).id)

      const result = await selectContainers(db, select(study.id, subject.id, { containerTypes: containerTypesFilter(['not_a_type']) }))

      expect(result).toEqual({ containers: [], specimens: [], containerTypes: new Map(), hasContainerLevelFilter: true })
    })

    it('keeps Containers carrying every selected Tag, and only their Specimens', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const red = (await createTestTag(db, { name: 'red' })).id
      const blue = (await createTestTag(db, { name: 'blue' })).id
      const both = await seedSpecimen({ studySubjectId: subject.id })
      const bothTube = await seedContainer(both.id)
      await createTestContainerTags(db, bothTube.id, [red, blue])
      const redOnly = await seedSpecimen({ studySubjectId: subject.id })
      await createTestContainerTags(db, (await seedContainer(redOnly.id)).id, [red])

      const result = await selectContainers(db, select(study.id, subject.id, { tagIds: [red, blue] }))

      expect(ids(result.containers)).toEqual([bothTube.id])
      expect(ids(result.specimens)).toEqual([both.id])
    })

    it('matches nothing when a selected Tag id is unknown', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const red = (await createTestTag(db, { name: 'red' })).id
      const subject = await seedSubject(study.id, 'P1')
      const specimen = await seedSpecimen({ studySubjectId: subject.id })
      await createTestContainerTags(db, (await seedContainer(specimen.id)).id, [red])

      const result = await selectContainers(db, select(study.id, subject.id, { tagIds: [red, red + 999] }))

      expect(result.containers).toEqual([])
    })

    it('treats an empty Tag list as no Tag filter, unlike an empty container type list', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const red = (await createTestTag(db, { name: 'red' })).id
      const stored = await seedSpecimen({ studySubjectId: subject.id })
      const tagged = await seedContainer(stored.id)
      await createTestContainerTags(db, tagged.id, [red])
      const untagged = await seedContainer(stored.id)
      const unstored = await seedSpecimen({ studySubjectId: subject.id })

      const noTags = await selectContainers(db, select(study.id, subject.id, { tagIds: [] }))
      const omitted = await selectContainers(db, select(study.id, subject.id, {}))
      const noTypes = await selectContainers(db, select(study.id, subject.id, { containerTypes: [] }))

      expect(noTags).toEqual(omitted)
      expect(ids(noTags.containers)).toEqual([tagged.id, untagged.id])
      expect(ids(noTags.specimens)).toEqual([stored.id, unstored.id])
      expect(noTags.hasContainerLevelFilter).toBe(false)
      expect(noTypes).toEqual({ containers: [], specimens: [], containerTypes: new Map(), hasContainerLevelFilter: true })
    })

    it('keeps Containers stored in the Location or any Location under it, and only their Specimens', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const room = await createTestLocation(db, { name: 'Room', storageTypeId })
      const rack = await createTestLocation(db, { name: 'Rack', parentId: room.id, canContainCollections: true })
      const shelf = await createTestLocation(db, { name: 'Shelf', parentId: rack.id, canContainCollections: true })
      const shelfPlate = (await createTestMicronixPlate(db, { name: 'Shelf plate', locationId: shelf.id })).id
      const rackBox = (await createTestCryovialBox(db, { name: 'Rack box', locationId: rack.id })).id
      const shelfSheet = (
        await createTestSheet(db, { name: 'Sheet A', boxId: (await createTestBox(db, { name: 'Card box', locationId: shelf.id })).id })
      ).id
      const rackSheet = (
        await createTestSheet(db, { name: 'Sheet B', bagId: (await createTestBag(db, { name: 'Bag', locationId: rack.id })).id })
      ).id

      const specimen = await seedSpecimen({ studySubjectId: subject.id })
      const tube = await seedContainer(specimen.id, { collectionId: shelfPlate })
      const vial = await seedContainer(specimen.id, { kind: 'cryovial_tube', collectionId: rackBox })
      const well = await seedContainer(specimen.id, { kind: 'unknown' })
      await createTestStaticWell(db, { containerId: well.id, collectionId: shelfPlate })
      const boxedPaper = await seedContainer(specimen.id, { kind: 'unknown' })
      await createTestPaper(db, { containerId: boxedPaper.id, sheetId: shelfSheet })
      const baggedPaper = await seedContainer(specimen.id, { kind: 'unknown' })
      await createTestPaper(db, { containerId: baggedPaper.id, sheetId: rackSheet })
      await seedContainer(specimen.id)
      await seedContainer(specimen.id, { kind: 'unknown' })
      const elsewhere = await seedSpecimen({ studySubjectId: subject.id })
      await seedContainer(elsewhere.id)

      const underRack = await selectContainers(db, select(study.id, subject.id, { locationId: rack.id }))
      const underShelf = await selectContainers(db, select(study.id, subject.id, { locationId: shelf.id }))
      const unknown = await selectContainers(db, select(study.id, subject.id, { locationId: 99999 }))

      expect(ids(underRack.containers)).toEqual([tube.id, vial.id, well.id, boxedPaper.id, baggedPaper.id])
      expect(ids(underRack.specimens)).toEqual([specimen.id])
      expect(ids(underShelf.containers)).toEqual([tube.id, well.id, boxedPaper.id])
      expect(unknown).toEqual({ containers: [], specimens: [], containerTypes: new Map(), hasContainerLevelFilter: true })
    })

    it('filters Containers by custody without dropping Specimens that have zero or only archived Containers', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const mixedSpecimen = await seedSpecimen({ studySubjectId: subject.id })
      const onSiteTube = await seedContainer(mixedSpecimen.id, { kind: 'micronix_tube' })
      const archivedVial = await createTestArchivedContainer(db, {
        containerType: 'cryovial_tube',
        specimenId: mixedSpecimen.id,
        unitId,
        archiveReason: 'consumed',
      })
      const archivedOnlySpecimen = await seedSpecimen({ studySubjectId: subject.id })
      const archivedTube = await createTestArchivedContainer(db, {
        containerType: 'micronix_tube',
        specimenId: archivedOnlySpecimen.id,
        unitId,
        archiveReason: 'discarded',
      })
      const emptySpecimen = await seedSpecimen({ studySubjectId: subject.id })
      const untypedSpecimen = await seedSpecimen({ studySubjectId: subject.id })
      const untypedContainer = await seedContainer(untypedSpecimen.id, { kind: 'unknown' })

      const allSpecimenIds = [mixedSpecimen.id, archivedOnlySpecimen.id, emptySpecimen.id, untypedSpecimen.id]

      const onSite = await selectContainers(db, select(study.id, subject.id, { custody: ['on_site'] }))
      const archived = await selectContainers(db, select(study.id, subject.id, { custody: ['archived'] }))
      const both = await selectContainers(db, select(study.id, subject.id, { custody: ['on_site', 'archived'] }))
      const offSite = await selectContainers(db, select(study.id, subject.id, { custody: ['off_site'] }))
      const empty = await selectContainers(db, select(study.id, subject.id, { custody: [] }))
      const omitted = await selectContainers(db, select(study.id, subject.id, {}))

      expect(ids(onSite.containers)).toEqual([onSiteTube.id, untypedContainer.id])
      expect(ids(onSite.specimens)).toEqual(allSpecimenIds)
      expect(onSite.hasContainerLevelFilter).toBe(false)

      expect(ids(archived.containers)).toEqual([archivedVial.id, archivedTube.id])
      expect(ids(archived.specimens)).toEqual(allSpecimenIds)
      expect(archived.hasContainerLevelFilter).toBe(false)

      expect(ids(both.containers)).toEqual([onSiteTube.id, archivedVial.id, archivedTube.id, untypedContainer.id])
      expect(ids(both.specimens)).toEqual(allSpecimenIds)
      expect(both.hasContainerLevelFilter).toBe(false)

      expect(offSite.containers).toEqual([])
      expect(ids(offSite.specimens)).toEqual(allSpecimenIds)
      expect(offSite.hasContainerLevelFilter).toBe(false)

      expect(empty.containers).toEqual([])
      expect(ids(empty.specimens)).toEqual(allSpecimenIds)
      expect(empty.hasContainerLevelFilter).toBe(false)

      expect(omitted).toEqual(both)
    })

    it('combines custody with a Container-level filter so only Specimens with a matching Container are kept', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const archivedVialSpecimen = await seedSpecimen({ studySubjectId: subject.id })
      const archivedVial = await createTestArchivedContainer(db, {
        containerType: 'cryovial_tube',
        specimenId: archivedVialSpecimen.id,
        unitId,
      })
      const onSiteVialSpecimen = await seedSpecimen({ studySubjectId: subject.id })
      const onSiteVial = await seedContainer(onSiteVialSpecimen.id, { kind: 'cryovial_tube' })
      await createTestArchivedContainer(db, {
        containerType: 'micronix_tube',
        specimenId: onSiteVialSpecimen.id,
        unitId,
      })
      await seedSpecimen({ studySubjectId: subject.id })

      const onSiteVials = await selectContainers(
        db,
        select(study.id, subject.id, { containerTypes: ['cryovial_tube'], custody: ['on_site'] }),
      )
      const archivedVials = await selectContainers(
        db,
        select(study.id, subject.id, { containerTypes: ['cryovial_tube'], custody: ['archived'] }),
      )

      expect(ids(onSiteVials.containers)).toEqual([onSiteVial.id])
      expect(ids(onSiteVials.specimens)).toEqual([onSiteVialSpecimen.id])
      expect(onSiteVials.hasContainerLevelFilter).toBe(true)

      expect(ids(archivedVials.containers)).toEqual([archivedVial.id])
      expect(ids(archivedVials.specimens)).toEqual([archivedVialSpecimen.id])
      expect(archivedVials.hasContainerLevelFilter).toBe(true)
    })

    it('partitions Containers into on-site, off-site and Archived by whether their Collection sits under an External Location', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const shipped = await createTestLocation(db, { name: 'Shipped', storageTypeId, isExternal: true, canContainCollections: true })
      const collaborator = await createTestLocation(db, {
        name: 'Collaborator X',
        parentId: shipped.id,
        canContainCollections: true,
      })
      // Only a root Location holds the flag: a child flagged directly under an on-site root is not External.
      const room = await createTestLocation(db, { name: 'Room', storageTypeId })
      const strayFlag = await createTestLocation(db, {
        name: 'Stray flag',
        parentId: room.id,
        isExternal: true,
        canContainCollections: true,
      })
      const shippedPlate = (await createTestMicronixPlate(db, { name: 'Shipped plate', locationId: collaborator.id })).id
      const shippedBox = (await createTestCryovialBox(db, { name: 'Shipped box', locationId: shipped.id })).id
      const boxedSheet = (
        await createTestSheet(db, { name: 'Boxed sheet', boxId: (await createTestBox(db, { name: 'Card box', locationId: collaborator.id })).id })
      ).id
      const baggedSheet = (
        await createTestSheet(db, { name: 'Bagged sheet', bagId: (await createTestBag(db, { name: 'Bag', locationId: shipped.id })).id })
      ).id
      const [legacySheet] = await db.insert(sheetTable).values({ name: 'Legacy sheet' }).returning()
      const strayPlate = (await createTestMicronixPlate(db, { name: 'Stray plate', locationId: strayFlag.id })).id

      const specimen = await seedSpecimen({ studySubjectId: subject.id })
      const onSiteTube = await seedContainer(specimen.id)
      const offSiteTube = await seedContainer(specimen.id, { collectionId: shippedPlate })
      const offSiteVial = await seedContainer(specimen.id, { kind: 'cryovial_tube', collectionId: shippedBox })
      const offSiteWell = await seedContainer(specimen.id, { kind: 'unknown' })
      await createTestStaticWell(db, { containerId: offSiteWell.id, collectionId: shippedPlate })
      const offSiteBoxedPaper = await seedContainer(specimen.id, { kind: 'unknown' })
      await createTestPaper(db, { containerId: offSiteBoxedPaper.id, sheetId: boxedSheet })
      const offSiteBaggedPaper = await seedContainer(specimen.id, { kind: 'unknown' })
      await createTestPaper(db, { containerId: offSiteBaggedPaper.id, sheetId: baggedSheet })
      const legacyPaper = await seedContainer(specimen.id, { kind: 'unknown' })
      await createTestPaper(db, { containerId: legacyPaper.id, sheetId: legacySheet!.id })
      const strayTube = await seedContainer(specimen.id, { collectionId: strayPlate })
      const untyped = await seedContainer(specimen.id, { kind: 'unknown' })
      const archived = await createTestArchivedContainer(db, {
        containerType: 'micronix_tube',
        specimenId: specimen.id,
        unitId,
        archiveReason: 'shipped',
      })
      const emptySpecimen = await seedSpecimen({ studySubjectId: subject.id })

      const onSiteIds = [onSiteTube.id, legacyPaper.id, strayTube.id, untyped.id]
      const offSiteIds = [offSiteTube.id, offSiteVial.id, offSiteWell.id, offSiteBoxedPaper.id, offSiteBaggedPaper.id]
      const sorted = (...lists: number[][]) => lists.flat().sort((a, b) => a - b)
      const run = (filters: ContainerSelectionFilters) => selectContainers(db, select(study.id, subject.id, filters))

      const expectations: Array<[ContainerSelectionFilters['custody'], number[]]> = [
        [['on_site'], onSiteIds],
        [['off_site'], offSiteIds],
        [['archived'], [archived.id]],
        [['on_site', 'off_site'], sorted(onSiteIds, offSiteIds)],
        [['on_site', 'archived'], sorted(onSiteIds, [archived.id])],
        [['off_site', 'archived'], sorted(offSiteIds, [archived.id])],
        [['on_site', 'off_site', 'archived'], sorted(onSiteIds, offSiteIds, [archived.id])],
      ]
      for (const [custody, expected] of expectations) {
        const result = await run({ custody })
        expect(ids(result.containers), String(custody)).toEqual(expected)
        expect(ids(result.specimens), String(custody)).toEqual([specimen.id, emptySpecimen.id])
        expect(result.hasContainerLevelFilter, String(custody)).toBe(false)
      }
      expect(await run({})).toEqual(await run({ custody: ['on_site', 'off_site', 'archived'] }))

      const offSiteUnderShipped = await run({ locationId: shipped.id, custody: ['off_site'] })
      const onSiteUnderShipped = await run({ locationId: shipped.id, custody: ['on_site'] })
      expect(ids(offSiteUnderShipped.containers)).toEqual(offSiteIds)
      expect(ids(offSiteUnderShipped.specimens)).toEqual([specimen.id])
      expect(onSiteUnderShipped).toEqual({ containers: [], specimens: [], containerTypes: new Map(), hasContainerLevelFilter: true })
    })
  })

  describe('subject-list selection', () => {
    it('selects the listed Subjects across Studies, and nothing for a Subject listed under the wrong Study or an unknown id', async () => {
      const first = await createTestStudy(db, { title: 'First', shortCode: 'S1' })
      const second = await createTestStudy(db, { title: 'Second', shortCode: 'S2' })
      const p1 = await seedSubject(first.id, 'P1')
      const p2 = await seedSubject(first.id, 'P2')
      const q1 = await seedSubject(second.id, 'Q1')
      const q2 = await seedSubject(second.id, 'Q2')
      const p1Specimen = await seedSpecimen({ studySubjectId: p1.id })
      const p1Tube = await seedContainer(p1Specimen.id)
      await seedContainer((await seedSpecimen({ studySubjectId: p2.id })).id)
      const q1Specimen = await seedSpecimen({ studySubjectId: q1.id })
      const q1Tube = await seedContainer(q1Specimen.id)
      await seedContainer((await seedSpecimen({ studySubjectId: q2.id })).id)

      const result = await selectContainers(db, {
        kind: 'subjects',
        subjects: [
          { studyId: first.id, subjectId: p1.id },
          { studyId: second.id, subjectId: q1.id },
          { studyId: first.id, subjectId: q2.id },
          { studyId: first.id, subjectId: 99999 },
        ],
      })

      expect(ids(result.specimens)).toEqual([p1Specimen.id, q1Specimen.id])
      expect(ids(result.containers)).toEqual([p1Tube.id, q1Tube.id])
    })

    it("uses a Subject's own dates instead of the global range, and the global range for undated Subjects", async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const dated = await seedSubject(study.id, 'P1')
      const undated = await seedSubject(study.id, 'P2')
      const visitOne = await seedSpecimen({ studySubjectId: dated.id }, { collectionDate: '2023-03-01' })
      const visitTwo = await seedSpecimen({ studySubjectId: dated.id }, { collectionDate: '2023-06-10' })
      await seedSpecimen({ studySubjectId: dated.id }, { collectionDate: '2024-01-15' })
      const inRange = await seedSpecimen({ studySubjectId: undated.id }, { collectionDate: '2024-01-15' })
      await seedSpecimen({ studySubjectId: undated.id }, { collectionDate: '2023-03-01' })

      const result = await selectContainers(db, {
        kind: 'subjects',
        subjects: [
          { studyId: study.id, subjectId: dated.id, dates: [{ exact: '2023-03-01' }, { from: '2023-06-01', to: '2023-06-30' }] },
          { studyId: study.id, subjectId: undated.id },
        ],
        filters: { collectionDate: { from: '2024-01-01', to: '2024-12-31' } },
      })

      expect(ids(result.specimens)).toEqual([visitOne.id, visitTwo.id, inRange.id])
    })

    it("applies the other filters to a Subject's own dates", async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const plasmaTypeId = (await createTestSpecimenType(db, { name: 'Plasma' })).id
      const blood = await seedSpecimen({ studySubjectId: subject.id }, { collectionDate: '2024-03-01' })
      const bloodVial = await seedContainer(blood.id, { kind: 'cryovial_tube' })
      await seedContainer(blood.id, { kind: 'micronix_tube' })
      const plasma = await seedSpecimen({ studySubjectId: subject.id }, { collectionDate: '2024-03-01', specimenTypeId: plasmaTypeId })
      await seedContainer(plasma.id, { kind: 'cryovial_tube' })

      const result = await selectContainers(db, {
        kind: 'subjects',
        subjects: [{ studyId: study.id, subjectId: subject.id, dates: [{ exact: '2024-03-01' }] }],
        filters: { specimenTypeIds: [specimenTypeId], containerTypes: ['cryovial_tube'] },
      })

      expect(ids(result.specimens)).toEqual([blood.id])
      expect(ids(result.containers)).toEqual([bloodVial.id])
    })

    it('returns the same rows under a Container-level filter as without one, for Specimens with a matching Container', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const dated = await seedSubject(study.id, 'P1')
      const undated = await seedSubject(study.id, 'P2')
      const twoVials = await seedSpecimen({ studySubjectId: dated.id }, { collectionDate: '2024-03-01' })
      const firstVial = await seedContainer(twoVials.id, { kind: 'cryovial_tube' })
      await seedContainer(twoVials.id, { kind: 'micronix_tube' })
      const secondVial = await seedContainer(twoVials.id, { kind: 'cryovial_tube' })
      const tubeOnly = await seedSpecimen({ studySubjectId: undated.id })
      await seedContainer(tubeOnly.id, { kind: 'micronix_tube' })
      const oneVial = await seedSpecimen({ studySubjectId: undated.id })
      const thirdVial = await seedContainer(oneVial.id, { kind: 'cryovial_tube' })
      await seedSpecimen({ studySubjectId: undated.id })
      const selection = {
        kind: 'subjects',
        subjects: [
          { studyId: study.id, subjectId: dated.id, dates: [{ exact: '2024-03-01' }] },
          { studyId: study.id, subjectId: undated.id },
        ],
      } satisfies ContainerSelection

      const everything = await selectContainers(db, selection)
      const vials = await selectContainers(db, { ...selection, filters: { containerTypes: ['cryovial_tube'] } })

      const vialIds = [firstVial.id, secondVial.id, thirdVial.id]
      const vialSpecimenIds = [twoVials.id, oneVial.id]
      expect(everything.specimens).toHaveLength(4)
      expect(ids(vials.specimens)).toEqual(vialSpecimenIds)
      expect(vials.specimens).toEqual(everything.specimens.filter((row) => vialSpecimenIds.includes(row.id)))
      expect(ids(vials.containers)).toEqual(vialIds)
      expect(vials.containers).toEqual(everything.containers.filter((row) => vialIds.includes(row.id)))
    })

    it('widens exact per-Subject dates by the tolerance, but not date ranges', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const exact = await seedSubject(study.id, 'P1')
      const ranged = await seedSubject(study.id, 'P2')
      const twoDaysBefore = await seedSpecimen({ studySubjectId: exact.id }, { collectionDate: '2024-02-28' })
      const twoDaysAfter = await seedSpecimen({ studySubjectId: exact.id }, { collectionDate: '2024-03-03' })
      await seedSpecimen({ studySubjectId: exact.id }, { collectionDate: '2024-03-04' })
      const rangeEnd = await seedSpecimen({ studySubjectId: ranged.id }, { collectionDate: '2024-03-31' })
      await seedSpecimen({ studySubjectId: ranged.id }, { collectionDate: '2024-04-01' })

      const result = await selectContainers(db, {
        kind: 'subjects',
        subjects: [
          { studyId: study.id, subjectId: exact.id, dates: [{ exact: '2024-03-01' }] },
          { studyId: study.id, subjectId: ranged.id, dates: [{ from: '2024-03-01', to: '2024-03-31' }] },
        ],
        dateTolerance: 2,
      })

      expect(ids(result.specimens)).toEqual([twoDaysBefore.id, twoDaysAfter.id, rangeEnd.id])
    })

    it('treats a Subject listed both with and without dates as undated', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const march = await seedSpecimen({ studySubjectId: subject.id }, { collectionDate: '2024-03-01' })
      const may = await seedSpecimen({ studySubjectId: subject.id }, { collectionDate: '2024-05-01' })

      const result = await selectContainers(db, {
        kind: 'subjects',
        subjects: [
          { studyId: study.id, subjectId: subject.id, dates: [{ exact: '2024-03-01' }] },
          { studyId: study.id, subjectId: subject.id },
        ],
      })

      expect(ids(result.specimens)).toEqual([march.id, may.id])
    })

    it('selects nothing for an empty subject list', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      await seedContainer((await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id })).id)

      const result = await selectContainers(db, { kind: 'subjects', subjects: [] })

      expect(result).toEqual({ containers: [], specimens: [], containerTypes: new Map(), hasContainerLevelFilter: false })
    })

    it('selects every listed Subject when the list is longer than one IN chunk', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const firstSubject = await seedSubject(study.id, 'P1')
      const lastSubject = await seedSubject(study.id, 'P2')
      const first = await seedSpecimen({ studySubjectId: firstSubject.id }, { collectionDate: '2024-01-01' })
      const last = await seedSpecimen({ studySubjectId: lastSubject.id }, { collectionDate: '2024-01-01' })
      const unknownSubjects = Array.from({ length: SQL_IN_CHUNK_SIZE }, (_, i) => ({
        studyId: study.id,
        subjectId: 100000 + i,
        dates: [{ exact: '2024-01-01' }],
      }))

      const result = await selectContainers(db, {
        kind: 'subjects',
        subjects: [
          { studyId: study.id, subjectId: firstSubject.id, dates: [{ exact: '2024-01-01' }] },
          ...unknownSubjects,
          { studyId: study.id, subjectId: lastSubject.id },
        ],
      })

      expect(ids(result.specimens)).toEqual([first.id, last.id])
    })

    it('selects every listed Subject when known Subjects each list many dates', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subjects = []
      for (let i = 0; i < SQL_IN_CHUNK_SIZE; i++) subjects.push(await seedSubject(study.id, `P${i}`))
      // Days 1 to 80 of 2023, one per visit: far more date conditions than one query can bind.
      const dates = Array.from({ length: 80 }, (_, day) => new Date(Date.UTC(2023, 0, day + 1)).toISOString().slice(0, 10))
      const first = await seedSpecimen({ studySubjectId: subjects[0].id }, { collectionDate: '2023-01-01' })
      const firstTube = await seedContainer(first.id)
      await seedSpecimen({ studySubjectId: subjects[0].id }, { collectionDate: '2024-01-01' })
      const last = await seedSpecimen({ studySubjectId: subjects.at(-1)!.id }, { collectionDate: '2023-03-21' })
      const lastTube = await seedContainer(last.id)

      const result = await selectContainers(db, {
        kind: 'subjects',
        subjects: subjects.map((subject) => ({
          studyId: study.id,
          subjectId: subject.id,
          dates: dates.map((exact) => ({ exact })),
        })),
        dateTolerance: 1,
      })

      expect(ids(result.specimens)).toEqual([first.id, last.id])
      expect(ids(result.containers)).toEqual([firstTube.id, lastTube.id])
    }, 60_000)
  })

  describe('whole-database selection', () => {
    async function seedSources() {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subjectSpecimen = await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id })
      const definition = await createTestControlDefinition(db)
      const batch = await createTestControlBatch(db, definition.id)
      const controlSpecimen = await seedSpecimen({ controlBatchId: batch.id })
      return { subjectSpecimen, controlSpecimen }
    }

    it('selects Specimens of Subjects and of Control batches', async () => {
      const { subjectSpecimen, controlSpecimen } = await seedSources()

      const result = await selectContainers(db, { kind: 'database' })

      expect(ids(result.specimens)).toEqual([subjectSpecimen.id, controlSpecimen.id])
    })

    it('narrows to one source type', async () => {
      const { subjectSpecimen, controlSpecimen } = await seedSources()

      const subjects = await selectContainers(db, { kind: 'database', sourceType: 'subject' })
      const controls = await selectContainers(db, { kind: 'database', sourceType: 'control' })

      expect(ids(subjects.specimens)).toEqual([subjectSpecimen.id])
      expect(ids(controls.specimens)).toEqual([controlSpecimen.id])
    })

    const containerLevelFilters: Array<[string, (seeded: { tagId: number; locationId: number }) => ContainerSelectionFilters]> = [
      ['container type', () => ({ containerTypes: ['cryovial_tube'] })],
      ['Tag', ({ tagId }) => ({ tagIds: [tagId] })],
      ['Location', ({ locationId }) => ({ locationId })],
      ['Container created', () => ({ containerCreated: { from: '2024-01-01', to: '2024-01-31' } })],
    ]

    it.each(containerLevelFilters)('applies the %s filter to a Control-batch-only selection', async (_filter, filtersFor) => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subjectSpecimen = await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id })
      const batch = await createTestControlBatch(db, (await createTestControlDefinition(db)).id)
      const controlSpecimen = await seedSpecimen({ controlBatchId: batch.id })
      const otherControlSpecimen = await seedSpecimen({ controlBatchId: batch.id })
      const tagId = (await createTestTag(db, { name: 'red' })).id
      const rack = await createTestLocation(db, { name: 'Rack', storageTypeId, canContainCollections: true })
      const rackBox = (await createTestCryovialBox(db, { name: 'Rack box', locationId: rack.id })).id
      // A vial that passes each of the four filters, and a tube that passes none.
      const seedMatchingVial = async (specimenId: number) => {
        const vial = await seedContainer(specimenId, { kind: 'cryovial_tube', collectionId: rackBox, created: '2024-01-15 10:00:00' })
        await createTestContainerTags(db, vial.id, [tagId])
        return vial
      }
      const controlVial = await seedMatchingVial(controlSpecimen.id)
      const subjectVial = await seedMatchingVial(subjectSpecimen.id)
      await seedContainer(controlSpecimen.id, { created: '2024-06-01 09:00:00' })
      await seedContainer(otherControlSpecimen.id, { created: '2024-06-01 09:00:00' })
      const filters = filtersFor({ tagId, locationId: rack.id })

      const controls = await selectContainers(db, { kind: 'database', sourceType: 'control', filters })
      const anySource = await selectContainers(db, { kind: 'database', filters })

      expect(ids(controls.containers)).toEqual([controlVial.id])
      expect(ids(controls.specimens)).toEqual([controlSpecimen.id])
      expect(controls.hasContainerLevelFilter).toBe(true)
      expect(ids(anySource.containers)).toEqual([controlVial.id, subjectVial.id])
    })

    const specimenLevelFilters: Array<[string, (seeded: { plasmaTypeId: number }) => ContainerSelectionFilters]> = [
      ['specimen type', ({ plasmaTypeId }) => ({ specimenTypeIds: [plasmaTypeId] })],
      ['collection date', () => ({ collectionDate: { from: '2024-02-01', to: '2024-02-29' } })],
      ['Specimen created', () => ({ specimenCreated: { from: '2024-01-01', to: '2024-01-31' } })],
    ]

    it.each(specimenLevelFilters)('applies the %s filter to a Control-batch-only selection', async (_filter, filtersFor) => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const plasmaTypeId = (await createTestSpecimenType(db, { name: 'Plasma' })).id
      const batch = await createTestControlBatch(db, (await createTestControlDefinition(db)).id)
      // Matching control and subject Specimens (with a Container created outside the Specimen created window).
      const matchingFields = { specimenTypeId: plasmaTypeId, collectionDate: '2024-02-15', created: '2024-01-15 10:00:00' }
      const matchingControl = await seedSpecimen({ controlBatchId: batch.id }, matchingFields)
      const matchingControlTube = await seedContainer(matchingControl.id, { created: '2024-06-01 09:00:00' })
      const matchingSubject = await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id }, matchingFields)
      await seedContainer(matchingSubject.id, { created: '2024-06-01 09:00:00' })
      // Non-matching control Specimen (different type, date, and created, with a Container created inside the window).
      const otherControl = await seedSpecimen({ controlBatchId: batch.id }, { collectionDate: '2024-05-01', created: '2024-06-01 09:00:00' })
      await seedContainer(otherControl.id, { created: '2024-01-15 10:00:00' })
      const filters = filtersFor({ plasmaTypeId })

      const controls = await selectContainers(db, { kind: 'database', sourceType: 'control', filters })
      const anySource = await selectContainers(db, { kind: 'database', filters })

      expect(ids(controls.specimens)).toEqual([matchingControl.id])
      expect(ids(controls.containers)).toEqual([matchingControlTube.id])
      expect(controls.hasContainerLevelFilter).toBe(false)
      expect(ids(anySource.specimens)).toEqual([matchingControl.id, matchingSubject.id])
    })

    it('applies custody to a Control-batch-only selection without dropping empty control Specimens', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subjectSpecimen = await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id })
      await createTestArchivedContainer(db, { containerType: 'micronix_tube', specimenId: subjectSpecimen.id, unitId })
      const batch = await createTestControlBatch(db, (await createTestControlDefinition(db)).id)
      const storedControl = await seedSpecimen({ controlBatchId: batch.id })
      const onSiteTube = await seedContainer(storedControl.id)
      const archivedControl = await seedSpecimen({ controlBatchId: batch.id })
      const archivedTube = await createTestArchivedContainer(db, {
        containerType: 'micronix_tube',
        specimenId: archivedControl.id,
        unitId,
      })
      const emptyControl = await seedSpecimen({ controlBatchId: batch.id })

      const onSite = await selectContainers(db, {
        kind: 'database',
        sourceType: 'control',
        filters: { custody: ['on_site'] },
      })
      const archived = await selectContainers(db, {
        kind: 'database',
        sourceType: 'control',
        filters: { custody: ['archived'] },
      })

      expect(ids(onSite.containers)).toEqual([onSiteTube.id])
      expect(ids(onSite.specimens)).toEqual([storedControl.id, archivedControl.id, emptyControl.id])
      expect(onSite.hasContainerLevelFilter).toBe(false)

      expect(ids(archived.containers)).toEqual([archivedTube.id])
      expect(ids(archived.specimens)).toEqual([storedControl.id, archivedControl.id, emptyControl.id])
      expect(archived.hasContainerLevelFilter).toBe(false)
    })
  })

  describe('micronix barcode selection', () => {
    it('includes off-site micronix tubes when listed by barcode', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const specimen = await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id })
      const shipped = await createTestLocation(db, { name: 'Shipped', storageTypeId, isExternal: true, canContainCollections: true })
      const shippedPlate = (await createTestMicronixPlate(db, { name: 'Shipped plate', locationId: shipped.id })).id
      const onSiteTube = await seedContainer(specimen.id, { barcode: 'ON-1' })
      const offSiteTube = await seedContainer(specimen.id, { barcode: 'OFF-1', collectionId: shippedPlate })

      const result = await selectContainers(db, { kind: 'micronixBarcodes', barcodes: ['ON-1', 'OFF-1'] })

      expect(ids(result.containers)).toEqual([onSiteTube.id, offSiteTube.id])
    })

    it('includes Archived micronix tubes when listed by barcode', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const onSiteSpecimen = await seedSpecimen({ studySubjectId: subject.id })
      const onSiteTube = await seedContainer(onSiteSpecimen.id, { barcode: 'ON-1' })
      const archivedSpecimen = await seedSpecimen({ studySubjectId: subject.id })
      const archivedTube = await createTestArchivedContainer(db, {
        containerType: 'micronix_tube',
        barcode: 'ARCH-1',
        specimenId: archivedSpecimen.id,
        unitId,
      })

      const result = await selectContainers(db, { kind: 'micronixBarcodes', barcodes: ['ON-1', 'ARCH-1'] })

      expect(ids(result.containers)).toEqual([onSiteTube.id, archivedTube.id])
      expect(ids(result.specimens)).toEqual([onSiteSpecimen.id, archivedSpecimen.id])
      expect(result.containerTypes).toEqual(
        new Map([
          [onSiteTube.id, 'micronix_tube'],
          [archivedTube.id, 'micronix_tube'],
        ]),
      )
    })
    it("selects exactly the listed tubes and their Specimens, whatever the Specimen's Source", async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subjectSpecimen = await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id })
      const listed = await seedContainer(subjectSpecimen.id, { barcode: 'A1' })
      await seedContainer(subjectSpecimen.id, { barcode: 'A2' })
      await seedContainer(subjectSpecimen.id, { kind: 'cryovial_tube' })
      const batch = await createTestControlBatch(db, (await createTestControlDefinition(db)).id)
      const controlSpecimen = await seedSpecimen({ controlBatchId: batch.id })
      const control = await seedContainer(controlSpecimen.id, { barcode: 'C1' })
      await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P2')).id })

      const result = await selectContainers(db, { kind: 'micronixBarcodes', barcodes: ['A1', 'C1', 'NOPE', 'A1'] })

      expect(ids(result.containers)).toEqual([listed.id, control.id])
      expect(ids(result.specimens)).toEqual([subjectSpecimen.id, controlSpecimen.id])
      expect(result.containerTypes).toEqual(
        new Map([
          [listed.id, 'micronix_tube'],
          [control.id, 'micronix_tube'],
        ]),
      )
    })

    it('selects every listed tube when the list is longer than one IN chunk', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const specimen = await seedSpecimen({ studySubjectId: (await seedSubject(study.id, 'P1')).id })
      const first = await seedContainer(specimen.id, { barcode: 'FIRST' })
      const last = await seedContainer(specimen.id, { barcode: 'LAST' })
      const unknown = Array.from({ length: SQL_IN_CHUNK_SIZE }, (_, i) => `UNKNOWN${i}`)

      const result = await selectContainers(db, { kind: 'micronixBarcodes', barcodes: ['FIRST', ...unknown, 'LAST'] })

      expect(ids(result.containers)).toEqual([first.id, last.id])
      expect(ids(result.specimens)).toEqual([specimen.id])
    })
  })
  describe('selectContainerSelectionTypes', () => {
    it('lists the distinct specimen types of the matching Specimens and the types of their Containers', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const other = await createTestStudy(db, { title: 'Other', shortCode: 'S2' })
      const subject = await seedSubject(study.id, 'P1')
      const plasma = (await createTestSpecimenType(db, { name: 'Plasma' })).id
      const serum = (await createTestSpecimenType(db, { name: 'Serum' })).id
      const blood = await seedSpecimen({ studySubjectId: subject.id })
      await seedContainer(blood.id, { kind: 'cryovial_tube' })
      await seedContainer(blood.id, { kind: 'cryovial_tube' })
      await seedContainer(blood.id, { kind: 'unknown' })
      await seedSpecimen({ studySubjectId: subject.id }, { specimenTypeId: plasma })
      await seedContainer((await seedSpecimen({ studySubjectId: (await seedSubject(other.id, 'Q1')).id }, { specimenTypeId: serum })).id)

      const types = await selectContainerSelectionTypes(db, { kind: 'study', studyId: study.id })

      expect(types).toEqual({ specimenTypeIds: [specimenTypeId, plasma], containerTypes: ['cryovial_tube', 'unknown'] })
    })

    it('lists only the specimen types of Specimens with a matching Container under a Container-level filter', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const plasma = (await createTestSpecimenType(db, { name: 'Plasma' })).id
      await seedContainer((await seedSpecimen({ studySubjectId: subject.id })).id, { kind: 'cryovial_tube' })
      await seedContainer((await seedSpecimen({ studySubjectId: subject.id }, { specimenTypeId: plasma })).id)

      const types = await selectContainerSelectionTypes(db, {
        kind: 'study',
        studyId: study.id,
        filters: { containerTypes: ['micronix_tube'] },
      })

      expect(types).toEqual({ specimenTypeIds: [plasma], containerTypes: ['micronix_tube'] })
    })

    it('applies custody to container types without dropping specimen types when no Container-level filter is set', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const plasma = (await createTestSpecimenType(db, { name: 'Plasma' })).id
      const serum = (await createTestSpecimenType(db, { name: 'Serum' })).id
      await seedContainer((await seedSpecimen({ studySubjectId: subject.id })).id, { kind: 'micronix_tube' })
      await createTestArchivedContainer(db, {
        containerType: 'cryovial_tube',
        specimenId: (await seedSpecimen({ studySubjectId: subject.id }, { specimenTypeId: plasma })).id,
        unitId,
      })
      await seedSpecimen({ studySubjectId: subject.id }, { specimenTypeId: serum })

      const onSite = await selectContainerSelectionTypes(db, {
        kind: 'study',
        studyId: study.id,
        filters: { custody: ['on_site'] },
      })
      const archived = await selectContainerSelectionTypes(db, {
        kind: 'study',
        studyId: study.id,
        filters: { custody: ['archived'] },
      })
      const onSiteVials = await selectContainerSelectionTypes(db, {
        kind: 'study',
        studyId: study.id,
        filters: { containerTypes: ['cryovial_tube'], custody: ['on_site'] },
      })

      expect(onSite).toEqual({ specimenTypeIds: [specimenTypeId, plasma, serum], containerTypes: ['micronix_tube'] })
      expect(archived).toEqual({ specimenTypeIds: [specimenTypeId, plasma, serum], containerTypes: ['cryovial_tube'] })
      expect(onSiteVials).toEqual({ specimenTypeIds: [], containerTypes: [] })
    })

    it('applies off-site custody to container types', async () => {
      const study = await createTestStudy(db, { title: 'Study', shortCode: 'S1' })
      const subject = await seedSubject(study.id, 'P1')
      const plasma = (await createTestSpecimenType(db, { name: 'Plasma' })).id
      const shipped = await createTestLocation(db, { name: 'Shipped', storageTypeId, isExternal: true, canContainCollections: true })
      const shippedBox = (await createTestCryovialBox(db, { name: 'Shipped box', locationId: shipped.id })).id
      await seedContainer((await seedSpecimen({ studySubjectId: subject.id })).id, { kind: 'micronix_tube' })
      await seedContainer((await seedSpecimen({ studySubjectId: subject.id }, { specimenTypeId: plasma })).id, {
        kind: 'cryovial_tube',
        collectionId: shippedBox,
      })

      const types = (custody: ContainerSelectionFilters['custody']) =>
        selectContainerSelectionTypes(db, { kind: 'study', studyId: study.id, filters: { custody } })

      expect(await types(['on_site'])).toEqual({ specimenTypeIds: [specimenTypeId, plasma], containerTypes: ['micronix_tube'] })
      expect(await types(['off_site'])).toEqual({ specimenTypeIds: [specimenTypeId, plasma], containerTypes: ['cryovial_tube'] })
      expect(await types(['on_site', 'off_site'])).toEqual({
        specimenTypeIds: [specimenTypeId, plasma],
        containerTypes: ['micronix_tube', 'cryovial_tube'],
      })
    })
  })
})

describe('containerHasCustody', () => {
  let db: Database
  let sqlite: SQLiteDatabase

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
  })

  afterEach(() => cleanupTestDatabase(sqlite))

  it('filters and counts a paginated Container query by custody status', async () => {
    const unitId = (await createTestUnit(db, { symbol: 'uL', name: 'microliter', category: 'volume' })).id as number
    const specimenTypeId = (await createTestSpecimenType(db, { name: 'Blood' })).id
    const specimenId = (await createTestSpecimen(db, specimenTypeId)).id
    const onSite1 = await createTestStorageContainer(db, { specimenId, unitId })
    const archived1 = await createTestArchivedContainer(db, { containerType: 'micronix_tube', specimenId, unitId })
    const onSite2 = await createTestStorageContainer(db, { specimenId, unitId })
    const archived2 = await createTestArchivedContainer(db, { containerType: 'paper', specimenId, unitId })

    const queryIds = async (custody: Parameters<typeof containerHasCustody>[0]) => {
      const where = containerHasCustody(custody)
      const rows = where
        ? await db.select().from(storageContainerTable).where(where).orderBy(storageContainerTable.id)
        : await db.select().from(storageContainerTable).orderBy(storageContainerTable.id)
      return rows.map((r) => r.id)
    }

    expect(await queryIds(undefined)).toEqual([onSite1.id, archived1.id, onSite2.id, archived2.id])
    expect(await queryIds(['on_site'])).toEqual([onSite1.id, onSite2.id])
    expect(await queryIds(['archived'])).toEqual([archived1.id, archived2.id])
    expect(await queryIds(['on_site', 'archived'])).toEqual([onSite1.id, archived1.id, onSite2.id, archived2.id])
    expect(await queryIds(['off_site'])).toEqual([])
    expect(await queryIds(['on_site', 'off_site'])).toEqual([onSite1.id, onSite2.id])
    expect(await queryIds(['archived', 'off_site'])).toEqual([archived1.id, archived2.id])
    expect(await queryIds([])).toEqual([])
  })

  it('filters a paginated Container query by off-site custody', async () => {
    const unitId = (await createTestUnit(db, { symbol: 'uL', name: 'microliter', category: 'volume' })).id as number
    const specimenTypeId = (await createTestSpecimenType(db, { name: 'Blood' })).id
    const specimenId = (await createTestSpecimen(db, specimenTypeId)).id
    const storageTypeId = String((await createTestStorageType(db, { name: 'Freezer -80' })).id)
    const freezer = await createTestLocation(db, { name: 'Freezer', storageTypeId, canContainCollections: true })
    const shipped = await createTestLocation(db, { name: 'Shipped', storageTypeId, isExternal: true })
    const collaborator = await createTestLocation(db, { name: 'Collaborator', parentId: shipped.id, canContainCollections: true })
    const onSitePlate = await createTestMicronixPlate(db, { name: 'Home plate', locationId: freezer.id })
    const offSitePlate = await createTestMicronixPlate(db, { name: 'Away plate', locationId: collaborator.id })
    const onSite = await createTestStorageContainer(db, { specimenId, unitId })
    await createTestMicronixTube(db, { containerId: onSite.id, collectionId: onSitePlate.id, barcode: 'HOME-1' })
    const offSite = await createTestStorageContainer(db, { specimenId, unitId })
    await createTestMicronixTube(db, { containerId: offSite.id, collectionId: offSitePlate.id, barcode: 'AWAY-1' })
    const archived = await createTestArchivedContainer(db, { containerType: 'micronix_tube', specimenId, unitId })

    const queryIds = async (custody: Parameters<typeof containerHasCustody>[0]) => {
      const where = containerHasCustody(custody)
      const query = db.select({ id: storageContainerTable.id }).from(storageContainerTable)
      const rows = await (where ? query.where(where) : query).orderBy(storageContainerTable.id).limit(10).offset(0)
      return rows.map((r) => r.id)
    }

    expect(await queryIds(['on_site'])).toEqual([onSite.id])
    expect(await queryIds(['off_site'])).toEqual([offSite.id])
    expect(await queryIds(['archived'])).toEqual([archived.id])
    expect(await queryIds(['on_site', 'off_site'])).toEqual([onSite.id, offSite.id])
    expect(await queryIds(['on_site', 'archived'])).toEqual([onSite.id, archived.id])
    expect(await queryIds(['off_site', 'archived'])).toEqual([offSite.id, archived.id])
    expect(await queryIds(['on_site', 'off_site', 'archived'])).toEqual([onSite.id, offSite.id, archived.id])
  })
})

describe('parseCustodyQueryParam', () => {
  it('returns undefined when omitted or empty', () => {
    expect(parseCustodyQueryParam(undefined)).toBeUndefined()
    expect(parseCustodyQueryParam([])).toBeUndefined()
    expect(parseCustodyQueryParam(['', '  '])).toBeUndefined()
  })

  it('parses repeated and comma-separated values and deduplicates them', () => {
    expect(parseCustodyQueryParam(['on_site'])).toEqual(['on_site'])
    expect(parseCustodyQueryParam(['on_site', 'archived'])).toEqual(['on_site', 'archived'])
    expect(parseCustodyQueryParam(['on_site, archived , off_site', 'on_site'])).toEqual([
      'on_site',
      'archived',
      'off_site',
    ])
  })

  it('throws ValidationError naming custody for unrecognised values', () => {
    expect(() => parseCustodyQueryParam(['bogus'])).toThrow(ValidationError)
    expect(() => parseCustodyQueryParam(['on_site', 'bogus'])).toThrow(/custody.*bogus/)
  })
})

describe('readCustodyQueryParams', () => {
  function requestWith(params: Record<string, string[]>) {
    return { queries: (key: string) => params[key] }
  }

  it('reads both `custody` and `custody[]` from the request', () => {
    expect(readCustodyQueryParams(requestWith({ custody: ['on_site'], 'custody[]': ['archived'] }))).toEqual([
      'on_site',
      'archived',
    ])
  })

  it('returns undefined when the request has neither', () => {
    expect(readCustodyQueryParams(requestWith({}))).toBeUndefined()
  })

  it('throws ValidationError for an unrecognised value in either', () => {
    expect(() => readCustodyQueryParams(requestWith({ 'custody[]': ['bogus'] }))).toThrow(ValidationError)
  })
})

describe('containerHasAllTags', () => {
  let db: Database
  let sqlite: SQLiteDatabase

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
  })

  afterEach(() => cleanupTestDatabase(sqlite))

  it('filters and counts a paginated Container query by every selected Tag', async () => {
    const red = (await createTestTag(db, { name: 'red' })).id
    const blue = (await createTestTag(db, { name: 'blue' })).id
    const unitId = (await createTestUnit(db, { symbol: 'uL', name: 'microliter', category: 'volume' })).id as number
    const specimenTypeId = (await createTestSpecimenType(db, { name: 'Blood' })).id
    const specimenId = (await createTestSpecimen(db, specimenTypeId)).id
    const containers = []
    for (let i = 0; i < 4; i++) containers.push(await createTestStorageContainer(db, { specimenId, unitId }))
    await createTestContainerTags(db, containers[0].id, [red, blue])
    await createTestContainerTags(db, containers[1].id, [red])
    await createTestContainerTags(db, containers[2].id, [red, blue])

    const where = containerHasAllTags([red, blue, red])
    const page = await db
      .select()
      .from(storageContainerTable)
      .where(where)
      .orderBy(storageContainerTable.id)
      .limit(1)
      .offset(1)
    const [{ total }] = await db.select({ total: count() }).from(storageContainerTable).where(where)

    expect(page.map((row) => row.id)).toEqual([containers[2].id])
    expect(total).toBe(2)
  })
})
