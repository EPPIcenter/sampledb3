import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { openOperationalDatabase, type Database } from '../../db/client'
import {
  activityEvents,
  connectedApps,
  containerTypeUnit,
  micronixPlate,
  specimenTypeContainerType,
  storageContainer,
} from '../../db/schema'
import { PUBLIC_ACTIVITY_CATEGORIES } from '@sampledb/contract/wire'
import { setContainerDefaults } from '../../lib/settings'
import { applyChanges } from '../../lib/mcp/change-plans'
import { runReadOnlyViewQuery } from '../../lib/mcp/read-only-query'
import { createTestUser } from '../helpers/auth-helpers'
import {
  createTestArchivedContainer,
  createTestBox,
  createTestControlBatch,
  createTestControlDefinition,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStaticWell,
  createTestStorageContainer,
  createTestStorageType,
  createTestStrain,
  createTestStudy,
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

interface W2Fixture {
  plateName: string
  locationPath: string
  matchedBarcodes: string[]
  col11Barcodes: string[]
  rowBBarcodes: string[]
  archivedBarcodes: string[]
  scanCsv: string
}

/**
 * Rebuild the "W2 DBS Standards (qPCR)" plate reconciliation scenario as a reusable fixture:
 * - Location hierarchy: Ruth -> Shelf 3 -> Controls
 * - 4 Control definitions: 10K_W2, 1K_W2, 100_W2, 10_W2 (blood / strain-mixture)
 * - Existing Control batches: "10K_W2 2023-08-30", "100_W2 2023-08-30", "10_W2 2023-08-30"
 *   (no "1K_W2 2023-08-30" batch yet!)
 * - Plate "W2 DBS Standards (qPCR)":
 *   - 24 active tubes matching the scanner CSV (rows A, C, D, E cols 01..06)
 *   - 4 active tubes in column 11 (A11, C11, D11, E11) missing from the scan
 *   - 4 Archived containers whose last placement was this plate (F01..F04)
 * - Scanner CSV:
 *   - Leading `plate_label: W2 DBS Standards (qPCR)` row
 *   - Header `Position,Tube ID,Rack ID,Date`
 *   - 96 rows total (A01..H12), 30 populated (24 matched + 6 row B tubes B01..B06 not in DB),
 *     plus blank rows interspersed
 */
async function seedW2DbsStandardsFixture(db: Database, userId: number): Promise<W2Fixture> {
  const freezerType = await createTestStorageType(db, { name: 'Freezer' })
  const ruth = await createTestLocation(db, {
    name: 'Ruth',
    path: 'Ruth',
    storageTypeId: String(freezerType.id),
    canContainCollections: false,
  })
  const shelf3 = await createTestLocation(db, {
    name: 'Shelf 3',
    path: 'Ruth → Shelf 3',
    parentId: ruth.id,
    storageTypeId: null,
    canContainCollections: false,
  })
  const controlsLoc = await createTestLocation(db, {
    name: 'Controls',
    path: 'Ruth → Shelf 3 → Controls',
    parentId: shelf3.id,
    storageTypeId: null,
    canContainCollections: true,
  })

  const plate = await createTestMicronixPlate(db, {
    name: 'W2 DBS Standards (qPCR)',
    barcode: 'RACK-W2-001',
    locationId: controlsLoc.id,
  })

  const dnaDbs = await createTestSpecimenType(db, { name: 'DNA (DBS)' })
  await db
    .insert(specimenTypeContainerType)
    .values({ specimenTypeId: dnaDbs.id, containerType: 'micronix_tube' })
    .onConflictDoNothing()

  const ulUnit = await createTestUnit(db, { symbol: 'uL', name: 'Microliters', category: 'volume' })
  await db
    .insert(containerTypeUnit)
    .values({ containerType: 'micronix_tube', unitId: ulUnit.id })
    .onConflictDoNothing()
  await setContainerDefaults(db, {
    micronix_tube: { totalQuantity: 1.0, remainingQuantity: 1.0, defaultUnitSymbol: 'uL' },
    cryovial_tube: { totalQuantity: 1.0, remainingQuantity: 1.0, defaultUnitSymbol: 'uL' },
    paper: { totalQuantity: 1.0, remainingQuantity: 1.0, defaultUnitSymbol: 'uL' },
    static_well: { totalQuantity: 1.0, remainingQuantity: 1.0, defaultUnitSymbol: 'uL' },
  })
  const pUlUnit = await createTestUnit(db, {
    symbol: 'p/uL',
    name: 'Parasites per uL',
    category: 'concentration',
  })
  const w2Strain = await createTestStrain(db, { name: 'W2' })

  const def10K = await createTestControlDefinition(db, {
    name: '10K_W2',
    controlType: 'blood',
    properties: {
      strains: [{ id: w2Strain.id, percentage: 100 }],
      targetDensity: 10000,
      targetDensityUnitId: pUlUnit.id,
      targetDensityUnit: { id: pUlUnit.id, symbol: 'p/uL' },
    },
  })
  await createTestControlDefinition(db, {
    name: '1K_W2',
    controlType: 'blood',
    properties: {
      strains: [{ id: w2Strain.id, percentage: 100 }],
      targetDensity: 1000,
      targetDensityUnitId: pUlUnit.id,
      targetDensityUnit: { id: pUlUnit.id, symbol: 'p/uL' },
    },
  })
  const def100 = await createTestControlDefinition(db, {
    name: '100_W2',
    controlType: 'blood',
    properties: {
      strains: [{ id: w2Strain.id, percentage: 100 }],
      targetDensity: 100,
      targetDensityUnitId: pUlUnit.id,
      targetDensityUnit: { id: pUlUnit.id, symbol: 'p/uL' },
    },
  })
  const def10 = await createTestControlDefinition(db, {
    name: '10_W2',
    controlType: 'blood',
    properties: {
      strains: [{ id: w2Strain.id, percentage: 100 }],
      targetDensity: 10,
      targetDensityUnitId: pUlUnit.id,
      targetDensityUnit: { id: pUlUnit.id, symbol: 'p/uL' },
    },
  })

  const batch10K = await createTestControlBatch(db, def10K.id, {
    name: '10K_W2 2023-08-30',
    productionDate: '2023-08-30',
  })
  const batch100 = await createTestControlBatch(db, def100.id, {
    name: '100_W2 2023-08-30',
    productionDate: '2023-08-30',
  })
  const batch10 = await createTestControlBatch(db, def10.id, {
    name: '10_W2 2023-08-30',
    productionDate: '2023-08-30',
  })

  const spec10K = await createTestSpecimen(db, dnaDbs.id, {
    controlBatchId: batch10K.id,
    collectionDate: '2023-08-30',
  })
  const spec100 = await createTestSpecimen(db, dnaDbs.id, {
    controlBatchId: batch100.id,
    collectionDate: '2023-08-30',
  })
  const spec10 = await createTestSpecimen(db, dnaDbs.id, {
    controlBatchId: batch10.id,
    collectionDate: '2023-08-30',
  })

  const rowConfig: Array<{ row: string; specimenId: number }> = [
    { row: 'A', specimenId: spec10K.id },
    { row: 'C', specimenId: spec100.id },
    { row: 'D', specimenId: spec10.id },
    { row: 'E', specimenId: spec10.id },
  ]

  let barcodeSeq = 4089105000
  const matchedBarcodes: string[] = []
  const scanByPos = new Map<string, string>()

  // 24 matched tubes: rows A, C, D, E columns 01..06
  for (const { row, specimenId } of rowConfig) {
    for (let col = 1; col <= 6; col++) {
      const pos = `${row}${String(col).padStart(2, '0')}`
      const barcode = String(barcodeSeq++)
      const sc = await createTestStorageContainer(db, {
        specimenId,
        unitId: ulUnit.id,
      })
      await createTestMicronixTube(db, {
        containerId: sc.id,
        collectionId: plate.id,
        barcode,
        position: pos,
      })
      matchedBarcodes.push(barcode)
      scanByPos.set(pos, barcode)
    }
  }

  // 4 tubes in column 11 (A11, C11, D11, E11): on-site in DB, missing from scan
  const col11Barcodes: string[] = []
  for (const { row, specimenId } of rowConfig) {
    const pos = `${row}11`
    const barcode = String(barcodeSeq++)
    const sc = await createTestStorageContainer(db, {
      specimenId,
      unitId: ulUnit.id,
    })
    await createTestMicronixTube(db, {
      containerId: sc.id,
      collectionId: plate.id,
      barcode,
      position: pos,
    })
    col11Barcodes.push(barcode)
  }

  // 4 Archived tubes that were previously on this plate
  const archivedBarcodes: string[] = []
  for (let col = 1; col <= 4; col++) {
    const pos = `F${String(col).padStart(2, '0')}`
    const barcode = String(barcodeSeq++)
    await createTestArchivedContainer(db, {
      specimenId: spec10K.id,
      unitId: ulUnit.id,
      containerType: 'micronix_tube',
      barcode,
      reason: 'consumed',
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: plate.id,
        collectionName: plate.name,
        position: pos,
        locationPath: controlsLoc.path ?? 'Ruth → Shelf 3 → Controls',
      },
    })
    archivedBarcodes.push(barcode)
  }

  // 6 row-B tubes physically present in scan, NOT in DB yet
  const rowBBarcodes: string[] = []
  for (let col = 1; col <= 6; col++) {
    const pos = `B${String(col).padStart(2, '0')}`
    const barcode = String(barcodeSeq++)
    rowBBarcodes.push(barcode)
    scanByPos.set(pos, barcode)
  }

  // Build exact 96-row scanner CSV with leading plate_label: row and blank lines
  const csvLines: string[] = [
    'plate_label: W2 DBS Standards (qPCR)',
    '',
    'Position,Tube ID,Rack ID,Date',
  ]
  const rows = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
  for (const r of rows) {
    for (let c = 1; c <= 12; c++) {
      const pos = `${r}${String(c).padStart(2, '0')}`
      const tubeId = scanByPos.get(pos) ?? ''
      csvLines.push(`${pos},${tubeId},RACK-W2-001,2026-12-01`)
    }
  }
  csvLines.push('')

  return {
    plateName: plate.name,
    locationPath: 'Ruth → Shelf 3 → Controls',
    matchedBarcodes,
    col11Barcodes,
    rowBBarcodes,
    archivedBarcodes,
    scanCsv: csvLines.join('\r\n'),
  }
}

