import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  mapBulkImportTemplateCsv,
  type BulkImportCollectionOverride,
  type BulkImportContainerType,
} from '@sampledb/contract'
import {
  bag,
  box,
  containerTypeUnit,
  cryovialBox,
  cryovialTube,
  micronixPlate,
  micronixTube,
  paper,
  sheet,
  specimen,
  specimenTypeContainerType,
  staticWell,
  storageContainer,
  studySubject,
  transfers,
  users,
} from '../../db/schema'
import { MCP_SERVER_INSTRUCTIONS } from '../../lib/mcp/instructions'
import { setContainerDefaults } from '../../lib/settings'
import {
  pruneExpiredTransfers,
  TRANSFER_CLEANUP_INTERVAL_MS,
  UPLOAD_TRANSFER_TTL_SECONDS,
} from '../../lib/transfers/transfer-service'
import { createImportsRoutes } from '../../routes/imports'
import { setupAuthenticatedRouteTest } from '../helpers/authenticated-route-test'
import { createTestUser } from '../helpers/auth-helpers'
import {
  createTestBox,
  createTestCryovialBox,
  createTestLocation,
  createTestMicronixPlate,
  createTestSpecimenType,
  createTestStorageType,
  createTestStudy,
  createTestUnit,
} from '../helpers/factories'
import { setupMcpTest, type McpTestContext } from '../helpers/mcp-test-client'

const TEST_ORIGIN = 'https://sampledb.lab.org'

function parseToolJson(result: {
  content: Array<{ type: string; text?: string }>
}): Record<string, unknown> {
  const first = result.content[0]
  if (!first || first.type !== 'text' || !first.text) {
    throw new Error('Expected text content from MCP tool')
  }
  return JSON.parse(first.text) as Record<string, unknown>
}

async function uploadCsvToLink(
  app: McpTestContext['app'],
  uploadUrl: string,
  csv: string,
): Promise<Response> {
  const path = new URL(uploadUrl).pathname
  return app.request(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/csv; charset=utf-8' },
    body: csv,
  })
}

