import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, expect, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { parseCsv } from '@sampledb/contract'
import {
  cryovialTube,
  micronixTube,
  storageContainer,
  storageContainerTag,
  transfers,
} from '../../db/schema'
import { MCP_SERVER_INSTRUCTIONS } from '../../lib/mcp/instructions'
import {
  UPLOAD_TRANSFER_TTL_SECONDS,
  createDownloadTransfer,
  createUploadTransfer,
} from '../../lib/transfers/transfer-service'
import { createTestUser } from '../helpers/auth-helpers'
import {
  createTestCryovialBox,
  createTestLocation,
  createTestMicronixPlate,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageType,
  createTestStudy,
  createTestStudySubject,
  createTestTag,
  createTestUnit,
} from '../helpers/factories'
import { setupMcpTest, type McpTestContext } from '../helpers/mcp-test-client'

const TEST_ORIGIN = 'https://sampledb.lab.org'

function parseToolJson(result: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  const first = result.content[0]
  if (!first || first.type !== 'text' || !first.text) {
    throw new Error('Expected text content from MCP tool')
  }
  return JSON.parse(first.text) as Record<string, unknown>
}

async function seedFilterFixtures(db: McpTestContext['db']) {
  const storageType = await createTestStorageType(db, { name: 'Freezer', description: '-80C' })
  const unit = await createTestUnit(db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
  const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
  const dbs = await createTestSpecimenType(db, { name: 'DBS' })
  const tagQc = await createTestTag(db, { name: 'QC' })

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

  const subA1 = await createTestStudySubject(db, { studyId: studyA.id, name: 'SUB-A1' })
  const subA2 = await createTestStudySubject(db, { studyId: studyA.id, name: 'SUB-A2' })
  const subAEmpty = await createTestStudySubject(db, { studyId: studyA.id, name: 'SUB-EMPTY' })
  const subB1 = await createTestStudySubject(db, { studyId: studyB.id, name: 'SUB-B1' })

  // SUB-A1 has two collection dates: 2025-03-10 (Plasma, micronix) and 2025-06-15 (DBS, cryovial)
  const specA1Early = await createTestSpecimen(db, plasma.id, {
    studySubjectId: subA1.id,
    collectionDate: '2025-03-10',
  })
  const specA1Late = await createTestSpecimen(db, dbs.id, {
    studySubjectId: subA1.id,
    collectionDate: '2025-06-15',
  })
  // SUB-A2 has collection date 2025-03-12 (within +-3 days of 2025-03-10)
  const specA2 = await createTestSpecimen(db, plasma.id, {
    studySubjectId: subA2.id,
    collectionDate: '2025-03-12',
  })
  // SUB-B1 has two dates: 2025-04-01 and 2025-05-20
  const specB1April = await createTestSpecimen(db, plasma.id, {
    studySubjectId: subB1.id,
    collectionDate: '2025-04-01',
  })
  const specB1May = await createTestSpecimen(db, plasma.id, {
    studySubjectId: subB1.id,
    collectionDate: '2025-05-20',
  })

  const plateA = await createTestMicronixPlate(db, {
    name: 'PLATE-A',
    barcode: 'PL-A',
    locationId: shelfA.id,
  })
  const cryoBox = await createTestCryovialBox(db, {
    name: 'CRYO-B',
    barcode: 'CB-B',
    locationId: shelfA.id,
  })

  const [c1] = await db
    .insert(storageContainer)
    .values({
      specimenId: specA1Early.id,
      unitId: unit.id,
      totalQuantity: 100,
      remainingQuantity: 100,
    })
    .returning()
  await db.insert(micronixTube).values({
    id: c1.id,
    collectionId: plateA.id,
    barcode: '001001',
    position: 'A01',
  })
  await db.insert(storageContainerTag).values({
    storageContainerId: c1.id,
    tagId: tagQc.id,
  })

  const [c2] = await db
    .insert(storageContainer)
    .values({
      specimenId: specA1Late.id,
      unitId: unit.id,
      totalQuantity: 50,
      remainingQuantity: 50,
    })
    .returning()
  await db.insert(cryovialTube).values({
    id: c2.id,
    collectionId: cryoBox.id,
    barcode: 'CRYO-A1',
    position: 'A01',
  })

  const [c3] = await db
    .insert(storageContainer)
    .values({
      specimenId: specA2.id,
      unitId: unit.id,
      totalQuantity: 100,
      remainingQuantity: 100,
    })
    .returning()
  await db.insert(micronixTube).values({
    id: c3.id,
    collectionId: plateA.id,
    barcode: '001002',
    position: 'A02',
  })

  const [c4] = await db
    .insert(storageContainer)
    .values({
      specimenId: specB1April.id,
      unitId: unit.id,
      totalQuantity: 100,
      remainingQuantity: 100,
    })
    .returning()
  await db.insert(micronixTube).values({
    id: c4.id,
    collectionId: plateA.id,
    barcode: '002001',
    position: 'B01',
  })

  const [c5] = await db
    .insert(storageContainer)
    .values({
      specimenId: specB1May.id,
      unitId: unit.id,
      totalQuantity: 100,
      remainingQuantity: 100,
    })
    .returning()
  await db.insert(micronixTube).values({
    id: c5.id,
    collectionId: plateA.id,
    barcode: '002002',
    position: 'B02',
  })

  return { studyA, studyB, subA1, subA2, subAEmpty, subB1, c1, c2, c3, c4, c5, plasma, unit, shelfA }
}

describe('MCP upload_filter_file and Export filter file selection', () => {
  let ctx: McpTestContext | undefined

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = undefined
    }
  })

  describe('upload_filter_file tool registration and link issuance', () => {
    it('lists upload_filter_file for viewer, member, and admin and issues a 30-minute PUT upload link', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@test.com', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN, maxUploadBytes: 2048 },
      })

      const member = await createTestUser(ctx.db, {
        email: 'member@test.com',
        name: 'Member',
        password: 'password123',
        role: 'member',
      })
      const admin = await createTestUser(ctx.db, {
        email: 'admin@test.com',
        name: 'Admin',
        password: 'password123',
        role: 'admin',
      })
      const memberConn = await ctx.connectAs(member.id)
      const adminConn = await ctx.connectAs(admin.id)

      for (const client of [ctx.client, memberConn.client, adminConn.client]) {
        const listed = await client.listTools()
        const tool = listed.tools.find((t) => t.name === 'upload_filter_file')
        expect(tool).toBeDefined()
        expect(tool!.annotations?.readOnlyHint).toBe(true)
      }

      const result = await ctx.client.callTool({
        name: 'upload_filter_file',
        arguments: { fileName: 'cohort.csv' },
      })
      expect(result.isError).not.toBe(true)

      const payload = parseToolJson(result as { content: Array<{ type: string; text?: string }> })
      expect(typeof payload.filterFileRef).toBe('string')
      expect((payload.filterFileRef as string).startsWith('xfer_')).toBe(true)
      expect(typeof payload.uploadUrl).toBe('string')
      expect((payload.uploadUrl as string).startsWith(`${TEST_ORIGIN}/api/transfers/${payload.filterFileRef}/`)).toBe(true)
      expect(payload.method).toBe('PUT')
      expect(payload.maxUploadBytes).toBe(2048)
      expect(payload.expiresInSeconds).toBe(1800)
      expect(typeof payload.expiresAt).toBe('string')
      expect(result.structuredContent).toEqual(payload)

      expect(MCP_SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(4096)
      expect(MCP_SERVER_INSTRUCTIONS).toContain('upload_filter_file')
      expect(MCP_SERVER_INSTRUCTIONS).toContain('filterFileRef')
    })

    it('returns an error when PUBLIC_ORIGIN is not configured', async () => {
      ctx = await setupMcpTest({
        user: { email: 'no-origin@test.com', role: 'viewer' },
        mcpOptions: { publicOrigin: () => null },
      })

      const result = await ctx.client.callTool({
        name: 'upload_filter_file',
        arguments: {},
      })
      expect(result.isError).toBe(true)
      const text = (result.content as Array<{ text?: string }>)[0]?.text ?? ''
      expect(text).toMatch(/PUBLIC_ORIGIN/i)
    })
  })

  describe('Subject Export filter files', () => {
    it('selects the same Containers as an inline subject list with per-Subject dates across count, preview, and export', async () => {
      ctx = await setupMcpTest({
        user: { email: 'subjects-filter@test.com', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedFilterFixtures(db)
        },
      })

      // Issue upload link and upload a multi-study CSV with BOM, CRLF, alias headers,
      // exact collection_date (with dateTolerance), date_from/date_to range, undated subject, and missing subject
      const uploadCall = await ctx.client.callTool({
        name: 'upload_filter_file',
        arguments: { fileName: 'multi-study-filter.csv' },
      })
      expect(uploadCall.isError).not.toBe(true)
      const { filterFileRef, uploadUrl } = parseToolJson(
        uploadCall as { content: Array<{ type: string; text?: string }> },
      ) as { filterFileRef: string; uploadUrl: string }

      const csvBody =
        '\uFEFFStudy Short Code,Subject Name,Collection Date,Date From,Date To\r\n' +
        'ALPHA,SUB-A1,2025-03-10,,\r\n' +
        'ALPHA,SUB-A2,2025-03-10,,\r\n' +
        'ALPHA,SUB-EMPTY,,,\r\n' +
        'ALPHA,SUB-MISSING,,,\r\n' +
        'BETA,SUB-B1,,2025-03-25,2025-04-15\r\n'

      const putRes = await ctx.app.request(new URL(uploadUrl).pathname, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/csv; charset=utf-8' },
        body: csvBody,
      })
      expect(putRes.status).toBe(200)

      const inlineSelection = {
        kind: 'subjects' as const,
        subjects: [
          { studyShortCode: 'ALPHA', subjectName: 'SUB-A1', collectionDate: '2025-03-10' },
          { studyShortCode: 'ALPHA', subjectName: 'SUB-A2', collectionDate: '2025-03-10' },
          { studyShortCode: 'ALPHA', subjectName: 'SUB-EMPTY' },
          { studyShortCode: 'ALPHA', subjectName: 'SUB-MISSING' },
          { studyShortCode: 'BETA', subjectName: 'SUB-B1', dateFrom: '2025-03-25', dateTo: '2025-04-15' },
        ],
        dateTolerance: 3,
      }
      const fileSelection = {
        kind: 'subjects' as const,
        filterFileRef,
        dateTolerance: 3,
      }

      // 1. count_containers matches inline identically
      const [inlineCountRes, fileCountRes] = await Promise.all([
        ctx.client.callTool({ name: 'count_containers', arguments: { selection: inlineSelection } }),
        ctx.client.callTool({ name: 'count_containers', arguments: { selection: fileSelection } }),
      ])
      expect(inlineCountRes.isError).not.toBe(true)
      expect(fileCountRes.isError).not.toBe(true)
      const inlineCount = parseToolJson(inlineCountRes as { content: Array<{ type: string; text?: string }> })
      const fileCount = parseToolJson(fileCountRes as { content: Array<{ type: string; text?: string }> })
      expect(fileCount).toEqual(inlineCount)
      // Matches c1 (SUB-A1 2025-03-10), c3 (SUB-A2 2025-03-12 within +-3d), c4 (SUB-B1 2025-04-01 in range); excludes c2 (2025-06-15) and c5 (2025-05-20)
      expect(fileCount.count).toBe(3)

      // 2. preview_containers matches inline identically
      const [inlinePreviewRes, filePreviewRes] = await Promise.all([
        ctx.client.callTool({
          name: 'preview_containers',
          arguments: { selection: inlineSelection, columns: ['study_code', 'subject_name', 'barcode', 'collection_date'] },
        }),
        ctx.client.callTool({
          name: 'preview_containers',
          arguments: { selection: fileSelection, columns: ['study_code', 'subject_name', 'barcode', 'collection_date'] },
        }),
      ])
      expect(filePreviewRes.isError).not.toBe(true)
      const inlinePreview = parseToolJson(inlinePreviewRes as { content: Array<{ type: string; text?: string }> })
      const filePreview = parseToolJson(filePreviewRes as { content: Array<{ type: string; text?: string }> })
      expect(filePreview).toEqual(inlinePreview)

      // 3. export_containers downloads identical CSV rows and summary
      const [inlineExportRes, fileExportRes] = await Promise.all([
        ctx.client.callTool({
          name: 'export_containers',
          arguments: {
            selection: inlineSelection,
            format: 'csv',
            columns: ['study_code', 'subject_name', 'barcode', 'collection_date'],
          },
        }),
        ctx.client.callTool({
          name: 'export_containers',
          arguments: {
            selection: fileSelection,
            format: 'csv',
            columns: ['study_code', 'subject_name', 'barcode', 'collection_date'],
          },
        }),
      ])
      expect(fileExportRes.isError).not.toBe(true)
      const inlineExport = parseToolJson(inlineExportRes as { content: Array<{ type: string; text?: string }> })
      const fileExport = parseToolJson(fileExportRes as { content: Array<{ type: string; text?: string }> })
      expect(fileExport.rowCount).toBe(inlineExport.rowCount)
      expect(fileExport.summary).toEqual(inlineExport.summary)
      expect(fileExport.preview).toEqual(inlineExport.preview)

      const inlineCsvRes = await ctx.app.request(new URL(inlineExport.downloadUrl as string).pathname)
      const fileCsvRes = await ctx.app.request(new URL(fileExport.downloadUrl as string).pathname)
      expect(fileCsvRes.status).toBe(200)
      expect(parseCsv(await fileCsvRes.text())).toEqual(parseCsv(await inlineCsvRes.text()))
    })

    it('supports single-study subject CSV (subject_name only) with selection studyShortCode and lists exceeding 500 rows', async () => {
      ctx = await setupMcpTest({
        user: { email: 'single-study-filter@test.com', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedFilterFixtures(db)
        },
      })

      const uploadCall = await ctx.client.callTool({
        name: 'upload_filter_file',
        arguments: {},
      })
      const { filterFileRef, uploadUrl } = parseToolJson(
        uploadCall as { content: Array<{ type: string; text?: string }> },
      ) as { filterFileRef: string; uploadUrl: string }

      // > 500 entries (550 rows) — exceeds MAX_INLINE_SELECTION_ENTRIES
      const lines = ['subject_name,collection_date', 'SUB-A1,2025-03-10']
      for (let i = 1; i <= 549; i++) {
        lines.push(`SYNTHETIC-${i},`)
      }
      const putRes = await ctx.app.request(new URL(uploadUrl).pathname, {
        method: 'PUT',
        body: lines.join('\n'),
      })
      expect(putRes.status).toBe(200)

      const countRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            studyShortCode: 'ALPHA',
            filterFileRef,
          },
        },
      })
      expect(countRes.isError).not.toBe(true)
      const countPayload = parseToolJson(countRes as { content: Array<{ type: string; text?: string }> })
      expect(countPayload.count).toBe(1)
    })

    it('caps Export summary lists at 50 with counts and truncated flags for a 600-entry filter file, and puts download fields before preview/summary (A5)', async () => {
      ctx = await setupMcpTest({
        user: { email: 'cap-600@test.com', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          const { studyA, plasma, unit, shelfA } = await seedFilterFixtures(db)
          const capPlate = await createTestMicronixPlate(db, {
            name: 'PLATE-CAP',
            locationId: shelfA.id,
          })
          // Seed 60 subjects with containers and 60 subjects with no containers
          for (let i = 1; i <= 60; i++) {
            const withSubj = await createTestStudySubject(db, {
              studyId: studyA.id,
              name: `CAP-HIT-${String(i).padStart(3, '0')}`,
            })
            const spec = await createTestSpecimen(db, plasma.id, {
              studySubjectId: withSubj.id,
              collectionDate: '2025-03-10',
            })
            const [cont] = await db
              .insert(storageContainer)
              .values({
                specimenId: spec.id,
                unitId: unit.id,
                totalQuantity: 1,
                remainingQuantity: 1,
              })
              .returning()
            await db.insert(micronixTube).values({
              id: cont.id,
              collectionId: capPlate.id,
              barcode: `CAPBC-${String(i).padStart(4, '0')}`,
              position: `${String.fromCharCode(65 + Math.floor((i - 1) / 12))}${String(((i - 1) % 12) + 1).padStart(2, '0')}`,
            })

            await createTestStudySubject(db, {
              studyId: studyA.id,
              name: `CAP-EMPTY-${String(i).padStart(3, '0')}`,
            })
          }
        },
      })

      // 1. 600-entry subject filter file: 60 with results, 60 no results, 480 not found
      const subjUpload = parseToolJson(
        (await ctx.client.callTool({ name: 'upload_filter_file', arguments: {} })) as {
          content: Array<{ type: string; text?: string }>
        },
      ) as { filterFileRef: string; uploadUrl: string }

      const subjectLines = ['subject_name']
      for (let i = 1; i <= 60; i++) subjectLines.push(`CAP-HIT-${String(i).padStart(3, '0')}`)
      for (let i = 1; i <= 60; i++) subjectLines.push(`CAP-EMPTY-${String(i).padStart(3, '0')}`)
      for (let i = 1; i <= 480; i++) subjectLines.push(`CAP-MISS-${String(i).padStart(3, '0')}`)
      expect(subjectLines.length - 1).toBe(600)

      expect(
        (await ctx.app.request(new URL(subjUpload.uploadUrl).pathname, {
          method: 'PUT',
          body: subjectLines.join('\n'),
        })).status,
      ).toBe(200)

      const exportRes = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            studyShortCode: 'ALPHA',
            filterFileRef: subjUpload.filterFileRef,
          },
          format: 'csv',
        },
      })
      expect(exportRes.isError).not.toBe(true)
      const rawText = (exportRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? ''

      // Key ordering: downloadUrl, fileName, rowCount, expiresAt appear before preview and summary
      const idxDownloadUrl = rawText.indexOf('"downloadUrl"')
      const idxFileName = rawText.indexOf('"fileName"')
      const idxRowCount = rawText.indexOf('"rowCount"')
      const idxExpiresAt = rawText.indexOf('"expiresAt"')
      const idxPreview = rawText.indexOf('"preview"')
      const idxSummary = rawText.indexOf('"summary"')
      expect(idxDownloadUrl).toBeGreaterThan(-1)
      expect(idxFileName).toBeGreaterThan(-1)
      expect(idxRowCount).toBeGreaterThan(-1)
      expect(idxExpiresAt).toBeGreaterThan(-1)
      expect(idxDownloadUrl).toBeLessThan(idxPreview)
      expect(idxFileName).toBeLessThan(idxPreview)
      expect(idxRowCount).toBeLessThan(idxPreview)
      expect(idxExpiresAt).toBeLessThan(idxPreview)
      expect(idxPreview).toBeLessThan(idxSummary)

      const exportPayload = JSON.parse(rawText) as {
        rowCount: number
        summary: {
          studies: Array<{
            subjectsWithResults: Array<{ name: string; count: number }>
            subjectsWithResultsCount: number
            subjectsWithResultsTruncated: boolean
            subjectsNoResults: string[]
            subjectsNoResultsCount: number
            subjectsNoResultsTruncated: boolean
            subjectsNotFound: string[]
            subjectsNotFoundCount: number
            subjectsNotFoundTruncated: boolean
          }>
        }
      }
      expect(exportPayload.rowCount).toBe(60)
      const studySummary = exportPayload.summary.studies[0]!
      expect(studySummary.subjectsWithResults).toHaveLength(50)
      expect(studySummary.subjectsWithResultsCount).toBe(60)
      expect(studySummary.subjectsWithResultsTruncated).toBe(true)
      expect(studySummary.subjectsNoResults).toHaveLength(50)
      expect(studySummary.subjectsNoResultsCount).toBe(60)
      expect(studySummary.subjectsNoResultsTruncated).toBe(true)
      expect(studySummary.subjectsNotFound).toHaveLength(50)
      expect(studySummary.subjectsNotFoundCount).toBe(480)
      expect(studySummary.subjectsNotFoundTruncated).toBe(true)

      // 2. 600-entry barcode filter file: 60 found, 540 not found
      const bcUpload = parseToolJson(
        (await ctx.client.callTool({ name: 'upload_filter_file', arguments: {} })) as {
          content: Array<{ type: string; text?: string }>
        },
      ) as { filterFileRef: string; uploadUrl: string }

      const barcodeLines = ['barcode']
      for (let i = 1; i <= 60; i++) barcodeLines.push(`CAPBC-${String(i).padStart(4, '0')}`)
      for (let i = 1; i <= 540; i++) barcodeLines.push(`CAPBC-MISS-${String(i).padStart(4, '0')}`)
      expect(barcodeLines.length - 1).toBe(600)

      expect(
        (await ctx.app.request(new URL(bcUpload.uploadUrl).pathname, {
          method: 'PUT',
          body: barcodeLines.join('\n'),
        })).status,
      ).toBe(200)

      const bcCountRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'micronix_barcodes',
            filterFileRef: bcUpload.filterFileRef,
          },
        },
      })
      expect(bcCountRes.isError).not.toBe(true)
      const bcPayload = parseToolJson(
        bcCountRes as { content: Array<{ type: string; text?: string }> },
      ) as {
        count: number
        summary: {
          barcodesFound: string[]
          barcodesFoundCount: number
          barcodesFoundTruncated: boolean
          barcodesNotFound: string[]
          barcodesNotFoundCount: number
          barcodesNotFoundTruncated: boolean
        }
      }
      expect(bcPayload.count).toBe(60)
      expect(bcPayload.summary.barcodesFound).toHaveLength(50)
      expect(bcPayload.summary.barcodesFoundCount).toBe(60)
      expect(bcPayload.summary.barcodesFoundTruncated).toBe(true)
      expect(bcPayload.summary.barcodesNotFound).toHaveLength(50)
      expect(bcPayload.summary.barcodesNotFoundCount).toBe(540)
      expect(bcPayload.summary.barcodesNotFoundTruncated).toBe(true)
    })
  })

  describe('Barcode Export filter files and replacement', () => {
    it('selects the same Containers as an inline barcode list across count, preview, and export, and reflects re-uploaded replacements', async () => {
      ctx = await setupMcpTest({
        user: { email: 'barcode-filter@test.com', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedFilterFixtures(db)
        },
      })

      const uploadCall = await ctx.client.callTool({
        name: 'upload_filter_file',
        arguments: { fileName: 'barcodes.csv' },
      })
      const { filterFileRef, uploadUrl } = parseToolJson(
        uploadCall as { content: Array<{ type: string; text?: string }> },
      ) as { filterFileRef: string; uploadUrl: string }
      const uploadPath = new URL(uploadUrl).pathname

      // First upload uses alias header "Container Barcode" and includes a missing barcode
      const put1 = await ctx.app.request(uploadPath, {
        method: 'PUT',
        body: 'Container Barcode\r\n001001\r\n002001\r\nNOT-A-TUBE\r\n',
      })
      expect(put1.status).toBe(200)

      const inlineSelection = {
        kind: 'micronix_barcodes' as const,
        barcodes: ['001001', '002001', 'NOT-A-TUBE'],
      }
      const fileSelection = {
        kind: 'micronix_barcodes' as const,
        filterFileRef,
      }

      const [inlineCountRes, fileCountRes] = await Promise.all([
        ctx.client.callTool({ name: 'count_containers', arguments: { selection: inlineSelection } }),
        ctx.client.callTool({ name: 'count_containers', arguments: { selection: fileSelection } }),
      ])
      expect(fileCountRes.isError).not.toBe(true)
      const inlineCount = parseToolJson(inlineCountRes as { content: Array<{ type: string; text?: string }> })
      const fileCount = parseToolJson(fileCountRes as { content: Array<{ type: string; text?: string }> })
      expect(fileCount).toEqual(inlineCount)
      expect(fileCount.count).toBe(2)

      const [inlinePreviewRes, filePreviewRes] = await Promise.all([
        ctx.client.callTool({
          name: 'preview_containers',
          arguments: { selection: inlineSelection, columns: ['barcode', 'subject_name', 'position'] },
        }),
        ctx.client.callTool({
          name: 'preview_containers',
          arguments: { selection: fileSelection, columns: ['barcode', 'subject_name', 'position'] },
        }),
      ])
      expect(filePreviewRes.isError).not.toBe(true)
      expect(parseToolJson(filePreviewRes as { content: Array<{ type: string; text?: string }> })).toEqual(
        parseToolJson(inlinePreviewRes as { content: Array<{ type: string; text?: string }> }),
      )

      const [inlineExportRes, fileExportRes] = await Promise.all([
        ctx.client.callTool({
          name: 'export_containers',
          arguments: {
            selection: inlineSelection,
            format: 'csv',
            columns: ['barcode', 'subject_name', 'position'],
          },
        }),
        ctx.client.callTool({
          name: 'export_containers',
          arguments: {
            selection: fileSelection,
            format: 'csv',
            columns: ['barcode', 'subject_name', 'position'],
          },
        }),
      ])
      expect(fileExportRes.isError).not.toBe(true)
      const inlineExport = parseToolJson(inlineExportRes as { content: Array<{ type: string; text?: string }> })
      const fileExport = parseToolJson(fileExportRes as { content: Array<{ type: string; text?: string }> })
      expect(fileExport.rowCount).toBe(2)
      expect(fileExport.summary).toEqual(inlineExport.summary)

      const inlineCsv = parseCsv(await (await ctx.app.request(new URL(inlineExport.downloadUrl as string).pathname)).text())
      const fileCsv = parseCsv(await (await ctx.app.request(new URL(fileExport.downloadUrl as string).pathname)).text())
      expect(fileCsv).toEqual(inlineCsv)

      // Uploading again to the same uploadUrl replaces the file; the same filterFileRef now selects the new list
      const put2 = await ctx.app.request(uploadPath, {
        method: 'PUT',
        body: 'barcode\n001002\n',
      })
      expect(put2.status).toBe(200)

      const replacedCountRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: fileSelection },
      })
      expect(replacedCountRes.isError).not.toBe(true)
      const replacedCount = parseToolJson(replacedCountRes as { content: Array<{ type: string; text?: string }> })
      expect(replacedCount.count).toBe(1)
      expect((replacedCount.summary as { barcodesFound: string[] }).barcodesFound).toEqual(['001002'])
    })
  })

  describe('Reference ownership, expiry, and validation errors', () => {
    it('refuses a reference belonging to another user or another connection of the same user', async () => {
      ctx = await setupMcpTest({
        user: { email: 'owner@test.com', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedFilterFixtures(db)
        },
      })

      const otherUser = await createTestUser(ctx.db, {
        email: 'other@test.com',
        name: 'Other User',
        password: 'password123',
        role: 'viewer',
      })
      const otherUserConn = await ctx.connectAs(otherUser.id)
      const sameUserOtherConn = await ctx.connectAs(ctx.user.id, { clientName: 'Second Device' })

      const uploadCall = await ctx.client.callTool({
        name: 'upload_filter_file',
        arguments: {},
      })
      const { filterFileRef, uploadUrl } = parseToolJson(
        uploadCall as { content: Array<{ type: string; text?: string }> },
      ) as { filterFileRef: string; uploadUrl: string }
      const putRes = await ctx.app.request(new URL(uploadUrl).pathname, {
        method: 'PUT',
        body: 'barcode\n001001\n',
      })
      expect(putRes.status).toBe(200)

      // Another user cannot use this reference in count, preview, or export
      for (const toolName of ['count_containers', 'preview_containers', 'export_containers'] as const) {
        const res = await otherUserConn.client.callTool({
          name: toolName,
          arguments: { selection: { kind: 'micronix_barcodes', filterFileRef } },
        })
        expect(res.isError).toBe(true)
      }

      // Another connection of the SAME user also cannot use this reference
      const secondConnRes = await sameUserOtherConn.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', filterFileRef } },
      })
      expect(secondConnRes.isError).toBe(true)

      // The original owner connection still succeeds
      const ownerRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', filterFileRef } },
      })
      expect(ownerRes.isError).not.toBe(true)
      expect(parseToolJson(ownerRes as { content: Array<{ type: string; text?: string }> }).count).toBe(1)
    })

    it('refuses an expired reference after 30 minutes and removes its staged file', async () => {
      let now = new Date('2026-11-28T12:00:00.000Z')
      ctx = await setupMcpTest({
        user: { email: 'expiring-ref@test.com', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN, now: () => now },
        seed: async ({ db }) => {
          await seedFilterFixtures(db)
        },
      })

      const uploadCall = await ctx.client.callTool({
        name: 'upload_filter_file',
        arguments: {},
      })
      const { filterFileRef, uploadUrl } = parseToolJson(
        uploadCall as { content: Array<{ type: string; text?: string }> },
      ) as { filterFileRef: string; uploadUrl: string }

      const putRes = await ctx.app.request(new URL(uploadUrl).pathname, {
        method: 'PUT',
        body: 'barcode\n001001\n',
      })
      expect(putRes.status).toBe(200)

      const row = await ctx.db.select().from(transfers).where(eq(transfers.id, filterFileRef)).get()
      const stagedPath = join(ctx.stagingDir, row!.storageKey)
      expect(existsSync(stagedPath)).toBe(true)

      // Advance past 30 minutes
      now = new Date(now.getTime() + UPLOAD_TRANSFER_TTL_SECONDS * 1000)

      const expiredRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', filterFileRef } },
      })
      expect(expiredRes.isError).toBe(true)
      const text = (expiredRes.content as Array<{ text?: string }>)[0]?.text ?? ''
      expect(text).toMatch(/expired/i)
      expect(existsSync(stagedPath)).toBe(false)
    })

    it('refuses unuploaded, wrong-purpose, download, mutually-exclusive, and malformed filter references', async () => {
      ctx = await setupMcpTest({
        user: { email: 'errors-filter@test.com', role: 'member' },
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedFilterFixtures(db)
        },
      })

      // 1. Reference before any file is uploaded
      const uploadCall = await ctx.client.callTool({
        name: 'upload_filter_file',
        arguments: {},
      })
      const { filterFileRef, uploadUrl } = parseToolJson(
        uploadCall as { content: Array<{ type: string; text?: string }> },
      ) as { filterFileRef: string; uploadUrl: string }
      const uploadPath = new URL(uploadUrl).pathname

      const notUploadedRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', filterFileRef } },
      })
      expect(notUploadedRes.isError).toBe(true)
      expect((notUploadedRes.content as Array<{ text?: string }>)[0]?.text).toMatch(/No file has been uploaded/i)

      // 2. Transfer created for a different purpose (bulk_import) or direction (download) is refused
      const importTransfer = await createUploadTransfer(ctx.db, {
        publicOrigin: TEST_ORIGIN,
        userId: ctx.user.id,
        connectedAppId: ctx.connection.connectionId,
        purpose: 'bulk_import',
      })
      await ctx.app.request(new URL(importTransfer.url).pathname, {
        method: 'PUT',
        body: 'barcode\n001001\n',
      })
      const wrongPurposeRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', filterFileRef: importTransfer.id } },
      })
      expect(wrongPurposeRes.isError).toBe(true)

      const downloadTransfer = await createDownloadTransfer(ctx.db, {
        stagingDir: ctx.stagingDir,
        publicOrigin: TEST_ORIGIN,
        userId: ctx.user.id,
        connectedAppId: ctx.connection.connectionId,
        purpose: 'export_containers',
        fileName: 'out.csv',
        contentType: 'text/csv; charset=utf-8',
        content: 'barcode\n001001\n',
      })
      const wrongDirectionRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', filterFileRef: downloadTransfer.id } },
      })
      expect(wrongDirectionRes.isError).toBe(true)

      // 3. Mutual exclusivity checks (both inline + file, or neither)
      const bothSubjects = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'subjects',
            subjects: [{ studyShortCode: 'ALPHA', subjectName: 'SUB-A1' }],
            filterFileRef,
          },
        },
      })
      expect(bothSubjects.isError).toBe(true)

      const neitherSubjects = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'subjects' } },
      })
      expect(neitherSubjects.isError).toBe(true)

      const bothBarcodes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: {
          selection: {
            kind: 'micronix_barcodes',
            barcodes: ['001001'],
            filterFileRef,
          },
        },
      })
      expect(bothBarcodes.isError).toBe(true)

      const neitherBarcodes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes' } },
      })
      expect(neitherBarcodes.isError).toBe(true)

      // 4. Malformed CSV (missing required column) and unknown Study code (with closest matches)
      await ctx.app.request(uploadPath, {
        method: 'PUT',
        body: 'subject_name\nSUB-A1\n',
      })
      const missingStudyCol = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'subjects', filterFileRef } },
      })
      expect(missingStudyCol.isError).toBe(true)
      expect((missingStudyCol.content as Array<{ text?: string }>)[0]?.text).toMatch(/study_short_code/i)

      const wrongKindBarcode = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', filterFileRef } },
      })
      expect(wrongKindBarcode.isError).toBe(true)
      expect((wrongKindBarcode.content as Array<{ text?: string }>)[0]?.text).toMatch(/barcode/i)

      // Unknown Study short code in CSV fails with closest matches
      await ctx.app.request(uploadPath, {
        method: 'PUT',
        body: 'study_short_code,subject_name\nALPHX,SUB-A1\n',
      })
      const unknownStudyRes = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'subjects', filterFileRef } },
      })
      expect(unknownStudyRes.isError).toBe(true)
      expect((unknownStudyRes.content as Array<{ text?: string }>)[0]?.text).toContain('ALPHA')

      // Invalid UTF-8 bytes are refused cleanly
      await ctx.app.request(uploadPath, {
        method: 'PUT',
        body: new Uint8Array([0xff, 0xfe, 0x00, 0x80]),
      })
      const invalidUtf8Res = await ctx.client.callTool({
        name: 'count_containers',
        arguments: { selection: { kind: 'micronix_barcodes', filterFileRef } },
      })
      expect(invalidUtf8Res.isError).toBe(true)
      expect((invalidUtf8Res.content as Array<{ text?: string }>)[0]?.text).toMatch(/UTF-8/i)
    })
  })
})
