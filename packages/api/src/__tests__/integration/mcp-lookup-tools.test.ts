import { describe, it, expect, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { bag, box, cryovialBox, micronixPlate, sheet, study, users } from '../../db/schema'
import { MCP_SERVER_INSTRUCTIONS } from '../../lib/mcp/instructions'
import { setContainerDefaults } from '../../lib/settings'
import { createTestUser } from '../helpers/auth-helpers'
import {
  createTestBag,
  createTestBox,
  createTestContainerTypeUnit,
  createTestCryovialBox,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestPaper,
  createTestSheet,
  createTestSpecimen,
  createTestSpecimenType,
  createTestSpecimenTypeContainerType,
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

describe('MCP lookup tools', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  describe('list_studies', () => {
    it('lists Studies with short code and title, supports search and paging, and works for a viewer', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          await createTestStudy(db, {
            shortCode: 'MAL01',
            title: 'Malaria Cohort 2026',
            leadPerson: 'Dr. Rivera',
            isLongitudinal: true,
          })
          await createTestStudy(db, {
            shortCode: 'MAL02',
            title: 'Malaria Follow-up',
            leadPerson: 'Dr. Chen',
            isLongitudinal: true,
          })
          await createTestStudy(db, {
            shortCode: 'COV99',
            title: 'Respiratory Surveillance',
            leadPerson: 'Dr. Patel',
            isLongitudinal: false,
          })
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'list_studies')
      expect(def).toBeDefined()
      expect(def?.annotations?.readOnlyHint).toBe(true)

      // Paged list
      const page1 = await ctx.client.callTool({
        name: 'list_studies',
        arguments: { page: 1, limit: 2 },
      })
      expect(page1.isError).not.toBe(true)
      const page1Payload = parseToolTextJson(page1)
      expect(page1Payload.studies).toHaveLength(2)
      expect(page1Payload.pagination).toEqual({
        page: 1,
        limit: 2,
        total: 3,
        totalPages: 2,
        hasMore: true,
      })

      // Search across title / short code
      const searchRes = await ctx.client.callTool({
        name: 'list_studies',
        arguments: { search: 'Malaria' },
      })
      expect(searchRes.isError).not.toBe(true)
      const searchPayload = parseToolTextJson(searchRes) as {
        studies: Array<{ shortCode: string; title: string }>
        pagination: { total: number; hasMore: boolean }
      }
      expect(searchPayload.studies.map((s) => s.shortCode).sort()).toEqual(['MAL01', 'MAL02'])
      expect(searchPayload.pagination).toMatchObject({ total: 2, hasMore: false })
    })

    it('resolves exact studyShortCode and fails with closest matches when studyShortCode is unknown', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestStudy(db, { shortCode: 'MAL01', title: 'Malaria Cohort 2026' })
          await createTestStudy(db, { shortCode: 'COV99', title: 'Respiratory Surveillance' })
        },
      })

      const exactRes = await ctx.client.callTool({
        name: 'list_studies',
        arguments: { studyShortCode: 'mal01' },
      })
      expect(exactRes.isError).not.toBe(true)
      const exactPayload = parseToolTextJson(exactRes) as {
        studies: Array<{ shortCode: string; title: string }>
      }
      expect(exactPayload.studies).toHaveLength(1)
      expect(exactPayload.studies[0]).toMatchObject({
        shortCode: 'MAL01',
        title: 'Malaria Cohort 2026',
      })

      const unknownRes = await ctx.client.callTool({
        name: 'list_studies',
        arguments: { studyShortCode: 'MAL-01' },
      })
      expect(unknownRes.isError).toBe(true)
      const errorPayload = parseToolTextJson(unknownRes)
      expect(errorPayload).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'study',
        input: 'MAL-01',
        closestMatches: expect.arrayContaining(['MAL01']),
      })
    })

    it('returns exact study fields when more than 50 other studies match studyShortCode as a substring', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          for (let i = 1; i <= 55; i += 1) {
            await createTestStudy(db, {
              shortCode: `ST${String(i).padStart(2, '0')}`,
              title: `Substring Study ${i}`,
              leadPerson: `Lead ${i}`,
              isLongitudinal: false,
            })
          }
          await createTestStudy(db, {
            shortCode: 'ST',
            title: 'Exact Short Code Study',
            leadPerson: 'Dr. Exact',
            isLongitudinal: true,
            description: 'Must not fall back to blank fields',
          })
        },
      })

      const res = await ctx.client.callTool({
        name: 'list_studies',
        arguments: { studyShortCode: 'st' },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolTextJson(res) as {
        studies: Array<{
          shortCode: string
          title: string
          leadPerson: string
          isLongitudinal: boolean
          description?: string
        }>
      }
      expect(payload.studies).toHaveLength(1)
      expect(payload.studies[0]).toMatchObject({
        shortCode: 'ST',
        title: 'Exact Short Code Study',
        leadPerson: 'Dr. Exact',
        isLongitudinal: true,
        description: 'Must not fall back to blank fields',
      })
    })

    it('returns creator/updater names and dates when recorded and omits them when unset (#164)', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const alice = await createTestUser(db, {
            email: 'alice-study@lab.org',
            name: 'Alice Study',
            password: 'password123',
            role: 'member',
          })
          const bob = await createTestUser(db, {
            email: 'bob-study@lab.org',
            name: 'Bob Study',
            password: 'password123',
            role: 'member',
          })
          await db
            .update(users)
            .set({ deletedAt: '2026-01-10 00:00:00' })
            .where(eq(users.id, bob.id))

          const authored = await createTestStudy(db, { shortCode: 'AUTH1', title: 'Authored Study' })
          await db
            .update(study)
            .set({
              created: '2026-02-01 10:00:00',
              lastUpdated: '2026-02-02 12:30:00',
              createdBy: alice.id,
              updatedBy: bob.id,
            })
            .where(eq(study.id, authored.id))

          const legacy = await createTestStudy(db, { shortCode: 'LEG1', title: 'Legacy Study' })
          await db
            .update(study)
            .set({
              created: '2025-01-01 08:00:00',
              lastUpdated: '2025-01-02 09:00:00',
              createdBy: null,
              updatedBy: null,
            })
            .where(eq(study.id, legacy.id))
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'list_studies')
      expect(def?.description).toContain('not recorded')

      const listRes = await ctx.client.callTool({ name: 'list_studies', arguments: {} })
      expect(listRes.isError).not.toBe(true)
      const listPayload = parseToolTextJson(listRes) as {
        studies: Array<Record<string, unknown>>
      }

      const authoredItem = listPayload.studies.find((s) => s.shortCode === 'AUTH1')
      expect(authoredItem).toMatchObject({
        created: '2026-02-01 10:00:00',
        lastUpdated: '2026-02-02 12:30:00',
        createdBy: 'Alice Study',
        updatedBy: 'Bob Study (deactivated)',
      })

      const legacyItem = listPayload.studies.find((s) => s.shortCode === 'LEG1')
      expect(legacyItem).toMatchObject({
        created: '2025-01-01 08:00:00',
        lastUpdated: '2025-01-02 09:00:00',
      })
      expect(legacyItem && 'createdBy' in legacyItem).toBe(false)
      expect(legacyItem && 'updatedBy' in legacyItem).toBe(false)

      // Exact lookup also resolves authorship
      const exactRes = await ctx.client.callTool({
        name: 'list_studies',
        arguments: { studyShortCode: 'AUTH1' },
      })
      expect(exactRes.isError).not.toBe(true)
      const exactPayload = parseToolTextJson(exactRes) as {
        studies: Array<Record<string, unknown>>
      }
      expect(exactPayload.studies[0]).toMatchObject({
        created: '2026-02-01 10:00:00',
        lastUpdated: '2026-02-02 12:30:00',
        createdBy: 'Alice Study',
        updatedBy: 'Bob Study (deactivated)',
      })
    })
  })

  describe('list_reference_data', () => {
    it('returns specimen types, units, Tags, storage types, and container types with allowed and default units for a viewer', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
          const dbs = await createTestSpecimenType(db, { name: 'DBS' })
          await createTestSpecimenTypeContainerType(db, {
            specimenTypeId: plasma.id,
            containerType: 'micronix_tube',
          })
          await createTestSpecimenTypeContainerType(db, {
            specimenTypeId: dbs.id,
            containerType: 'paper',
          })

          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
          const spots = await createTestUnit(db, { symbol: 'spots', name: 'Spots', category: 'count' })
          await createTestContainerTypeUnit(db, { containerType: 'micronix_tube', unitId: ul.id })
          await createTestContainerTypeUnit(db, { containerType: 'paper', unitId: spots.id })

          await setContainerDefaults(db, {
            micronix_tube: { totalQuantity: 1000, remainingQuantity: 1000, defaultUnitSymbol: 'µL' },
            cryovial_tube: { totalQuantity: 1000, remainingQuantity: 1000, defaultUnitSymbol: 'µL' },
            paper: { totalQuantity: 4, remainingQuantity: 4, defaultUnitSymbol: 'spots' },
            static_well: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'spots' },
          })

          await createTestTag(db, { name: 'QC' })
          await createTestTag(db, { name: 'Priority' })
          await createTestStorageType(db, { name: '-80C Freezer', description: 'Ultra-low' })
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'list_reference_data')
      expect(def).toBeDefined()
      expect(def?.annotations?.readOnlyHint).toBe(true)

      const res = await ctx.client.callTool({ name: 'list_reference_data', arguments: {} })
      expect(res.isError).not.toBe(true)
      const payload = parseToolTextJson(res) as {
        specimenTypes: Array<{ name: string; allowedContainerTypes: string[] }>
        units: Array<{ symbol: string; name: string; category: string }>
        tags: Array<{ name: string }>
        storageTypes: Array<{ name: string }>
        containerTypes: Array<{
          type: string
          allowedUnits: Array<{ symbol: string }>
          defaultUnit?: string
        }>
      }

      expect(payload.specimenTypes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'Plasma', allowedContainerTypes: ['micronix_tube'] }),
          expect.objectContaining({ name: 'DBS', allowedContainerTypes: ['paper'] }),
        ]),
      )
      expect(payload.units.map((u) => u.symbol)).toEqual(expect.arrayContaining(['µL', 'spots']))
      expect(payload.tags.map((t) => t.name)).toEqual(['Priority', 'QC'])
      expect(payload.storageTypes.map((st) => st.name)).toEqual(['-80C Freezer'])

      const micronix = payload.containerTypes.find((c) => c.type === 'micronix_tube')
      expect(micronix).toMatchObject({
        type: 'micronix_tube',
        allowedUnits: [expect.objectContaining({ symbol: 'µL' })],
        defaultUnit: 'µL',
      })
      const paperType = payload.containerTypes.find((c) => c.type === 'paper')
      expect(paperType).toMatchObject({
        type: 'paper',
        allowedUnits: [expect.objectContaining({ symbol: 'spots' })],
        defaultUnit: 'spots',
      })
    })

    it('caps large Tag lists and fails with closest matches for unknown specimenType or tag filters', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await createTestSpecimenType(db, { name: 'Plasma' })
          await createTestSpecimenType(db, { name: 'Whole Blood' })
          for (let i = 1; i <= 12; i++) {
            await createTestTag(db, { name: `Tag-${String(i).padStart(2, '0')}` })
          }
          await createTestTag(db, { name: 'Priority' })
        },
      })

      const cappedRes = await ctx.client.callTool({
        name: 'list_reference_data',
        arguments: { limit: 5 },
      })
      expect(cappedRes.isError).not.toBe(true)
      const cappedPayload = parseToolTextJson(cappedRes) as {
        tags: Array<{ name: string }>
        counts: { tags: { total: number; returned: number; truncated: boolean } }
      }
      expect(cappedPayload.tags).toHaveLength(5)
      expect(cappedPayload.counts.tags).toEqual({ total: 13, returned: 5, truncated: true })

      const exactFiltered = await ctx.client.callTool({
        name: 'list_reference_data',
        arguments: { specimenType: 'plasma', tag: 'priority' },
      })
      expect(exactFiltered.isError).not.toBe(true)
      const exactPayload = parseToolTextJson(exactFiltered) as {
        specimenTypes: Array<{ name: string }>
        tags: Array<{ name: string }>
      }
      expect(exactPayload.specimenTypes.map((s) => s.name)).toEqual(['Plasma'])
      expect(exactPayload.tags.map((t) => t.name)).toEqual(['Priority'])

      const badSpecType = await ctx.client.callTool({
        name: 'list_reference_data',
        arguments: { specimenType: 'Plasna' },
      })
      expect(badSpecType.isError).toBe(true)
      expect(parseToolTextJson(badSpecType)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'specimen_type',
        input: 'Plasna',
        closestMatches: expect.arrayContaining(['Plasma']),
      })

      const badTag = await ctx.client.callTool({
        name: 'list_reference_data',
        arguments: { tag: 'Priorty' },
      })
      expect(badTag.isError).toBe(true)
      expect(parseToolTextJson(badTag)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'tag',
        input: 'Priorty',
        closestMatches: expect.arrayContaining(['Priority']),
      })
    })
  })

  describe('list_locations', () => {
    it('returns the Location tree with ids, paths, and canContainCollections for a viewer', async () => {
      let freezerId!: number
      let shelfId!: number
      let rackId!: number

      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          const freezerType = await createTestStorageType(db, { name: '-80C Freezer' })
          const freezer = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(freezerType.id),
            canContainCollections: false,
            path: 'Freezer 1',
          })
          freezerId = freezer.id

          const shelf = await createTestLocation(db, {
            name: 'Shelf A',
            parentId: freezer.id,
            canContainCollections: false,
          })
          shelfId = shelf.id

          const rack = await createTestLocation(db, {
            name: 'Rack 1',
            parentId: shelf.id,
            canContainCollections: true,
          })
          rackId = rack.id
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'list_locations')
      expect(def).toBeDefined()
      expect(def?.annotations?.readOnlyHint).toBe(true)

      const res = await ctx.client.callTool({ name: 'list_locations', arguments: {} })
      expect(res.isError).not.toBe(true)
      const payload = parseToolTextJson(res) as {
        locations: Array<{
          id: number
          name: string
          path: string
          canContainCollections: boolean
          storageType?: string
          children: Array<{
            id: number
            path: string
            canContainCollections: boolean
            children: Array<{ id: number; path: string; canContainCollections: boolean }>
          }>
        }>
        total: number
        returned: number
        truncated: boolean
      }

      expect(payload.total).toBe(3)
      expect(payload.returned).toBe(3)
      expect(payload.truncated).toBe(false)
      expect(payload.locations).toHaveLength(1)
      expect(payload.locations[0]).toMatchObject({
        id: freezerId,
        name: 'Freezer 1',
        path: 'Freezer 1',
        canContainCollections: false,
        storageType: '-80C Freezer',
      })
      expect(payload.locations[0].children[0]).toMatchObject({
        id: shelfId,
        path: 'Freezer 1 → Shelf A',
        canContainCollections: false,
      })
      expect(payload.locations[0].children[0].children[0]).toMatchObject({
        id: rackId,
        path: 'Freezer 1 → Shelf A → Rack 1',
        canContainCollections: true,
      })
    })

    it('supports locationPath subtree, canContainCollectionsOnly, limit capping, and unknown path suggestions', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const f1 = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: false,
          })
          const f2 = await createTestLocation(db, {
            name: 'Freezer 2',
            storageTypeId: String(st.id),
            canContainCollections: false,
          })
          await createTestLocation(db, {
            name: 'Shelf A',
            parentId: f1.id,
            canContainCollections: true,
          })
          await createTestLocation(db, {
            name: 'Shelf B',
            parentId: f1.id,
            canContainCollections: true,
          })
          await createTestLocation(db, {
            name: 'Shelf A',
            parentId: f2.id,
            canContainCollections: true,
          })
        },
      })

      // Subtree by ASCII arrow path
      const subtreeRes = await ctx.client.callTool({
        name: 'list_locations',
        arguments: { locationPath: 'Freezer 1' },
      })
      expect(subtreeRes.isError).not.toBe(true)
      const subtree = parseToolTextJson(subtreeRes) as {
        locations: Array<{ path: string; children: Array<{ path: string }> }>
        total: number
      }
      expect(subtree.total).toBe(3)
      expect(subtree.locations[0].path).toBe('Freezer 1')
      expect(subtree.locations[0].children.map((c) => c.path)).toEqual([
        'Freezer 1 → Shelf A',
        'Freezer 1 → Shelf B',
      ])

      // canContainCollectionsOnly
      const holdersRes = await ctx.client.callTool({
        name: 'list_locations',
        arguments: { canContainCollectionsOnly: true },
      })
      expect(holdersRes.isError).not.toBe(true)
      const holders = parseToolTextJson(holdersRes) as {
        locations: Array<{ path: string; canContainCollections: boolean }>
        total: number
      }
      expect(holders.total).toBe(3)
      expect(holders.locations.every((l) => l.canContainCollections)).toBe(true)

      // Breadth-first cap keeps top-level freezers visible
      const cappedRes = await ctx.client.callTool({
        name: 'list_locations',
        arguments: { limit: 2 },
      })
      expect(cappedRes.isError).not.toBe(true)
      const capped = parseToolTextJson(cappedRes) as {
        locations: Array<{ path: string; hasMoreChildren?: boolean }>
        total: number
        returned: number
        truncated: boolean
      }
      expect(capped.total).toBe(5)
      expect(capped.returned).toBe(2)
      expect(capped.truncated).toBe(true)
      expect(capped.locations.map((l) => l.path)).toEqual(['Freezer 1', 'Freezer 2'])
      expect(capped.locations[0].hasMoreChildren).toBe(true)

      // Unknown path returns closest canonical matches
      const unknownRes = await ctx.client.callTool({
        name: 'list_locations',
        arguments: { locationPath: 'Freezer 1 -> Shelf Z' },
      })
      expect(unknownRes.isError).toBe(true)
      expect(parseToolTextJson(unknownRes)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'location',
        input: 'Freezer 1 -> Shelf Z',
        closestMatches: expect.arrayContaining(['Freezer 1 → Shelf A', 'Freezer 1 → Shelf B']),
      })
    })
  })

  describe('find_collections', () => {
    it('finds Collections by name or barcode and returns type, Location path, and Container count for a viewer', async () => {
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
          const shelf = await createTestLocation(db, {
            name: 'Shelf A',
            parentId: freezer.id,
            canContainCollections: true,
          })
          const bench = await createTestLocation(db, {
            name: 'Bench 1',
            storageTypeId: String(rtType.id),
            canContainCollections: true,
          })

          const study = await createTestStudy(db, { shortCode: 'MAL01', title: 'Malaria' })
          const subject = await createTestStudySubject(db, { studyId: study.id, name: 'SUBJ-001' })
          const specType = await createTestSpecimenType(db, { name: 'DBS' })
          const specimen = await createTestSpecimen(db, specType.id, {
            studySubjectId: subject.id,
            collectionDate: '2026-05-01',
          })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
          const spots = await createTestUnit(db, { symbol: 'spots', name: 'Spots', category: 'count' })

          // Micronix plate with 2 tubes and a numeric barcode
          const plate = await createTestMicronixPlate(db, {
            name: 'P0123',
            barcode: '99001234',
            locationId: shelf.id,
          })
          const c1 = await createTestStorageContainer(db, { specimenId: specimen.id, unitId: ul.id })
          const c2 = await createTestStorageContainer(db, { specimenId: specimen.id, unitId: ul.id })
          await createTestMicronixTube(db, { containerId: c1.id, collectionId: plate.id, barcode: 'TUBE-1', position: 'A01' })
          await createTestMicronixTube(db, { containerId: c2.id, collectionId: plate.id, barcode: 'TUBE-2', position: 'A02' })

          // Cryovial box (empty)
          await createTestCryovialBox(db, {
            name: 'CRYO-BOX-1',
            barcode: 'CB-777',
            locationId: shelf.id,
          })

          // DBS Box with 1 sheet holding 3 papers (Container count = 3, sheetCount = 1)
          const dbsBox = await createTestBox(db, { name: 'DBS-BOX-1', locationId: bench.id })
          const dbsSheet = await createTestSheet(db, { name: 'Sheet-Alpha', boxId: dbsBox.id })
          for (let i = 1; i <= 3; i++) {
            const pc = await createTestStorageContainer(db, { specimenId: specimen.id, unitId: spots.id })
            await createTestPaper(db, { containerId: pc.id, sheetId: dbsSheet.id, sublabel: `S${i}` })
          }

          // Empty bag
          await createTestBag(db, { name: 'DBS-BAG-1', locationId: bench.id })
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'find_collections')
      expect(def).toBeDefined()
      expect(def?.annotations?.readOnlyHint).toBe(true)

      // Lookup by barcode (numeric)
      const byBarcode = await ctx.client.callTool({
        name: 'find_collections',
        arguments: { query: '99001234' },
      })
      expect(byBarcode.isError).not.toBe(true)
      const byBarcodePayload = parseToolTextJson(byBarcode) as {
        collections: Array<{
          type: string
          name: string
          barcode?: string
          locationPath?: string
          containerCount: number
          capacity?: number
        }>
      }
      expect(byBarcodePayload.collections).toEqual([
        expect.objectContaining({
          type: 'micronix_plate',
          name: 'P0123',
          barcode: '99001234',
          locationPath: 'Freezer 1 → Shelf A',
          containerCount: 2,
          capacity: 96,
        }),
      ])

      // Lookup paper box by name -> Container count is 3 papers, sheetCount is 1
      const byBoxName = await ctx.client.callTool({
        name: 'find_collections',
        arguments: { query: 'DBS-BOX-1' },
      })
      expect(byBoxName.isError).not.toBe(true)
      const byBoxPayload = parseToolTextJson(byBoxName) as {
        collections: Array<{
          type: string
          name: string
          locationPath?: string
          containerCount: number
          sheetCount?: number
        }>
      }
      expect(byBoxPayload.collections).toEqual([
        expect.objectContaining({
          type: 'box',
          name: 'DBS-BOX-1',
          locationPath: 'Bench 1',
          containerCount: 3,
          sheetCount: 1,
        }),
      ])

      // Lookup sheet by name
      const bySheet = await ctx.client.callTool({
        name: 'find_collections',
        arguments: { query: 'Sheet-Alpha' },
      })
      expect(bySheet.isError).not.toBe(true)
      const bySheetPayload = parseToolTextJson(bySheet) as {
        collections: Array<{
          type: string
          name: string
          locationPath?: string
          containerCount: number
          parentCollection?: { type: string; name: string }
        }>
      }
      expect(bySheetPayload.collections).toEqual([
        expect.objectContaining({
          type: 'sheet',
          name: 'Sheet-Alpha',
          locationPath: 'Bench 1',
          containerCount: 3,
          parentCollection: expect.objectContaining({ type: 'box', name: 'DBS-BOX-1' }),
        }),
      ])

      // Filter by parent Location path includes descendants
      const inFreezer = await ctx.client.callTool({
        name: 'find_collections',
        arguments: { locationPath: 'Freezer 1' },
      })
      expect(inFreezer.isError).not.toBe(true)
      const inFreezerPayload = parseToolTextJson(inFreezer) as {
        collections: Array<{ name: string }>
        pagination: { total: number }
      }
      expect(inFreezerPayload.collections.map((c) => c.name).sort()).toEqual(['CRYO-BOX-1', 'P0123'])
      expect(inFreezerPayload.pagination.total).toBe(2)

      // Type filter + paging across all Collections
      const bagsOnly = await ctx.client.callTool({
        name: 'find_collections',
        arguments: { type: 'bag' },
      })
      expect(bagsOnly.isError).not.toBe(true)
      const bagsPayload = parseToolTextJson(bagsOnly) as {
        collections: Array<{ type: string; name: string; containerCount: number; sheetCount?: number }>
      }
      expect(bagsPayload.collections).toEqual([
        expect.objectContaining({
          type: 'bag',
          name: 'DBS-BAG-1',
          containerCount: 0,
          sheetCount: 0,
        }),
      ])

      const paged = await ctx.client.callTool({
        name: 'find_collections',
        arguments: { page: 1, limit: 2 },
      })
      expect(paged.isError).not.toBe(true)
      const pagedPayload = parseToolTextJson(paged) as {
        collections: unknown[]
        pagination: { page: number; limit: number; total: number; totalPages: number; hasMore: boolean }
      }
      expect(pagedPayload.collections).toHaveLength(2)
      expect(pagedPayload.pagination).toEqual({
        page: 1,
        limit: 2,
        total: 5,
        totalPages: 3,
        hasMore: true,
      })

      // Unknown locationPath fails with closest matches
      const badLoc = await ctx.client.callTool({
        name: 'find_collections',
        arguments: { locationPath: 'Freezer 1 -> Shelf Z' },
      })
      expect(badLoc.isError).toBe(true)
      expect(parseToolTextJson(badLoc)).toMatchObject({
        error: 'UNKNOWN_NAME',
        entity: 'location',
        input: 'Freezer 1 -> Shelf Z',
        closestMatches: expect.arrayContaining(['Freezer 1 → Shelf A']),
      })
    })

    it('returns creator/updater names and dates across collection types and omits unset creators (#164)', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const alice = await createTestUser(db, {
            email: 'alice-col@lab.org',
            name: 'Alice Col',
            password: 'password123',
            role: 'member',
          })
          const retired = await createTestUser(db, {
            email: 'retired-col@lab.org',
            name: 'Retired Col',
            password: 'password123',
            role: 'member',
          })
          await db
            .update(users)
            .set({ deletedAt: '2026-01-15 00:00:00' })
            .where(eq(users.id, retired.id))

          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const loc = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: true,
          })

          const plate = await createTestMicronixPlate(db, { name: 'AUTH-PLATE', locationId: loc.id })
          await db
            .update(micronixPlate)
            .set({
              created: '2026-03-01 09:00:00',
              lastUpdated: '2026-03-02 10:00:00',
              createdBy: alice.id,
              updatedBy: retired.id,
            })
            .where(eq(micronixPlate.id, plate.id))

          const cryo = await createTestCryovialBox(db, { name: 'LEG-CRYO', locationId: loc.id })
          await db
            .update(cryovialBox)
            .set({
              created: '2025-05-01 08:00:00',
              lastUpdated: '2025-05-01 08:00:00',
              createdBy: null,
              updatedBy: null,
            })
            .where(eq(cryovialBox.id, cryo.id))

          const pBox = await createTestBox(db, { name: 'AUTH-BOX', locationId: loc.id })
          await db
            .update(box)
            .set({ createdBy: alice.id, updatedBy: alice.id })
            .where(eq(box.id, pBox.id))

          const pBag = await createTestBag(db, { name: 'AUTH-BAG', locationId: loc.id })
          await db
            .update(bag)
            .set({ createdBy: retired.id, updatedBy: null })
            .where(eq(bag.id, pBag.id))

          const pSheet = await createTestSheet(db, { name: 'AUTH-SHEET', boxId: pBox.id })
          await db
            .update(sheet)
            .set({ createdBy: alice.id, updatedBy: retired.id })
            .where(eq(sheet.id, pSheet.id))
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'find_collections')
      expect(def?.description).toContain('not recorded')

      const res = await ctx.client.callTool({ name: 'find_collections', arguments: {} })
      expect(res.isError).not.toBe(true)
      const payload = parseToolTextJson(res) as {
        collections: Array<Record<string, unknown>>
      }

      const plateEntry = payload.collections.find((c) => c.name === 'AUTH-PLATE')
      expect(plateEntry).toMatchObject({
        created: '2026-03-01 09:00:00',
        lastUpdated: '2026-03-02 10:00:00',
        createdBy: 'Alice Col',
        updatedBy: 'Retired Col (deactivated)',
      })

      const cryoEntry = payload.collections.find((c) => c.name === 'LEG-CRYO')
      expect(cryoEntry).toMatchObject({
        created: '2025-05-01 08:00:00',
        lastUpdated: '2025-05-01 08:00:00',
      })
      expect(cryoEntry && 'createdBy' in cryoEntry).toBe(false)
      expect(cryoEntry && 'updatedBy' in cryoEntry).toBe(false)

      const boxEntry = payload.collections.find((c) => c.name === 'AUTH-BOX')
      expect(boxEntry).toMatchObject({ createdBy: 'Alice Col', updatedBy: 'Alice Col' })

      const bagEntry = payload.collections.find((c) => c.name === 'AUTH-BAG')
      expect(bagEntry).toMatchObject({ createdBy: 'Retired Col (deactivated)' })
      expect(bagEntry && 'updatedBy' in bagEntry).toBe(false)

      const sheetEntry = payload.collections.find((c) => c.name === 'AUTH-SHEET')
      expect(sheetEntry).toMatchObject({
        createdBy: 'Alice Col',
        updatedBy: 'Retired Col (deactivated)',
      })
    })
  })

  describe('search', () => {
    it('runs unified search across Studies, Subjects, Containers, and Collections, caps results, and works for a viewer', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          const st = await createTestStorageType(db, { name: '-80C Freezer' })
          const loc = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: true,
          })
          const study = await createTestStudy(db, {
            shortCode: 'ZETA1',
            title: 'Zeta Trial',
          })
          const subject = await createTestStudySubject(db, {
            studyId: study.id,
            name: 'ZETA-SUBJ-01',
          })
          const specType = await createTestSpecimenType(db, { name: 'Plasma' })
          const specimen = await createTestSpecimen(db, specType.id, {
            studySubjectId: subject.id,
          })
          const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
          const plate = await createTestMicronixPlate(db, {
            name: 'ZETA-PLATE-01',
            barcode: 'ZETA-PBC',
            locationId: loc.id,
          })
          const container = await createTestStorageContainer(db, {
            specimenId: specimen.id,
            unitId: ul.id,
          })
          await createTestMicronixTube(db, {
            containerId: container.id,
            collectionId: plate.id,
            barcode: 'ZETA-TUBE-01',
            position: 'A01',
          })
        },
      })

      const tools = await ctx.client.listTools()
      const def = tools.tools.find((t) => t.name === 'search')
      expect(def).toBeDefined()
      expect(def?.annotations?.readOnlyHint).toBe(true)

      // Unified search with default type ('all') returns all matching entity kinds
      const allRes = await ctx.client.callTool({
        name: 'search',
        arguments: { query: 'ZETA' },
      })
      expect(allRes.isError).not.toBe(true)
      const allPayload = parseToolTextJson(allRes) as {
        query: string
        type: string
        results: Array<{ type: string; title: string }>
        count: number
        total: number
        truncated: boolean
      }
      expect(allPayload.query).toBe('ZETA')
      expect(allPayload.type).toBe('all')
      expect(allPayload.truncated).toBe(false)
      expect(allPayload.results.map((r) => r.type)).toEqual(
        expect.arrayContaining(['study', 'subject', 'container', 'micronix_plate']),
      )

      // Type filter narrows search
      const subjectOnly = await ctx.client.callTool({
        name: 'search',
        arguments: { query: 'ZETA', type: 'subject' },
      })
      expect(subjectOnly.isError).not.toBe(true)
      const subjectPayload = parseToolTextJson(subjectOnly) as {
        results: Array<{ type: string; title: string }>
      }
      expect(subjectPayload.results).toHaveLength(1)
      expect(subjectPayload.results[0]).toMatchObject({ type: 'subject', title: 'ZETA-SUBJ-01' })

      // Cap via limit reports total and truncated
      const cappedRes = await ctx.client.callTool({
        name: 'search',
        arguments: { query: 'ZETA', limit: 2 },
      })
      expect(cappedRes.isError).not.toBe(true)
      const cappedPayload = parseToolTextJson(cappedRes) as {
        results: unknown[]
        count: number
        total: number
        truncated: boolean
      }
      expect(cappedPayload.results).toHaveLength(2)
      expect(cappedPayload.count).toBe(2)
      expect(cappedPayload.total).toBeGreaterThanOrEqual(4)
      expect(cappedPayload.truncated).toBe(true)
    })

    it('narrows MCP search to only the requested Collection subtype (micronix_plate, cryovial_box, box, bag) (A6)', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const st = await createTestStorageType(db, { name: 'Freezer' })
          const loc = await createTestLocation(db, {
            name: 'Freezer 1',
            storageTypeId: String(st.id),
            canContainCollections: true,
          })
          await createTestMicronixPlate(db, { name: 'SUBTYPE-PLATE', locationId: loc.id })
          await createTestCryovialBox(db, { name: 'SUBTYPE-CRYO', locationId: loc.id })
          await createTestBox(db, { name: 'SUBTYPE-BOX', locationId: loc.id })
          await createTestBag(db, { name: 'SUBTYPE-BAG', locationId: loc.id })
        },
      })

      for (const [subtype, expectedName] of [
        ['micronix_plate', 'SUBTYPE-PLATE'],
        ['cryovial_box', 'SUBTYPE-CRYO'],
        ['box', 'SUBTYPE-BOX'],
        ['bag', 'SUBTYPE-BAG'],
      ] as const) {
        const res = await ctx.client.callTool({
          name: 'search',
          arguments: { query: 'SUBTYPE', type: subtype },
        })
        expect(res.isError).not.toBe(true)
        const payload = parseToolTextJson(res) as {
          type: string
          results: Array<{ type: string; title: string }>
          count: number
          total: number
          truncated: boolean
        }
        expect(payload.type).toBe(subtype)
        expect(payload.total).toBe(1)
        expect(payload.count).toBe(1)
        expect(payload.truncated).toBe(false)
        expect(payload.results).toHaveLength(1)
        expect(payload.results[0]).toMatchObject({ type: subtype, title: expectedName })
      }

      // Generic 'collection' still returns all 4 collection types
      const allCollectionsRes = await ctx.client.callTool({
        name: 'search',
        arguments: { query: 'SUBTYPE', type: 'collection' },
      })
      expect(allCollectionsRes.isError).not.toBe(true)
      const allCollections = parseToolTextJson(allCollectionsRes) as {
        total: number
        results: Array<{ type: string }>
      }
      expect(allCollections.total).toBe(4)
    })
  })

  describe('server instructions', () => {
    it('delivers server instructions naming SampleDB glossary terms under 4,096 characters', async () => {
      expect(MCP_SERVER_INSTRUCTIONS.length).toBeGreaterThan(0)
      expect(MCP_SERVER_INSTRUCTIONS.length).toBeLessThan(4096)

      for (const term of [
        'Study',
        'Subject',
        'Specimen',
        'Container',
        'Collection',
        'Location',
        'Sheet',
        'Tag',
        'Aliquot',
        'Derivation',
        'Reference data',
        'Grid position',
        'Record authorship',
        'not recorded',
      ]) {
        expect(MCP_SERVER_INSTRUCTIONS).toContain(term)
      }

      ctx = await setupMcpTest()
      expect(ctx.client.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS)
    })
  })
})
