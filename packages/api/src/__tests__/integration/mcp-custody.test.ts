import { describe, it, expect, afterEach } from 'vitest'
import { parseCsv } from '@sampledb/contract'
import { MCP_SERVER_INSTRUCTIONS } from '../../lib/mcp/instructions'
import {
  createTestArchivedContainer,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestStudy,
  createTestStudySubject,
  createTestUnit,
} from '../helpers/factories'
import { createTestUser } from '../helpers/auth-helpers'
import { setupMcpTest, type McpTestContext } from '../helpers/mcp-test-client'

const TEST_ORIGIN = 'https://sampledb.lab.org'

function parseToolJson(result: { content: unknown }): Record<string, unknown> {
  const blocks = result.content as Array<{ type: string; text?: string }>
  const textBlock = blocks.find((b) => b.type === 'text')
  expect(textBlock?.text).toBeDefined()
  return JSON.parse(textBlock!.text!) as Record<string, unknown>
}

function errorText(result: { content: unknown }): string {
  const blocks = result.content as Array<{ type: string; text?: string }>
  return blocks.map((b) => b.text ?? '').join('\n')
}

/**
 * One Study with one Subject whose Specimen has two on-site micronix tubes (ON-1, ON-2) and one
 * Archived micronix tube (GONE-1) last stored in plate P1 at C03.
 */
async function seedCustodyFixtures(db: McpTestContext['db']) {
  const st = await createTestStorageType(db, { name: '-80C Freezer' })
  const loc = await createTestLocation(db, {
    name: 'Freezer 1',
    storageTypeId: String(st.id),
    canContainCollections: true,
  })
  const plate = await createTestMicronixPlate(db, { name: 'P1', locationId: loc.id })
  const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
  const ul = await createTestUnit(db, { symbol: 'µL', name: 'Microliters', category: 'volume' })
  const study = await createTestStudy(db, { shortCode: 'CUST01', title: 'Custody Study' })
  const subject = await createTestStudySubject(db, { studyId: study.id, name: 'S01' })
  const specimen = await createTestSpecimen(db, plasma.id, { studySubjectId: subject.id })

  const on1 = await createTestStorageContainer(db, { specimenId: specimen.id, unitId: ul.id })
  await createTestMicronixTube(db, { containerId: on1.id, collectionId: plate.id, barcode: 'ON-1', position: 'A01' })
  const on2 = await createTestStorageContainer(db, { specimenId: specimen.id, unitId: ul.id })
  await createTestMicronixTube(db, { containerId: on2.id, collectionId: plate.id, barcode: 'ON-2', position: 'A02' })

  const archiver = await createTestUser(db, { email: 'archiver@lab.org', name: 'Ada Archiver' })
  const archived = await createTestArchivedContainer(db, {
    containerType: 'micronix_tube',
    barcode: 'GONE-1',
    specimenId: specimen.id,
    unitId: ul.id,
    archivedAt: '2026-11-01 10:00:00',
    archivedBy: archiver.id,
    archiveReason: 'consumed',
    lastPlacement: {
      collectionType: 'micronix_plate',
      collectionId: plate.id,
      collectionName: 'P1',
      position: 'C03',
      locationPath: 'Freezer 1',
    },
  })

  return { plate, on1, on2, archived, specimen, ul, st }
}

/** Custody fixtures plus one off-site micronix tube (AWAY-1) on plate P-AWAY under External Location Shipped → Collaborator X. */
async function seedOffSiteFixtures(db: McpTestContext['db']) {
  const base = await seedCustodyFixtures(db)
  const shipped = await createTestLocation(db, { name: 'Shipped', storageTypeId: String(base.st.id), isExternal: true })
  const collaborator = await createTestLocation(db, {
    name: 'Collaborator X',
    parentId: shipped.id,
    canContainCollections: true,
  })
  const awayPlate = await createTestMicronixPlate(db, { name: 'P-AWAY', locationId: collaborator.id })
  const away = await createTestStorageContainer(db, { specimenId: base.specimen.id, unitId: base.ul.id })
  await createTestMicronixTube(db, { containerId: away.id, collectionId: awayPlate.id, barcode: 'AWAY-1', position: 'A01' })
  return { ...base, away }
}