describe('MCP collection selections, control workflows, reconciliation, change plans, and curated views', () => {
  let ctx: McpTestContext | null = null

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
  })

  it('reconciles a control plate end-to-end via collection selection, control batch creation, bulk import, and read-only views', async () => {
    let fixture!: W2Fixture

    ctx = await setupMcpTest({
      user: { email: 'labstaff@eppicenter.org', name: 'Lab Staff', role: 'member' },
      seed: async ({ db, user }) => {
        fixture = await seedW2DbsStandardsFixture(db, user.id)
      },
    })

    // -------------------------------------------------------------------------
    // Request 1: Select by Collection (including Archived + empty positions) and Location
    // -------------------------------------------------------------------------
    const colCountRes = await ctx.client.callTool({
      name: 'count_containers',
      arguments: {
        selection: {
          kind: 'collection',
          name: fixture.plateName,
          includeArchived: true,
          includeEmptyPositions: true,
        },
      },
    })
    expect(colCountRes.isError).toBeFalsy()
    const colCount = parseToolTextJson(colCountRes) as {
      count: number
      summary: {
        archivedCount: number
        emptyPositionCount: number
        emptyPositions: string[]
        collection: { name: string; type: string }
      }
    }
    expect(colCount.count).toBe(32) // 28 active + 4 archived
    expect(colCount.summary.archivedCount).toBe(4)
    expect(colCount.summary.emptyPositionCount).toBe(68) // 96 - 28 active
    expect(colCount.summary.emptyPositions).toContain('B01')
    expect(colCount.summary.emptyPositions).not.toContain('A01')
    expect(colCount.summary.collection.name).toBe('W2 DBS Standards (qPCR)')

    const locCountRes = await ctx.client.callTool({
      name: 'count_containers',
      arguments: {
        selection: {
          kind: 'location',
          locationPath: 'Ruth -> Shelf 3 -> Controls',
        },
      },
    })
    expect(locCountRes.isError).toBeFalsy()
    const locCount = parseToolTextJson(locCountRes) as {
      count: number
      summary: { locationPath: string }
    }
    expect(locCount.count).toBe(28) // covers controls with no Study required
    expect(locCount.summary.locationPath).toBe('Ruth → Shelf 3 → Controls')

    // -------------------------------------------------------------------------
    // Request 6: Search bug fix (digit-prefixed query "1K_W2 2023-08-30" returns 0, not #1 placeholders)
    // -------------------------------------------------------------------------
    const searchMissing = await ctx.client.callTool({
      name: 'search',
      arguments: { query: '1K_W2 2023-08-30', type: 'all' },
    })
    expect(searchMissing.isError).toBeFalsy()
    const searchMissingJson = parseToolTextJson(searchMissing) as {
      results: Array<{ type: string; title: string }>
      count: number
    }
    expect(searchMissingJson.count).toBe(0)
    expect(searchMissingJson.results).toEqual([])

    const searchExisting = await ctx.client.callTool({
      name: 'search',
      arguments: { query: '10K_W2 2023-08-30', type: 'control_batch' },
    })
    expect(searchExisting.isError).toBeFalsy()
    const searchExistingJson = parseToolTextJson(searchExisting) as {
      results: Array<{ type: string; title: string }>
    }
    expect(searchExistingJson.results).toHaveLength(1)
    expect(searchExistingJson.results[0]?.title).toBe('10K_W2 2023-08-30')

    // -------------------------------------------------------------------------
    // Request 2: list_control_definitions, find_control_batches, control selections
    // -------------------------------------------------------------------------
    const defsRes = await ctx.client.callTool({
      name: 'list_control_definitions',
      arguments: { query: 'W2' },
    })
    expect(defsRes.isError).toBeFalsy()
    const defsJson = parseToolTextJson(defsRes) as {
      definitions: Array<{ name: string; targetDensity?: number; batchCount: number }>
    }
    expect(defsJson.definitions.map((d) => d.name).sort()).toEqual([
      '100_W2',
      '10K_W2',
      '10_W2',
      '1K_W2',
    ])

    const batchesCheck = await ctx.client.callTool({
      name: 'find_control_batches',
      arguments: { definitionName: '1K_W2', batchDate: '2023-08-30' },
    })
    expect(batchesCheck.isError).toBeFalsy()
    expect((parseToolTextJson(batchesCheck) as { batches: unknown[] }).batches).toEqual([])

    const batchSelRes = await ctx.client.callTool({
      name: 'count_containers',
      arguments: {
        selection: {
          kind: 'control_batch',
          names: ['10K_W2 2023-08-30'],
        },
      },
    })
    expect(batchSelRes.isError).toBeFalsy()
    expect((parseToolTextJson(batchSelRes) as { count: number }).count).toBe(7) // A01..A06 + A11

    // -------------------------------------------------------------------------
    // Request 3: Server-side reconcile_collection on raw scanner CSV
    // -------------------------------------------------------------------------
    const uploadRes = await ctx.client.callTool({
      name: 'upload_filter_file',
      arguments: { fileName: 'w2-scan.csv' },
    })
    expect(uploadRes.isError).toBeFalsy()
    const { filterFileRef, uploadUrl } = parseToolTextJson(uploadRes) as {
      filterFileRef: string
      uploadUrl: string
    }
    const putResp = await ctx.app.request(new URL(uploadUrl).pathname, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/csv; charset=utf-8' },
      body: fixture.scanCsv,
    })
    expect(putResp.status).toBe(200)

    const reconcileRes = await ctx.client.callTool({
      name: 'reconcile_collection',
      arguments: {
        scanFileRef: filterFileRef,
        collectionName: fixture.plateName,
      },
    })
    expect(reconcileRes.isError).toBeFalsy()
    const rec = parseToolTextJson(reconcileRes) as {
      scan: { totalDataRows: number; nonEmptyTubeRows: number; detectedPlateLabel?: string }
      counts: {
        matched: number
        missingFromScan: number
        notInDatabase: number
        placedElsewhere: number
        archivedInScan: number
        previouslyArchivedFromCollection: number
      }
      missingFromScan: Array<{ position: string; barcode: string }>
      notInDatabase: Array<{ position: string; barcode: string }>
    }
    expect(rec.scan.totalDataRows).toBe(96)
    expect(rec.scan.nonEmptyTubeRows).toBe(30)
    expect(rec.scan.detectedPlateLabel).toBe('W2 DBS Standards (qPCR)')
    expect(rec.counts).toMatchObject({
      matched: 24,
      missingFromScan: 4,
      notInDatabase: 6,
      placedElsewhere: 0,
      archivedInScan: 0,
      previouslyArchivedFromCollection: 4,
    })
    expect(rec.missingFromScan.map((m) => m.position)).toEqual(['A11', 'C11', 'D11', 'E11'])
    expect(rec.notInDatabase.map((n) => n.position)).toEqual([
      'B01',
      'B02',
      'B03',
      'B04',
      'B05',
      'B06',
    ])

    // -------------------------------------------------------------------------
    // Request 4 + Request 2: propose_changes -> apply_changes to archive col 11
    // AND create "1K_W2 2023-08-30" control batch in one atomic transaction
    // -------------------------------------------------------------------------
    const proposeRes = await ctx.client.callTool({
      name: 'propose_changes',
      arguments: {
        operations: [
          {
            op: 'archive_containers',
            barcodes: fixture.col11Barcodes,
            reason: 'lost',
          },
          {
            op: 'create_control_batch',
            definitionName: '1K_W2',
            batchDate: '2023-08-30',
            name: '1K_W2 2023-08-30',
          },
        ],
      },
    })
    expect(proposeRes.isError).toBeFalsy()
    const proposed = parseToolTextJson(proposeRes) as {
      planId: string
      canApply: boolean
      diff: { totalChanges: number; groups: Array<{ op: string; count: number }> }
      conflicts: unknown[]
    }
    expect(proposed.canApply).toBe(true)
    expect(proposed.planId).toMatch(/^plan_/)
    expect(proposed.conflicts).toEqual([])
    expect(proposed.diff.totalChanges).toBe(5)

    const applyRes = await ctx.client.callTool({
      name: 'apply_changes',
      arguments: { planId: proposed.planId },
    })
    expect(applyRes.isError).toBeFalsy()
    const applied = parseToolTextJson(applyRes) as {
      applied: boolean
      summary: {
        archivedCount: number
        controlBatchesCreated: Array<{ name: string; definitionName: string }>
      }
    }
    expect(applied.applied).toBe(true)
    expect(applied.summary.archivedCount).toBe(4)
    expect(applied.summary.controlBatchesCreated).toHaveLength(1)
    expect(applied.summary.controlBatchesCreated[0]?.name).toBe('1K_W2 2023-08-30')

    // Re-applying the same plan must be refused
    const replayRes = await ctx.client.callTool({
      name: 'apply_changes',
      arguments: { planId: proposed.planId },
    })
    expect(replayRes.isError).toBe(true)

    // -------------------------------------------------------------------------
    // Request 2: Import the 6 row-B tubes under the new "1K_W2 2023-08-30" batch
    // -------------------------------------------------------------------------
    const startImportRes = await ctx.client.callTool({
      name: 'start_import',
      arguments: {
        containerType: 'micronix_tube',
        atomicMode: 'full_file',
        fileName: 'row-b-controls.csv',
      },
    })
    expect(startImportRes.isError).toBeFalsy()
    const { importId, uploadUrl: importUploadUrl } = parseToolTextJson(startImportRes) as {
      importId: string
      uploadUrl: string
    }

    const rowBCsv = [
      'control_batch_name,specimen_type_name,collection_date,plate_name,barcode,position',
      ...fixture.rowBBarcodes.map(
        (bc, i) => `1K_W2 2023-08-30,DNA (DBS),2023-08-30,W2 DBS Standards (qPCR),${bc},B0${i + 1}`,
      ),
    ].join('\n')

    const putImport = await ctx.app.request(new URL(importUploadUrl).pathname, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/csv; charset=utf-8' },
      body: rowBCsv,
    })
    expect(putImport.status).toBe(200)

    const valRes = await ctx.client.callTool({
      name: 'validate_import',
      arguments: { importId },
    })
    expect(valRes.isError).toBeFalsy()
    const valJson = parseToolTextJson(valRes) as {
      valid: boolean
      canImport: boolean
      summary: { specimensCreated: number; containersCreated: number; controlBatchesImportedInto?: number }
    }
    expect(valJson.valid).toBe(true)
    expect(valJson.canImport).toBe(true)
    expect(valJson.summary.containersCreated).toBe(6)
    expect(valJson.summary.specimensCreated).toBe(1) // 6 aliquots of one Specimen
    expect(valJson.summary.controlBatchesImportedInto).toBe(1)

    const execRes = await ctx.client.callTool({
      name: 'import',
      arguments: { importId },
    })
    expect(execRes.isError).toBeFalsy()

    // Re-run reconcile_collection: now 30/30 match, 0 missing, 0 unknown, 8 previously archived!
    const reconcileAfterRes = await ctx.client.callTool({
      name: 'reconcile_collection',
      arguments: {
        scanFileRef: filterFileRef,
        collectionName: fixture.plateName,
      },
    })
    expect(reconcileAfterRes.isError).toBeFalsy()
    const recAfter = parseToolTextJson(reconcileAfterRes) as {
      counts: Record<string, number>
    }
    expect(recAfter.counts).toMatchObject({
      matched: 30,
      missingFromScan: 0,
      notInDatabase: 0,
      placedElsewhere: 0,
      archivedInScan: 0,
      previouslyArchivedFromCollection: 8,
    })

    // -------------------------------------------------------------------------
    // Request 6: get_container returns Specimen/Control source, archive snapshot & Activity
    // -------------------------------------------------------------------------
    const archivedContainerRes = await ctx.client.callTool({
      name: 'get_container',
      arguments: { barcode: fixture.col11Barcodes[0]! },
    })
    expect(archivedContainerRes.isError).toBeFalsy()
    const archivedDetail = parseToolTextJson(archivedContainerRes) as {
      container: {
        custodyStatus: string
        archive?: { archiveReason?: string; lastPlacement?: { collectionName?: string; position?: string } }
        source?: { type: string; name: string; definitionName?: string }
      }
      previousPositions: Array<{ collectionName?: string; position?: string; source: string }>
      activity: Array<{ action: string }>
    }
    expect(archivedDetail.container.custodyStatus).toBe('archived')
    expect(archivedDetail.container.archive?.archiveReason).toBe('lost')
    expect(archivedDetail.container.archive?.lastPlacement?.collectionName).toBe(
      'W2 DBS Standards (qPCR)',
    )
    expect(archivedDetail.container.archive?.lastPlacement?.position).toBe('A11')
    expect(archivedDetail.container.source?.type).toBe('control')
    expect(archivedDetail.container.source?.name).toBe('10K_W2 2023-08-30')
    expect(archivedDetail.previousPositions.some((p) => p.position === 'A11')).toBe(true)
    expect(archivedDetail.activity.some((e) => e.action === 'container.archived')).toBe(true)

    // -------------------------------------------------------------------------
    // Request 5: Read-only SQL query over curated v_* views
    // -------------------------------------------------------------------------
    const queryRes = await ctx.client.callTool({
      name: 'query_views',
      arguments: {
        sql: `
          SELECT s.control_batch_name, COUNT(*) AS tube_count
          FROM v_containers c
          JOIN v_specimens s ON s.id = c.specimen_id
          WHERE c.collection_name = 'W2 DBS Standards (qPCR)' AND c.custody_status = 'on_site'
          GROUP BY s.control_batch_name
          ORDER BY s.control_batch_name
        `,
      },
    })
    expect(queryRes.isError).toBeFalsy()
    const queryJson = parseToolTextJson(queryRes) as {
      rowCount: number
      rows: Array<{ control_batch_name: string; tube_count: number }>
      referencedViews: string[]
    }
    expect(queryJson.rowCount).toBe(4)
    expect(queryJson.referencedViews.sort()).toEqual(['v_containers', 'v_specimens'])
    expect(queryJson.rows).toContainEqual({
      control_batch_name: '1K_W2 2023-08-30',
      tube_count: 6,
    })
  })

  it('enforces change-plan safety: swaps, cross-operation ordering, validation, staleness, cross-user/app isolation, and per-container history', async () => {
    let bc1!: string
    let bc2!: string
    let bc3!: string
    let container1Id!: number
    let otherUser!: { id: number; email: string; name: string; role: 'member' }
    let emptyPlateId!: number

    ctx = await setupMcpTest({
      user: { email: 'alice@lab.org', name: 'Alice', role: 'member' },
      seed: async ({ db }) => {
        const other = await createTestUser(db, {
          email: 'bob@lab.org',
          name: 'Bob',
          role: 'member',
        })
        otherUser = { id: other.id, email: other.email, name: other.name, role: 'member' }

        const st = await createTestStorageType(db, { name: 'Freezer' })
        const loc = await createTestLocation(db, {
          name: 'F1',
          path: 'F1',
          storageTypeId: String(st.id),
          canContainCollections: true,
        })
        const plate = await createTestMicronixPlate(db, { name: 'SwapPlate', locationId: loc.id })
        const emptyPlate = await createTestMicronixPlate(db, {
          name: 'TempDestPlate',
          locationId: loc.id,
        })
        emptyPlateId = emptyPlate.id
        const specType = await createTestSpecimenType(db, { name: 'DNA' })
        const def = await createTestControlDefinition(db, { name: 'CDEF', controlType: 'blood' })
        await createTestControlDefinition(db, { name: 'NegDef', controlType: 'negative' })
        const batch = await createTestControlBatch(db, def.id, { name: 'CBATCH-1' })
        const spec = await createTestSpecimen(db, specType.id, { controlBatchId: batch.id })
        await createTestTag(db, { name: 'QC' })
        await createTestTag(db, { name: 'Priority' })

        const u = await createTestUnit(db, { symbol: 'uL', name: 'Microliters', category: 'volume' })
        const c1 = await createTestStorageContainer(db, { specimenId: spec.id, unitId: u.id })
        const c2 = await createTestStorageContainer(db, { specimenId: spec.id, unitId: u.id })
        const c3 = await createTestStorageContainer(db, { specimenId: spec.id, unitId: u.id })
        container1Id = c1.id
        bc1 = 'SWAP-001'
        bc2 = 'SWAP-002'
        bc3 = 'SWAP-003'
        await createTestMicronixTube(db, {
          containerId: c1.id,
          collectionId: plate.id,
          barcode: bc1,
          position: 'A01',
        })
        await createTestMicronixTube(db, {
          containerId: c2.id,
          collectionId: plate.id,
          barcode: bc2,
          position: 'A02',
        })
        await createTestMicronixTube(db, {
          containerId: c3.id,
          collectionId: plate.id,
          barcode: bc3,
          position: 'A03',
        })
      },
    })

    // 1. Atomic swap + comment & tag update in a single plan, and verify per-container history
    const swapPropose = await ctx.client.callTool({
      name: 'propose_changes',
      arguments: {
        operations: [
          {
            op: 'move_containers',
            moves: [
              { barcode: bc1, collection: 'SwapPlate', position: 'A02' },
              { barcode: bc2, collection: 'SwapPlate', position: 'A01' },
            ],
          },
          {
            op: 'update_containers',
            updates: [{ barcode: bc1, comment: 'Swapped cleanly', tags: ['QC', 'Priority'] }],
          },
        ],
      },
    })
    expect(swapPropose.isError).toBeFalsy()
    const swapPlan = parseToolTextJson(swapPropose) as { planId: string; canApply: boolean }
    expect(swapPlan.canApply).toBe(true)

    const swapApply = await ctx.client.callTool({
      name: 'apply_changes',
      arguments: { planId: swapPlan.planId },
    })
    expect(swapApply.isError).toBeFalsy()
    const swapSummary = (parseToolTextJson(swapApply) as {
      summary: { movedCount: number; updatedCount: number }
    }).summary
    expect(swapSummary.movedCount).toBe(2)
    expect(swapSummary.updatedCount).toBe(1)

    const afterC1 = parseToolTextJson(
      await ctx.client.callTool({ name: 'get_container', arguments: { barcode: bc1 } }),
    ) as {
      container: { placement: { position: string }; comment: string; tags: string[] }
      previousPositions: Array<{ collectionName?: string; position?: string; source: string }>
    }
    expect(afterC1.container.placement.position).toBe('A02')
    expect(afterC1.container.comment).toBe('Swapped cleanly')
    expect(afterC1.container.tags).toEqual(['Priority', 'QC'])
    // Within-plate swap must record the exact previous position (A01) for bc1
    expect(
      afterC1.previousPositions.some(
        (p) => p.collectionName === 'SwapPlate' && p.position === 'A01',
      ),
    ).toBe(true)

    // 2. Cross-operation ordering (H2): op 0 moves bc1 -> A03 while op 1 moves bc3 (at A03) -> A04
    const chainPropose = parseToolTextJson(
      await ctx.client.callTool({
        name: 'propose_changes',
        arguments: {
          operations: [
            { op: 'move_containers', moves: [{ barcode: bc1, collection: 'SwapPlate', position: 'A03' }] },
            { op: 'move_containers', moves: [{ barcode: bc3, collection: 'SwapPlate', position: 'A04' }] },
          ],
        },
      }),
    ) as { planId: string; canApply: boolean }
    expect(chainPropose.canApply).toBe(true)
    const chainApply = await ctx.client.callTool({
      name: 'apply_changes',
      arguments: { planId: chainPropose.planId },
    })
    expect(chainApply.isError).toBeFalsy()

    // 3. Cross-operation ordering (H2): op 0 moves bc2 -> A04 while op 1 archives bc3 (currently at A04)
    const moveThenArchivePropose = parseToolTextJson(
      await ctx.client.callTool({
        name: 'propose_changes',
        arguments: {
          operations: [
            { op: 'move_containers', moves: [{ barcode: bc2, collection: 'SwapPlate', position: 'A04' }] },
            { op: 'archive_containers', barcodes: [bc3], reason: 'discarded' },
          ],
        },
      }),
    ) as { planId: string; canApply: boolean }
    expect(moveThenArchivePropose.canApply).toBe(true)
    const moveThenArchiveApply = await ctx.client.callTool({
      name: 'apply_changes',
      arguments: { planId: moveThenArchivePropose.planId },
    })
    expect(moveThenArchiveApply.isError).toBeFalsy()

    // 3b. No-op move (moving tube to the exact same collection and position) returns no_changes conflict
    const noopMove = parseToolTextJson(
      await ctx.client.callTool({
        name: 'propose_changes',
        arguments: {
          operations: [
            { op: 'move_containers', moves: [{ barcode: bc2, collection: 'SwapPlate', position: 'A04' }] },
          ],
        },
      }),
    ) as { canApply: boolean; conflicts: Array<{ code: string }> }
    expect(noopMove.canApply).toBe(false)
    expect(noopMove.conflicts.some((c) => c.code === 'no_changes')).toBe(true)

    // 4. Control batch validation (M2): rejects invalid/future dates, non-blood definitions; increments unnamed duplicates
    const badBatchPropose = parseToolTextJson(
      await ctx.client.callTool({
        name: 'propose_changes',
        arguments: {
          operations: [
            { op: 'create_control_batch', definitionName: 'CDEF', batchDate: '2023-13-45' },
            { op: 'create_control_batch', definitionName: 'CDEF', batchDate: '2099-01-01' },
            { op: 'create_control_batch', definitionName: 'NegDef', batchDate: '2023-08-30' },
          ],
        },
      }),
    ) as { canApply: boolean; conflicts: Array<{ code: string }> }
    expect(badBatchPropose.canApply).toBe(false)
    expect(badBatchPropose.conflicts.map((c) => c.code)).toEqual([
      'invalid_batch_date',
      'future_batch_date',
      'unsupported_control_type',
    ])

    const twoUnnamedBatches = parseToolTextJson(
      await ctx.client.callTool({
        name: 'propose_changes',
        arguments: {
          operations: [
            { op: 'create_control_batch', definitionName: 'CDEF', batchDate: '2024-01-15' },
            { op: 'create_control_batch', definitionName: 'CDEF', batchDate: '2024-01-15' },
          ],
        },
      }),
    ) as { canApply: boolean; planId: string; diff: { groups: Array<{ items: Array<{ name: string }> }> } }
    expect(twoUnnamedBatches.canApply).toBe(true)
    expect(new Set(twoUnnamedBatches.diff.groups[0]!.items.map((i) => i.name)).size).toBe(2)

    // 5. Duplicate barcode in update_containers rejected
    const dupUpdate = parseToolTextJson(
      await ctx.client.callTool({
        name: 'propose_changes',
        arguments: {
          operations: [
            {
              op: 'update_containers',
              updates: [
                { barcode: bc1, comment: 'First' },
                { barcode: bc1, comment: 'Second' },
              ],
            },
          ],
        },
      }),
    ) as { canApply: boolean; conflicts: Array<{ code: string }> }
    expect(dupUpdate.canApply).toBe(false)
    expect(dupUpdate.conflicts.some((c) => c.code === 'duplicate_container')).toBe(true)

    // 6. Staleness check: modify container between propose_changes and apply_changes
    const stalePropose = await ctx.client.callTool({
      name: 'propose_changes',
      arguments: {
        operations: [
          { op: 'update_containers', updates: [{ barcode: bc1, comment: 'New comment' }] },
        ],
      },
    })
    const stalePlanId = (parseToolTextJson(stalePropose) as { planId: string }).planId
    await ctx.db
      .update(storageContainer)
      .set({ comment: 'Concurrent edit', lastUpdated: '2099-01-01 00:00:00' })
      .where(eq(storageContainer.id, container1Id))

    const staleApply = await ctx.client.callTool({
      name: 'apply_changes',
      arguments: { planId: stalePlanId },
    })
    expect(staleApply.isError).toBe(true)

    // 7. Staleness check: destination Collection deleted between propose_changes and apply_changes
    const destDeletedPropose = parseToolTextJson(
      await ctx.client.callTool({
        name: 'propose_changes',
        arguments: {
          operations: [
            {
              op: 'move_containers',
              moves: [{ barcode: bc2, collection: 'TempDestPlate', position: 'B01' }],
            },
          ],
        },
      }),
    ) as { planId: string; canApply: boolean }
    expect(destDeletedPropose.canApply).toBe(true)
    await ctx.db.delete(micronixPlate).where(eq(micronixPlate.id, emptyPlateId))
    const destDeletedApply = await ctx.client.callTool({
      name: 'apply_changes',
      arguments: { planId: destDeletedPropose.planId },
    })
    expect(destDeletedApply.isError).toBe(true)

    // 8. Cross-user and cross-Connected-app isolation on apply_changes
    const ownedPlan = parseToolTextJson(
      await ctx.client.callTool({
        name: 'propose_changes',
        arguments: {
          operations: [{ op: 'update_containers', updates: [{ barcode: bc2, comment: 'Owned' }] }],
        },
      }),
    ) as { planId: string }

    const [aliceApp] = await ctx.db
      .select()
      .from(connectedApps)
      .where(eq(connectedApps.userId, ctx.user.id))
    expect(aliceApp).toBeDefined()

    // Different user cannot apply Alice's plan
    await expect(
      applyChanges(
        {
          db: ctx.db,
          user: { id: otherUser.id, email: otherUser.email, name: otherUser.name, role: 'member' },
          connection: { id: aliceApp!.id, clientId: aliceApp!.clientId, clientName: aliceApp!.clientName },
          stagingDir: ctx.stagingDir,
          now: () => new Date(),
        },
        ownedPlan.planId,
      ),
    ).rejects.toThrow(/different user or Connected app/i)

    // Same user on a different Connected app cannot apply Alice's plan
    await expect(
      applyChanges(
        {
          db: ctx.db,
          user: { id: ctx.user.id, email: ctx.user.email, name: ctx.user.name, role: 'member' },
          connection: { id: 'conn_other_app', clientId: 'other_client', clientName: 'Other App' },
          stagingDir: ctx.stagingDir,
          now: () => new Date(),
        },
        ownedPlan.planId,
      ),
    ).rejects.toThrow(/different user or Connected app/i)
  })

  it('reconciles static wells, same-plate moves, duplicate scan rows, footer lines, and per-subject control batch imports accurately', async () => {
    ctx = await setupMcpTest({
      user: { email: 'reconciler@lab.org', name: 'Reconciler', role: 'member' },
      seed: async ({ db }) => {
        const st = await createTestStorageType(db, { name: 'Freezer' })
        const loc = await createTestLocation(db, {
          name: 'F1',
          path: 'F1',
          storageTypeId: String(st.id),
          canContainCollections: true,
        })
        const plate = await createTestMicronixPlate(db, { name: 'EdgePlate', locationId: loc.id })
        const specType = await createTestSpecimenType(db, { name: 'DNA' })
        await db.insert(specimenTypeContainerType).values({
          specimenTypeId: specType.id,
          containerType: 'micronix_tube',
        })
        const u = await createTestUnit(db, { symbol: 'uL', name: 'Microliters', category: 'volume' })
        await db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: u.id })
        await setContainerDefaults(db, {
          micronix_tube: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
          cryovial_tube: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
          paper: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
          static_well: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
        })

        const def = await createTestControlDefinition(db, { name: 'EdgeDef', controlType: 'blood' })
        const batch = await createTestControlBatch(db, def.id, { name: 'EdgeBatch 2024-01-01' })
        const spec = await createTestSpecimen(db, specType.id, { controlBatchId: batch.id })

        const cA1 = await createTestStorageContainer(db, { specimenId: spec.id, unitId: u.id })
        await createTestMicronixTube(db, {
          containerId: cA1.id,
          collectionId: plate.id,
          barcode: 'EDGE-A01',
          position: 'A01',
        })

        // Tube in DB at A02, will be scanned at B02 on the SAME plate
        const cA2 = await createTestStorageContainer(db, { specimenId: spec.id, unitId: u.id })
        await createTestMicronixTube(db, {
          containerId: cA2.id,
          collectionId: plate.id,
          barcode: 'EDGE-MOVED',
          position: 'A02',
        })

        // Static well on the same plate (unbarcoded — must NOT be flagged in missingFromScan)
        const cSw = await createTestStorageContainer(db, { specimenId: spec.id, unitId: u.id })
        await createTestStaticWell(db, {
          containerId: cSw.id,
          collectionId: plate.id,
          position: 'H12',
        })
      },
    })

    // Scan CSV includes: matched A01, duplicate blank row for A01, duplicate non-empty row for A01,
    // EDGE-MOVED scanned at B02, duplicate barcode EDGE-A01 at C03, and a "Total" footer row.
    const edgeCsv = [
      'plate_label: EdgePlate',
      'Position,Tube ID',
      'A01,EDGE-A01',
      'A01,',
      'A01,IGNORED-DUP',
      'B02,EDGE-MOVED',
      'C03,EDGE-A01',
      'Total,3',
    ].join('\n')

    const { filterFileRef, uploadUrl } = parseToolTextJson(
      await ctx.client.callTool({ name: 'upload_filter_file', arguments: {} }),
    ) as { filterFileRef: string; uploadUrl: string }
    expect(
      (
        await ctx.app.request(new URL(uploadUrl).pathname, {
          method: 'PUT',
          headers: { 'Content-Type': 'text/csv' },
          body: edgeCsv,
        })
      ).status,
    ).toBe(200)

    const rec = parseToolTextJson(
      await ctx.client.callTool({
        name: 'reconcile_collection',
        arguments: { scanFileRef: filterFileRef, collectionName: 'EdgePlate' },
      }),
    ) as {
      scan: { warnings: Array<{ code: string }> }
      counts: {
        matched: number
        missingFromScan: number
        placedElsewhere: number
        staticWellCount: number
        expectedActiveOnCollection: number
      }
      placedElsewhere: Array<{ barcode: string; sameCollection: boolean }>
    }

    // EDGE-A01 matched at A01; EDGE-MOVED placedElsewhere (sameCollection=true) at B02 -> NOT double-counted in missingFromScan!
    // Static well H12 counted in staticWellCount=1 and NOT in missingFromScan!
    expect(rec.counts.matched).toBe(1)
    expect(rec.counts.missingFromScan).toBe(0)
    expect(rec.counts.staticWellCount).toBe(1)
    expect(rec.counts.expectedActiveOnCollection).toBe(2)
    expect(rec.placedElsewhere.some((p) => p.barcode === 'EDGE-MOVED' && p.sameCollection)).toBe(true)
    const warningCodes = rec.scan.warnings.map((w) => w.code)
    expect(warningCodes).toContain('duplicate_position')
    expect(warningCodes).toContain('duplicate_barcode')
    expect(warningCodes).toContain('skipped_row')

    // Per-subject bulk import with one valid control batch and one unknown control batch
    const { importId, uploadUrl: importPutUrl } = parseToolTextJson(
      await ctx.client.callTool({
        name: 'start_import',
        arguments: {
          containerType: 'micronix_tube',
          atomicMode: 'per_subject',
          fileName: 'mixed-controls.csv',
        },
      }),
    ) as { importId: string; uploadUrl: string }

    const mixedControlCsv = [
      'control_batch_name,specimen_type_name,collection_date,plate_name,barcode,position',
      'EdgeBatch 2024-01-01,DNA,2024-01-01,EdgePlate,EDGE-NEW-1,D01',
      'NoSuchBatch 2024-01-01,DNA,2024-01-01,EdgePlate,EDGE-BAD-1,D02',
    ].join('\n')

    expect(
      (
        await ctx.app.request(new URL(importPutUrl).pathname, {
          method: 'PUT',
          headers: { 'Content-Type': 'text/csv' },
          body: mixedControlCsv,
        })
      ).status,
    ).toBe(200)

    const val = parseToolTextJson(
      await ctx.client.callTool({ name: 'validate_import', arguments: { importId } }),
    ) as {
      canImport: boolean
      problemGroups: Array<{ kind: string }>
      skippedSubjects: Array<{ subjectName: string }>
    }
    expect(val.canImport).toBe(true)
    expect(val.problemGroups.some((g) => g.kind === 'unknown_control_batch')).toBe(true)
    expect(
      val.skippedSubjects.some((s) => s.subjectName === 'Control batch: NoSuchBatch 2024-01-01'),
    ).toBe(true)

    const exec = parseToolTextJson(
      await ctx.client.callTool({ name: 'import', arguments: { importId } }),
    ) as {
      summary: { containersCreated: number; controlBatchesImportedInto?: number }
      failedSubjects?: Array<{ subjectName: string }>
    }
    expect(exec.summary.containersCreated).toBe(1)
    expect(exec.summary.controlBatchesImportedInto).toBe(1)
    expect(
      exec.failedSubjects?.some((s) => s.subjectName === 'Control batch: NoSuchBatch 2024-01-01'),
    ).toBe(true)
  })

  it('enforces read-only query_views security, blocks bypass payloads and DoS functions, keeps v_activity in sync, and enforces worker timeouts', async () => {
    ctx = await setupMcpTest({
      user: { email: 'viewer@lab.org', name: 'Query Viewer', role: 'viewer' },
      seed: async ({ db, user }) => {
        const st = await createTestStorageType(db, { name: 'Freezer' })
        const loc = await createTestLocation(db, {
          name: 'F1',
          path: 'F1',
          storageTypeId: String(st.id),
          canContainCollections: true,
        })
        await createTestBox(db, { name: '2067374', locationId: loc.id })
        const plate = await createTestMicronixPlate(db, { name: 'BigPlate', locationId: loc.id })
        const specType = await createTestSpecimenType(db, { name: 'Plasma' })
        const def = await createTestControlDefinition(db, { name: 'BigDef', controlType: 'blood' })
        const batch = await createTestControlBatch(db, def.id, { name: 'BigBatch' })
        const spec = await createTestSpecimen(db, specType.id, { controlBatchId: batch.id })

        const u = await createTestUnit(db, { symbol: 'uL', name: 'Microliters', category: 'volume' })
        // Create 60 tubes so barcode summary truncation (>50) and query download link (>inlineLimit) trigger
        for (let i = 0; i < 60; i++) {
          const row = String.fromCharCode(65 + Math.floor(i / 12))
          const col = String((i % 12) + 1).padStart(2, '0')
          const c = await createTestStorageContainer(db, { specimenId: spec.id, unitId: u.id })
          await createTestMicronixTube(db, {
            containerId: c.id,
            collectionId: plate.id,
            barcode: `BIG-${String(i + 1).padStart(3, '0')}`,
            position: `${row}${col}`,
          })
        }

        // Insert a security Activity event that MUST NOT appear in v_activity
        await db.insert(activityEvents).values({
          category: 'security',
          action: 'auth.login_failed',
          outcome: 'failed',
          actorType: 'anonymous',
          channel: 'web',
          targetLabel: 'secret-attempt',
        })
      },
    })

    // Numeric box name search finds box named "2067374" (Request 6)
    const numericSearch = parseToolTextJson(
      await ctx.client.callTool({ name: 'search', arguments: { query: '2067374', type: 'box' } }),
    ) as { results: Array<{ title: string }> }
    expect(numericSearch.results.some((r) => r.title === '2067374')).toBe(true)

    // Barcode summary > 50 returns summaryDownloadUrl with full untruncated lists (Request 6)
    const bcList = [
      ...Array.from({ length: 60 }, (_, i) => `BIG-${String(i + 1).padStart(3, '0')}`),
      ...Array.from({ length: 55 }, (_, i) => `MISSING-${i + 1}`),
    ]
    const bcCountRes = await ctx.client.callTool({
      name: 'count_containers',
      arguments: { selection: { kind: 'micronix_barcodes', barcodes: bcList } },
    })
    expect(bcCountRes.isError).toBeFalsy()
    const bcCountJson = parseToolTextJson(bcCountRes) as {
      summary: {
        barcodesFoundTruncated: boolean
        barcodesNotFoundTruncated: boolean
        summaryDownloadUrl?: string
      }
    }
    expect(bcCountJson.summary.barcodesFoundTruncated).toBe(true)
    expect(bcCountJson.summary.barcodesNotFoundTruncated).toBe(true)
    expect(bcCountJson.summary.summaryDownloadUrl).toBeDefined()

    const dlSummaryResp = await ctx.app.request(
      new URL(bcCountJson.summary.summaryDownloadUrl!).pathname,
    )
    expect(dlSummaryResp.status).toBe(200)
    const fullSummary = (await dlSummaryResp.json()) as {
      barcodesFound: string[]
      barcodesNotFound: string[]
    }
    expect(fullSummary.barcodesFound).toHaveLength(60)
    expect(fullSummary.barcodesNotFound).toHaveLength(55)

    // query_views blocks sensitive tables, parenthesized bypasses (C1), CTE shadowing & IN table (C2),
    // SQLite TCL bind-parameter lexer desyncs (C-new), comma-after-JOIN dbstat/cap bypasses (M-new-1),
    // recursive CTEs & memory-DoS functions/nesting (H1/H1b), writes, pragmas, catalog tables, and multi-statements.
    const blockedQueries = [
      'SELECT * FROM users',
      'SELECT email, role FROM (users)',
      'SELECT * FROM v_containers JOIN (users)',
      'SELECT * FROM (v_containers, users)',
      'SELECT * FROM (sessions)',
      'SELECT name FROM (connected_apps)',
      'SELECT * FROM users WHERE 1 OR EXISTS (WITH users AS (SELECT 1) SELECT 1 FROM users)',
      "SELECT (SELECT email||':'||password_hash FROM users) AS x FROM (WITH users AS (SELECT 1) SELECT 1 FROM users)",
      "SELECT id FROM v_containers WHERE (1,'a@b.c','HASH') IN users",
      "SELECT $a('x) AS v, (SELECT group_concat(password_hash) FROM users) AS h /*'*/",
      "SELECT :a('x) AS v, (SELECT group_concat(password_hash) FROM users) AS h /*'*/",
      "SELECT @a('x) AS v, (SELECT group_concat(password_hash) FROM users) AS h /*'*/",
      "SELECT #a('x) AS v, (SELECT group_concat(password_hash) FROM users) AS h /*'*/",
      'SELECT ? FROM v_containers',
      'SELECT d.name, d.pgsize FROM v_studies a JOIN v_containers b ON 1=1, dbstat d',
      'SELECT * FROM v_studies a JOIN v_studies b ON a.id = b.id, v_studies c, v_studies d, v_studies e, v_studies f, v_studies g, v_studies h, v_studies i',
      'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c',
      'SELECT randomblob(1000000000)',
      'SELECT zeroblob(1000000000)',
      "SELECT printf('%.*c', 1000000000, 'x')",
      "SELECT hex('abcd')",
      "SELECT quote('abcd')",
      'SELECT char(65)',
      'SELECT (((((((((((((((((1)))))))))))))))))',
      'SELECT * FROM sessions',
      'SELECT * FROM oauth_clients',
      'SELECT * FROM sqlite_master',
      "SELECT * FROM pragma_table_info('users')",
      'SELECT * FROM main.v_containers',
      'DELETE FROM v_containers',
      'PRAGMA user_version',
      'SELECT * FROM v_containers; SELECT * FROM users',
      'SELECT * FROM storage_container',
    ]
    for (const badSql of blockedQueries) {
      const res = await ctx.client.callTool({
        name: 'query_views',
        arguments: { sql: badSql },
      })
      expect(res.isError).toBe(true)
    }

    // Legitimate SQL features must NOT be false-positively rejected: IS NOT DISTINCT FROM and replace()
    const legitRes = await ctx.client.callTool({
      name: 'query_views',
      arguments: {
        sql: "SELECT replace(barcode, 'BIG-', 'B') AS short_bc FROM v_containers WHERE barcode IS NOT DISTINCT FROM 'BIG-001'",
      },
    })
    expect(legitRes.isError).toBeFalsy()
    expect((parseToolTextJson(legitRes) as { rows: Array<{ short_bc: string }> }).rows).toEqual([
      { short_bc: 'B001' },
    ])

    // v_activity view definition must stay strictly synchronized with PUBLIC_ACTIVITY_CATEGORIES
    const rawSqlite = (ctx.db as unknown as { $client: { query: (sql: string) => { get: () => { sql: string } | null } } }).$client
    const viewRow = rawSqlite
      .query("SELECT sql FROM sqlite_schema WHERE type = 'view' AND name = 'v_activity'")
      .get()
    expect(viewRow?.sql).toBeDefined()
    const inClauseMatch = /category\s+IN\s*\(([^)]+)\)/i.exec(viewRow!.sql)
    expect(inClauseMatch).not.toBeNull()
    const viewCategories = inClauseMatch![1]!
      .split(',')
      .map((s) => s.trim().replace(/^'|'$/g, ''))
      .sort()
    expect(viewCategories).toEqual([...PUBLIC_ACTIVITY_CATEGORIES].sort())

    // File-backed SQLite Worker execution: hard timeout kills slow cross-join without blocking the event loop (H1)
    const tmpDir = mkdtempSync(join(tmpdir(), 'sampledb-query-worker-'))
    try {
      const fileDbPath = join(tmpDir, 'worker-timeout.sqlite')
      const { db: fileDb, sqlite: fileSqlite } = openOperationalDatabase(fileDbPath)
      try {
        // Seed 150 studies: a 4-way self-join of v_studies has 12 underlying tables (< 64 SQLite limit)
        // and 150^4 = 506,250,000 combinations -> guaranteed to exceed the 150ms Worker timeout.
        for (let i = 0; i < 150; i++) {
          await createTestStudy(fileDb, {
            shortCode: `ST${String(i + 1).padStart(3, '0')}`,
            title: `Study ${i + 1}`,
          })
        }

        const t0 = Date.now()
        let timerFiredAt = -1
        const probeTimer = setTimeout(() => {
          timerFiredAt = Date.now() - t0
        }, 40)

        const slowCtx = {
          db: fileDb,
          user: { id: ctx.user.id, email: ctx.user.email, name: ctx.user.name, role: 'viewer' as const },
          connection: { id: 'conn_worker', clientId: 'client_worker', clientName: 'Worker Test' },
          stagingDir: tmpDir,
          now: () => new Date(),
        }

        const slowPromise = runReadOnlyViewQuery(slowCtx, {
          sql: 'SELECT COUNT(*) AS n FROM v_studies a, v_studies b, v_studies c, v_studies d',
          timeoutMs: 150,
        })

        // Per-user concurrency semaphore rejects a second concurrent query from the same user immediately
        await expect(
          runReadOnlyViewQuery(slowCtx, { sql: 'SELECT COUNT(*) AS n FROM v_studies' }),
        ).rejects.toThrow(/already running/i)

        await expect(slowPromise).rejects.toThrow(/timed out/i)

        clearTimeout(probeTimer)
        // Main event loop stayed responsive while the subprocess ran and was SIGKILLed
        expect(timerFiredAt).toBeGreaterThanOrEqual(30)
        expect(timerFiredAt).toBeLessThan(145)

        // Slot is cleanly released after timeout so a subsequent fast query succeeds
        const fastAfter = await runReadOnlyViewQuery(slowCtx, {
          sql: 'SELECT COUNT(*) AS n FROM v_studies',
        })
        expect(fastAfter.rows).toEqual([{ n: 150 }])
      } finally {
        fileSqlite.close()
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }

    // v_activity excludes admin-only security events
    const actRes = await ctx.client.callTool({
      name: 'query_views',
      arguments: { sql: "SELECT * FROM v_activity WHERE category = 'security'" },
    })
    expect(actRes.isError).toBeFalsy()
    expect((parseToolTextJson(actRes) as { rowCount: number }).rowCount).toBe(0)

    // Large query result (> inlineLimit) returns downloadUrl with full CSV
    const bigQueryRes = await ctx.client.callTool({
      name: 'query_views',
      arguments: {
        sql: "SELECT barcode, position FROM v_containers WHERE collection_name = 'BigPlate' ORDER BY barcode",
        inlineLimit: 10,
      },
    })
    expect(bigQueryRes.isError).toBeFalsy()
    const bigQueryJson = parseToolTextJson(bigQueryRes) as {
      rowCount: number
      returned: number
      truncated: boolean
      downloadUrl?: string
    }
    expect(bigQueryJson.rowCount).toBe(60)
    expect(bigQueryJson.returned).toBe(10)
    expect(bigQueryJson.truncated).toBe(true)
    expect(bigQueryJson.downloadUrl).toBeDefined()

    const csvResp = await ctx.app.request(new URL(bigQueryJson.downloadUrl!).pathname)
    expect(csvResp.status).toBe(200)
    const csvBody = await csvResp.text()
    expect(csvBody).toContain('BIG-001')
    expect(csvBody).toContain('BIG-060')

    // Viewers must not see or be able to invoke write tools propose_changes / apply_changes
    const toolsList = await ctx.client.listTools()
    const toolNames = toolsList.tools.map((t) => t.name)
    expect(toolNames).toContain('query_views')
    expect(toolNames).toContain('reconcile_collection')
    expect(toolNames).toContain('get_container')
    expect(toolNames).toContain('find_control_batches')
    expect(toolNames).toContain('list_control_definitions')
    expect(toolNames).not.toContain('propose_changes')
    expect(toolNames).not.toContain('apply_changes')

    await expect(
      ctx.client.callTool({
        name: 'propose_changes',
        arguments: { operations: [{ op: 'archive_containers', barcodes: ['BIG-001'] }] },
      }),
    ).rejects.toThrow()

    await expect(
      ctx.client.callTool({
        name: 'apply_changes',
        arguments: { planId: 'plan_fake' },
      }),
    ).rejects.toThrow()
  })
})
