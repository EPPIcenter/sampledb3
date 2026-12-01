import { describe, it, expect, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { EXPORT_ENTRY_COLUMNS } from '@sampledb/contract'
import { specimen as specimenTable, storageContainer, storageContainerTag, users } from '../../db/schema'
import { setExportConfigurations } from '../../lib/settings'
import { createTestUser } from '../helpers/auth-helpers'
import {
  createTestBox,
  createTestControlBatch,
  createTestControlDefinition,
  createTestCryovialBox,
  createTestCryovialTube,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestPaper,
  createTestSheet,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestStudy,
  createTestStudySubject,
  createTestTag,
  createTestUnit,
} from '../helpers/factories'
import { setupMcpTest, type McpTestContext } from '../helpers/mcp-test-client'

function parseToolTextJson(result: { content: unknown }): Record<string, unknown> {
  const blocks = result.content as Array<{ type: string; text?: string }>
  const textBlock = blocks.find((b) => b.type === 'text')
  expect(textBlock?.text).toBeDefined()
  return JSON.parse(textBlock!.text!) as Record<string, unknown>
}

describe('MCP Container export count & preview tools', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  describe('list_export_columns', () => {
    it('returns Export columns with their kinds and the user Export configurations for a viewer', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db, user }) => {
          await setExportConfigurations(
            db,
            {
              configurations: [
                {
                  name: 'Lab Standard',
                  columns: ['barcode', 'sublabel', 'subject_name', 'study_code', 'location_path'],
                  isDefault: true,
                },
                {
                  name: 'Minimal',
                  columns: ['container_id', 'subject_name'],
                },
              ],
            },
            null,
          )
          await setExportConfigurations(
            db,
            {
              configurations: [
                {
                  name: 'My Favorite',
                  columns: ['subject_name', 'collection_date', 'specimen_type', 'barcode', 'sublabel'],
                  isDefault: true,
                },
              ],
            },
            user.id,
          )
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'list_export_columns')
      expect(def).toBeDefined()
      expect(def?.annotations?.readOnlyHint).toBe(true)

      const res = await ctx.client.callTool({
        name: 'list_export_columns',
        arguments: {},
      })
      expect(res.isError).not.toBe(true)

      const payload = parseToolTextJson(res) as {
        columns: Array<{ key: string; label: string; kind: string }>
        configurations: Array<{
          name: string
          columns: string[]
          isDefault: boolean
          scope: 'shared' | 'personal'
        }>
        defaultConfiguration?: string
      }

      expect(payload.columns).toEqual(EXPORT_ENTRY_COLUMNS)
      expect(payload.columns.find((c) => c.key === 'barcode')?.kind).toBe('identifier')
      expect(payload.columns.find((c) => c.key === 'collection_date')?.kind).toBe('date')
      expect(payload.columns.find((c) => c.key === 'target_density')?.kind).toBe('numeric')
      expect(payload.columns.find((c) => c.key === 'created')?.kind).toBe('timestamp')
      expect(payload.columns.find((c) => c.key === 'specimen_type')?.kind).toBe('text')
      expect(payload.columns.find((c) => c.key === 'created_by')).toEqual({
        key: 'created_by',
        label: 'Created By',
        kind: 'text',
      })
      expect(payload.columns.find((c) => c.key === 'updated_by')).toEqual({
        key: 'updated_by',
        label: 'Updated By',
        kind: 'text',
      })

      // Personal default overrides shared default
      expect(payload.defaultConfiguration).toBe('My Favorite')
      expect(payload.configurations).toEqual([
        {
          name: 'Lab Standard',
          columns: ['barcode', 'sublabel', 'subject_name', 'study_code', 'location_path'],
          isDefault: false,
          scope: 'shared',
        },
        {
          name: 'Minimal',
          columns: ['container_id', 'subject_name'],
          isDefault: false,
          scope: 'shared',
        },
        {
          name: 'My Favorite',
          columns: ['subject_name', 'collection_date', 'specimen_type', 'barcode', 'sublabel'],
          isDefault: true,
          scope: 'personal',
        },
      ])
      expect(res.structuredContent).toEqual(payload)
    })

    it('returns empty configurations and omits defaultConfiguration when none are configured', async () => {
      ctx = await setupMcpTest()

      const res = await ctx.client.callTool({
        name: 'list_export_columns',
        arguments: {},
      })
      expect(res.isError).not.toBe(true)

      const payload = parseToolTextJson(res) as {
        columns: unknown[]
        configurations: unknown[]
        defaultConfiguration?: string
      }
      expect(payload.columns).toEqual(EXPORT_ENTRY_COLUMNS)
      expect(payload.configurations).toEqual([])
      expect(payload.defaultConfiguration).toBeUndefined()
      expect('defaultConfiguration' in payload).toBe(false)
      expect(res.structuredContent).toEqual(payload)
    })
  })

  describe('count_containers — study selection', () => {
    it('counts Study Containers with all filters including nested Location and returns Export summary with no rows', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          const freezerType = await createTestStorageType(db, { name: '-80C Freezer' })
          const rtType = await createTestStorageType(db, { name: 'Room Temp' })

          const freezer = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(freezerType.id),
            canContainCollections: false,
          })
          const shelfA = await createTestLocation(db, {
            name: 'Shelf A',
            parentId: freezer.id,
            canContainCollections: true,
          })
          const rack1 = await createTestLocation(db, {
            name: 'Rack 1',
            parentId: shelfA.id,
            canContainCollections: true,
          })
          const bench = await createTestLocation(db, {
            name: 'Bench 1',
            storageTypeId: String(rtType.id),
            canContainCollections: true,
          })

          const mal = await createTestStudy(db, {
            shortCode: 'MAL01',
            title: 'Malaria Cohort',
            leadPerson: 'Dr. Rivera',
          })
          const otherStudy = await createTestStudy(db, {
            shortCode: 'COV99',
            title: 'Respiratory Study',
            leadPerson: 'Dr. Patel',
          })

          const s1 = await createTestStudySubject(db, { studyId: mal.id, name: 'S01' })
          const s2 = await createTestStudySubject(db, { studyId: mal.id, name: 'S02' })
          const otherSubj = await createTestStudySubject(db, { studyId: otherStudy.id, name: 'C01' })

          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const dbs = await createTestSpecimenType(db, { name: 'DBS' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
          const spots = await createTestUnit(db, { symbol: 'spots', name: 'Spots', category: 'count' })

          const tagQc = await createTestTag(db, { name: 'QC' })
          const tagPriority = await createTestTag(db, { name: 'Priority' })

          const plateShelf = await createTestMicronixPlate(db, { name: 'PLATE-SHELF', locationId: shelfA.id })
          const cryoRack = await createTestCryovialBox(db, { name: 'CRYO-RACK', locationId: rack1.id })
          const dbsBox = await createTestBox(db, { name: 'DBS-BOX', locationId: bench.id })
          const dbsSheet = await createTestSheet(db, { name: 'SHEET-1', boxId: dbsBox.id })

          // Container 1: MAL01, S01, Plasma, 2024-03-10, micronix_tube in Freezer 1 -> Shelf A, tags QC + Priority, created 2024-04-01
          const sp1 = await createTestSpecimen(db, plasma.id, { studySubjectId: s1.id })
          await db.update(specimenTable).set({ collectionDate: '2024-03-10' }).where(eq(specimenTable.id, sp1.id))
          const c1 = await createTestStorageContainer(db, { specimenId: sp1.id, unitId: ul.id })
          await db
            .update(storageContainer)
            .set({ created: '2024-04-01 10:00:00' })
            .where(eq(storageContainer.id, c1.id))
          await createTestMicronixTube(db, {
            containerId: c1.id,
            collectionId: plateShelf.id,
            barcode: 'MX-001',
            position: 'A01',
          })
          await db.insert(storageContainerTag).values([
            { storageContainerId: c1.id, tagId: tagQc.id },
            { storageContainerId: c1.id, tagId: tagPriority.id },
          ])

          // Container 2: MAL01, S01, Plasma, 2024-06-15, cryovial_tube in Freezer 1 -> Shelf A -> Rack 1, tag QC only, created 2024-07-01
          const sp2 = await createTestSpecimen(db, plasma.id, { studySubjectId: s1.id })
          await db.update(specimenTable).set({ collectionDate: '2024-06-15' }).where(eq(specimenTable.id, sp2.id))
          const c2 = await createTestStorageContainer(db, { specimenId: sp2.id, unitId: ul.id })
          await db
            .update(storageContainer)
            .set({ created: '2024-07-01 10:00:00' })
            .where(eq(storageContainer.id, c2.id))
          await createTestCryovialTube(db, {
            containerId: c2.id,
            collectionId: cryoRack.id,
            barcode: 'CR-001',
            position: 'B02',
          })
          await db.insert(storageContainerTag).values([{ storageContainerId: c2.id, tagId: tagQc.id }])

          // Container 3: MAL01, S02, DBS, 2024-03-15, paper in Bench 1, no tags, created 2024-04-05
          const sp3 = await createTestSpecimen(db, dbs.id, { studySubjectId: s2.id })
          await db.update(specimenTable).set({ collectionDate: '2024-03-15' }).where(eq(specimenTable.id, sp3.id))
          const c3 = await createTestStorageContainer(db, { specimenId: sp3.id, unitId: spots.id })
          await db
            .update(storageContainer)
            .set({ created: '2024-04-05 10:00:00' })
            .where(eq(storageContainer.id, c3.id))
          await createTestPaper(db, { containerId: c3.id, sheetId: dbsSheet.id, sublabel: 'P1' })

          // Container 4: COV99 (other study), should never be counted for MAL01
          const sp4 = await createTestSpecimen(db, plasma.id, { studySubjectId: otherSubj.id })
          await db.update(specimenTable).set({ collectionDate: '2024-03-10' }).where(eq(specimenTable.id, sp4.id))
          const c4 = await createTestStorageContainer(db, { specimenId: sp4.id, unitId: ul.id })
          await createTestMicronixTube(db, {
            containerId: c4.id,
            collectionId: plateShelf.id,
            barcode: 'MX-OTHER',
            position: 'A02',
          })
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'count_containers')
      expect(def).toBeDefined()
      expect(def?.annotations?.readOnlyHint).toBe(true)

      // Unfiltered Study count (case-insensitive shortCode)
      const allRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'study', studyShortCode: 'mal01' } },
      })
      expect(allRes.isError).not.toBe(true)
      const allPayload = parseToolTextJson(allRes)
      expect(allPayload).toEqual({
        count: 3,
        summary: {
          totalContainers: 3,
          custody: ['on_site'],
          study: {
            shortCode: 'MAL01',
            title: 'Malaria Cohort',
            leadPerson: 'Dr. Rivera',
          },
        },
      })
      expect('rows' in allPayload).toBe(false)
      expect(allRes.structuredContent).toEqual(allPayload)

      // Nested Location filter: parent Freezer 1 matches Shelf A AND Shelf A -> Rack 1 (2 Containers)
      const freezerRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { locationPath: 'Freezer 1' },
          },
        },
      })
      expect(freezerRes.isError).not.toBe(true)
      expect(parseToolTextJson(freezerRes).count).toBe(2)

      // Leaf nested Location with ASCII arrow separator
      const rackRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { locationPath: 'Freezer 1 -> Shelf A -> Rack 1' },
          },
        },
      })
      expect(rackRes.isError).not.toBe(true)
      expect(parseToolTextJson(rackRes).count).toBe(1)

      // specimenTypes filter
      const dbsRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { specimenTypes: ['dbs'] },
          },
        },
      })
      expect(dbsRes.isError).not.toBe(true)
      expect(parseToolTextJson(dbsRes).count).toBe(1)

      // collectionDateFrom / collectionDateTo
      const colDateRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { collectionDateFrom: '2024-03-01', collectionDateTo: '2024-03-31' },
          },
        },
      })
      expect(colDateRes.isError).not.toBe(true)
      expect(parseToolTextJson(colDateRes).count).toBe(2)

      // containerTypes filter
      const cryoRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { containerTypes: ['cryovial_tube'] },
          },
        },
      })
      expect(cryoRes.isError).not.toBe(true)
      expect(parseToolTextJson(cryoRes).count).toBe(1)

      // tags filter (AND semantics: QC alone matches 2; QC + Priority matches only 1)
      const oneTagRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { tags: ['qc'] },
          },
        },
      })
      expect(oneTagRes.isError).not.toBe(true)
      expect(parseToolTextJson(oneTagRes).count).toBe(2)

      const twoTagsRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { tags: ['QC', 'Priority'] },
          },
        },
      })
      expect(twoTagsRes.isError).not.toBe(true)
      expect(parseToolTextJson(twoTagsRes).count).toBe(1)

      // containerCreatedFrom / containerCreatedTo
      const createdRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { containerCreatedFrom: '2024-06-01', containerCreatedTo: '2024-07-31' },
          },
        },
      })
      expect(createdRes.isError).not.toBe(true)
      expect(parseToolTextJson(createdRes).count).toBe(1)
    })

    it('filters by specimenCreatedFrom / specimenCreatedTo independently of container created date', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const study = await createTestStudy(db, { shortCode: 'SPEC01', title: 'Specimen Created Study' })
          const subj = await createTestStudySubject(db, { studyId: study.id, name: 'S-1' })
          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })

          const earlySpec = await createTestSpecimen(db, plasma.id, {
            studySubjectId: subj.id,
            collectionDate: '2023-01-01',
            created: '2023-03-10T12:00:00.000Z',
          })
          const lateSpec = await createTestSpecimen(db, plasma.id, {
            studySubjectId: subj.id,
            collectionDate: '2024-01-01',
            created: '2024-09-20T12:00:00.000Z',
          })

          // Both Containers created in 2025 so containerCreated does not distinguish them
          await createTestStorageContainer(db, {
            specimenId: earlySpec.id,
            unitId: ul.id,
            created: '2025-01-15T12:00:00.000Z',
          })
          await createTestStorageContainer(db, {
            specimenId: lateSpec.id,
            unitId: ul.id,
            created: '2025-01-15T12:00:00.000Z',
          })
        },
      })

      const res = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'SPEC01',
            filters: {
              specimenCreatedFrom: '2024-01-01',
              specimenCreatedTo: '2024-12-31',
            },
          },
        },
      })
      expect(res.isError).not.toBe(true)
      expect(parseToolTextJson(res).count).toBe(1)
    })

    it('fails with closest matches for unknown Study, specimen type, Tag, or Location, and refuses database kind', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const freezer = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: false,
          })
          await createTestLocation(db, {
            name: 'Shelf A',
            parentId: freezer.id,
            canContainCollections: true,
          })
          await createTestStudy(db, { shortCode: 'MAL01', title: 'Malaria Cohort' })
          await createTestSpecimenType(db, { name: 'Plasma' })
          await createTestTag(db, { name: 'Priority' })
        },
      })

      // Unknown Study
      const badStudy = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'study', studyShortCode: 'MAL-01' } },
      })
      expect(badStudy.isError).toBe(true)
      expect(parseToolTextJson(badStudy)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'study',
        input: 'MAL-01',
        closestMatches: expect.arrayContaining(['MAL01']),
      })

      // Unknown specimen type
      const badSpec = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { specimenTypes: ['Plasna'] },
          },
        },
      })
      expect(badSpec.isError).toBe(true)
      expect(parseToolTextJson(badSpec)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'specimen_type',
        input: 'Plasna',
        closestMatches: expect.arrayContaining(['Plasma']),
      })

      // Unknown Tag
      const badTag = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { tags: ['Priorty'] },
          },
        },
      })
      expect(badTag.isError).toBe(true)
      expect(parseToolTextJson(badTag)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'tag',
        input: 'Priorty',
        closestMatches: expect.arrayContaining(['Priority']),
      })

      // Unknown Location path
      const badLoc = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { locationPath: 'Freezer 1 -> Shelf Z' },
          },
        },
      })
      expect(badLoc.isError).toBe(true)
      expect(parseToolTextJson(badLoc)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'location',
        input: 'Freezer 1 -> Shelf Z',
        closestMatches: expect.arrayContaining(['Freezer 1 → Shelf A']),
      })

      // Malformed collection date
      const badDate = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'MAL01',
            filters: { collectionDateFrom: 'not-a-date' },
          },
        },
      })
      expect(badDate.isError).toBe(true)

      // Statistics-only whole-database selection kind is not offered
      let dbKindRejected = false
      try {
        const res = await ctx.client.callTool({
          name: 'count_containers',
          arguments: { selection: { kind: 'database' } },
        })
        dbKindRejected = res.isError === true
      } catch {
        dbKindRejected = true
      }
      expect(dbKindRejected).toBe(true)
    })
  })

  describe('count_containers — subjects selection', () => {
    it('counts multi-study Subjects with per-Subject dates, dateTolerance, nested Location filter, and full Export summary', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          const freezerType = await createTestStorageType(db, { name: '-80C Freezer' })
          const freezer = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(freezerType.id),
            canContainCollections: false,
          })
          const shelfA = await createTestLocation(db, {
            name: 'Shelf A',
            parentId: freezer.id,
            canContainCollections: true,
          })
          const shelfB = await createTestLocation(db, {
            name: 'Shelf B',
            parentId: freezer.id,
            canContainCollections: true,
          })

          const alpha = await createTestStudy(db, {
            shortCode: 'ALPHA',
            title: 'Alpha Study',
            leadPerson: 'Ada',
          })
          const beta = await createTestStudy(db, {
            shortCode: 'BETA',
            title: 'Beta Study',
            leadPerson: 'Bo',
          })

          const alphaS01 = await createTestStudySubject(db, { studyId: alpha.id, name: 'S01' })
          const alphaS02 = await createTestStudySubject(db, { studyId: alpha.id, name: 'S02' })
          const betaS01 = await createTestStudySubject(db, { studyId: beta.id, name: 'S01' })

          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })

          const plateA = await createTestMicronixPlate(db, { name: 'PLATE-A', locationId: shelfA.id })
          const plateB = await createTestMicronixPlate(db, { name: 'PLATE-B', locationId: shelfB.id })

          // ALPHA S01: 2024-01-03 (within +/- 2 days of 2024-01-01) in Shelf A, and 2024-06-01 (outside tolerance)
          const spA1 = await createTestSpecimen(db, plasma.id, { studySubjectId: alphaS01.id })
          await db.update(specimenTable).set({ collectionDate: '2024-01-03' }).where(eq(specimenTable.id, spA1.id))
          const cA1 = await createTestStorageContainer(db, { specimenId: spA1.id, unitId: ul.id })
          await createTestMicronixTube(db, { containerId: cA1.id, collectionId: plateA.id, barcode: 'A-JAN', position: 'A01' })

          const spA2 = await createTestSpecimen(db, plasma.id, { studySubjectId: alphaS01.id })
          await db.update(specimenTable).set({ collectionDate: '2024-06-01' }).where(eq(specimenTable.id, spA2.id))
          const cA2 = await createTestStorageContainer(db, { specimenId: spA2.id, unitId: ul.id })
          await createTestMicronixTube(db, { containerId: cA2.id, collectionId: plateA.id, barcode: 'A-JUN', position: 'A02' })

          // ALPHA S02: container is in Shelf B (filtered out when filtering by Shelf A -> subjectsNoResults)
          const spA3 = await createTestSpecimen(db, plasma.id, { studySubjectId: alphaS02.id })
          await db.update(specimenTable).set({ collectionDate: '2024-01-01' }).where(eq(specimenTable.id, spA3.id))
          const cA3 = await createTestStorageContainer(db, { specimenId: spA3.id, unitId: ul.id })
          await createTestMicronixTube(db, { containerId: cA3.id, collectionId: plateB.id, barcode: 'A-S02', position: 'A03' })

          // BETA S01: 2024-02-15 in Shelf A (matched by per-Subject dateFrom/dateTo)
          const spB1 = await createTestSpecimen(db, plasma.id, { studySubjectId: betaS01.id })
          await db.update(specimenTable).set({ collectionDate: '2024-02-15' }).where(eq(specimenTable.id, spB1.id))
          const cB1 = await createTestStorageContainer(db, { specimenId: spB1.id, unitId: ul.id })
          await createTestMicronixTube(db, { containerId: cB1.id, collectionId: plateA.id, barcode: 'B-FEB', position: 'B01' })
        },
      })

      const res = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            dateTolerance: 2,
            subjects: [
              { studyShortCode: 'alpha', subjectName: 'S01', collectionDate: '2024-01-01' },
              { studyShortCode: 'ALPHA', subjectName: 'S02' },
              { studyShortCode: 'ALPHA', subjectName: 'GHOST' },
              { studyShortCode: 'BETA', subjectName: 'S01', dateFrom: '2024-02-01', dateTo: '2024-02-28' },
            ],
            filters: {
              locationPath: 'Freezer 1 → Shelf A',
            },
          },
        },
      })
      expect(res.isError).not.toBe(true)

      const payload = parseToolTextJson(res)
      expect(payload).toEqual({
        count: 2,
        summary: {
          totalContainers: 2,
          custody: ['on_site'],
          studies: [
            {
              studyShortCode: 'ALPHA',
              studyTitle: 'Alpha Study',
              studyLeadPerson: 'Ada',
              containers: 1,
              subjectsWithResults: [{ name: 'S01', count: 1 }],
              subjectsWithResultsCount: 1,
              subjectsWithResultsTruncated: false,
              subjectsNoResults: ['S02'],
              subjectsNoResultsCount: 1,
              subjectsNoResultsTruncated: false,
              subjectsNotFound: ['GHOST'],
              subjectsNotFoundCount: 1,
              subjectsNotFoundTruncated: false,
            },
            {
              studyShortCode: 'BETA',
              studyTitle: 'Beta Study',
              studyLeadPerson: 'Bo',
              containers: 1,
              subjectsWithResults: [{ name: 'S01', count: 1 }],
              subjectsWithResultsCount: 1,
              subjectsWithResultsTruncated: false,
              subjectsNoResults: [],
              subjectsNoResultsCount: 0,
              subjectsNoResultsTruncated: false,
              subjectsNotFound: [],
              subjectsNotFoundCount: 0,
              subjectsNotFoundTruncated: false,
            },
          ],
        },
      })
      expect('rows' in payload).toBe(false)
      expect(res.structuredContent).toEqual(payload)

      // Top-level studyShortCode convenience for single-study subject lists + parent Location includes both shelves
      const singleStudyRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            studyShortCode: 'ALPHA',
            subjects: [{ subjectName: 'S01' }, { subjectName: 'S02' }],
            filters: { locationPath: 'Freezer 1' },
          },
        },
      })
      expect(singleStudyRes.isError).not.toBe(true)
      expect(parseToolTextJson(singleStudyRes).count).toBe(3)
    })

    it('accepts 500 inline subjects, refuses 501 pointing to filter file upload, and fails with closest matches for unknown Study', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestStudy(db, { shortCode: 'MAL01', title: 'Malaria' })
        },
      })

      // Exactly 500 entries is allowed
      const atLimit = Array.from({ length: 500 }, (_, i) => ({ subjectName: `SUBJ-${i + 1}` }))
      const okRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            studyShortCode: 'MAL01',
            subjects: atLimit,
          },
        },
      })
      expect(okRes.isError).not.toBe(true)
      expect(parseToolTextJson(okRes).count).toBe(0)

      // 501 entries is refused with a message pointing to filter file upload
      const overLimit = Array.from({ length: 501 }, (_, i) => ({ subjectName: `SUBJ-${i + 1}` }))
      const errRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            studyShortCode: 'MAL01',
            subjects: overLimit,
          },
        },
      })
      expect(errRes.isError).toBe(true)
      const errText = ((errRes.content as Array<{ text?: string }>)[0]?.text ?? '').toLowerCase()
      expect(errText).toContain('500')
      expect(errText).toContain('filter file')

      // Unknown Study short code fails with closest matches
      const badStudyRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            subjects: [{ studyShortCode: 'MAL-01', subjectName: 'S01' }],
          },
        },
      })
      expect(badStudyRes.isError).toBe(true)
      expect(parseToolTextJson(badStudyRes)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'study',
        input: 'MAL-01',
        closestMatches: expect.arrayContaining(['MAL01']),
      })
    })
  })

  describe('count_containers — micronix_barcodes selection', () => {
    it('counts listed micronix tubes across Sources, reports found and not found barcodes, rejects filters, and enforces 500 cap', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const loc = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: true,
          })
          const plate = await createTestMicronixPlate(db, { name: 'P1', locationId: loc.id })
          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })

          const study = await createTestStudy(db, { shortCode: 'MAL01', title: 'Malaria' })
          const subject = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
          const sp1 = await createTestSpecimen(db, plasma.id, { studySubjectId: subject.id })
          const c1 = await createTestStorageContainer(db, { specimenId: sp1.id, unitId: ul.id })
          await createTestMicronixTube(db, { containerId: c1.id, collectionId: plate.id, barcode: 'BC-001', position: 'A01' })

          // Also a Control batch tube (barcode list matches any Source)
          const def = await createTestControlDefinition(db)
          const batch = await createTestControlBatch(db, def.id, { name: 'CTRL-B1' })
          const sp2 = await createTestSpecimen(db, plasma.id, { controlBatchId: batch.id })
          const c2 = await createTestStorageContainer(db, { specimenId: sp2.id, unitId: ul.id })
          await createTestMicronixTube(db, { containerId: c2.id, collectionId: plate.id, barcode: 'BC-CTRL', position: 'A02' })
        },
      })

      const res = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'micronix_barcodes',
            barcodes: ['BC-001', 'BC-CTRL', 'BC-MISSING'],
          },
        },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolTextJson(res)
      expect(payload).toEqual({
        count: 2,
        summary: {
          totalContainers: 2,
          archivedCount: 0,
          barcodesFound: ['BC-001', 'BC-CTRL'],
          barcodesFoundCount: 2,
          barcodesFoundTruncated: false,
          barcodesNotFound: ['BC-MISSING'],
          barcodesNotFoundCount: 1,
          barcodesNotFoundTruncated: false,
        },
      })
      expect('rows' in payload).toBe(false)
      expect(res.structuredContent).toEqual(payload)

      // Filters on micronix_barcodes are rejected
      let filtersRejected = false
      try {
        const filteredRes = await ctx.client.callTool({
          name: 'count_containers',
          arguments: {
            selection: {
              kind: 'micronix_barcodes',
              barcodes: ['BC-001'],
              filters: { specimenTypes: ['Plasma'] },
            },
          },
        })
        filtersRejected = filteredRes.isError === true
      } catch {
        filtersRejected = true
      }
      expect(filtersRejected).toBe(true)

      // 500 barcodes allowed
      const atLimit = Array.from({ length: 500 }, (_, i) => `BC-${i + 1}`)
      const okRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: { kind: 'micronix_barcodes', barcodes: atLimit },
        },
      })
      expect(okRes.isError).not.toBe(true)

      // 501 barcodes refused with message pointing to filter file upload
      const overLimit = Array.from({ length: 501 }, (_, i) => `BC-${i + 1}`)
      const errRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: { kind: 'micronix_barcodes', barcodes: overLimit },
        },
      })
      expect(errRes.isError).toBe(true)
      const errText = ((errRes.content as Array<{ text?: string }>)[0]?.text ?? '').toLowerCase()
      expect(errText).toContain('500')
      expect(errText).toContain('filter file')
    })
  })

  describe('preview_containers', () => {
    it('returns 5 rows by default, supports limits up to 50, rejects limit > 50, and previews all three selection kinds including nested Location', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          const freezerType = await createTestStorageType(db, { name: '-80C Freezer' })
          const freezer = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(freezerType.id),
            canContainCollections: false,
          })
          const shelfA = await createTestLocation(db, {
            name: 'Shelf A',
            parentId: freezer.id,
            canContainCollections: false,
            path: 'Freezer 1 → Shelf A',
          })
          const rack1 = await createTestLocation(db, {
            name: 'Rack 1',
            parentId: shelfA.id,
            canContainCollections: true,
            path: 'Freezer 1 → Shelf A → Rack 1',
          })
          const plate = await createTestMicronixPlate(db, { name: 'P-NESTED', locationId: rack1.id })

          const study = await createTestStudy(db, {
            shortCode: 'PREV1',
            title: 'Preview Study',
            leadPerson: 'Dr. Preview',
          })
          const subj1 = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
          const subj2 = await createTestStudySubject(db, { studyId: study.id, name: 'S02' })
          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })

          // Seed 7 tubes for S01 across 2024-05-01 (default preview cap = 5)
          const sp1 = await createTestSpecimen(db, plasma.id, { studySubjectId: subj1.id })
          await db.update(specimenTable).set({ collectionDate: '2024-05-01' }).where(eq(specimenTable.id, sp1.id))
          for (let i = 1; i <= 7; i++) {
            const c = await createTestStorageContainer(db, { specimenId: sp1.id, unitId: ul.id })
            await createTestMicronixTube(db, {
              containerId: c.id,
              collectionId: plate.id,
              barcode: `PRV-${String(i).padStart(2, '0')}`,
              position: `A${String(i).padStart(2, '0')}`,
            })
          }

          // S02 exists but has no Containers (for subjectsNoResults check)
          void subj2

          // Control batch tube for micronix_barcodes preview (verifies omitted study_code -> no null mismatch)
          const ctrlDef = await createTestControlDefinition(db)
          const ctrlBatch = await createTestControlBatch(db, ctrlDef.id, { name: 'CTRL-PREVIEW' })
          const ctrlSp = await createTestSpecimen(db, plasma.id, { controlBatchId: ctrlBatch.id })
          const ctrlC = await createTestStorageContainer(db, { specimenId: ctrlSp.id, unitId: ul.id })
          await createTestMicronixTube(db, {
            containerId: ctrlC.id,
            collectionId: plate.id,
            barcode: 'CTRL-TUBE-1',
            position: 'B01',
          })
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'preview_containers')
      expect(def).toBeDefined()
      expect(def?.annotations?.readOnlyHint).toBe(true)

      // 1. Study selection with nested Location -> default limit 5
      const studyPreview = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'PREV1',
            filters: { locationPath: 'Freezer 1' },
          },
          columns: ['barcode', 'subject_name', 'study_code', 'location_path'],
        },
      })
      expect(studyPreview.isError).not.toBe(true)
      const studyPayload = parseToolTextJson(studyPreview) as {
        count: number
        returned: number
        truncated: boolean
        columns: string[]
        rows: Array<Record<string, unknown>>
        summary: { totalContainers: number; study: { shortCode: string } }
      }
      expect(studyPayload.count).toBe(7)
      expect(studyPayload.returned).toBe(5)
      expect(studyPayload.truncated).toBe(true)
      expect(studyPayload.columns).toEqual(['barcode', 'subject_name', 'study_code', 'location_path'])
      expect(studyPayload.rows).toHaveLength(5)
      expect(studyPayload.rows[0]).toEqual({
        barcode: 'PRV-01',
        subject_name: 'S01',
        study_code: 'PREV1',
        location_path: 'Freezer 1 → Shelf A → Rack 1',
      })
      expect(studyPayload.summary.totalContainers).toBe(7)
      expect(studyPreview.structuredContent).toEqual(studyPayload)

      // 2. Empty match returns count 0 and empty rows (not an error)
      const emptyPreview = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'PREV1',
            filters: { containerTypes: ['paper'] },
          },
          columns: ['barcode', 'subject_name'],
        },
      })
      expect(emptyPreview.isError).not.toBe(true)
      const emptyPayload = parseToolTextJson(emptyPreview) as {
        count: number
        returned: number
        truncated: boolean
        columns: string[]
        rows: unknown[]
      }
      expect(emptyPayload).toMatchObject({
        count: 0,
        returned: 0,
        truncated: false,
        columns: ['barcode', 'subject_name'],
        rows: [],
      })
      expect(emptyPreview.structuredContent).toEqual(emptyPayload)

      // 3. Subjects selection with limit 2 and Export summary
      const subjectsPreview = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            studyShortCode: 'PREV1',
            subjects: [
              { subjectName: 'S01', collectionDate: '2024-05-01' },
              { subjectName: 'S02' },
              { subjectName: 'MISSING-S' },
            ],
          },
          limit: 2,
          columns: ['barcode', 'subject_name', 'collection_date'],
        },
      })
      expect(subjectsPreview.isError).not.toBe(true)
      const subjectsPayload = parseToolTextJson(subjectsPreview) as {
        count: number
        returned: number
        truncated: boolean
        rows: Array<Record<string, unknown>>
        summary: {
          totalContainers: number
          studies: Array<{
            studyShortCode: string
            subjectsWithResults: Array<{ name: string; count: number }>
            subjectsNoResults: string[]
            subjectsNotFound: string[]
          }>
        }
      }
      expect(subjectsPayload.count).toBe(7)
      expect(subjectsPayload.returned).toBe(2)
      expect(subjectsPayload.truncated).toBe(true)
      expect(subjectsPayload.rows).toHaveLength(2)
      expect(subjectsPayload.summary.studies[0]).toMatchObject({
        studyShortCode: 'PREV1',
        subjectsWithResults: [{ name: 'S01', count: 7 }],
        subjectsNoResults: ['S02'],
        subjectsNotFound: ['MISSING-S'],
      })
      expect(subjectsPreview.structuredContent).toEqual(subjectsPayload)

      // 4. Micronix barcodes selection (including control batch tube where study_code is omitted, not null)
      const barcodePreview = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: {
            kind: 'micronix_barcodes',
            barcodes: ['PRV-01', 'CTRL-TUBE-1', 'NO-SUCH-BC'],
          },
          columns: ['barcode', 'study_code', 'control_batch_name'],
        },
      })
      expect(barcodePreview.isError).not.toBe(true)
      const barcodePayload = parseToolTextJson(barcodePreview) as {
        count: number
        returned: number
        truncated: boolean
        rows: Array<Record<string, unknown>>
        summary: { totalContainers: number; barcodesFound: string[]; barcodesNotFound: string[] }
      }
      expect(barcodePayload.count).toBe(2)
      expect(barcodePayload.returned).toBe(2)
      expect(barcodePayload.truncated).toBe(false)
      expect(barcodePayload.summary.totalContainers).toBe(2)
      expect([...barcodePayload.summary.barcodesFound].sort()).toEqual(['CTRL-TUBE-1', 'PRV-01'])
      expect(barcodePayload.summary.barcodesNotFound).toEqual(['NO-SUCH-BC'])
      const ctrlRow = barcodePayload.rows.find((r) => r.barcode === 'CTRL-TUBE-1')
      expect(ctrlRow).toEqual({
        barcode: 'CTRL-TUBE-1',
        control_batch_name: 'CTRL-PREVIEW',
      })
      expect('study_code' in (ctrlRow ?? {})).toBe(false)
      expect(barcodePreview.structuredContent).toEqual(barcodePayload)

      // 5. limit > 50 is rejected
      let overMaxRejected = false
      try {
        const res = await ctx.client.callTool({
          name: 'preview_containers',
          arguments: {
            selection: { kind: 'study', studyShortCode: 'PREV1' },
            limit: 51,
          },
        })
        overMaxRejected = res.isError === true
      } catch {
        overMaxRejected = true
      }
      expect(overMaxRejected).toBe(true)
    })

    it('caps preview at 50 rows when limit is 50 and more than 50 Containers match', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const loc = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: true,
          })
          const plate = await createTestMicronixPlate(db, { name: 'P-LARGE', locationId: loc.id })
          const study = await createTestStudy(db, { shortCode: 'BIG1', title: 'Large Study' })
          const subj = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
          const sp = await createTestSpecimen(db, plasma.id, { studySubjectId: subj.id })
          for (let i = 1; i <= 55; i++) {
            const c = await createTestStorageContainer(db, { specimenId: sp.id, unitId: ul.id })
            await createTestMicronixTube(db, {
              containerId: c.id,
              collectionId: plate.id,
              barcode: `BIG-${String(i).padStart(3, '0')}`,
            })
          }
        },
      })

      const res = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'BIG1' },
          limit: 50,
          columns: ['barcode'],
        },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolTextJson(res) as {
        count: number
        returned: number
        truncated: boolean
        rows: unknown[]
      }
      expect(payload.count).toBe(55)
      expect(payload.returned).toBe(50)
      expect(payload.truncated).toBe(true)
      expect(payload.rows).toHaveLength(50)
    })

    it('resolves columns from named Export configuration, explicit list, or user default, and fails with closest matches', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db, user }) => {
          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const loc = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: true,
          })
          const plate = await createTestMicronixPlate(db, { name: 'P-COL', locationId: loc.id })
          const study = await createTestStudy(db, { shortCode: 'COL1', title: 'Column Study' })
          const subj = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
          const sp = await createTestSpecimen(db, plasma.id, { studySubjectId: subj.id })
          const c = await createTestStorageContainer(db, { specimenId: sp.id, unitId: ul.id })
          await createTestMicronixTube(db, {
            containerId: c.id,
            collectionId: plate.id,
            barcode: 'COL-BC-1',
            position: 'A01',
          })

          // Shared configs: "Shared Default" (default) and "Compact"
          await setExportConfigurations(
            db,
            {
              configurations: [
                {
                  name: 'Shared Default',
                  columns: ['container_id', 'study_code'],
                  isDefault: true,
                },
                {
                  name: 'Compact',
                  columns: ['container_id', 'specimen_type'],
                },
              ],
            },
            null,
          )

          // Personal configs: "Personal Default" (overrides shared default) and "Compact" (overrides shared "Compact")
          await setExportConfigurations(
            db,
            {
              configurations: [
                {
                  name: 'Personal Default',
                  columns: ['subject_name', 'location_path'],
                  isDefault: true,
                },
                {
                  name: 'Compact',
                  columns: ['barcode', 'sublabel', 'position'],
                },
              ],
            },
            user.id,
          )
        },
      })

      // 1. Neither configurationName nor columns -> user's personal default applies
      const defaultRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'COL1' },
        },
      })
      expect(defaultRes.isError).not.toBe(true)
      const defaultPayload = parseToolTextJson(defaultRes) as {
        columns: string[]
        configurationName?: string
        rows: Array<Record<string, unknown>>
      }
      expect(defaultPayload.configurationName).toBe('Personal Default')
      expect(defaultPayload.columns).toEqual(['subject_name', 'location_path'])
      expect(defaultPayload.rows).toEqual([{ subject_name: 'S01', location_path: 'Freezer 1' }])

      // 2. Named configuration -> personal "Compact" takes precedence over shared "Compact"
      const namedPersonalRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'COL1' },
          configurationName: 'compact',
        },
      })
      expect(namedPersonalRes.isError).not.toBe(true)
      const namedPersonalPayload = parseToolTextJson(namedPersonalRes) as {
        columns: string[]
        configurationName?: string
        rows: Array<Record<string, unknown>>
      }
      expect(namedPersonalPayload.configurationName).toBe('Compact')
      expect(namedPersonalPayload.columns).toEqual(['barcode', 'sublabel', 'position'])
      expect(namedPersonalPayload.rows).toEqual([{ barcode: 'COL-BC-1', position: 'A01' }])

      // 3. Named shared configuration works too
      const namedSharedRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'COL1' },
          configurationName: 'Shared Default',
        },
      })
      expect(namedSharedRes.isError).not.toBe(true)
      const namedSharedPayload = parseToolTextJson(namedSharedRes) as {
        columns: string[]
        configurationName?: string
      }
      expect(namedSharedPayload.configurationName).toBe('Shared Default')
      expect(namedSharedPayload.columns).toEqual(['container_id', 'study_code'])

      // 4. Explicit columns omits configurationName
      const explicitRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'COL1' },
          columns: ['barcode', 'specimen_type'],
        },
      })
      expect(explicitRes.isError).not.toBe(true)
      const explicitPayload = parseToolTextJson(explicitRes) as {
        columns: string[]
        configurationName?: string
        rows: Array<Record<string, unknown>>
      }
      expect('configurationName' in explicitPayload).toBe(false)
      expect(explicitPayload.columns).toEqual(['barcode', 'specimen_type'])
      expect(explicitPayload.rows).toEqual([{ barcode: 'COL-BC-1', specimen_type: 'Plasma' }])

      // 5. Unknown configurationName fails with closest matches
      const badConfigRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'COL1' },
          configurationName: 'Compct',
        },
      })
      expect(badConfigRes.isError).toBe(true)
      expect(parseToolTextJson(badConfigRes)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'export_configuration',
        input: 'Compct',
        closestMatches: expect.arrayContaining(['Compact']),
      })

      // 6. Unknown explicit column fails with closest matches
      const badColRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'COL1' },
          columns: ['barocde'],
        },
      })
      expect(badColRes.isError).toBe(true)
      expect(parseToolTextJson(badColRes)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'export_column',
        input: 'barocde',
        closestMatches: expect.arrayContaining(['barcode']),
      })

      // 7. Combining configurationName and columns is refused
      const bothRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'COL1' },
          configurationName: 'Compact',
          columns: ['barcode'],
        },
      })
      expect(bothRes.isError).toBe(true)
    })

    it('falls back to shared default when user has no personal default, and to all columns when no default exists', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const loc = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: true,
          })
          const plate = await createTestMicronixPlate(db, { name: 'P-FALLBACK', locationId: loc.id })
          const study = await createTestStudy(db, { shortCode: 'FB1', title: 'Fallback Study' })
          const subj = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
          const sp = await createTestSpecimen(db, plasma.id, { studySubjectId: subj.id })
          const c = await createTestStorageContainer(db, { specimenId: sp.id, unitId: ul.id })
          await createTestMicronixTube(db, {
            containerId: c.id,
            collectionId: plate.id,
            barcode: 'FB-BC-1',
            position: 'A01',
          })
        },
      })

      // No default configuration at all -> all columns returned, configurationName omitted
      const allColsRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'FB1' },
        },
      })
      expect(allColsRes.isError).not.toBe(true)
      const allColsPayload = parseToolTextJson(allColsRes) as {
        columns: string[]
        configurationName?: string
        rows: Array<Record<string, unknown>>
      }
      expect('configurationName' in allColsPayload).toBe(false)
      expect(allColsPayload.columns).toContain('barcode')
      expect(allColsPayload.columns).toContain('subject_name')
      expect(allColsPayload.rows[0]).toMatchObject({ barcode: 'FB-BC-1', subject_name: 'S01', study_code: 'FB1' })
      expect(allColsRes.structuredContent).toEqual(allColsPayload)

      // Now add a shared default (still no personal config) -> shared default applies
      await setExportConfigurations(
        ctx.db,
        {
          configurations: [
            {
              name: 'Lab Shared Default',
              columns: ['container_id', 'study_code'],
              isDefault: true,
            },
          ],
        },
        null,
      )

      const sharedRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'FB1' },
        },
      })
      expect(sharedRes.isError).not.toBe(true)
      const sharedPayload = parseToolTextJson(sharedRes) as {
        columns: string[]
        configurationName?: string
        rows: Array<Record<string, unknown>>
      }
      expect(sharedPayload.configurationName).toBe('Lab Shared Default')
      expect(sharedPayload.columns).toEqual(['container_id', 'study_code'])
      expect(sharedPayload.rows).toHaveLength(1)
      expect(Object.keys(sharedPayload.rows[0])).toEqual(['container_id', 'study_code'])
    })

    it('keeps created_by and updated_by opt-in and returns user names (or omits unset values) when requested (#164)', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const alice = await createTestUser(db, {
            email: 'alice-exp@lab.org',
            name: 'Alice Export',
            password: 'password123',
            role: 'member',
          })
          const retired = await createTestUser(db, {
            email: 'retired-exp@lab.org',
            name: 'Retired Export',
            password: 'password123',
            role: 'member',
          })
          await db
            .update(users)
            .set({ deletedAt: '2026-01-12 00:00:00' })
            .where(eq(users.id, retired.id))

          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const loc = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: true,
          })
          const plate = await createTestMicronixPlate(db, { name: 'P-AUTH', locationId: loc.id })
          const study = await createTestStudy(db, { shortCode: 'AU1', title: 'Auth Export Study' })
          const subj = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
          const sp = await createTestSpecimen(db, plasma.id, { studySubjectId: subj.id })

          const cAuth = await createTestStorageContainer(db, { specimenId: sp.id, unitId: ul.id })
          await db
            .update(storageContainer)
            .set({ createdBy: alice.id, updatedBy: retired.id })
            .where(eq(storageContainer.id, cAuth.id))
          await createTestMicronixTube(db, {
            containerId: cAuth.id,
            collectionId: plate.id,
            barcode: 'AU-BC-1',
            position: 'A01',
          })

          const cLegacy = await createTestStorageContainer(db, { specimenId: sp.id, unitId: ul.id })
          await db
            .update(storageContainer)
            .set({ createdBy: null, updatedBy: null })
            .where(eq(storageContainer.id, cLegacy.id))
          await createTestMicronixTube(db, {
            containerId: cLegacy.id,
            collectionId: plate.id,
            barcode: 'AU-BC-2',
            position: 'A02',
          })
        },
      })

      const tools = await ctx.client.listTools()
      const previewDef = tools.tools.find((t) => t.name === 'preview_containers')
      expect(previewDef?.description).toContain('not recorded')

      // Default columns omit created_by and updated_by
      const defaultRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: { selection: { kind: 'study', studyShortCode: 'AU1' } },
      })
      expect(defaultRes.isError).not.toBe(true)
      const defaultPayload = parseToolTextJson(defaultRes) as {
        columns: string[]
        rows: Array<Record<string, unknown>>
      }
      expect(defaultPayload.columns).not.toContain('created_by')
      expect(defaultPayload.columns).not.toContain('updated_by')

      // Explicit opt-in columns resolve active & deactivated user names and omit null legacy rows
      const optInRes = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'AU1' },
          columns: ['barcode', 'created_by', 'updated_by'],
        },
      })
      expect(optInRes.isError).not.toBe(true)
      const optInPayload = parseToolTextJson(optInRes) as {
        columns: string[]
        rows: Array<Record<string, unknown>>
      }
      expect(optInPayload.columns).toEqual(['barcode', 'created_by', 'updated_by'])
      const authRow = optInPayload.rows.find((r) => r.barcode === 'AU-BC-1')
      expect(authRow).toEqual({
        barcode: 'AU-BC-1',
        created_by: 'Alice Export',
        updated_by: 'Retired Export (deactivated)',
      })
      const legacyRow = optInPayload.rows.find((r) => r.barcode === 'AU-BC-2')
      expect(legacyRow).toEqual({ barcode: 'AU-BC-2' })
      expect(legacyRow && 'created_by' in legacyRow).toBe(false)
      expect(legacyRow && 'updated_by' in legacyRow).toBe(false)
    })
  })
})
