import { describe, it, expect, afterEach } from 'vitest'
import * as XLSX from 'xlsx'
import { parseCsv } from '@sampledb/contract'
import {
  cryovialTube,
  micronixTube,
  paper,
  storageContainer,
  storageContainerTag,
} from '../../db/schema'
import { MCP_SERVER_INSTRUCTIONS } from '../../lib/mcp/instructions'
import { setExportConfigurations } from '../../lib/settings'
import {
  createTestBag,
  createTestBox,
  createTestCryovialBox,
  createTestLocation,
  createTestMicronixPlate,
  createTestSheet,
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

async function seedExportFixtures(db: McpTestContext['db']) {
  const storageType = await createTestStorageType(db, { name: 'Freezer', description: '-80C' })
  const unit = await createTestUnit(db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
  const plasma = await createTestSpecimenType(db, { name: 'Plasma' })
  const dbs = await createTestSpecimenType(db, { name: 'DBS' })
  const tagQc = await createTestTag(db, { name: 'QC' })
  const tagPriority = await createTestTag(db, { name: 'Priority' })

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
    title: 'Malaria Cohort Alpha',
    shortCode: 'ALPHA',
    leadPerson: 'Dr. Alpha',
  })
  const studyB = await createTestStudy(db, {
    title: 'Malaria Cohort Beta',
    shortCode: 'BETA',
    leadPerson: 'Dr. Beta',
  })

  // Include a formula-shaped subject name to verify CSV formula neutralization
  const subA1 = await createTestStudySubject(db, { studyId: studyA.id, name: 'SUB-A1' })
  const subA2 = await createTestStudySubject(db, { studyId: studyA.id, name: '=HYPERLINK("http://evil")' })
  const subAEmpty = await createTestStudySubject(db, { studyId: studyA.id, name: 'SUB-NO-CONTAINERS' })
  const subB1 = await createTestStudySubject(db, { studyId: studyB.id, name: 'SUB-B1' })

  const specA1Early = await createTestSpecimen(db, plasma.id, {
    studySubjectId: subA1.id,
    collectionDate: '2025-03-10',
  })
  const specA1Late = await createTestSpecimen(db, dbs.id, {
    studySubjectId: subA1.id,
    collectionDate: '2025-06-15',
  })
  const specA2 = await createTestSpecimen(db, plasma.id, {
    studySubjectId: subA2.id,
    collectionDate: '2025-03-12',
  })
  const specB1 = await createTestSpecimen(db, plasma.id, {
    studySubjectId: subB1.id,
    collectionDate: '2025-04-01',
  })

  const plateA = await createTestMicronixPlate(db, {
    name: 'PLATE-A',
    barcode: 'PL-A',
    locationId: shelfA.id,
  })
  const cryoBox = await createTestCryovialBox(db, {
    name: 'CRYO-B',
    barcode: 'CB-B',
    locationId: shelfB.id,
  })
  const paperBox = await createTestBox(db, { name: 'BOX-A', locationId: shelfA.id })
  const paperSheet = await createTestSheet(db, { name: 'SHEET-1', boxId: paperBox.id })
  const paperBag = await createTestBag(db, { name: 'BAG-B', locationId: shelfB.id })
  expect(paperBag).toBeDefined()

  // Container 1: micronix tube with leading-zero barcode in Shelf A, tagged QC + Priority
  const [c1] = await db
    .insert(storageContainer)
    .values({
      specimenId: specA1Early.id,
      totalQuantity: 100,
      remainingQuantity: 80,
      unitId: unit.id,
      comment: '+1+1',
      created: '2025-03-11 10:00:00',
    })
    .returning()
  await db.insert(micronixTube).values({
    id: c1.id,
    collectionId: plateA.id,
    barcode: '00012345',
    position: 'A01',
  })
  await db.insert(storageContainerTag).values([
    { storageContainerId: c1.id, tagId: tagQc.id },
    { storageContainerId: c1.id, tagId: tagPriority.id },
  ])

  // Container 2: paper container in Shelf A, DBS, negative remainingQuantity not possible so test comment with -131 vs -cmd
  const [c2] = await db
    .insert(storageContainer)
    .values({
      specimenId: specA1Late.id,
      totalQuantity: 5,
      remainingQuantity: 5,
      unitId: unit.id,
      comment: '-131',
      created: '2025-06-16 10:00:00',
    })
    .returning()
  await db.insert(paper).values({
    id: c2.id,
    sheetId: paperSheet.id,
    sublabel: 'SPOT-1',
  })
  await db.insert(storageContainerTag).values({ storageContainerId: c2.id, tagId: tagQc.id })

  // Container 3: micronix tube for formula-named subject in Shelf A
  const [c3] = await db
    .insert(storageContainer)
    .values({
      specimenId: specA2.id,
      totalQuantity: 50,
      remainingQuantity: 25,
      unitId: unit.id,
      comment: '@SUM(A1:A2)',
      created: '2025-03-13 10:00:00',
    })
    .returning()
  await db.insert(micronixTube).values({
    id: c3.id,
    collectionId: plateA.id,
    barcode: '00099999',
    position: 'B02',
  })

  // Container 4: cryovial in Study B on Shelf B
  const [c4] = await db
    .insert(storageContainer)
    .values({
      specimenId: specB1.id,
      totalQuantity: 200,
      remainingQuantity: 150,
      unitId: unit.id,
      created: '2025-04-02 10:00:00',
    })
    .returning()
  await db.insert(cryovialTube).values({
    id: c4.id,
    collectionId: cryoBox.id,
    barcode: 'CRYO-001',
    position: 'C03',
  })

  return {
    studyA,
    studyB,
    subA1,
    subA2,
    subAEmpty,
    subB1,
    c1,
    c2,
    c3,
    c4,
  }
}