describe('MCP Container custody (ADR 0015)', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  describe('count_containers custody filter', () => {
    it('counts on-site Containers only by default for a Study selection and reports the custody applied', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          await seedCustodyFixtures(db)
        },
      })

      const res = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'study', studyShortCode: 'CUST01' } },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res)
      expect(payload.count).toBe(2)
      expect(payload.summary).toMatchObject({ totalContainers: 2, custody: ['on_site'] })
      expect(res.structuredContent).toEqual(payload)
    })

    it('selects Archived containers only, or both, when filters.custody names them', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await seedCustodyFixtures(db)
        },
      })

      const archivedOnly = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'CUST01', filters: { custody: ['archived'] } },
        },
      })
      expect(archivedOnly.isError).not.toBe(true)
      expect(parseToolJson(archivedOnly)).toMatchObject({
        count: 1,
        summary: { totalContainers: 1, custody: ['archived'] },
      })

      const both = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'CUST01',
            filters: { custody: ['on_site', 'archived'] },
          },
        },
      })
      expect(both.isError).not.toBe(true)
      expect(parseToolJson(both)).toMatchObject({
        count: 3,
        summary: { totalContainers: 3, custody: ['on_site', 'archived'] },
      })
    })

    it('applies the same custody default and filter to a Subject list selection', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await seedCustodyFixtures(db)
        },
      })

      const byDefault = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: { kind: 'subjects', studyShortCode: 'CUST01', subjects: [{ subjectName: 'S01' }] },
        },
      })
      expect(byDefault.isError).not.toBe(true)
      expect(parseToolJson(byDefault)).toMatchObject({
        count: 2,
        summary: { totalContainers: 2, custody: ['on_site'] },
      })

      const archivedOnly = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            studyShortCode: 'CUST01',
            subjects: [{ subjectName: 'S01' }],
            filters: { custody: ['archived'] },
          },
        },
      })
      expect(archivedOnly.isError).not.toBe(true)
      const payload = parseToolJson(archivedOnly)
      expect(payload).toMatchObject({ count: 1, summary: { custody: ['archived'] } })
      expect((payload.summary as { studies: unknown[] }).studies).toEqual([
        expect.objectContaining({
          studyShortCode: 'CUST01',
          containers: 1,
          subjectsWithResults: [{ name: 'S01', count: 1 }],
        }),
      ])
    })

    it('counts Archived containers in a barcode list whatever their custody and reports archivedCount', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await seedCustodyFixtures(db)
        },
      })

      const res = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', barcodes: ['ON-1', 'GONE-1', 'NOPE'] } },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res)
      expect(payload).toEqual({
        count: 2,
        summary: {
          totalContainers: 2,
          archivedCount: 1,
          barcodesFound: expect.arrayContaining(['ON-1', 'GONE-1']),
          barcodesFoundCount: 2,
          barcodesFoundTruncated: false,
          barcodesNotFound: ['NOPE'],
          barcodesNotFoundCount: 1,
          barcodesNotFoundTruncated: false,
        },
      })
      expect(res.structuredContent).toEqual(payload)
    })

    it('refuses a custody filter on a barcode list, an empty custody list, and unknown custody statuses', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await seedCustodyFixtures(db)
        },
      })

      const refused = async (selection: Record<string, unknown>): Promise<boolean> => {
        try {
          const res = await ctx!.client.callTool({ name: 'count_containers', arguments: { selection } })
          return res.isError === true
        } catch {
          return true
        }
      }

      expect(
        await refused({ kind: 'micronix_barcodes', barcodes: ['ON-1'], filters: { custody: ['on_site'] } }),
      ).toBe(true)
      expect(await refused({ kind: 'study', studyShortCode: 'CUST01', filters: { custody: [] } })).toBe(true)
      expect(await refused({ kind: 'study', studyShortCode: 'CUST01', filters: { custody: ['in_freezer'] } })).toBe(
        true,
      )
      // Off-site custody is accepted now that External Locations feed Container selection (#201).
      expect(await refused({ kind: 'study', studyShortCode: 'CUST01', filters: { custody: ['off_site'] } })).toBe(
        false,
      )
    })

    it('advertises the custody filter values in the selection input schema of all three Container tools', async () => {
      ctx = await setupMcpTest()
      const { tools } = await ctx.client.listTools()

      for (const name of ['count_containers', 'preview_containers', 'export_containers']) {
        const tool = tools.find((t) => t.name === name)
        expect(tool).toBeDefined()
        const serialized = JSON.stringify(tool!.inputSchema)
        expect(serialized).toContain('"custody"')
        expect(serialized).toContain('"on_site"')
        expect(serialized).toContain('"off_site"')
        expect(serialized).toContain('"archived"')
        expect(tool!.description).toMatch(/Archived/)
      }
    })
  })

  describe('off_site custody filter', () => {
    it('count_containers excludes off-site Containers by default and counts them when filters.custody names off_site', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await seedOffSiteFixtures(db)
        },
      })

      const count = async (filters?: Record<string, unknown>) => {
        const res = await ctx!.client.callTool({
          name: 'count_containers',
          arguments: { selection: { kind: 'study', studyShortCode: 'CUST01', ...(filters ? { filters } : {}) } },
        })
        expect(res.isError).not.toBe(true)
        return parseToolJson(res)
      }

      expect(await count()).toMatchObject({ count: 2, summary: { custody: ['on_site'] } })
      expect(await count({ custody: ['off_site'] })).toMatchObject({ count: 1, summary: { custody: ['off_site'] } })
      expect(await count({ custody: ['on_site', 'off_site'] })).toMatchObject({
        count: 3,
        summary: { custody: ['on_site', 'off_site'] },
      })
      expect(await count({ custody: ['on_site', 'off_site', 'archived'] })).toMatchObject({ count: 4 })
    })

    it('preview_containers isolates off-site Containers and reports custody_status Off-site', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await seedOffSiteFixtures(db)
        },
      })

      const res = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'CUST01', filters: { custody: ['off_site'] } },
          columns: ['barcode', 'status', 'custody_status', 'collection_name'],
        },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res) as { count: number; rows: Array<Record<string, unknown>>; summary: Record<string, unknown> }
      expect(payload.count).toBe(1)
      expect(payload.summary.custody).toEqual(['off_site'])
      expect(payload.rows).toEqual([
        expect.objectContaining({ barcode: 'AWAY-1', status: 'In Use', custody_status: 'Off-site', collection_name: 'P-AWAY' }),
      ])
    })

    it('export_containers includes off-site Containers only when filters.custody names off_site, and from a barcode list always', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedOffSiteFixtures(db)
        },
      })

      const exportBarcodes = async (selection: Record<string, unknown>) => {
        const res = await ctx!.client.callTool({
          name: 'export_containers',
          arguments: { selection, format: 'json', columns: ['barcode', 'custody_status'] },
        })
        expect(res.isError).not.toBe(true)
        return parseToolJson(res) as { rowCount: number; preview: Array<Record<string, unknown>>; summary: Record<string, unknown> }
      }

      const byDefault = await exportBarcodes({ kind: 'study', studyShortCode: 'CUST01' })
      expect(byDefault.rowCount).toBe(2)
      expect(byDefault.preview.map((r) => r.barcode).sort()).toEqual(['ON-1', 'ON-2'])

      const withOffSite = await exportBarcodes({
        kind: 'study',
        studyShortCode: 'CUST01',
        filters: { custody: ['on_site', 'off_site'] },
      })
      expect(withOffSite.rowCount).toBe(3)
      expect(withOffSite.summary).toMatchObject({ custody: ['on_site', 'off_site'] })
      expect(withOffSite.preview).toEqual(expect.arrayContaining([{ barcode: 'AWAY-1', custody_status: 'Off-site' }]))

      const byBarcode = await exportBarcodes({ kind: 'micronix_barcodes', barcodes: ['AWAY-1'] })
      expect(byBarcode.rowCount).toBe(1)
      expect(byBarcode.preview).toEqual([{ barcode: 'AWAY-1', custody_status: 'Off-site' }])
    })
  })

  describe('preview_containers custody filter', () => {
    it('previews Archived containers with Archived status and archive columns when custody includes archived', async () => {
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          await seedCustodyFixtures(db)
        },
      })

      const columns = [
        'barcode',
        'status',
        'custody_status',
        'archived_at',
        'archive_reason',
        'archived_by',
        'last_collection_name',
        'last_position',
      ]

      const res = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'CUST01', filters: { custody: ['archived'] } },
          columns,
        },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res) as {
        count: number
        rows: Array<Record<string, unknown>>
        summary: Record<string, unknown>
      }
      expect(payload.count).toBe(1)
      expect(payload.summary.custody).toEqual(['archived'])
      expect(payload.rows).toEqual([
        expect.objectContaining({
          barcode: 'GONE-1',
          status: 'Archived',
          custody_status: 'Archived',
          archive_reason: 'consumed',
          archived_by: 'Ada Archiver',
          last_collection_name: 'P1',
          last_position: 'C03',
        }),
      ])

      const byDefault = await ctx.client.callTool({
        name: 'preview_containers',
        arguments: { selection: { kind: 'study', studyShortCode: 'CUST01' }, columns: ['barcode', 'status'] },
      })
      expect(byDefault.isError).not.toBe(true)
      const defaultPayload = parseToolJson(byDefault) as { rows: Array<Record<string, unknown>> }
      expect(defaultPayload.rows.map((r) => r.barcode).sort()).toEqual(['ON-1', 'ON-2'])
      expect(defaultPayload.rows.every((r) => r.status !== 'Archived')).toBe(true)
    })
  })

  describe('export_containers custody filter', () => {
    it('exports on-site and Archived containers when custody names both, and on-site only by default', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedCustodyFixtures(db)
        },
      })

      const both = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'CUST01',
            filters: { custody: ['on_site', 'archived'] },
          },
          format: 'csv',
          columns: ['barcode', 'status'],
        },
      })
      expect(both.isError).not.toBe(true)
      const bothPayload = parseToolJson(both)
      expect(bothPayload.rowCount).toBe(3)
      expect(bothPayload.summary).toMatchObject({ custody: ['on_site', 'archived'] })

      const download = await ctx.app.request(new URL(String(bothPayload.downloadUrl)).pathname)
      expect(download.status).toBe(200)
      const rows = parseCsv(Buffer.from(await download.arrayBuffer()).toString('utf8'))
      expect(rows[0]).toEqual(['barcode', 'status'])
      expect(rows.slice(1).find((r) => r[0] === 'GONE-1')).toEqual(['GONE-1', 'Archived'])

      const byDefault = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: { kind: 'study', studyShortCode: 'CUST01' },
          format: 'json',
          columns: ['barcode'],
        },
      })
      expect(byDefault.isError).not.toBe(true)
      const defaultPayload = parseToolJson(byDefault)
      expect(defaultPayload.rowCount).toBe(2)
      expect(defaultPayload.summary).toMatchObject({ custody: ['on_site'] })
    })

    it('exports Archived containers from a barcode list and reports archivedCount', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedCustodyFixtures(db)
        },
      })

      const res = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: { kind: 'micronix_barcodes', barcodes: ['GONE-1'] },
          format: 'json',
          columns: ['barcode', 'status'],
        },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res)
      expect(payload.rowCount).toBe(1)
      expect(payload.summary).toMatchObject({ totalContainers: 1, archivedCount: 1 })
      expect(payload.preview).toEqual([{ barcode: 'GONE-1', status: 'Archived' }])
    })
  })

  describe('search', () => {
    it('marks Archived containers with archive metadata and leaves on-site Containers unmarked', async () => {
      let archivedId = 0
      let onSiteId = 0
      let plateId = 0
      ctx = await setupMcpTest({
        user: { email: 'viewer@lab.org', name: 'Viewer', role: 'viewer' },
        seed: async ({ db }) => {
          const seeded = await seedCustodyFixtures(db)
          archivedId = seeded.archived.id
          onSiteId = seeded.on1.id
          plateId = seeded.plate.id
        },
      })

      const archivedRes = await ctx.client.callTool({
        name: 'search',
        arguments: { query: 'GONE-1', type: 'container' },
      })
      expect(archivedRes.isError).not.toBe(true)
      const archivedPayload = parseToolJson(archivedRes) as { results: Array<Record<string, unknown>> }
      expect(archivedPayload.results).toEqual([
        expect.objectContaining({
          type: 'container',
          id: archivedId,
          title: 'Micronix Tube: GONE-1',
          archived: true,
          archivedAt: '2026-11-01 10:00:00',
          archiveReason: 'consumed',
          lastPlacement: {
            collectionType: 'micronix_plate',
            collectionId: plateId,
            collectionName: 'P1',
            position: 'C03',
            locationPath: 'Freezer 1',
          },
        }),
      ])
      expect(archivedPayload.results[0]).not.toHaveProperty('locationPath')
      expect(archivedRes.structuredContent).toEqual(archivedPayload)

      const onSiteRes = await ctx.client.callTool({
        name: 'search',
        arguments: { query: 'ON-1', type: 'container' },
      })
      expect(onSiteRes.isError).not.toBe(true)
      const onSitePayload = parseToolJson(onSiteRes) as { results: Array<Record<string, unknown>> }
      expect(onSitePayload.results).toHaveLength(1)
      expect(onSitePayload.results[0]).toMatchObject({ type: 'container', id: onSiteId })
      expect(onSitePayload.results[0]).not.toHaveProperty('archived')
      expect(onSitePayload.results[0]).not.toHaveProperty('archivedAt')
      expect(onSitePayload.results[0]).not.toHaveProperty('lastPlacement')
    })

    it('marks an Archived container found by numeric id and omits archive fields it has no value for', async () => {
      let archivedId = 0
      ctx = await setupMcpTest({
        seed: async ({ db }) => {
          const archived = await createTestArchivedContainer(db, {
            containerType: 'micronix_tube',
            barcode: 'BARE-1',
            archivedAt: '2026-10-05 08:30:00',
          })
          archivedId = archived.id
        },
      })

      const res = await ctx.client.callTool({
        name: 'search',
        arguments: { query: String(archivedId), type: 'container' },
      })
      expect(res.isError).not.toBe(true)
      const payload = parseToolJson(res) as { results: Array<Record<string, unknown>> }
      const match = payload.results.find((r) => r.type === 'container' && r.id === archivedId)
      expect(match).toMatchObject({ archived: true, archivedAt: '2026-10-05 08:30:00' })
      expect(match).not.toHaveProperty('archiveReason')
      expect(match).not.toHaveProperty('lastPlacement')
    })

    it('describes archived markers in the search tool description', async () => {
      ctx = await setupMcpTest()
      const { tools } = await ctx.client.listTools()
      const tool = tools.find((t) => t.name === 'search')
      expect(tool?.description).toMatch(/Archived/)
    })
  })

  describe('server instructions', () => {
    it('explain on-site vs. Archived containers, custody defaults, and barcode list behavior within 4,096 characters', () => {
      expect(MCP_SERVER_INSTRUCTIONS.length).toBeLessThan(4096)
      expect(MCP_SERVER_INSTRUCTIONS).toContain('Archived')
      expect(MCP_SERVER_INSTRUCTIONS).toContain('custody')
      expect(MCP_SERVER_INSTRUCTIONS).toContain('on_site')
      expect(MCP_SERVER_INSTRUCTIONS).toContain('off_site')
      expect(MCP_SERVER_INSTRUCTIONS).toContain('External Location')
      expect(MCP_SERVER_INSTRUCTIONS).toContain('archivedCount')
    })
  })
})
