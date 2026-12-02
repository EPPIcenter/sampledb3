import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { ContainerExportData } from '@sampledb/contract'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createTestControlBatch,
  createTestControlDefinition,
  createTestCryovialBox,
  createTestCryovialTube,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestStudy,
  createTestStudySubject,
  createTestTag,
  createTestUnit,
  createTestArchivedContainer,
} from '../../../__tests__/helpers/factories'
import type { Database } from '../../../db/client'
import { specimen as specimenTable, storageContainerTag } from '../../../db/schema'
import {
  runBarcodeContainerExportPost,
  runContainerExportCount,
  runMultiStudyContainerExportPost,
  runSingleStudyContainerExportGet,
  runSingleStudyContainerExportPost,
} from '../container-export'
import type { MultiStudyExportSummary } from '../types'

const columns = ['container_id', 'container_type', 'barcode', 'subject_name', 'study_code', 'control_batch_name']

describe('Container export executors', () => {
  let db: Database
  let sqlite: SQLiteDatabase
  let unitId: number
  let specimenTypeId: number
  let plateId: number
  let cryovialBoxId: number
  let barcodeCount = 0

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    unitId = (await createTestUnit(db, { symbol: 'uL', name: 'microliter', category: 'volume' })).id as number
    specimenTypeId = (await createTestSpecimenType(db, { name: 'Blood' })).id
    const storageTypeId = String((await createTestStorageType(db, { name: 'Freezer -80' })).id)
    const freezer = await createTestLocation(db, { name: 'Freezer', storageTypeId, canContainCollections: true })
    plateId = (await createTestMicronixPlate(db, { name: 'Plate', locationId: freezer.id })).id
    cryovialBoxId = (await createTestCryovialBox(db, { name: 'Box', locationId: freezer.id })).id
  })

  afterEach(() => cleanupTestDatabase(sqlite))

  async function seedSpecimen(
    source: { studySubjectId: number } | { controlBatchId: number },
    collectionDate?: string,
  ) {
    const row = await createTestSpecimen(db, specimenTypeId, source)
    await db
      .update(specimenTable)
      .set({ collectionDate: collectionDate ?? null })
      .where(eq(specimenTable.id, row.id))
    return row
  }

  async function seedTube(specimenId: number, barcode?: string, collectionId = plateId) {
    const container = await createTestStorageContainer(db, { specimenId, unitId })
    barcodeCount += 1
    await createTestMicronixTube(db, {
      containerId: container.id,
      collectionId,
      barcode: barcode ?? `MX${barcodeCount}`,
    })
    return container
  }

  async function seedCryovial(specimenId: number) {
    const container = await createTestStorageContainer(db, { specimenId, unitId })
    await createTestCryovialTube(db, { containerId: container.id, collectionId: cryovialBoxId })
    return container
  }

  const containerIds = (data: unknown) =>
    (data as ContainerExportData[]).map((row) => row.container_id).sort((a, b) => a - b)

  describe('runMultiStudyContainerExportPost', () => {
    /** Two Studies sharing a Subject name, with visits, a cryovial and an unknown Subject. */
    async function seedTwoStudies() {
      const alpha = await createTestStudy(db, { title: 'Alpha', shortCode: 'ALPHA', leadPerson: 'Ada' })
      const beta = await createTestStudy(db, { title: 'Beta', shortCode: 'BETA', leadPerson: 'Bo' })
      const alphaS01 = await createTestStudySubject(db, { studyId: alpha.id, name: 'S01' })
      const alphaS02 = await createTestStudySubject(db, { studyId: alpha.id, name: 'S02' })
      const betaS01 = await createTestStudySubject(db, { studyId: beta.id, name: 'S01' })
      const alphaJan = await seedTube((await seedSpecimen({ studySubjectId: alphaS01.id }, '2024-01-01')).id)
      await seedTube((await seedSpecimen({ studySubjectId: alphaS01.id }, '2024-03-01')).id)
      const alphaS02Cryovial = await seedCryovial((await seedSpecimen({ studySubjectId: alphaS02.id }, '2024-01-01')).id)
      const betaSpecimen = await seedSpecimen({ studySubjectId: betaS01.id }, '2024-06-01')
      const betaTube = await seedTube(betaSpecimen.id)
      const betaCryovial = await seedCryovial(betaSpecimen.id)
      return { alphaJan, alphaS02Cryovial, betaTube, betaCryovial }
    }

    const entries = [
      { study_short_code: 'ALPHA', subject_name: 'S01', collection_date: '2024-01-01' },
      { study_short_code: 'ALPHA', subject_name: 'S02' },
      { study_short_code: 'ALPHA', subject_name: 'NOBODY' },
      { study_short_code: 'BETA', subject_name: 'S01' },
    ]

    it('exports every listed Subject across Studies and summarises each Study', async () => {
      const { alphaJan, alphaS02Cryovial, betaTube, betaCryovial } = await seedTwoStudies()

      const result = await runMultiStudyContainerExportPost(db, { entries, filters: {}, format: 'json', columns })

      if (!('data' in result)) throw new Error('expected an export envelope')
      expect(containerIds(result.data)).toEqual([alphaJan.id, alphaS02Cryovial.id, betaTube.id, betaCryovial.id])
      const studyCodeByContainer = new Map(
        (result.data as ContainerExportData[]).map((row) => [row.container_id, row.study_code]),
      )
      expect(studyCodeByContainer.get(alphaJan.id)).toBe('ALPHA')
      expect(studyCodeByContainer.get(betaTube.id)).toBe('BETA')
      expect(result.summary).toEqual({
        total_containers: 4,
        studies: [
          {
            study_code: 'ALPHA',
            study_title: 'Alpha',
            study_lead_person: 'Ada',
            containers: 2,
            subjects_with_results: [
              { name: 'S01', count: 1 },
              { name: 'S02', count: 1 },
            ],
            subjects_no_results: [],
            subjects_not_found: ['NOBODY'],
          },
          {
            study_code: 'BETA',
            study_title: 'Beta',
            study_lead_person: 'Bo',
            containers: 2,
            subjects_with_results: [{ name: 'S01', count: 2 }],
            subjects_no_results: [],
            subjects_not_found: [],
          },
        ],
        invalid_study_codes: [],
      } satisfies MultiStudyExportSummary)
    })

    it('groups interleaved entries by Study, in listed order', async () => {
      await seedTwoStudies()

      const result = await runMultiStudyContainerExportPost(db, {
        entries: [
          { study_short_code: 'BETA', subject_name: 'GHOST1' },
          { study_short_code: 'ALPHA', subject_name: 'GHOST2' },
          { study_short_code: 'BETA', subject_name: 'S01' },
          { study_short_code: 'ALPHA', subject_name: 'S02' },
          { study_short_code: 'BETA', subject_name: 'GHOST3' },
          { study_short_code: 'ALPHA', subject_name: 'GHOST4' },
        ],
        filters: {},
        format: 'json',
        countOnly: true,
      })

      if (!('count' in result)) throw new Error('expected a count')
      expect(result.summary.studies).toMatchObject([
        {
          study_code: 'BETA',
          containers: 2,
          subjects_with_results: [{ name: 'S01', count: 2 }],
          subjects_not_found: ['GHOST1', 'GHOST3'],
        },
        {
          study_code: 'ALPHA',
          containers: 1,
          subjects_with_results: [{ name: 'S02', count: 1 }],
          subjects_not_found: ['GHOST2', 'GHOST4'],
        },
      ])
    })

    it('applies the container type filter once and counts Subjects left without Containers', async () => {
      const { alphaJan, betaTube } = await seedTwoStudies()

      const result = await runMultiStudyContainerExportPost(db, {
        entries,
        filters: { container_types: ['micronix_tube'] },
        format: 'json',
        columns,
      })

      if (!('data' in result)) throw new Error('expected an export envelope')
      expect(containerIds(result.data)).toEqual([alphaJan.id, betaTube.id])
      const summary = result.summary as MultiStudyExportSummary
      expect(summary.total_containers).toBe(2)
      expect(summary.studies[0]).toMatchObject({
        containers: 1,
        subjects_with_results: [{ name: 'S01', count: 1 }],
        subjects_no_results: ['S02'],
        subjects_not_found: ['NOBODY'],
      })
      expect(summary.studies[1]).toMatchObject({ containers: 1, subjects_with_results: [{ name: 'S01', count: 1 }] })
    })

    it('keeps only Containers carrying every selected Tag', async () => {
      const { alphaJan, betaTube } = await seedTwoStudies()
      const first = await createTestTag(db, { name: 'first' })
      const second = await createTestTag(db, { name: 'second' })
      await db.insert(storageContainerTag).values([
        { storageContainerId: alphaJan.id, tagId: first.id },
        { storageContainerId: alphaJan.id, tagId: second.id },
        { storageContainerId: betaTube.id, tagId: first.id },
      ])

      const result = await runMultiStudyContainerExportPost(db, {
        entries,
        filters: { tag_ids: [first.id, second.id] },
        format: 'json',
        columns,
      })

      if (!('data' in result)) throw new Error('expected an export envelope')
      expect(containerIds(result.data)).toEqual([alphaJan.id])
    })

    it('keeps every listed visit of a Subject', async () => {
      const study = await createTestStudy(db, { title: 'Visits', shortCode: 'VIS' })
      const subject = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
      const jan = await seedTube((await seedSpecimen({ studySubjectId: subject.id }, '2024-01-01')).id)
      const feb = await seedTube((await seedSpecimen({ studySubjectId: subject.id }, '2024-02-03')).id)
      await seedTube((await seedSpecimen({ studySubjectId: subject.id }, '2024-03-01')).id)

      const result = await runMultiStudyContainerExportPost(db, {
        entries: [
          { study_short_code: 'VIS', subject_name: 'S01', collection_date: '2024-01-01' },
          { study_short_code: 'VIS', subject_name: 'S01', collection_date: '2024-02-01' },
        ],
        filters: {},
        format: 'json',
        columns,
        dateTolerance: 2,
      })

      if (!('data' in result)) throw new Error('expected an export envelope')
      expect(containerIds(result.data)).toEqual([jan.id, feb.id])
    })

    it('counts with the same summary as the export', async () => {
      await seedTwoStudies()

      const exported = await runMultiStudyContainerExportPost(db, { entries, filters: {}, format: 'json', columns })
      const counted = await runMultiStudyContainerExportPost(db, {
        entries,
        filters: {},
        format: 'json',
        countOnly: true,
      })

      expect(counted).toEqual({ count: 4, summary: exported.summary as MultiStudyExportSummary })
    })

    it('reports a Study whose Subjects are all unknown', async () => {
      await seedTwoStudies()

      const result = await runMultiStudyContainerExportPost(db, {
        entries: [{ study_short_code: 'BETA', subject_name: 'NOBODY' }],
        filters: {},
        format: 'json',
        countOnly: true,
      })

      expect(result).toEqual({
        count: 0,
        summary: {
          total_containers: 0,
          studies: [
            {
              study_code: 'BETA',
              study_title: 'Beta',
              study_lead_person: 'Bo',
              containers: 0,
              subjects_with_results: [],
              subjects_no_results: [],
              subjects_not_found: ['NOBODY'],
            },
          ],
          invalid_study_codes: [],
        },
      })
    })

    it('exports nothing when a study code is invalid', async () => {
      await seedTwoStudies()

      const result = await runMultiStudyContainerExportPost(db, {
        entries: [...entries, { study_short_code: 'NOPE', subject_name: 'S01' }],
        filters: {},
        format: 'json',
        countOnly: true,
      })

      expect(result).toEqual({
        count: 0,
        summary: {
          total_containers: 0,
          studies: [],
          invalid_study_codes: ['NOPE'],
          errors: ['Invalid study codes: NOPE'],
        },
      })
    })
  })

  describe('runBarcodeContainerExportPost', () => {
    it('exports exactly the listed tubes, whatever their Source, and reports unknown barcodes', async () => {
      const alpha = await createTestStudy(db, { title: 'Alpha', shortCode: 'ALPHA' })
      const beta = await createTestStudy(db, { title: 'Beta', shortCode: 'BETA' })
      const alphaSubject = await createTestStudySubject(db, { studyId: alpha.id, name: 'S01' })
      const betaSubject = await createTestStudySubject(db, { studyId: beta.id, name: 'S01' })
      const batch = await createTestControlBatch(db, (await createTestControlDefinition(db)).id, { name: 'Batch 1' })
      const alphaSpecimen = await seedSpecimen({ studySubjectId: alphaSubject.id })
      const alphaTube = await seedTube(alphaSpecimen.id, 'A1')
      await seedTube(alphaSpecimen.id, 'A2')
      const betaTube = await seedTube((await seedSpecimen({ studySubjectId: betaSubject.id })).id, 'B1')
      const controlTube = await seedTube((await seedSpecimen({ controlBatchId: batch.id })).id, 'C1')

      const result = await runBarcodeContainerExportPost(db, {
        barcodes: ['A1', 'B1', 'C1', 'NOPE', 'A1'],
        format: 'json',
        columns,
      })

      expect(result.summary).toEqual({
        total_containers: 3,
        archived_count: 0,
        barcodes_found: ['A1', 'B1', 'C1'],
        barcodes_not_found: ['NOPE'],
      })
      const rows = result.data as ContainerExportData[]
      expect(containerIds(rows)).toEqual([alphaTube.id, betaTube.id, controlTube.id])
      const byId = new Map(rows.map((row) => [row.container_id, row]))
      expect(byId.get(alphaTube.id)?.study_code).toBe('ALPHA')
      expect(byId.get(betaTube.id)?.study_code).toBe('BETA')
      expect(byId.get(controlTube.id)).toMatchObject({ control_batch_name: 'Batch 1' })
      expect(byId.get(controlTube.id)?.study_code).toBeNull()
    })

    it('returns an empty export when no barcode matches', async () => {
      const result = await runBarcodeContainerExportPost(db, { barcodes: ['NOPE'], format: 'json', columns })

      expect(result.summary).toEqual({
        total_containers: 0,
        archived_count: 0,
        barcodes_found: [],
        barcodes_not_found: ['NOPE'],
      })
      expect(result.data).toEqual([])
    })
  })

  describe('Custody status (ADR 0011, ADR 0015)', () => {
    /** One Study with a stored tube and an Archived tube for the same Subject. */
    async function seedStoredAndArchived() {
      const study = await createTestStudy(db, { title: 'Custody', shortCode: 'CUS' })
      const subject = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
      const specimen = await seedSpecimen({ studySubjectId: subject.id }, '2024-01-01')
      const stored = await seedTube(specimen.id, 'STORED-1')
      const archived = await createTestArchivedContainer(db, {
        containerType: 'micronix_tube',
        barcode: 'GONE-1',
        specimenId: specimen.id,
        unitId,
        remainingQuantity: 5,
        archiveReason: 'lost',
      })
      return { stored, archived }
    }

    const multiStudyEntries = [{ study_short_code: 'CUS', subject_name: 'S01' }]

    it('Study export (GET) exports on-site Containers by default and includes or isolates Archived ones on request', async () => {
      const { stored, archived } = await seedStoredAndArchived()
      const run = async (custody?: ('on_site' | 'archived')[]) => {
        const result = await runSingleStudyContainerExportGet(db, {
          filters: { study: 'CUS', ...(custody ? { custody } : {}) },
          format: 'json',
          columns,
        })
        if (result.kind !== 'json') throw new Error('expected a JSON export')
        return containerIds(result.json.containers)
      }

      expect(await run()).toEqual([stored.id])
      expect(await run(['on_site', 'archived'])).toEqual([stored.id, archived.id])
      expect(await run(['archived'])).toEqual([archived.id])
    })

    it('Study export (GET) with a Subject list follows the same custody default', async () => {
      await seedStoredAndArchived()
      const subject = (await db.query.studySubject.findFirst())!
      const count = async (custody?: ('on_site' | 'archived')[]) => {
        const result = await runSingleStudyContainerExportGet(db, {
          filters: { study: 'CUS', subject_ids: [subject.id], ...(custody ? { custody } : {}) },
          countOnly: true,
        })
        if (result.kind !== 'count') throw new Error('expected a count')
        return result.count
      }

      expect(await count()).toBe(1)
      expect(await count(['archived'])).toBe(1)
      expect(await count(['on_site', 'archived'])).toBe(2)
    })

    it('Study export (POST subject list) exports on-site Containers by default and honours custody', async () => {
      const { stored, archived } = await seedStoredAndArchived()
      const run = async (custody?: ('on_site' | 'archived')[]) => {
        const result = await runSingleStudyContainerExportPost(db, {
          studyCode: 'CUS',
          subjectNames: ['S01'],
          filters: custody ? { custody } : {},
          format: 'json',
          columns,
        })
        if (!('data' in result)) throw new Error('expected an export envelope')
        return containerIds(result.data)
      }

      expect(await run()).toEqual([stored.id])
      expect(await run(['on_site', 'archived'])).toEqual([stored.id, archived.id])
      expect(await run(['archived'])).toEqual([archived.id])
    })

    it('Multi-Study export exports on-site Containers by default and honours custody in count and export', async () => {
      const { stored, archived } = await seedStoredAndArchived()

      const byDefault = await runMultiStudyContainerExportPost(db, {
        entries: multiStudyEntries,
        filters: {},
        format: 'json',
        columns,
      })
      const archivedOnly = await runMultiStudyContainerExportPost(db, {
        entries: multiStudyEntries,
        filters: { custody: ['archived'] },
        format: 'json',
        columns,
      })
      const included = await runMultiStudyContainerExportPost(db, {
        entries: multiStudyEntries,
        filters: { custody: ['on_site', 'archived'] },
        format: 'json',
        countOnly: true,
      })

      if (!('data' in byDefault) || !('data' in archivedOnly)) throw new Error('expected export envelopes')
      expect(containerIds(byDefault.data)).toEqual([stored.id])
      expect(containerIds(archivedOnly.data)).toEqual([archived.id])
      expect(included).toMatchObject({ count: 2 })
    })

    it('Barcode export always includes Archived containers and counts them in the summary', async () => {
      const { stored, archived } = await seedStoredAndArchived()

      const result = await runBarcodeContainerExportPost(db, {
        barcodes: ['STORED-1', 'GONE-1', 'NOPE'],
        format: 'json',
        columns: ['container_id', 'status'],
      })

      expect({ ...result.summary, barcodes_found: [...result.summary.barcodes_found].sort() }).toEqual({
        total_containers: 2,
        archived_count: 1,
        barcodes_found: ['GONE-1', 'STORED-1'],
        barcodes_not_found: ['NOPE'],
      })
      const rows = result.data as ContainerExportData[]
      expect(containerIds(rows)).toEqual([stored.id, archived.id])
      expect(rows.find((row) => row.container_id === archived.id)?.status).toBe('Archived')
    })

    it('counts Archived containers in the barcode selection summary shared with MCP', async () => {
      await seedStoredAndArchived()

      const result = await runContainerExportCount(db, { kind: 'micronix_barcodes', barcodes: ['STORED-1', 'GONE-1'] })

      expect(result.count).toBe(2)
      expect(result.summary).toMatchObject({ kind: 'micronix_barcodes', archived_count: 1 })
    })

    it('the shared Study selection defaults to on-site Containers too', async () => {
      await seedStoredAndArchived()

      const byDefault = await runContainerExportCount(db, { kind: 'study', studyCode: 'CUS', filters: {} })
      const included = await runContainerExportCount(db, {
        kind: 'study',
        studyCode: 'CUS',
        filters: { custody: ['on_site', 'archived'] },
      })

      expect(byDefault.count).toBe(1)
      expect(included.count).toBe(2)
    })
  })

  describe('Off-site custody (#185)', () => {
    /** One Study whose Subject has a stored tube, an off-site tube under an External Location, and an Archived tube. */
    async function seedOnOffAndArchived() {
      const study = await createTestStudy(db, { title: 'Custody', shortCode: 'OFF' })
      const subject = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
      const specimen = await seedSpecimen({ studySubjectId: subject.id }, '2024-01-01')
      const storageTypeId = String((await createTestStorageType(db, { name: 'Shipping' })).id)
      const shipped = await createTestLocation(db, { name: 'Shipped', storageTypeId, isExternal: true })
      const collaborator = await createTestLocation(db, {
        name: 'Collaborator X',
        parentId: shipped.id,
        canContainCollections: true,
      })
      const awayPlate = (await createTestMicronixPlate(db, { name: 'Away plate', locationId: collaborator.id })).id
      const stored = await seedTube(specimen.id, 'HOME-1')
      const offSite = await seedTube(specimen.id, 'AWAY-1', awayPlate)
      const archived = await createTestArchivedContainer(db, {
        containerType: 'micronix_tube',
        barcode: 'GONE-1',
        specimenId: specimen.id,
        unitId,
        archiveReason: 'lost',
      })
      return { stored, offSite, archived }
    }

    type Custody = ('on_site' | 'off_site' | 'archived')[]

    it('Study export excludes off-site Containers by default and includes or isolates them on request', async () => {
      const { stored, offSite, archived } = await seedOnOffAndArchived()
      const run = async (custody?: Custody) => {
        const result = await runSingleStudyContainerExportGet(db, {
          filters: { study: 'OFF', ...(custody ? { custody } : {}) },
          format: 'json',
          columns: ['container_id', 'custody_status'],
        })
        if (result.kind !== 'json') throw new Error('expected a JSON export')
        return result.json.containers as ContainerExportData[]
      }

      expect(containerIds(await run())).toEqual([stored.id])
      expect(containerIds(await run(['off_site']))).toEqual([offSite.id])
      expect(containerIds(await run(['on_site', 'off_site']))).toEqual([stored.id, offSite.id])
      expect(containerIds(await run(['on_site', 'off_site', 'archived']))).toEqual([stored.id, offSite.id, archived.id])
      const statuses = new Map((await run(['on_site', 'off_site', 'archived'])).map((row) => [row.container_id, row.custody_status]))
      expect(statuses).toEqual(
        new Map([
          [stored.id, 'On-site'],
          [offSite.id, 'Off-site'],
          [archived.id, 'Archived'],
        ]),
      )
    })

    it('Multi-Study export excludes off-site Containers by default and honours off_site in count and export', async () => {
      const { stored, offSite } = await seedOnOffAndArchived()
      const entries = [{ study_short_code: 'OFF', subject_name: 'S01' }]

      const byDefault = await runMultiStudyContainerExportPost(db, { entries, filters: {}, format: 'json', columns })
      const offSiteOnly = await runMultiStudyContainerExportPost(db, {
        entries,
        filters: { custody: ['off_site'] },
        format: 'json',
        columns,
      })
      const counted = await runMultiStudyContainerExportPost(db, {
        entries,
        filters: { custody: ['on_site', 'off_site'] },
        format: 'json',
        countOnly: true,
      })

      if (!('data' in byDefault) || !('data' in offSiteOnly)) throw new Error('expected export envelopes')
      expect(containerIds(byDefault.data)).toEqual([stored.id])
      expect(containerIds(offSiteOnly.data)).toEqual([offSite.id])
      expect(counted).toMatchObject({ count: 2 })
    })

    it('Barcode export always includes off-site Containers and reports them as Off-site', async () => {
      const { offSite } = await seedOnOffAndArchived()

      const result = await runBarcodeContainerExportPost(db, {
        barcodes: ['AWAY-1'],
        format: 'json',
        columns: ['container_id', 'custody_status'],
      })

      expect(result.summary).toMatchObject({ total_containers: 1, archived_count: 0 })
      expect(result.data).toEqual([expect.objectContaining({ container_id: offSite.id, custody_status: 'Off-site' })])
    })
  })
})