describe('MCP export tools & download links', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  async function downloadFromToolUrl(downloadUrl: string): Promise<Response> {
    const parsed = new URL(downloadUrl)
    expect(parsed.origin).toBe(TEST_ORIGIN)
    // Follow link through in-process app with NO cookie and NO Authorization header
    return ctx!.app.request(parsed.pathname)
  }

  describe('export_containers (study selection, all formats, CSV conventions & formula neutralization)', () => {
    it('exports a Study selection as CSV with BOM, CRLF, formula neutralization, summary, and preview', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      const result = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'ALPHA',
          },
          format: 'csv',
          columns: ['study_code', 'subject_name', 'barcode', 'comment'],
          previewLimit: 2,
        },
      })

      expect(result.isError).not.toBe(true)
      const data = parseToolJson(result as never)
      expect(data.format).toBe('csv')
      expect(data.rowCount).toBe(3)
      expect(data.columns).toEqual(['study_code', 'subject_name', 'barcode', 'comment'])
      expect(Array.isArray(data.preview)).toBe(true)
      expect((data.preview as unknown[]).length).toBe(2)
      expect(data.previewTruncated).toBe(true)
      expect(data.summary).toMatchObject({
        totalContainers: 3,
        study: { shortCode: 'ALPHA', title: 'Malaria Cohort Alpha' },
      })
      expect(typeof data.downloadUrl).toBe('string')
      expect(data.expiresInSeconds).toBe(600)
      expect(String(data.fileName)).toMatch(/^study_ALPHA_export_.*\.csv$/)

      const downloadRes = await downloadFromToolUrl(String(data.downloadUrl))
      expect(downloadRes.status).toBe(200)
      expect(downloadRes.headers.get('content-type')).toBe('text/csv; charset=utf-8')
      expect(downloadRes.headers.get('content-disposition')).toContain(String(data.fileName))

      const rawBytes = Buffer.from(await downloadRes.arrayBuffer())
      // UTF-8 BOM
      expect(rawBytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
      const rawText = rawBytes.toString('utf8')
      // CRLF line endings
      expect(rawText).toContain('\r\n')

      const rows = parseCsv(rawText)
      expect(rows[0]).toEqual(['study_code', 'subject_name', 'barcode', 'comment'])
      expect(rows.length).toBe(4) // header + 3 data rows

      const bySubject = new Map(rows.slice(1).map((r) => [r[1], r]))
      // Formula-starting text cells are neutralized with leading apostrophe
      expect(bySubject.get(`'=HYPERLINK("http://evil")`)?.[3]).toBe(`'@SUM(A1:A2)`)
      // +1+1 is neutralized
      const subA1Rows = rows.slice(1).filter((r) => r[1] === 'SUB-A1')
      expect(subA1Rows.map((r) => r[3]).sort()).toEqual([`'+1+1`, '-131'])
      // Numeric negative string "-131" is NOT neutralized
      expect(subA1Rows.some((r) => r[3] === '-131')).toBe(true)
    })

    it('exports a filtered Study selection (Location, specimenTypes, tags) as XLSX preserving identifier text cells', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      const result = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'ALPHA',
            filters: {
              locationPath: 'Freezer 1 → Shelf A',
              specimenTypes: ['Plasma'],
              tags: ['QC', 'Priority'],
            },
          },
          format: 'xlsx',
          columns: ['barcode', 'subject_name', 'location_path'],
        },
      })

      expect(result.isError).not.toBe(true)
      const data = parseToolJson(result as never)
      expect(data.format).toBe('xlsx')
      expect(data.rowCount).toBe(1)
      expect(String(data.fileName)).toMatch(/\.xlsx$/)

      const downloadRes = await downloadFromToolUrl(String(data.downloadUrl))
      expect(downloadRes.status).toBe(200)
      expect(downloadRes.headers.get('content-type')).toBe(
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      )

      const buf = Buffer.from(await downloadRes.arrayBuffer())
      const wb = XLSX.read(buf, { type: 'buffer' })
      const ws = wb.Sheets['Containers']
      expect(ws).toBeDefined()
      // Identifier column barcode keeps leading zeros as text cell
      expect(ws['A2']?.t).toBe('s')
      expect(ws['A2']?.v).toBe('00012345')
      expect(ws['B2']?.v).toBe('SUB-A1')
      expect(ws['C2']?.v).toBe('Freezer 1 → Shelf A')
    })

    it('exports a Study selection as JSON keeping null columns on every row', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      const result = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: {
            kind: 'study',
            studyShortCode: 'ALPHA',
            filters: { containerTypes: ['paper'] },
          },
          format: 'json',
          columns: ['subject_name', 'sublabel', 'barcode', 'position'],
        },
      })

      expect(result.isError).not.toBe(true)
      const data = parseToolJson(result as never)
      expect(data.format).toBe('json')
      expect(data.rowCount).toBe(1)

      const downloadRes = await downloadFromToolUrl(String(data.downloadUrl))
      expect(downloadRes.status).toBe(200)
      expect(downloadRes.headers.get('content-type')).toBe('application/json; charset=utf-8')
      const body = (await downloadRes.json()) as {
        export_metadata: { study: string; count: number }
        containers: Array<Record<string, unknown>>
      }
      expect(body.export_metadata.study).toBe('ALPHA')
      expect(body.export_metadata.count).toBe(1)
      expect(body.containers).toEqual([
        { subject_name: 'SUB-A1', sublabel: 'SPOT-1', barcode: null, position: null },
      ])
    })
  })

  describe('export_containers (subjects and micronix_barcodes selections & column configurations)', () => {
    it('exports a multi-study subjects selection with per-subject dates, dateTolerance, and Export summary across CSV, XLSX, JSON', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      const selection = {
        kind: 'subjects' as const,
        subjects: [
          { studyShortCode: 'ALPHA', subjectName: 'SUB-A1', collectionDate: '2025-03-11' },
          { studyShortCode: 'ALPHA', subjectName: 'SUB-NO-CONTAINERS' },
          { studyShortCode: 'ALPHA', subjectName: 'SUB-MISSING' },
          { studyShortCode: 'BETA', subjectName: 'SUB-B1', dateFrom: '2025-03-20', dateTo: '2025-04-05' },
        ],
        dateTolerance: 2,
      }

      for (const format of ['csv', 'xlsx', 'json'] as const) {
        const result = await ctx.client.callTool({
          name: 'export_containers',
          arguments: {
            selection,
            format,
            columns: ['study_code', 'subject_name', 'barcode'],
          },
        })

        expect(result.isError).not.toBe(true)
        const data = parseToolJson(result as never)
        expect(data.rowCount).toBe(2) // SUB-A1 (within +/-2d of 2025-03-11 -> 2025-03-10) + SUB-B1
        expect(data.summary).toMatchObject({
          totalContainers: 2,
          studies: [
            {
              studyShortCode: 'ALPHA',
              containers: 1,
              subjectsWithResults: [{ name: 'SUB-A1', count: 1 }],
              subjectsNoResults: ['SUB-NO-CONTAINERS'],
              subjectsNotFound: ['SUB-MISSING'],
            },
            {
              studyShortCode: 'BETA',
              containers: 1,
              subjectsWithResults: [{ name: 'SUB-B1', count: 1 }],
              subjectsNoResults: [],
              subjectsNotFound: [],
            },
          ],
        })

        const downloadRes = await downloadFromToolUrl(String(data.downloadUrl))
        expect(downloadRes.status).toBe(200)

        if (format === 'csv') {
          const rows = parseCsv(Buffer.from(await downloadRes.arrayBuffer()).toString('utf8'))
          expect(rows.slice(1).map((r) => r[2]).sort()).toEqual(['00012345', 'CRYO-001'])
        } else if (format === 'xlsx') {
          const wb = XLSX.read(Buffer.from(await downloadRes.arrayBuffer()), { type: 'buffer' })
          const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['Containers'])
          expect(rows.map((r) => String(r.barcode)).sort()).toEqual(['00012345', 'CRYO-001'])
        } else {
          const parsed = (await downloadRes.json()) as { containers: Array<{ barcode: string }> }
          expect(parsed.containers.map((c) => c.barcode).sort()).toEqual(['00012345', 'CRYO-001'])
        }
      }
    })

    it('exports a micronix_barcodes selection across CSV, XLSX, and JSON with found/not-found summary', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      for (const format of ['csv', 'xlsx', 'json'] as const) {
        const result = await ctx.client.callTool({
          name: 'export_containers',
          arguments: {
            selection: {
              kind: 'micronix_barcodes',
              barcodes: ['00012345', 'MISSING-BC'],
            },
            format,
            columns: ['barcode', 'position'],
          },
        })

        expect(result.isError).not.toBe(true)
        const data = parseToolJson(result as never)
        expect(data.rowCount).toBe(1)
        expect(data.summary).toEqual({
          totalContainers: 1,
          archivedCount: 0,
          barcodesFound: ['00012345'],
          barcodesFoundCount: 1,
          barcodesFoundTruncated: false,
          barcodesNotFound: ['MISSING-BC'],
          barcodesNotFoundCount: 1,
          barcodesNotFoundTruncated: false,
        })

        const downloadRes = await downloadFromToolUrl(String(data.downloadUrl))
        expect(downloadRes.status).toBe(200)
        if (format === 'csv') {
          const rows = parseCsv(Buffer.from(await downloadRes.arrayBuffer()).toString('utf8'))
          expect(rows).toEqual([
            ['barcode', 'position'],
            ['00012345', 'A01'],
          ])
        } else if (format === 'xlsx') {
          const wb = XLSX.read(Buffer.from(await downloadRes.arrayBuffer()), { type: 'buffer' })
          const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['Containers'])
          expect(rows).toEqual([{ barcode: '00012345', position: 'A01' }])
        } else {
          const parsed = (await downloadRes.json()) as { containers: Array<Record<string, unknown>> }
          expect(parsed.containers).toEqual([{ barcode: '00012345', position: 'A01' }])
        }
      }
    })

    it('uses named Export configurations and user default configurations', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db, user }) => {
          await seedExportFixtures(db)
          await setExportConfigurations(
            db,
            {
              configurations: [
                {
                  name: 'Shared Default',
                  columns: ['barcode', 'sublabel', 'study_code'],
                  isDefault: true,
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
                  name: 'My Minimal',
                  columns: ['barcode', 'sublabel', 'subject_name'],
                  isDefault: false,
                },
              ],
            },
            user.id,
          )
        },
      })

      // Named personal config
      const namedRes = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: { kind: 'micronix_barcodes', barcodes: ['00012345'] },
          format: 'csv',
          configurationName: 'My Minimal',
        },
      })
      expect(namedRes.isError).not.toBe(true)
      const namedData = parseToolJson(namedRes as never)
      expect(namedData.configurationName).toBe('My Minimal')
      expect(namedData.columns).toEqual(['barcode', 'sublabel', 'subject_name'])
      const namedDownload = await downloadFromToolUrl(String(namedData.downloadUrl))
      expect(parseCsv(Buffer.from(await namedDownload.arrayBuffer()).toString('utf8'))[0]).toEqual([
        'barcode',
        'sublabel',
        'subject_name',
      ])

      // Omitted columns + configurationName applies default config
      const defaultRes = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: { kind: 'micronix_barcodes', barcodes: ['00012345'] },
          format: 'csv',
        },
      })
      expect(defaultRes.isError).not.toBe(true)
      const defaultData = parseToolJson(defaultRes as never)
      expect(defaultData.configurationName).toBe('Shared Default')
      expect(defaultData.columns).toEqual(['barcode', 'sublabel', 'study_code'])
      const defaultDownload = await downloadFromToolUrl(String(defaultData.downloadUrl))
      expect(
        parseCsv(Buffer.from(await defaultDownload.arrayBuffer()).toString('utf8'))[0],
      ).toEqual(['barcode', 'sublabel', 'study_code'])
    })

    it('writes a valid header-only CSV when 0 containers match', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      const result = await ctx.client.callTool({
        name: 'export_containers',
        arguments: {
          selection: { kind: 'micronix_barcodes', barcodes: ['NO-SUCH-BARCODE'] },
          format: 'csv',
          columns: ['barcode', 'subject_name'],
        },
      })
      expect(result.isError).not.toBe(true)
      const data = parseToolJson(result as never)
      expect(data.rowCount).toBe(0)
      expect(data.preview).toEqual([])

      const downloadRes = await downloadFromToolUrl(String(data.downloadUrl))
      expect(downloadRes.status).toBe(200)
      const rawBytes = Buffer.from(await downloadRes.arrayBuffer())
      expect(rawBytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
      expect(parseCsv(rawBytes.toString('utf8'))).toEqual([['barcode', 'subject_name']])
    })
  })

  describe('export_specimens and export_inventory', () => {
    it('exports specimens CSV (all and filtered by studyShortCode / sourceType) via download link', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      // Unfiltered
      const allRes = await ctx.client.callTool({
        name: 'export_specimens',
        arguments: {},
      })
      expect(allRes.isError).not.toBe(true)
      const allData = parseToolJson(allRes as never)
      expect(allData.format).toBe('csv')
      expect(allData.rowCount).toBe(4)
      expect(allData.columns).toEqual([
        'id',
        'subject_id',
        'control_batch_id',
        'specimen_type',
        'collection_date',
        'created',
      ])
      expect(String(allData.fileName)).toMatch(/^specimens_.*\.csv$/)

      const allDownload = await downloadFromToolUrl(String(allData.downloadUrl))
      expect(allDownload.status).toBe(200)
      const allRaw = Buffer.from(await allDownload.arrayBuffer())
      expect(allRaw.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
      const allRows = parseCsv(allRaw.toString('utf8'))
      expect(allRows.length).toBe(5) // header + 4 specimens

      // Filtered by studyShortCode (case-insensitive)
      const betaRes = await ctx.client.callTool({
        name: 'export_specimens',
        arguments: { studyShortCode: 'beta', sourceType: 'subject' },
      })
      expect(betaRes.isError).not.toBe(true)
      const betaData = parseToolJson(betaRes as never)
      expect(betaData.rowCount).toBe(1)

      const betaDownload = await downloadFromToolUrl(String(betaData.downloadUrl))
      expect(betaDownload.status).toBe(200)
      const betaRows = parseCsv(Buffer.from(await betaDownload.arrayBuffer()).toString('utf8'))
      expect(betaRows.length).toBe(2)
      expect(betaRows[1][3]).toBe('Plasma')
      expect(betaRows[1][4]).toBe('2025-04-01')

      // Unknown study fails with closest matches
      const unknownRes = await ctx.client.callTool({
        name: 'export_specimens',
        arguments: { studyShortCode: 'ALPH' },
      })
      expect(unknownRes.isError).toBe(true)
      const errPayload = parseToolJson(unknownRes as never)
      expect(errPayload.error).toBe('UNKNOWN_NAME')
      expect(errPayload.closestMatches).toContain('ALPHA')
    })

    it('exports inventory summary CSV via download link', async () => {
      ctx = await setupMcpTest({
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      const invRes = await ctx.client.callTool({
        name: 'export_inventory',
        arguments: {},
      })
      expect(invRes.isError).not.toBe(true)
      const invData = parseToolJson(invRes as never)
      expect(invData.format).toBe('csv')
      expect(invData.rowCount).toBe(3)
      expect(invData.columns).toEqual(['source_type', 'count'])
      expect(String(invData.fileName)).toMatch(/^inventory_.*\.csv$/)

      const downloadRes = await downloadFromToolUrl(String(invData.downloadUrl))
      expect(downloadRes.status).toBe(200)
      const raw = Buffer.from(await downloadRes.arrayBuffer())
      expect(raw.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
      const rows = parseCsv(raw.toString('utf8'))
      expect(rows).toEqual([
        ['source_type', 'count'],
        ['subject', '4'],
        ['control', '0'],
        ['unknown', '0'],
      ])
    })
  })

  describe('viewer access and server instructions', () => {
    it('allows a viewer to list and run all three export tools and download each file', async () => {
      ctx = await setupMcpTest({
        user: { email: 'viewer@test.com', name: 'Viewer Staff', role: 'viewer' },
        mcpOptions: { publicOrigin: TEST_ORIGIN },
        seed: async ({ db }) => {
          await seedExportFixtures(db)
        },
      })

      const listed = await ctx.client.listTools()
      const names = listed.tools.map((t) => t.name)
      expect(names).toContain('export_containers')
      expect(names).toContain('export_specimens')
      expect(names).toContain('export_inventory')

      const cRes = await ctx.client.callTool({
        name: 'export_containers',
        arguments: { selection: { kind: 'study', studyShortCode: 'BETA' }, format: 'csv' },
      })
      expect(cRes.isError).not.toBe(true)
      expect((await downloadFromToolUrl(String(parseToolJson(cRes as never).downloadUrl))).status).toBe(200)

      const sRes = await ctx.client.callTool({ name: 'export_specimens', arguments: {} })
      expect(sRes.isError).not.toBe(true)
      expect((await downloadFromToolUrl(String(parseToolJson(sRes as never).downloadUrl))).status).toBe(200)

      const iRes = await ctx.client.callTool({ name: 'export_inventory', arguments: {} })
      expect(iRes.isError).not.toBe(true)
      expect((await downloadFromToolUrl(String(parseToolJson(iRes as never).downloadUrl))).status).toBe(200)
    })

    it('includes transfer link usage guidance in server instructions and stays under 4,096 characters', () => {
      expect(MCP_SERVER_INSTRUCTIONS.length).toBeLessThan(4096)
      expect(MCP_SERVER_INSTRUCTIONS).toContain('downloadUrl')
      expect(MCP_SERVER_INSTRUCTIONS).toMatch(/curl/i)
      expect(MCP_SERVER_INSTRUCTIONS).toMatch(/10 minutes/i)
    })
  })
})