async function seedImportFixtures(db: McpTestContext['db']) {
  const storageType = await createTestStorageType(db, { name: 'Freezer', description: '-80C' })
  const ulUnit = await createTestUnit(db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
  const spotsUnit = await createTestUnit(db, { symbol: 'spots', name: 'Spots', category: 'count' })

  const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
  const dbs = await createTestSpecimenType(db, { name: 'DBS' })
  const dna = await createTestSpecimenType(db, { name: 'DNA' })

  await db.insert(containerTypeUnit).values([
    { containerType: 'micronix_tube', unitId: ulUnit.id },
    { containerType: 'cryovial_tube', unitId: ulUnit.id },
    { containerType: 'static_well', unitId: ulUnit.id },
    { containerType: 'paper', unitId: spotsUnit.id },
  ])

  await db.insert(specimenTypeContainerType).values([
    { specimenTypeId: plasma.id, containerType: 'micronix_tube' },
    { specimenTypeId: plasma.id, containerType: 'cryovial_tube' },
    { specimenTypeId: plasma.id, containerType: 'static_well' },
    { specimenTypeId: dbs.id, containerType: 'paper' },
    { specimenTypeId: dna.id, containerType: 'micronix_tube' },
    { specimenTypeId: dna.id, containerType: 'static_well' },
  ])

  await setContainerDefaults(db, {
    micronix_tube: { totalQuantity: 500, remainingQuantity: 500, defaultUnitSymbol: 'uL' },
    cryovial_tube: { totalQuantity: 1000, remainingQuantity: 1000, defaultUnitSymbol: 'uL' },
    static_well: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
    paper: { totalQuantity: 4, remainingQuantity: 4, defaultUnitSymbol: 'spots' },
  })

  const freezer = await createTestLocation(db, {
    name: 'Freezer 1',
    storageTypeId: String(storageType.id),
    canContainCollections: false,
    path: 'Freezer 1',
  })
  const shelfA = await createTestLocation(db, {
    name: 'Shelf A',
    parentId: freezer.id,
    canContainCollections: true,
    path: 'Freezer 1 → Shelf A',
  })
  const shelfB = await createTestLocation(db, {
    name: 'Shelf B',
    parentId: freezer.id,
    canContainCollections: true,
    path: 'Freezer 1 → Shelf B',
  })

  const studyA = await createTestStudy(db, {
    title: 'Cohort Alpha',
    shortCode: 'ALPHA',
    leadPerson: 'Dr. Alpha',
  })
  const studyB = await createTestStudy(db, {
    title: 'Cohort Beta',
    shortCode: 'BETA',
    leadPerson: 'Dr. Beta',
  })

  const existingPlate = await createTestMicronixPlate(db, {
    name: 'PLATE-01',
    barcode: 'PBC-01',
    locationId: shelfA.id,
  })
  const existingCryoBox = await createTestCryovialBox(db, {
    name: 'CRYO-01',
    locationId: shelfA.id,
  })
  const existingPaperBox = await createTestBox(db, {
    name: 'BOX-01',
    locationId: shelfA.id,
  })

  return {
    storageType,
    ulUnit,
    spotsUnit,
    plasma,
    dbs,
    dna,
    freezer,
    shelfA,
    shelfB,
    studyA,
    studyB,
    existingPlate,
    existingCryoBox,
    existingPaperBox,
  }
}

describe('MCP import tools', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  describe('start_import', () => {
    it('takes containerType (or none), atomicMode, and optional defaultStudyShortCode and returns importId and uploadUrl', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const res = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          atomicMode: 'per_subject',
          defaultStudyShortCode: 'alpha',
        },
      })
      expect(res.isError).not.toBe(true)

      const payload = parseToolJson(res as { content: Array<{ type: string; text?: string }> })
      expect(payload.importId).toMatch(/^xfer_/)
      expect(payload.uploadUrl).toMatch(
        new RegExp(`^${TEST_ORIGIN}/api/transfers/${payload.importId}/[A-Za-z0-9_-]+$`),
      )
      expect(payload.method).toBe('PUT')
      expect(payload.containerType).toBe('micronix_tube')
      expect(payload.atomicMode).toBe('per_subject')
      // Resolved canonically from case-insensitive input
      expect(payload.defaultStudyShortCode).toBe('ALPHA')
      expect(payload.expiresInSeconds).toBe(UPLOAD_TRANSFER_TTL_SECONDS)
      expect(typeof payload.maxUploadBytes).toBe('number')

      // Also works with containerType: 'none' and no defaultStudyShortCode
      const noneRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'none',
        },
      })
      expect(noneRes.isError).not.toBe(true)
      const nonePayload = parseToolJson(
        noneRes as { content: Array<{ type: string; text?: string }> },
      )
      expect(nonePayload.containerType).toBe('none')
      expect(nonePayload.atomicMode).toBe('full_file')
      expect(nonePayload.defaultStudyShortCode).toBeUndefined()
    })

    it('rejects an unknown defaultStudyShortCode with closest matches', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const res = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          defaultStudyShortCode: 'ALPH',
        },
      })
      expect(res.isError).toBe(true)
      const payload = parseToolJson(res as { content: Array<{ type: string; text?: string }> })
      expect(payload.error).toBe('UNKNOWN_NAME')
      expect(payload.entity).toBe('study')
      expect(payload.closestMatches).toContain('ALPHA')
    })
  })

  describe('validate_import', () => {
    it('groups problems by kind with counts and first rows, supports paging one kind, and writes nothing', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          defaultStudyShortCode: 'ALPHA',
        },
      })
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      // 8 rows with misspelled specimen type 'Plsma' (plus 1 row with bad position) and a blank line to verify spreadsheet row numbering
      const csvLines = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'SUB-1,Plsma,2025-01-01,PLATE-01,BC-001,A01',
        '', // blank line (row 3) so next row is spreadsheet row 4
        'SUB-2,Plsma,2025-01-02,PLATE-01,BC-002,A02',
        'SUB-3,Plsma,2025-01-03,PLATE-01,BC-003,A03',
        'SUB-4,Plsma,2025-01-04,PLATE-01,BC-004,A04',
        'SUB-5,Plsma,2025-01-05,PLATE-01,BC-005,A05',
        'SUB-6,Plsma,2025-01-06,PLATE-01,BC-006,A06',
        'SUB-7,Plsma,2025-01-07,PLATE-01,BC-007,A07',
        'SUB-8,Plasma,2025-01-08,PLATE-01,BC-008,Z99',
      ]
      const uploadRes = await uploadCsvToLink(ctx.app, uploadUrl, csvLines.join('\n'))
      expect(uploadRes.status).toBe(200)

      const valRes = await ctx.client.callTool({
        name: 'validate_import',
        arguments: { importId },
      })
      expect(valRes.isError).not.toBe(true)
      const valPayload = parseToolJson(
        valRes as { content: Array<{ type: string; text?: string }> },
      ) as {
        valid: boolean
        canImport: boolean
        totalProblems: number
        problemGroups: Array<{
          kind: string
          count: number
          offset: number
          returned: number
          hasMore: boolean
          problems: Array<{
            row?: number
            column?: string
            value?: string
            suggestions?: string[]
            message: string
          }>
        }>
      }

      expect(valPayload.valid).toBe(false)
      expect(valPayload.canImport).toBe(false)
      expect(valPayload.totalProblems).toBe(8)

      const specGroup = valPayload.problemGroups.find((g) => g.kind === 'unknown_specimen_type')
      expect(specGroup).toBeDefined()
      expect(specGroup!.count).toBe(7)
      expect(specGroup!.offset).toBe(0)
      expect(specGroup!.returned).toBe(5)
      expect(specGroup!.hasMore).toBe(true)
      // Spreadsheet row numbers preserve the blank row 3 (rows 2, 4, 5, 6, 7)
      expect(specGroup!.problems.map((p) => p.row)).toEqual([2, 4, 5, 6, 7])
      expect(specGroup!.problems[0].column).toBe('specimen_type_name')
      expect(specGroup!.problems[0].value).toBe('Plsma')
      expect(specGroup!.problems[0].suggestions).toContain('Plasma')

      const posGroup = valPayload.problemGroups.find((g) => g.kind === 'invalid_position')
      expect(posGroup).toBeDefined()
      expect(posGroup!.count).toBe(1)
      expect(posGroup!.problems[0].row).toBe(10)
      expect(posGroup!.problems[0].column).toBe('position')
      expect(posGroup!.problems[0].value).toBe('Z99')

      // Ask for the rest of unknown_specimen_type
      const restRes = await ctx.client.callTool({
        name: 'validate_import',
        arguments: {
          importId,
          problemKind: 'unknown_specimen_type',
          offset: 5,
          limit: 10,
        },
      })
      expect(restRes.isError).not.toBe(true)
      const restPayload = parseToolJson(
        restRes as { content: Array<{ type: string; text?: string }> },
      ) as typeof valPayload
      expect(restPayload.valid).toBe(false)
      expect(restPayload.totalProblems).toBe(8)
      expect(restPayload.problemGroups).toHaveLength(1)
      expect(restPayload.problemGroups[0].kind).toBe('unknown_specimen_type')
      expect(restPayload.problemGroups[0].offset).toBe(5)
      expect(restPayload.problemGroups[0].returned).toBe(2)
      expect(restPayload.problemGroups[0].hasMore).toBe(false)
      expect(restPayload.problemGroups[0].problems.map((p) => p.row)).toEqual([8, 9])

      // Writes nothing to operational tables and leaves validated_content_sha256 null
      expect(ctx.db.select().from(studySubject).all()).toHaveLength(0)
      expect(ctx.db.select().from(specimen).all()).toHaveLength(0)
      expect(ctx.db.select().from(storageContainer).all()).toHaveLength(0)
      const transferRow = ctx.db
        .select({ validatedContentSha256: transfers.validatedContentSha256 })
        .from(transfers)
        .where(eq(transfers.id, importId))
        .get()
      expect(transferRow?.validatedContentSha256).toBeNull()
    })

    it('returns the create summary with new Subjects by name for a clean file, writes nothing, and records validated hash', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          defaultStudyShortCode: 'ALPHA',
        },
      })
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const csv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'NEW-SUB-1,Plasma,2025-02-01,PLATE-01,BC-101,A01',
        'NEW-SUB-1,Plasma,2025-02-01,PLATE-01,BC-102,A02',
        'NEW-SUB-2,DNA,2025-02-02,PLATE-01,BC-103,A03',
      ].join('\n')
      const uploadRes = await uploadCsvToLink(ctx.app, uploadUrl, csv)
      expect(uploadRes.status).toBe(200)
      const uploaded = (await uploadRes.json()) as { contentSha256: string }

      const valRes = await ctx.client.callTool({
        name: 'validate_import',
        arguments: { importId },
      })
      expect(valRes.isError).not.toBe(true)
      const payload = parseToolJson(
        valRes as { content: Array<{ type: string; text?: string }> },
      ) as {
        valid: boolean
        canImport: boolean
        contentSha256: string
        rowCount: number
        totalProblems: number
        problemGroups: unknown[]
        missingCollections: unknown[]
        summary: {
          subjectsCreated: number
          subjectsUpdated: number
          specimensCreated: number
          specimensReused: number
          containersCreated: number
          collectionsCreated: unknown[]
          newSubjects: { names: string[]; total: number; truncated: boolean }
        }
      }

      expect(payload.valid).toBe(true)
      expect(payload.canImport).toBe(true)
      expect(payload.contentSha256).toBe(uploaded.contentSha256)
      expect(payload.rowCount).toBe(3)
      expect(payload.totalProblems).toBe(0)
      expect(payload.problemGroups).toEqual([])
      expect(payload.missingCollections).toEqual([])
      expect(payload.summary).toEqual({
        subjectsCreated: 2,
        subjectsUpdated: 0,
        specimensCreated: 2,
        specimensReused: 0,
        containersCreated: 3,
        collectionsCreated: [],
        newSubjects: {
          names: ['NEW-SUB-1', 'NEW-SUB-2'],
          total: 2,
          truncated: false,
        },
      })

      // Writes nothing to operational tables
      expect(ctx.db.select().from(studySubject).all()).toHaveLength(0)
      expect(ctx.db.select().from(specimen).all()).toHaveLength(0)
      expect(ctx.db.select().from(storageContainer).all()).toHaveLength(0)

      // Records validated_content_sha256 on the staged transfer
      const transferRow = ctx.db
        .select({ validatedContentSha256: transfers.validatedContentSha256 })
        .from(transfers)
        .where(eq(transfers.id, importId))
        .get()
      expect(transferRow?.validatedContentSha256).toBe(uploaded.contentSha256)
    })

    it('reports missing Collections, returns location_not_found naming a missing Location path, and passes once a valid Location path is given', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          defaultStudyShortCode: 'ALPHA',
        },
      })
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const csv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'SUB-NEW-1,Plasma,2025-03-01,PLATE-BRAND-NEW,BC-201,A01',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, csv)).status).toBe(200)

      // 1. No collectionLocations -> lists PLATE-BRAND-NEW in missingCollections + missing_collection problem
      const firstVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        valid: boolean
        canImport: boolean
        missingCollections: Array<{ type: string; name?: string; locationPath?: string }>
        problemGroups: Array<{
          kind: string
          count: number
          problems: Array<{
            row?: number
            value?: string
            suggestions?: string[]
            message: string
          }>
        }>
        summary: { collectionsCreated: Array<{ type: string; name: string; locationPath: string }> }
      }
      expect(firstVal.valid).toBe(false)
      expect(firstVal.canImport).toBe(false)
      expect(firstVal.missingCollections).toEqual([
        { type: 'micronix_plate', name: 'PLATE-BRAND-NEW' },
      ])
      expect(firstVal.problemGroups.some((g) => g.kind === 'missing_collection')).toBe(true)

      // 2. Non-existent Location path -> returns location_not_found naming the missing path + closest matches
      const badLocVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: {
            importId,
            collectionLocations: [
              {
                type: 'micronix_plate',
                name: 'PLATE-BRAND-NEW',
                locationPath: 'Freezer 1 → Shelf Z',
              },
            ],
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as typeof firstVal
      expect(badLocVal.valid).toBe(false)
      expect(badLocVal.canImport).toBe(false)
      const locNotFound = badLocVal.problemGroups.find((g) => g.kind === 'location_not_found')
      expect(locNotFound).toBeDefined()
      expect(locNotFound!.count).toBe(1)
      expect(locNotFound!.problems[0].value).toBe('Freezer 1 → Shelf Z')
      expect(locNotFound!.problems[0].message).toContain('Freezer 1 → Shelf Z')
      expect(locNotFound!.problems[0].suggestions).toContain('Freezer 1 → Shelf A')
      // Suppresses redundant missing_collection for the same Collection
      expect(badLocVal.problemGroups.some((g) => g.kind === 'missing_collection')).toBe(false)

      // 3. Location that cannot hold collections -> location_cannot_contain_collections
      const noColLocVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: {
            importId,
            collectionLocations: [
              {
                type: 'micronix_plate',
                name: 'PLATE-BRAND-NEW',
                locationPath: 'Freezer 1',
              },
            ],
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as typeof firstVal
      expect(noColLocVal.valid).toBe(false)
      expect(
        noColLocVal.problemGroups.some((g) => g.kind === 'location_cannot_contain_collections'),
      ).toBe(true)

      // 4. Valid Location path -> passes validation and reports new Collection in summary
      const goodLocVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: {
            importId,
            collectionLocations: [
              {
                type: 'micronix_plate',
                name: 'PLATE-BRAND-NEW',
                locationPath: 'Freezer 1 -> Shelf A',
              },
            ],
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as typeof firstVal
      expect(goodLocVal.valid).toBe(true)
      expect(goodLocVal.canImport).toBe(true)
      expect(goodLocVal.missingCollections).toEqual([
        {
          type: 'micronix_plate',
          name: 'PLATE-BRAND-NEW',
          locationPath: 'Freezer 1 → Shelf A',
        },
      ])
      expect(goodLocVal.summary.collectionsCreated).toEqual([
        {
          type: 'micronix_plate',
          name: 'PLATE-BRAND-NEW',
          locationPath: 'Freezer 1 → Shelf A',
        },
      ])
    })

    it('re-uploading to the same import replaces the file and clears any prior validation result', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          defaultStudyShortCode: 'ALPHA',
        },
      })
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      // Upload a broken file -> validate fails
      const badCsv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'SUB-FIX,Plsma,2025-03-01,PLATE-01,BC-301,A01',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, badCsv)).status).toBe(200)

      const firstVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId },
        })) as { content: Array<{ type: string; text?: string }> },
      )
      expect(firstVal.valid).toBe(false)

      // Fix the file and upload again to the SAME uploadUrl -> validate passes with same importId
      const fixedCsv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'SUB-FIX,Plasma,2025-03-01,PLATE-01,BC-301,A01',
      ].join('\n')
      const reuploadRes = await uploadCsvToLink(ctx.app, uploadUrl, fixedCsv)
      expect(reuploadRes.status).toBe(200)
      const reuploaded = (await reuploadRes.json()) as { contentSha256: string }

      const secondVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId },
        })) as { content: Array<{ type: string; text?: string }> },
      )
      expect(secondVal.valid).toBe(true)
      expect(secondVal.contentSha256).toBe(reuploaded.contentSha256)

      // Uploading yet another file clears validated_content_sha256
      const thirdCsv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'SUB-FIX-2,Plasma,2025-03-01,PLATE-01,BC-302,A02',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, thirdCsv)).status).toBe(200)
      const transferRow = ctx.db
        .select({ validatedContentSha256: transfers.validatedContentSha256 })
        .from(transfers)
        .where(eq(transfers.id, importId))
        .get()
      expect(transferRow?.validatedContentSha256).toBeNull()
    })

    it('reports both template mapping errors and server-side validation problems together and keeps canImport false even in per_subject mode', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      for (const atomicMode of ['full_file', 'per_subject'] as const) {
        const startRes = await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: 'micronix_tube',
            defaultStudyShortCode: 'ALPHA',
            atomicMode,
          },
        })
        const { importId, uploadUrl } = parseToolJson(
          startRes as { content: Array<{ type: string; text?: string }> },
        ) as { importId: string; uploadUrl: string }

        const csv = [
          'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
          // Row 2: template error (missing barcode)
          'SUB-TEMPLATE-ERR,Plasma,2025-03-01,PLATE-01,,A01',
          // Row 3: maps cleanly, fails server-side validation (unknown specimen type)
          'SUB-SERVER-ERR,Plzma,2025-03-01,PLATE-01,BC-C8-1,A02',
          // Row 4: completely valid subject (even in per_subject mode, template error blocks import)
          'SUB-VALID,Plasma,2025-03-01,PLATE-01,BC-C8-2,A03',
        ].join('\n')

        expect((await uploadCsvToLink(ctx.app, uploadUrl, csv)).status).toBe(200)

        const valRes = await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId },
        })
        expect(valRes.isError).not.toBe(true)
        const val = parseToolJson(
          valRes as { content: Array<{ type: string; text?: string }> },
        ) as {
          valid: boolean
          canImport: boolean
          totalProblems: number
          problemGroups: Array<{
            kind: string
            count: number
            problems: Array<{ row?: number; value?: string; suggestions?: string[] }>
          }>
        }

        expect(val.valid).toBe(false)
        expect(val.canImport).toBe(false)
        expect(val.totalProblems).toBe(2)

        const kinds = val.problemGroups.map((g) => g.kind).sort()
        expect(kinds).toEqual(['missing_required_value', 'unknown_specimen_type'])

        const serverGroup = val.problemGroups.find((g) => g.kind === 'unknown_specimen_type')
        expect(serverGroup?.problems[0]).toMatchObject({
          row: 3,
          value: 'Plzma',
          suggestions: expect.arrayContaining(['Plasma']),
        })

        // Importing a file that had template errors must be refused
        const importRes = await ctx.client.callTool({
          name: 'import',
          arguments: { importId },
        })
        expect(importRes.isError).toBe(true)
      }
    })
  })

  describe('import tool, hash guard, permission prompt metadata, and viewer gating', () => {
    it('carries Claude Code forced permission prompt metadata on import', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
      })

      const listed = await ctx.client.listTools()
      const importToolDef = listed.tools.find((t) => t.name === 'import')
      expect(importToolDef).toBeDefined()
      expect(importToolDef?._meta).toEqual({ 'anthropic/requiresUserInteraction': true })

      // start_import and validate_import are listed for members without forced prompt
      expect(listed.tools.some((t) => t.name === 'start_import')).toBe(true)
      expect(listed.tools.some((t) => t.name === 'validate_import')).toBe(true)
    })

    it('refuses unvalidated, failed-validation, re-uploaded, cross-user, and changed-location imports, then commits and deletes the staged file after clean validation', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const otherUser = await createTestUser(ctx.db, {
        email: 'other-member@test.com',
        name: 'Other Member',
        password: 'password123',
        role: 'member',
      })
      const otherConn = await ctx.connectAs(otherUser.id)

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          defaultStudyShortCode: 'ALPHA',
        },
      })
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const stagedFilePath = join(ctx.stagingDir, `${importId}.bin`)

      // 1. Before any file is uploaded -> refused
      const noUploadRes = await ctx.client.callTool({
        name: 'import',
        arguments: { importId },
      })
      expect(noUploadRes.isError).toBe(true)

      // 2. Uploaded but never validated -> refused
      const csv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'IMP-SUB-1,Plasma,2025-04-01,PLATE-IMP-NEW,BC-401,A01',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, csv)).status).toBe(200)
      expect(existsSync(stagedFilePath)).toBe(true)

      const unvalidatedRes = await ctx.client.callTool({
        name: 'import',
        arguments: { importId },
      })
      expect(unvalidatedRes.isError).toBe(true)
      expect(ctx.db.select().from(studySubject).all()).toHaveLength(0)

      // 3. Failed validation (missing location for PLATE-IMP-NEW) -> refused
      const failedVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId },
        })) as { content: Array<{ type: string; text?: string }> },
      )
      expect(failedVal.valid).toBe(false)
      const afterFailImport = await ctx.client.callTool({
        name: 'import',
        arguments: { importId },
      })
      expect(afterFailImport.isError).toBe(true)

      // 4. Clean validation with Location path -> then replace the file -> refused
      const collectionLocations = [
        {
          type: 'micronix_plate' as const,
          name: 'PLATE-IMP-NEW',
          locationPath: 'Freezer 1 → Shelf A',
        },
      ]
      const cleanVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId, collectionLocations },
        })) as { content: Array<{ type: string; text?: string }> },
      )
      expect(cleanVal.valid).toBe(true)

      // Replace file after validation
      const modifiedCsv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'IMP-SUB-1,Plasma,2025-04-01,PLATE-IMP-NEW,BC-401,A01',
        'IMP-SUB-2,Plasma,2025-04-02,PLATE-IMP-NEW,BC-402,A02',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, modifiedCsv)).status).toBe(200)

      const replacedImport = await ctx.client.callTool({
        name: 'import',
        arguments: { importId, collectionLocations },
      })
      expect(replacedImport.isError).toBe(true)
      expect(ctx.db.select().from(studySubject).all()).toHaveLength(0)

      // 5. Re-validate modified CSV cleanly
      const cleanVal2 = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId, collectionLocations },
        })) as { content: Array<{ type: string; text?: string }> },
      )
      expect(cleanVal2.valid).toBe(true)

      // 5a. Another user cannot import using this importId
      const otherUserImport = await otherConn.client.callTool({
        name: 'import',
        arguments: { importId, collectionLocations },
      })
      expect(otherUserImport.isError).toBe(true)

      // 5b. A validation recorded by another user is refused even on the owner's transfer
      const currentRow = ctx.db
        .select({ metadata: transfers.metadata })
        .from(transfers)
        .where(eq(transfers.id, importId))
        .get()
      await ctx.db
        .update(transfers)
        .set({
          metadata: {
            ...(currentRow?.metadata ?? {}),
            validatedByUserId: otherUser.id,
          },
        })
        .where(eq(transfers.id, importId))

      const wrongValidatorImport = await ctx.client.callTool({
        name: 'import',
        arguments: { importId, collectionLocations },
      })
      expect(wrongValidatorImport.isError).toBe(true)

      // Re-validate as the actual owner
      const cleanVal3 = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId, collectionLocations },
        })) as { content: Array<{ type: string; text?: string }> },
      )
      expect(cleanVal3.valid).toBe(true)

      // 5c. Changed Location path on import (Shelf B instead of validated Shelf A) -> refused
      const changedLocImport = await ctx.client.callTool({
        name: 'import',
        arguments: {
          importId,
          collectionLocations: [
            {
              type: 'micronix_plate',
              name: 'PLATE-IMP-NEW',
              locationPath: 'Freezer 1 → Shelf B',
            },
          ],
        },
      })
      expect(changedLocImport.isError).toBe(true)

      // 6. Valid import succeeds, creates exact promised records with createdBy, deletes staged file
      const importRes = await ctx.client.callTool({
        name: 'import',
        arguments: { importId, collectionLocations },
      })
      expect(importRes.isError).not.toBe(true)
      const importPayload = parseToolJson(
        importRes as { content: Array<{ type: string; text?: string }> },
      ) as {
        importId: string
        fileDeleted: boolean
        failedSubjects: unknown[]
        summary: {
          subjectsCreated: number
          subjectsUpdated: number
          specimensCreated: number
          specimensReused: number
          containersCreated: number
          collectionsCreated: Array<{ type: string; name: string; locationPath: string }>
        }
      }

      expect(importPayload.importId).toBe(importId)
      expect(importPayload.fileDeleted).toBe(true)
      expect(importPayload.failedSubjects).toEqual([])
      expect(importPayload.summary).toEqual({
        subjectsCreated: 2,
        subjectsUpdated: 0,
        specimensCreated: 2,
        specimensReused: 0,
        containersCreated: 2,
        collectionsCreated: [
          {
            type: 'micronix_plate',
            name: 'PLATE-IMP-NEW',
            locationPath: 'Freezer 1 → Shelf A',
          },
        ],
      })

      // DB records exist with creator provenance
      const subjects = ctx.db.select().from(studySubject).all()
      expect(subjects.map((s) => s.name).sort()).toEqual(['IMP-SUB-1', 'IMP-SUB-2'])
      expect(subjects.every((s) => s.createdBy === ctx.user.id)).toBe(true)
      expect(ctx.db.select().from(specimen).all()).toHaveLength(2)
      expect(ctx.db.select().from(storageContainer).all()).toHaveLength(2)
      const createdPlate = ctx.db
        .select()
        .from(micronixPlate)
        .where(eq(micronixPlate.name, 'PLATE-IMP-NEW'))
        .get()
      expect(createdPlate).toBeDefined()

      // Staged file is deleted from disk and importId cannot be reused
      expect(existsSync(stagedFilePath)).toBe(false)
      const replayRes = await ctx.client.callTool({
        name: 'import',
        arguments: { importId, collectionLocations },
      })
      expect(replayRes.isError).toBe(true)
    })

    it('hides and blocks the three import tools for viewers, explains in whoami, and applies role changes on the next call', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer-imp@test.com', name: 'Viewer', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      // Viewer does not see the three tools
      const viewerTools = await ctx.client.listTools()
      const viewerNames = viewerTools.tools.map((t) => t.name)
      expect(viewerNames).not.toContain('start_import')
      expect(viewerNames).not.toContain('validate_import')
      expect(viewerNames).not.toContain('import')

      // whoami reports imports unavailable
      const whoamiBefore = parseToolJson(
        (await ctx.client.callTool({ name: 'whoami', arguments: {} })) as {
          content: Array<{ type: string; text?: string }>
        },
      )
      expect(whoamiBefore.importsAvailable).toBe(false)
      expect(typeof whoamiBefore.importsUnavailableReason).toBe('string')

      // Viewer cannot call any of the three tools
      for (const toolName of ['start_import', 'validate_import', 'import'] as const) {
        let failed = false
        try {
          const r = await ctx.client.callTool({
            name: toolName,
            arguments:
              toolName === 'start_import'
                ? { containerType: 'none' }
                : { importId: 'xfer_missing' },
          })
          failed = r.isError === true
        } catch {
          failed = true
        }
        expect(failed).toBe(true)
      }

      // Promote viewer -> member: next call lists all three tools and lets start_import run
      await ctx.db.update(users).set({ role: 'member' }).where(eq(users.id, ctx.user.id))

      const memberTools = await ctx.client.listTools()
      const memberNames = memberTools.tools.map((t) => t.name)
      expect(memberNames).toContain('start_import')
      expect(memberNames).toContain('validate_import')
      expect(memberNames).toContain('import')

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: { containerType: 'none', defaultStudyShortCode: 'ALPHA' },
      })
      expect(startRes.isError).not.toBe(true)
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }
      expect(
        (
          await uploadCsvToLink(
            ctx.app,
            uploadUrl,
            'subject_name,specimen_type_name\nSUB-ROLE,Plasma',
          )
        ).status,
      ).toBe(200)
      const valRes = await ctx.client.callTool({
        name: 'validate_import',
        arguments: { importId },
      })
      expect(valRes.isError).not.toBe(true)

      // Demote member -> viewer mid-workflow: next call hides tools, reports unavailable, and blocks import
      await ctx.db.update(users).set({ role: 'viewer' }).where(eq(users.id, ctx.user.id))

      const afterDemoteTools = await ctx.client.listTools()
      expect(afterDemoteTools.tools.map((t) => t.name)).not.toContain('import')

      const whoamiAfter = parseToolJson(
        (await ctx.client.callTool({ name: 'whoami', arguments: {} })) as {
          content: Array<{ type: string; text?: string }>
        },
      )
      expect(whoamiAfter.importsAvailable).toBe(false)

      let blockedAfterDemote = false
      try {
        const r = await ctx.client.callTool({ name: 'import', arguments: { importId } })
        blockedAfterDemote = r.isError === true
      } catch {
        blockedAfterDemote = true
      }
      expect(blockedAfterDemote).toBe(true)
      expect(ctx.db.select().from(studySubject).all()).toHaveLength(0)
    })
  })

  describe('per-subject atomicity', () => {
    it('reports failed Subjects with reasons and keeps the passing Subjects', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          atomicMode: 'per_subject',
          defaultStudyShortCode: 'ALPHA',
        },
      })
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const csv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'GOOD-1,Plasma,2025-05-01,PLATE-01,BC-501,A01',
        'BAD-1,NoSuchType,2025-05-02,PLATE-01,BC-502,A02',
        'GOOD-2,DNA,2025-05-03,PLATE-01,BC-503,A03',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, csv)).status).toBe(200)

      const valPayload = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        valid: boolean
        canImport: boolean
        totalProblems: number
        skippedSubjects: Array<{
          subjectName: string
          studyShortCode?: string
          rows: number[]
          reason: string
        }>
        summary: {
          subjectsCreated: number
          specimensCreated: number
          containersCreated: number
          newSubjects: { names: string[]; total: number; truncated: boolean }
        }
      }
      expect(valPayload.valid).toBe(false)
      expect(valPayload.canImport).toBe(true)
      expect(valPayload.totalProblems).toBe(1)
      expect(valPayload.summary.subjectsCreated).toBe(2)
      expect(valPayload.summary.newSubjects.names).toEqual(['GOOD-1', 'GOOD-2'])
      expect(valPayload.skippedSubjects).toHaveLength(1)
      expect(valPayload.skippedSubjects[0]).toMatchObject({
        subjectName: 'BAD-1',
        studyShortCode: 'ALPHA',
        rows: [3],
      })
      expect(valPayload.skippedSubjects[0].reason).toContain('NoSuchType')

      const impPayload = parseToolJson(
        (await ctx.client.callTool({
          name: 'import',
          arguments: { importId },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        fileDeleted: boolean
        summary: {
          subjectsCreated: number
          specimensCreated: number
          containersCreated: number
        }
        failedSubjects: Array<{
          subjectName: string
          studyShortCode?: string
          rows: number[]
          reason: string
        }>
      }

      expect(impPayload.fileDeleted).toBe(true)
      expect(impPayload.summary.subjectsCreated).toBe(2)
      expect(impPayload.summary.specimensCreated).toBe(2)
      expect(impPayload.summary.containersCreated).toBe(2)
      expect(impPayload.failedSubjects).toHaveLength(1)
      expect(impPayload.failedSubjects[0]).toMatchObject({
        subjectName: 'BAD-1',
        studyShortCode: 'ALPHA',
        rows: [3],
      })
      expect(impPayload.failedSubjects[0].reason).toContain('NoSuchType')

      // Only GOOD-1 and GOOD-2 exist in DB; BAD-1 was rolled back
      const storedSubjects = ctx.db.select().from(studySubject).all()
      expect(storedSubjects.map((s) => s.name).sort()).toEqual(['GOOD-1', 'GOOD-2'])
      expect(ctx.db.select().from(storageContainer).all()).toHaveLength(2)
    })

    it('preserves recorded validation and collectionLocations when paging validate_import in per_subject mode', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          atomicMode: 'per_subject',
          defaultStudyShortCode: 'ALPHA',
        },
      })
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const csv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'GOOD-1,Plasma,2025-05-01,PLATE-NEW,BC-601,A01',
        'BAD-1,NoSuchType,2025-05-02,PLATE-NEW,BC-602,A02',
        'BAD-2,NoSuchType,2025-05-02,PLATE-NEW,BC-603,A03',
        'BAD-3,NoSuchType,2025-05-02,PLATE-NEW,BC-604,A04',
        'BAD-4,NoSuchType,2025-05-02,PLATE-NEW,BC-605,A05',
        'BAD-5,NoSuchType,2025-05-02,PLATE-NEW,BC-606,A06',
        'BAD-6,NoSuchType,2025-05-02,PLATE-NEW,BC-607,A07',
        'BAD-7,NoSuchType,2025-05-02,PLATE-NEW,BC-608,A08',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, csv)).status).toBe(200)

      const collectionLocations = [
        { type: 'micronix_plate', name: 'PLATE-NEW', locationPath: 'Freezer 1 → Shelf A' },
      ]

      const firstVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId, collectionLocations },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        valid: boolean
        canImport: boolean
        problemGroups: Array<{ kind: string; count: number; returned: number; hasMore: boolean }>
      }
      expect(firstVal.valid).toBe(false)
      expect(firstVal.canImport).toBe(true)
      const firstGroup = firstVal.problemGroups.find((g) => g.kind === 'unknown_specimen_type')
      expect(firstGroup).toMatchObject({ count: 7, returned: 5, hasMore: true })

      // Page the rest of unknown_specimen_type WITHOUT repeating collectionLocations
      const pagedVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: {
            importId,
            problemKind: 'unknown_specimen_type',
            offset: 5,
            limit: 10,
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        canImport: boolean
        problemGroups: Array<{ kind: string; count: number; returned: number; hasMore: boolean }>
      }
      expect(pagedVal.canImport).toBe(true)
      expect(pagedVal.problemGroups).toHaveLength(1)
      expect(pagedVal.problemGroups[0]).toMatchObject({
        kind: 'unknown_specimen_type',
        count: 7,
        returned: 2,
        hasMore: false,
      })

      // Import using the originally validated collectionLocations must still succeed!
      const impRes = await ctx.client.callTool({
        name: 'import',
        arguments: { importId, collectionLocations },
      })
      expect(impRes.isError).not.toBe(true)
      const impPayload = parseToolJson(
        impRes as { content: Array<{ type: string; text?: string }> },
      ) as {
        fileDeleted: boolean
        summary: { subjectsCreated: number; containersCreated: number }
      }
      expect(impPayload.fileDeleted).toBe(true)
      expect(impPayload.summary.subjectsCreated).toBe(1)
      expect(impPayload.summary.containersCreated).toBe(1)
    })

    it('leaves a valid file importable when validate_import passes limit or offset (A1a)', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const startWithLimit = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: { containerType: 'none', defaultStudyShortCode: 'ALPHA' },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }
      expect(
        (
          await uploadCsvToLink(
            ctx.app,
            startWithLimit.uploadUrl,
            'subject_name,specimen_type_name\nLIMIT-1,Plasma\n',
          )
        ).status,
      ).toBe(200)

      const valLimit = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId: startWithLimit.importId, limit: 25 },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { valid: boolean; canImport: boolean }
      expect(valLimit.valid).toBe(true)
      expect(valLimit.canImport).toBe(true)

      const impLimit = await ctx.client.callTool({
        name: 'import',
        arguments: { importId: startWithLimit.importId },
      })
      expect(impLimit.isError).not.toBe(true)

      // Also when passing offset > 0 and limit on a clean file
      const startWithOffset = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: { containerType: 'none', defaultStudyShortCode: 'ALPHA' },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }
      expect(
        (
          await uploadCsvToLink(
            ctx.app,
            startWithOffset.uploadUrl,
            'subject_name,specimen_type_name\nOFFSET-1,Plasma\n',
          )
        ).status,
      ).toBe(200)

      const valOffset = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId: startWithOffset.importId, offset: 5, limit: 10 },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { valid: boolean; canImport: boolean }
      expect(valOffset.valid).toBe(true)
      expect(valOffset.canImport).toBe(true)

      const impOffset = await ctx.client.callTool({
        name: 'import',
        arguments: { importId: startWithOffset.importId },
      })
      expect(impOffset.isError).not.toBe(true)
    })

    it('never clears or alters a recorded passed validation when paging problems (A1b)', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const { importId, uploadUrl } = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: 'micronix_tube',
            atomicMode: 'per_subject',
            defaultStudyShortCode: 'ALPHA',
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const csv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'GOOD-P1,Plasma,2025-05-01,PLATE-A1B,BC-701,A01',
        'BAD-P1,NoSuchType,2025-05-02,PLATE-A1B,BC-702,A02',
        'BAD-P2,NoSuchType,2025-05-02,PLATE-A1B,BC-703,A03',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, csv)).status).toBe(200)

      const collectionLocations = [
        { type: 'micronix_plate', name: 'PLATE-A1B', locationPath: 'Freezer 1 → Shelf A' },
      ]

      const firstVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId, collectionLocations },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { canImport: boolean }
      expect(firstVal.canImport).toBe(true)

      const rowBefore = ctx.db.select().from(transfers).where(eq(transfers.id, importId)).get()
      expect(rowBefore!.validatedContentSha256).toBeTruthy()

      // Paging with explicit empty collectionLocations (which fails validation) must NOT clear the recorded pass
      await ctx.client.callTool({
        name: 'validate_import',
        arguments: {
          importId,
          problemKind: 'unknown_specimen_type',
          offset: 1,
          collectionLocations: [],
        },
      })

      const rowAfter = ctx.db.select().from(transfers).where(eq(transfers.id, importId)).get()
      expect(rowAfter!.validatedContentSha256).toBe(rowBefore!.validatedContentSha256)
      expect(rowAfter!.metadata).toEqual(rowBefore!.metadata)

      // Import still succeeds with the originally validated collectionLocations
      const impRes = await ctx.client.callTool({
        name: 'import',
        arguments: { importId, collectionLocations },
      })
      expect(impRes.isError).not.toBe(true)
    })

    it('reuses collectionLocations from a failed full validation when paging without repeating them (A1c)', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const { importId, uploadUrl } = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: 'micronix_tube',
            atomicMode: 'full_file',
            defaultStudyShortCode: 'ALPHA',
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const csv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'FAIL-1,NoSuchType,2025-05-02,PLATE-A1C,BC-801,A01',
        'FAIL-2,NoSuchType,2025-05-02,PLATE-A1C,BC-802,A02',
        'FAIL-3,NoSuchType,2025-05-02,PLATE-A1C,BC-803,A03',
        'FAIL-4,NoSuchType,2025-05-02,PLATE-A1C,BC-804,A04',
        'FAIL-5,NoSuchType,2025-05-02,PLATE-A1C,BC-805,A05',
        'FAIL-6,NoSuchType,2025-05-02,PLATE-A1C,BC-806,A06',
        'FAIL-7,NoSuchType,2025-05-02,PLATE-A1C,BC-807,A07',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, csv)).status).toBe(200)

      const collectionLocations = [
        { type: 'micronix_plate', name: 'PLATE-A1C', locationPath: 'Freezer 1 → Shelf A' },
      ]

      const fullVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId, collectionLocations },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        valid: boolean
        canImport: boolean
        totalProblems: number
        missingCollections: Array<{ type: string; name?: string; locationPath?: string }>
      }
      expect(fullVal.valid).toBe(false)
      expect(fullVal.canImport).toBe(false)
      expect(fullVal.totalProblems).toBe(7)
      expect(fullVal.missingCollections).toEqual([
        { type: 'micronix_plate', name: 'PLATE-A1C', locationPath: 'Freezer 1 → Shelf A' },
      ])

      // Page without repeating collectionLocations: no spurious missing_collection problems!
      const pagedVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: {
            importId,
            problemKind: 'unknown_specimen_type',
            offset: 5,
            limit: 10,
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        canImport: boolean
        totalProblems: number
        missingCollections: Array<{ type: string; name?: string; locationPath?: string }>
        problemGroups: Array<{ kind: string; count: number; returned: number; hasMore: boolean }>
      }
      expect(pagedVal.canImport).toBe(false)
      expect(pagedVal.totalProblems).toBe(7)
      expect(pagedVal.missingCollections).toEqual([
        { type: 'micronix_plate', name: 'PLATE-A1C', locationPath: 'Freezer 1 → Shelf A' },
      ])
      expect(pagedVal.problemGroups).toHaveLength(1)
      expect(pagedVal.problemGroups[0]).toMatchObject({
        kind: 'unknown_specimen_type',
        count: 7,
        returned: 2,
        hasMore: false,
      })
    })

    it('imports exactly once when two concurrent import calls race on paper Containers without sublabel, and releases claim on full_file failure (A3)', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      // 1. Concurrent full_file imports for paper containers without sublabel
      const startFull = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: 'paper',
            atomicMode: 'full_file',
            defaultStudyShortCode: 'ALPHA',
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const paperCsv = [
        'subject_name,specimen_type_name,collection_date,box_name,sheet_name',
        'PAPER-RACE-1,DBS,2025-05-01,BOX-RACE-1,Sheet-A',
        'PAPER-RACE-2,DBS,2025-05-02,BOX-RACE-1,Sheet-A',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, startFull.uploadUrl, paperCsv)).status).toBe(200)

      const boxLocations = [
        { type: 'box', name: 'BOX-RACE-1', locationPath: 'Freezer 1 → Shelf A' },
      ]
      const valFull = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId: startFull.importId, collectionLocations: boxLocations },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { canImport: boolean }
      expect(valFull.canImport).toBe(true)

      const [resA, resB] = await Promise.all([
        ctx.client.callTool({
          name: 'import',
          arguments: { importId: startFull.importId, collectionLocations: boxLocations },
        }),
        ctx.client.callTool({
          name: 'import',
          arguments: { importId: startFull.importId, collectionLocations: boxLocations },
        }),
      ])

      const successes = [resA, resB].filter((r) => !r.isError)
      const failures = [resA, resB].filter((r) => r.isError === true)
      expect(successes).toHaveLength(1)
      expect(failures).toHaveLength(1)
      const failText =
        (failures[0] as { content: Array<{ type: string; text?: string }> }).content[0]?.text ?? ''
      expect(failText).toMatch(/already|in progress/i)

      // Exactly 2 paper containers created (not 4)
      expect(ctx.db.select().from(storageContainer).all()).toHaveLength(2)

      // 2. Concurrent per_subject imports for paper containers without sublabel
      const startPerSubject = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: 'paper',
            atomicMode: 'per_subject',
            defaultStudyShortCode: 'ALPHA',
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const paperCsv2 = [
        'subject_name,specimen_type_name,collection_date,box_name,sheet_name',
        'PAPER-PS-1,DBS,2025-05-03,BOX-RACE-1,Sheet-B',
        'PAPER-PS-2,DBS,2025-05-04,BOX-RACE-1,Sheet-B',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, startPerSubject.uploadUrl, paperCsv2)).status).toBe(
        200,
      )

      const valPs = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId: startPerSubject.importId },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { canImport: boolean }
      expect(valPs.canImport).toBe(true)

      const [psA, psB] = await Promise.all([
        ctx.client.callTool({
          name: 'import',
          arguments: { importId: startPerSubject.importId },
        }),
        ctx.client.callTool({
          name: 'import',
          arguments: { importId: startPerSubject.importId },
        }),
      ])

      const psSuccesses = [psA, psB].filter((r) => !r.isError)
      const psFailures = [psA, psB].filter((r) => r.isError === true)
      expect(psSuccesses).toHaveLength(1)
      expect(psFailures).toHaveLength(1)
      const psFailText =
        (psFailures[0] as { content: Array<{ type: string; text?: string }> }).content[0]?.text ??
        ''
      expect(psFailText).toMatch(/already|in progress/i)
      // Total containers: 2 + 2 = 4 (not 6)
      expect(ctx.db.select().from(storageContainer).all()).toHaveLength(4)

      // 3. If a full_file import fails after validation (e.g. a conflicting plate was created),
      //    the claim is rolled back so the staged file remains valid and retryable once resolved.
      const startRetry = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: 'micronix_tube',
            atomicMode: 'full_file',
            defaultStudyShortCode: 'ALPHA',
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const retryCsv = [
        'subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
        'RETRY-SUB,Plasma,2025-05-05,PLATE-01,BC-RETRY-901,A01',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, startRetry.uploadUrl, retryCsv)).status).toBe(200)

      const valRetry = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId: startRetry.importId },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { canImport: boolean }
      expect(valRetry.canImport).toBe(true)

      // Introduce a conflicting barcode in DB after validation
      const conflictStart = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: 'micronix_tube',
            atomicMode: 'full_file',
            defaultStudyShortCode: 'ALPHA',
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }
      expect((await uploadCsvToLink(ctx.app, conflictStart.uploadUrl, retryCsv)).status).toBe(200)
      await ctx.client.callTool({
        name: 'validate_import',
        arguments: { importId: conflictStart.importId },
      })
      const conflictImp = await ctx.client.callTool({
        name: 'import',
        arguments: { importId: conflictStart.importId },
      })
      expect(conflictImp.isError).not.toBe(true)

      // Now the first import fails on duplicate barcode; claim must be released (consumedAt stays null)
      const failedImp = await ctx.client.callTool({
        name: 'import',
        arguments: { importId: startRetry.importId },
      })
      expect(failedImp.isError).toBe(true)

      const retryRow = ctx.db
        .select()
        .from(transfers)
        .where(eq(transfers.id, startRetry.importId))
        .get()
      expect(retryRow!.consumedAt).toBeNull()
      expect(retryRow!.validatedContentSha256).toBeTruthy()
      expect(existsSync(join(ctx.stagingDir, retryRow!.storageKey))).toBe(true)
    })

    it('caps skippedSubjects and failedSubjects at 50 with counts, paging for skippedSubjects, and a downloadable CSV report when failedSubjects is truncated (A5)', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const { importId, uploadUrl } = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: 'none',
            atomicMode: 'per_subject',
            defaultStudyShortCode: 'ALPHA',
          },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const rows = ['subject_name,specimen_type_name', 'PASS-SUB-1,Plasma']
      for (let i = 1; i <= 65; i++) {
        rows.push(`FAIL-SUB-${String(i).padStart(3, '0')},UnknownSpecimenType`)
      }
      expect((await uploadCsvToLink(ctx.app, uploadUrl, rows.join('\n'))).status).toBe(200)

      const val1 = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        canImport: boolean
        skippedSubjects: Array<{ subjectName: string; reason: string }>
        skippedSubjectsCount: number
        skippedSubjectsTruncated: boolean
      }
      expect(val1.canImport).toBe(true)
      expect(val1.skippedSubjects).toHaveLength(50)
      expect(val1.skippedSubjectsCount).toBe(65)
      expect(val1.skippedSubjectsTruncated).toBe(true)
      expect(val1.skippedSubjects[0].subjectName).toBe('FAIL-SUB-001')

      // Page remaining skippedSubjects without clearing the recorded validation stamp
      const val2 = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId, skippedSubjectsOffset: 50 },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        canImport: boolean
        skippedSubjects: Array<{ subjectName: string; reason: string }>
        skippedSubjectsCount: number
        skippedSubjectsTruncated: boolean
      }
      expect(val2.canImport).toBe(true)
      expect(val2.skippedSubjects).toHaveLength(15)
      expect(val2.skippedSubjectsCount).toBe(65)
      expect(val2.skippedSubjectsTruncated).toBe(false)
      expect(val2.skippedSubjects[0].subjectName).toBe('FAIL-SUB-051')

      // Execute per_subject import: failedSubjects capped at 50 + downloadable CSV with all 65
      const impRes = await ctx.client.callTool({
        name: 'import',
        arguments: { importId },
      })
      expect(impRes.isError).not.toBe(true)
      const impPayload = parseToolJson(
        impRes as { content: Array<{ type: string; text?: string }> },
      ) as {
        failedSubjects: Array<{ subjectName: string; reason: string }>
        failedSubjectsCount: number
        failedSubjectsTruncated: boolean
        failedSubjectsReportUrl?: string
        failedSubjectsReportFileName?: string
      }
      expect(impPayload.failedSubjects).toHaveLength(50)
      expect(impPayload.failedSubjectsCount).toBe(65)
      expect(impPayload.failedSubjectsTruncated).toBe(true)
      expect(impPayload.failedSubjectsReportUrl).toBeTruthy()
      expect(impPayload.failedSubjectsReportFileName).toMatch(/\.csv$/)

      const reportRes = await ctx.app.request(new URL(impPayload.failedSubjectsReportUrl!).pathname)
      expect(reportRes.status).toBe(200)
      const reportCsv = await reportRes.text()
      const reportLines = reportCsv.replace(/^\uFEFF/, '').trim().split(/\r?\n/)
      expect(reportLines).toHaveLength(66) // header + 65 failed subjects
      expect(reportLines[0]).toBe('study_short_code,subject_name,rows,reason')
      expect(reportLines[65]).toContain('FAIL-SUB-065')
    })

    it('refuses import in per_subject mode when all Subjects fail validation', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      const startRes = await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'none',
          atomicMode: 'per_subject',
          defaultStudyShortCode: 'ALPHA',
        },
      })
      const { importId, uploadUrl } = parseToolJson(
        startRes as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const csv = [
        'subject_name,specimen_type_name',
        'BAD-ONLY,NotAType',
      ].join('\n')
      expect((await uploadCsvToLink(ctx.app, uploadUrl, csv)).status).toBe(200)

      const valPayload = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId },
        })) as { content: Array<{ type: string; text?: string }> },
      )
      expect(valPayload.valid).toBe(false)
      expect(valPayload.canImport).toBe(false)

      const impRes = await ctx.client.callTool({
        name: 'import',
        arguments: { importId },
      })
      expect(impRes.isError).toBe(true)
    })
  })

  describe('parity with web bulk import across every container type', () => {
    function snapshotOperationalRecords(db: McpTestContext['db']) {
      return {
        subjects: db
          .select({ name: studySubject.name, studyId: studySubject.studyId })
          .from(studySubject)
          .all()
          .sort((a, b) => a.studyId - b.studyId || a.name.localeCompare(b.name)),
        specimens: db
          .select({
            specimenTypeId: specimen.specimenTypeId,
            collectionDate: specimen.collectionDate,
          })
          .from(specimen)
          .all()
          .sort(
            (a, b) =>
              a.specimenTypeId - b.specimenTypeId ||
              (a.collectionDate ?? '').localeCompare(b.collectionDate ?? ''),
          ),
        containers: db
          .select({
            comment: storageContainer.comment,
            totalQuantity: storageContainer.totalQuantity,
            remainingQuantity: storageContainer.remainingQuantity,
          })
          .from(storageContainer)
          .all()
          .sort((a, b) => (a.comment ?? '').localeCompare(b.comment ?? '')),
        micronixTubes: db
          .select({ barcode: micronixTube.barcode, position: micronixTube.position })
          .from(micronixTube)
          .all()
          .sort((a, b) => a.barcode.localeCompare(b.barcode)),
        cryovialTubes: db
          .select({ barcode: cryovialTube.barcode, position: cryovialTube.position })
          .from(cryovialTube)
          .all()
          .sort((a, b) => (a.position ?? '').localeCompare(b.position ?? '')),
        papers: db
          .select({ sublabel: paper.sublabel })
          .from(paper)
          .all()
          .sort((a, b) => (a.sublabel ?? '').localeCompare(b.sublabel ?? '')),
        staticWells: db
          .select({ position: staticWell.position })
          .from(staticWell)
          .all()
          .sort((a, b) => (a.position ?? '').localeCompare(b.position ?? '')),
        plates: db
          .select({ name: micronixPlate.name, barcode: micronixPlate.barcode })
          .from(micronixPlate)
          .all()
          .sort((a, b) => a.name.localeCompare(b.name)),
        cryoBoxes: db
          .select({ name: cryovialBox.name, barcode: cryovialBox.barcode })
          .from(cryovialBox)
          .all()
          .sort((a, b) => a.name.localeCompare(b.name)),
        boxes: db
          .select({ name: box.name })
          .from(box)
          .all()
          .sort((a, b) => a.name.localeCompare(b.name)),
        bags: db
          .select({ name: bag.name })
          .from(bag)
          .all()
          .sort((a, b) => a.name.localeCompare(b.name)),
        sheets: db
          .select({ name: sheet.name })
          .from(sheet)
          .all()
          .sort((a, b) => a.name.localeCompare(b.name)),
      }
    }

    const cases: Array<{
      containerType: BulkImportContainerType
      defaultStudyShortCode?: string
      csv: string
      collectionLocations?: Array<{
        type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'
        name: string
        locationPath: string
      }>
    }> = [
      {
        containerType: 'none',
        csv: [
          'study_short_code,subject_name,specimen_type_name,collection_date',
          'ALPHA,NO-CONT-1,Plasma,2025-06-01',
          'BETA,NO-CONT-2,DBS,2025-06-02',
        ].join('\n'),
      },
      {
        containerType: 'micronix_tube',
        defaultStudyShortCode: 'ALPHA',
        csv: [
          'study_short_code,subject_name,specimen_type_name,collection_date,plate_name,barcode,position,comment',
          ',MT-1,Plasma,2025-06-01,PLATE-01,MTBC-01,A1,first aliquot',
          'BETA,MT-2,DNA,2025-06-02,PLATE-NEW-MT,MTBC-02,B02,second aliquot',
        ].join('\n'),
        collectionLocations: [
          { type: 'micronix_plate', name: 'PLATE-NEW-MT', locationPath: 'Freezer 1 → Shelf A' },
        ],
      },
      {
        containerType: 'cryovial_tube',
        defaultStudyShortCode: 'ALPHA',
        csv: [
          'subject_name,specimen_type_name,collection_date,box_name,barcode,position,comment',
          'CV-1,Plasma,2025-06-01,CRYO-01,CVBC-01,A01,existing box',
          'CV-2,Plasma,2025-06-02,CRYO-NEW-01,,B03,new box no barcode',
        ].join('\n'),
        collectionLocations: [
          { type: 'cryovial_box', name: 'CRYO-NEW-01', locationPath: 'Freezer 1 → Shelf B' },
        ],
      },
      {
        containerType: 'paper',
        defaultStudyShortCode: 'ALPHA',
        csv: [
          'subject_name,specimen_type_name,collection_date,box_name,bag_name,sheet_name,sublabel,comment',
          'PP-1,DBS,2025-06-01,BOX-01,,Sheet-A,Spot-1,in existing box',
          'PP-1,DBS,2025-06-01,BOX-01,,Sheet-A,Spot-2,reuses specimen',
          'PP-2,DBS,2025-06-02,,BAG-NEW-01,Sheet-B,Spot-1,in new bag',
        ].join('\n'),
        collectionLocations: [
          { type: 'bag', name: 'BAG-NEW-01', locationPath: 'Freezer 1 → Shelf A' },
        ],
      },
      {
        containerType: 'static_well',
        defaultStudyShortCode: 'ALPHA',
        csv: [
          'subject_name,specimen_type_name,collection_date,plate_name,position,comment',
          'SW-1,DNA,2025-06-01,PLATE-01,C04,existing plate',
          'SW-2,Plasma,2025-06-02,PLATE-SW-NEW,D05,new plate',
        ].join('\n'),
        collectionLocations: [
          { type: 'micronix_plate', name: 'PLATE-SW-NEW', locationPath: 'Freezer 1 → Shelf B' },
        ],
      },
    ]

    for (const testCase of cases) {
      it(`imports ${testCase.containerType} template CSV identically to POST /api/imports/bulk-combined`, async () => {
        // 1. Run through MCP tools
        ctx = await setupMcpTest({
          mcpOptions: { publicOrigin: TEST_ORIGIN },
          seed: async ({ db }) => {
            await seedImportFixtures(db)
          },
        })

        const startRes = await ctx.client.callTool({
          name: 'start_import',
          arguments: {
            containerType: testCase.containerType,
            atomicMode: 'full_file',
            ...(testCase.defaultStudyShortCode
              ? { defaultStudyShortCode: testCase.defaultStudyShortCode }
              : {}),
          },
        })
        const { importId, uploadUrl } = parseToolJson(
          startRes as { content: Array<{ type: string; text?: string }> },
        ) as { importId: string; uploadUrl: string }

        expect((await uploadCsvToLink(ctx.app, uploadUrl, testCase.csv)).status).toBe(200)

        const valRes = parseToolJson(
          (await ctx.client.callTool({
            name: 'validate_import',
            arguments: {
              importId,
              ...(testCase.collectionLocations
                ? { collectionLocations: testCase.collectionLocations }
                : {}),
            },
          })) as { content: Array<{ type: string; text?: string }> },
        )
        expect(valRes.valid).toBe(true)

        const impRes = parseToolJson(
          (await ctx.client.callTool({
            name: 'import',
            arguments: {
              importId,
              ...(testCase.collectionLocations
                ? { collectionLocations: testCase.collectionLocations }
                : {}),
            },
          })) as { content: Array<{ type: string; text?: string }> },
        ) as { summary: Record<string, unknown> }

        const mcpSnapshot = snapshotOperationalRecords(ctx.db)

        // 2. Run the exact same CSV through the web import's route (POST /api/imports/bulk-combined)
        let webFixtures!: Awaited<ReturnType<typeof seedImportFixtures>>
        const webCtx = await setupAuthenticatedRouteTest({
          user: { email: 'web-member@test.com', role: 'member' },
          seed: async ({ db }) => {
            webFixtures = await seedImportFixtures(db)
          },
          mount: (app, { db }) => {
            app.route('/api/imports', createImportsRoutes(db))
          },
        })

        try {
          const webOverrides: BulkImportCollectionOverride[] = (
            testCase.collectionLocations ?? []
          ).map((entry) => ({
            type: entry.type,
            name: entry.name,
            locationId: entry.locationPath.includes('Shelf B')
              ? webFixtures.shelfB.id
              : webFixtures.shelfA.id,
          }))

          const mapped = mapBulkImportTemplateCsv(testCase.csv, {
            containerType: testCase.containerType,
            defaultStudyShortCode: testCase.defaultStudyShortCode,
            atomicMode: 'full_file',
            collections: webOverrides,
          })
          expect(mapped.ok).toBe(true)
          if (!mapped.ok) return

          const webRes = await webCtx.request('/api/imports/bulk-combined', {
            method: 'POST',
            json: mapped.importRequest,
          })
          expect(webRes.status).toBe(201)
          const webBody = (await webRes.json()) as { summary: Record<string, unknown> }

          expect(impRes.summary).toEqual(webBody.summary)
          expect(mcpSnapshot).toEqual(snapshotOperationalRecords(webCtx.db))
        } finally {
          webCtx.cleanup()
        }
      })
    }

    it('reuses an existing Specimen when adding another aliquot Container and reports template mapper errors', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      // First import creates SUB-REUSE + Plasma specimen + tube 1
      const firstStart = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: { containerType: 'micronix_tube', defaultStudyShortCode: 'ALPHA' },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }
      expect(
        (
          await uploadCsvToLink(
            ctx.app,
            firstStart.uploadUrl,
            'subject_name,specimen_type_name,collection_date,plate_name,barcode,position\nSUB-REUSE,Plasma,2025-07-01,PLATE-01,BC-701,A01',
          )
        ).status,
      ).toBe(200)
      await ctx.client.callTool({
        name: 'validate_import',
        arguments: { importId: firstStart.importId },
      })
      const firstImp = await ctx.client.callTool({
        name: 'import',
        arguments: { importId: firstStart.importId },
      })
      expect(firstImp.isError).not.toBe(true)

      // Second import for same Subject + SpecimenType + Date reuses the Specimen
      const secondStart = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: { containerType: 'micronix_tube', defaultStudyShortCode: 'ALPHA' },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }
      expect(
        (
          await uploadCsvToLink(
            ctx.app,
            secondStart.uploadUrl,
            'subject_name,specimen_type_name,collection_date,plate_name,barcode,position\nSUB-REUSE,Plasma,2025-07-01,PLATE-01,BC-702,A02',
          )
        ).status,
      ).toBe(200)

      const reuseVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId: secondStart.importId },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        valid: boolean
        summary: {
          subjectsCreated: number
          subjectsUpdated: number
          specimensCreated: number
          specimensReused: number
          containersCreated: number
        }
      }
      expect(reuseVal.valid).toBe(true)
      expect(reuseVal.summary.subjectsCreated).toBe(0)
      expect(reuseVal.summary.subjectsUpdated).toBe(1)
      expect(reuseVal.summary.specimensCreated).toBe(0)
      expect(reuseVal.summary.specimensReused).toBe(1)
      expect(reuseVal.summary.containersCreated).toBe(1)

      // Template mapper error (missing required barcode) still reports missingCollections
      const badTemplateStart = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: { containerType: 'micronix_tube', defaultStudyShortCode: 'ALPHA' },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }
      expect(
        (
          await uploadCsvToLink(
            ctx.app,
            badTemplateStart.uploadUrl,
            'subject_name,specimen_type_name,plate_name,barcode,position\nSUB-ERR,Plasma,PLATE-MISSING-TMPL,,A01',
          )
        ).status,
      ).toBe(200)
      const badTemplateVal = parseToolJson(
        (await ctx.client.callTool({
          name: 'validate_import',
          arguments: { importId: badTemplateStart.importId },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as {
        valid: boolean
        canImport: boolean
        missingCollections: Array<{ type: string; name?: string }>
        problemGroups: Array<{ kind: string; problems: Array<{ row?: number; column?: string }> }>
      }
      expect(badTemplateVal.valid).toBe(false)
      expect(badTemplateVal.canImport).toBe(false)
      expect(badTemplateVal.missingCollections).toEqual([
        { type: 'micronix_plate', name: 'PLATE-MISSING-TMPL' },
      ])
      const missingReq = badTemplateVal.problemGroups.find(
        (g) => g.kind === 'missing_required_value',
      )
      expect(missingReq).toBeDefined()
      expect(missingReq!.problems[0].row).toBe(2)
      expect(missingReq!.problems[0].column).toBe('barcode')
    })
  })

  describe('abandoned import cleanup and server instructions', () => {
    it('deletes an uploaded but never-imported file within the hour', async () => {
      let currentTime = new Date('2026-11-28T12:00:00.000Z')
      ctx = await setupMcpTest({
        mcpOptions: {
          publicOrigin: TEST_ORIGIN,
          now: () => currentTime,
        },
        seed: async ({ db }) => {
          await seedImportFixtures(db)
        },
      })

      // Upload TTL (30m) + cleanup sweep interval (5m) <= 60m
      expect(UPLOAD_TRANSFER_TTL_SECONDS + TRANSFER_CLEANUP_INTERVAL_MS / 1000).toBeLessThanOrEqual(
        3600,
      )

      const startPayload = parseToolJson(
        (await ctx.client.callTool({
          name: 'start_import',
          arguments: { containerType: 'none', defaultStudyShortCode: 'ALPHA' },
        })) as { content: Array<{ type: string; text?: string }> },
      ) as { importId: string; uploadUrl: string }

      const stagedPath = join(ctx.stagingDir, `${startPayload.importId}.bin`)
      expect(
        (
          await uploadCsvToLink(
            ctx.app,
            startPayload.uploadUrl,
            'subject_name,specimen_type_name\nABANDONED-1,Plasma',
          )
        ).status,
      ).toBe(200)
      expect(existsSync(stagedPath)).toBe(true)

      // Advance 35 minutes (past 30-minute TTL, within the hour) and run cleanup sweep
      currentTime = new Date(currentTime.getTime() + 35 * 60 * 1000)
      const pruned = await pruneExpiredTransfers(ctx.db, ctx.stagingDir, { now: currentTime })
      expect(pruned.prunedRows).toBe(1)
      expect(pruned.deletedFiles).toBe(1)
      expect(existsSync(stagedPath)).toBe(false)
      expect(
        ctx.db.select().from(transfers).where(eq(transfers.id, startPayload.importId)).get(),
      ).toBeUndefined()
    })

    it('delivers server instructions under 4,096 characters with import order and the three rules from #140', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
      })

      const instructions = ctx.client.getInstructions()
      expect(instructions).toBe(MCP_SERVER_INSTRUCTIONS)
      expect(MCP_SERVER_INSTRUCTIONS.length).toBeLessThan(4096)

      // Order of an import inside the Import workflow section
      const workflowIdx = MCP_SERVER_INSTRUCTIONS.indexOf('Import workflow')
      expect(workflowIdx).toBeGreaterThan(-1)
      const workflowSection = MCP_SERVER_INSTRUCTIONS.slice(workflowIdx)
      const idxDescribe = workflowSection.indexOf('describe_import_format')
      const idxStart = workflowSection.indexOf('start_import')
      const idxValidate = workflowSection.indexOf('validate_import')
      const idxImport = workflowSection.indexOf('call import')
      expect(idxDescribe).toBeGreaterThan(-1)
      expect(idxStart).toBeGreaterThan(idxDescribe)
      expect(idxValidate).toBeGreaterThan(idxStart)
      expect(idxImport).toBeGreaterThan(idxValidate)
      expect(workflowSection).toContain('collectionLocations')
      expect(workflowSection).toContain('create_location')

      // Three mandatory rules from #140 and reshaped copy naming guidance (D1)
      expect(MCP_SERVER_INSTRUCTIONS).toMatch(/never change the user's data/i)
      expect(MCP_SERVER_INSTRUCTIONS).toMatch(/never guess a Location/i)
      expect(MCP_SERVER_INSTRUCTIONS).toMatch(/show the user.*validation summary.*before.*import/i)
      expect(MCP_SERVER_INSTRUCTIONS).toMatch(/skippedSubjects.*per_subject/i)
      expect(workflowSection).toContain('freezer-run-nov.template.csv')
      expect(workflowSection).toMatch(/next to the original file/i)
      expect(workflowSection).toMatch(/tell the user where it was saved/i)
    })
  })
})
