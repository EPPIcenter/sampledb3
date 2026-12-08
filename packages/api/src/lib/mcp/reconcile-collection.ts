import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { gridPositionKey, parseCsv, type GridCollectionType } from '@sampledb/contract'
import type { Database } from '../../db/client'
import {
  cryovialTube,
  micronixTube,
  staticWell,
  storageContainer,
} from '../../db/schema'
import { loadContainerReadViewsByIds, type ContainerReadView } from '../container-read-view'
import { lastPlacementOf } from '../container-wire-mapper'
import { ValidationError } from '../error-handler'
import { parsePlateCSV } from '../plate-csv'
import { getScannerConfigurationById, getScannerConfigurations } from '../settings'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../sql-helpers'
import { resolveLiveCollection, type ResolvableCollectionType } from './name-resolvers'

const BARCODE_HEADERS = new Set([
  'tube id',
  'tube_id',
  'tubeid',
  'barcode',
  'tube barcode',
  'tube_barcode',
])

const POSITION_HEADERS = new Set([
  'position',
  'well',
  'well position',
  'well_position',
  'pos',
])

const ROW_HEADERS = new Set(['row', 'well row', 'well_row'])
const COL_HEADERS = new Set(['column', 'col', 'well column', 'well_column'])
const RACK_ID_HEADERS = new Set(['rack id', 'rack_id', 'rackid', 'plate barcode', 'plate_barcode'])
const DATE_HEADERS = new Set(['date', 'scan date', 'scan_date', 'timestamp'])

const EMPTY_BARCODE_MARKERS = new Set(['no tube', 'no_tube', 'empty', 'no read', 'noread'])

export interface ParsedScanRow {
  position: string
  barcode: string
  rackId?: string
  scanDate?: string
}

export interface ReconcileScanWarning {
  code: 'duplicate_position' | 'duplicate_barcode' | 'skipped_row'
  rowNumber?: number
  position?: string
  barcode?: string
  message: string
}

export interface ParsedReconcileScanCsv {
  rows: ParsedScanRow[]
  totalDataRows: number
  nonEmptyTubeRows: number
  detectedPlateLabel?: string
  detectedRackId?: string
  detectedHeaderRow: number
  warnings: ReconcileScanWarning[]
}

function normalizeHeader(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ')
}

function extractPlateLabel(row: readonly string[]): string | undefined {
  const first = (row[0] ?? '').trim()
  const lower = first.toLowerCase()
  if (lower.startsWith('plate_label:') || lower.startsWith('plate label:')) {
    const afterColon = first.slice(first.indexOf(':') + 1).trim()
    if (afterColon.length > 0) return afterColon
    const second = (row[1] ?? '').trim()
    return second.length > 0 ? second : undefined
  }
  if (lower === 'plate_label' || lower === 'plate label') {
    const second = (row[1] ?? '').trim()
    return second.length > 0 ? second : undefined
  }
  return undefined
}

function detectPlateLabelFromCsv(csvText: string): string | undefined {
  const rawLines = parseCsv(csvText, { skipBlankRows: true })
  const maxScan = Math.min(rawLines.length, 10)
  for (let i = 0; i < maxScan; i++) {
    const label = extractPlateLabel(rawLines[i])
    if (label) return label
  }
  return undefined
}

function isBlankBarcode(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return true
  return EMPTY_BARCODE_MARKERS.has(trimmed.toLowerCase())
}

function barcodeOfView(view: ContainerReadView): string | null {
  return view.micronixTube?.barcode ?? view.cryovialTube?.barcode ?? null
}

interface RawScanCandidate {
  rowNumber: number
  rawPosition: string
  rawBarcode: string
  rackId?: string
  scanDate?: string
}

function normalizeAndDeduplicateScanCandidates(
  candidates: readonly RawScanCandidate[],
  collectionType: GridCollectionType,
): {
  rows: ParsedScanRow[]
  totalDataRows: number
  detectedRackId?: string
  warnings: ReconcileScanWarning[]
} {
  const byPosition = new Map<string, ParsedScanRow>()
  const barcodePositions = new Map<string, string[]>()
  const warnings: ReconcileScanWarning[] = []
  let totalDataRows = 0
  let detectedRackId: string | undefined

  for (const cand of candidates) {
    const pos = gridPositionKey(cand.rawPosition, collectionType)
    if (!pos) {
      warnings.push({
        code: 'skipped_row',
        rowNumber: cand.rowNumber,
        message: `Skipped row ${cand.rowNumber} with non-grid position "${cand.rawPosition}".`,
      })
      continue
    }

    totalDataRows++
    if (cand.rackId && !detectedRackId) {
      detectedRackId = cand.rackId
    }

    if (isBlankBarcode(cand.rawBarcode)) {
      // Never delete an earlier non-empty read if a later duplicate row is blank.
      continue
    }

    const barcode = cand.rawBarcode.trim()
    const existingAtPos = byPosition.get(pos)
    if (existingAtPos) {
      warnings.push({
        code: 'duplicate_position',
        rowNumber: cand.rowNumber,
        position: pos,
        barcode,
        message: `Duplicate scan row for position ${pos} on row ${cand.rowNumber} (keeping earlier barcode "${existingAtPos.barcode}", ignoring "${barcode}").`,
      })
      continue
    }

    const folded = barcode.toLowerCase()
    const seenPositions = barcodePositions.get(folded)
    if (seenPositions) {
      seenPositions.push(pos)
      warnings.push({
        code: 'duplicate_barcode',
        rowNumber: cand.rowNumber,
        position: pos,
        barcode,
        message: `Barcode "${barcode}" appears at multiple positions in the scan CSV (${seenPositions.join(', ')}).`,
      })
    } else {
      barcodePositions.set(folded, [pos])
    }

    byPosition.set(pos, {
      position: pos,
      barcode,
      ...(cand.rackId ? { rackId: cand.rackId } : {}),
      ...(cand.scanDate ? { scanDate: cand.scanDate } : {}),
    })
  }

  if (totalDataRows === 0 && candidates.length > 0) {
    throw new ValidationError(
      `No valid ${collectionType} Grid positions found in scan CSV.`,
    )
  }

  return {
    rows: [...byPosition.values()],
    totalDataRows,
    ...(detectedRackId ? { detectedRackId } : {}),
    warnings,
  }
}

/**
 * Parse a plate/box scanner CSV as-is, automatically skipping preamble rows like
 * `plate_label: ...`, recognizing Position/Well (or Row + Column) and Tube ID/Barcode
 * columns (plus optional Rack ID and Date), ignoring blank rows, empty wells, and trailing
 * non-grid footer lines (reported in `warnings`).
 */
export function parseReconcileScanCsv(
  csvText: string,
  collectionType: GridCollectionType,
): ParsedReconcileScanCsv {
  const rawLines = parseCsv(csvText, { skipBlankRows: true })
  if (rawLines.length === 0) {
    throw new ValidationError('Scan CSV is empty.')
  }

  let detectedPlateLabel: string | undefined
  let headerRowIndex = -1
  let barcodeIdx = -1
  let positionIdx = -1
  let rowIdx = -1
  let colIdx = -1
  let rackIdIdx = -1
  let dateIdx = -1

  const maxHeaderScan = Math.min(rawLines.length, 25)
  for (let i = 0; i < maxHeaderScan; i++) {
    const line = rawLines[i]
    const label = extractPlateLabel(line)
    if (label && !detectedPlateLabel) {
      detectedPlateLabel = label
      continue
    }

    const normalized = line.map(normalizeHeader)
    const bIdx = normalized.findIndex((h) => BARCODE_HEADERS.has(h))
    const pIdx = normalized.findIndex((h) => POSITION_HEADERS.has(h))
    const rIdx = normalized.findIndex((h) => ROW_HEADERS.has(h))
    const cIdx = normalized.findIndex((h) => COL_HEADERS.has(h))

    if (bIdx >= 0 && (pIdx >= 0 || (rIdx >= 0 && cIdx >= 0))) {
      headerRowIndex = i
      barcodeIdx = bIdx
      positionIdx = pIdx
      rowIdx = rIdx
      colIdx = cIdx
      rackIdIdx = normalized.findIndex((h) => RACK_ID_HEADERS.has(h))
      dateIdx = normalized.findIndex((h) => DATE_HEADERS.has(h))
      break
    }
  }

  if (headerRowIndex < 0) {
    throw new ValidationError(
      'Could not find scanner CSV header row with a barcode column (Tube ID / Barcode) and position column (Position / Well, or Row + Column).',
    )
  }

  const candidates: RawScanCandidate[] = []
  for (let i = headerRowIndex + 1; i < rawLines.length; i++) {
    const cells = rawLines[i]
    if (cells.every((cell) => cell.trim() === '')) continue

    const rawPos =
      positionIdx >= 0
        ? (cells[positionIdx] ?? '').trim()
        : `${(cells[rowIdx] ?? '').trim()}${(cells[colIdx] ?? '').trim().padStart(2, '0')}`
    if (!rawPos) continue

    const rackId = rackIdIdx >= 0 ? (cells[rackIdIdx] ?? '').trim() || undefined : undefined
    const scanDate = dateIdx >= 0 ? (cells[dateIdx] ?? '').trim() || undefined : undefined
    candidates.push({
      rowNumber: i + 1,
      rawPosition: rawPos,
      rawBarcode: cells[barcodeIdx] ?? '',
      ...(rackId ? { rackId } : {}),
      ...(scanDate ? { scanDate } : {}),
    })
  }

  const normalized = normalizeAndDeduplicateScanCandidates(candidates, collectionType)
  return {
    rows: normalized.rows,
    totalDataRows: normalized.totalDataRows,
    nonEmptyTubeRows: normalized.rows.length,
    ...(detectedPlateLabel ? { detectedPlateLabel } : {}),
    ...(normalized.detectedRackId ? { detectedRackId: normalized.detectedRackId } : {}),
    detectedHeaderRow: headerRowIndex + 1,
    warnings: normalized.warnings,
  }
}

export interface ReconcileMatchedItem {
  position: string
  barcode: string
  containerId: number
}

export interface ReconcileMissingFromScanItem {
  containerId: number
  position?: string
  storedPosition?: string
  barcode?: string
  unplaced?: boolean
  scannedBarcodeAtPosition?: string
}

export interface ReconcileNotInDatabaseItem {
  position: string
  barcode: string
  expectedBarcodeAtPosition?: string
}

export interface ReconcilePlacedElsewhereItem {
  scannedPosition: string
  barcode: string
  containerId: number
  dbCollectionType: string
  dbCollectionName: string
  dbPosition?: string
  sameCollection: boolean
  expectedBarcodeAtPosition?: string
}

export interface ReconcileArchivedInScanItem {
  scannedPosition: string
  barcode: string
  containerId: number
  archivedAt: string
  archiveReason?: string
  lastCollectionName?: string
  lastPosition?: string
}

export interface ReconcilePreviouslyArchivedItem {
  containerId: number
  barcode?: string
  archivedAt: string
  archiveReason?: string
  lastPosition?: string
}

export interface ReconcileCollectionResult {
  collection: {
    type: GridCollectionType
    id: number
    name: string
    barcode?: string
    locationPath?: string
  }
  scan: {
    totalDataRows: number
    nonEmptyTubeRows: number
    detectedPlateLabel?: string
    detectedRackId?: string
    warnings: ReconcileScanWarning[]
  }
  counts: {
    matched: number
    missingFromScan: number
    notInDatabase: number
    placedElsewhere: number
    archivedInScan: number
    previouslyArchivedFromCollection: number
    expectedActiveOnCollection: number
    staticWellCount: number
  }
  matched: ReconcileMatchedItem[]
  missingFromScan: ReconcileMissingFromScanItem[]
  notInDatabase: ReconcileNotInDatabaseItem[]
  placedElsewhere: ReconcilePlacedElsewhereItem[]
  archivedInScan: ReconcileArchivedInScanItem[]
  previouslyArchivedFromCollection: ReconcilePreviouslyArchivedItem[]
}

/**
 * Reconcile a plate/box scanner CSV against SampleDB for a named Collection.
 * Uses `loadContainerReadViewsByIds` (ADR 0009) for all Container placement and custody reads.
 * Produces the six canonical reconciliation buckets without modifying the database.
 */
export async function reconcileCollectionScan(
  db: Database,
  params: {
    csvText: string
    collectionName: string
    collectionType?: ResolvableCollectionType
    scannerConfigurationName?: string
    userId?: number
  },
): Promise<ReconcileCollectionResult> {
  const resolvedCollection = await resolveLiveCollection(db, {
    name: params.collectionName,
    collectionType: params.collectionType,
  })

  if (
    resolvedCollection.type !== 'micronix_plate' &&
    resolvedCollection.type !== 'cryovial_box'
  ) {
    throw new ValidationError(
      `Collection "${resolvedCollection.name}" is a ${resolvedCollection.type}. Only grid Collections (micronix_plate or cryovial_box) can be reconciled against a scanner CSV.`,
    )
  }

  const gridType: GridCollectionType = resolvedCollection.type

  let parsedScan: ParsedReconcileScanCsv
  if (params.scannerConfigurationName) {
    const configs = await getScannerConfigurations(db, params.userId)
    const trimmed = params.scannerConfigurationName.trim().toLowerCase()
    const match = configs?.configurations.find((c) => c.name.toLowerCase() === trimmed)
    const config = match ? await getScannerConfigurationById(db, match.id) : null
    if (!config) {
      throw new ValidationError(
        `Scanner configuration "${params.scannerConfigurationName}" not found.`,
      )
    }
    const rawParsed = parsePlateCSV(params.csvText, config)
    const candidates: RawScanCandidate[] = rawParsed.map((row, idx) => ({
      rowNumber: config.skipRows + idx + 2,
      rawPosition: row.wellPosition,
      rawBarcode: row.barcode,
    }))
    const normalized = normalizeAndDeduplicateScanCandidates(candidates, gridType)
    const detectedPlateLabel = detectPlateLabelFromCsv(params.csvText)
    parsedScan = {
      rows: normalized.rows,
      totalDataRows: normalized.totalDataRows,
      nonEmptyTubeRows: normalized.rows.length,
      ...(detectedPlateLabel ? { detectedPlateLabel } : {}),
      ...(normalized.detectedRackId ? { detectedRackId: normalized.detectedRackId } : {}),
      detectedHeaderRow: config.skipRows + 1,
      warnings: normalized.warnings,
    }
  } else {
    parsedScan = parseReconcileScanCsv(params.csvText, gridType)
  }

  // Collect IDs of active tubes on this Collection, static wells (counted separately — unbarcoded),
  // previously archived containers whose last Collection was this plate/box, and scanned barcodes.
  let activeTubeIds: number[] = []
  let staticWellCount = 0

  if (gridType === 'micronix_plate') {
    const [tubes, wells] = await Promise.all([
      db
        .select({ id: micronixTube.id })
        .from(micronixTube)
        .innerJoin(storageContainer, eq(micronixTube.id, storageContainer.id))
        .where(
          and(
            eq(micronixTube.collectionId, resolvedCollection.id),
            isNull(storageContainer.archivedAt),
          ),
        ),
      db
        .select({ id: staticWell.id })
        .from(staticWell)
        .innerJoin(storageContainer, eq(staticWell.id, storageContainer.id))
        .where(
          and(
            eq(staticWell.collectionId, resolvedCollection.id),
            isNull(storageContainer.archivedAt),
          ),
        ),
    ])
    activeTubeIds = tubes.map((t) => t.id)
    staticWellCount = wells.length
  } else {
    const tubes = await db
      .select({ id: cryovialTube.id })
      .from(cryovialTube)
      .innerJoin(storageContainer, eq(cryovialTube.id, storageContainer.id))
      .where(
        and(
          eq(cryovialTube.collectionId, resolvedCollection.id),
          isNull(storageContainer.archivedAt),
        ),
      )
    activeTubeIds = tubes.map((t) => t.id)
  }

  const archivedFromHereIdRows = await db
    .select({ id: storageContainer.id })
    .from(storageContainer)
    .where(
      and(
        isNotNull(storageContainer.archivedAt),
        eq(storageContainer.archivedFromCollectionType, gridType),
        eq(storageContainer.archivedFromCollectionId, resolvedCollection.id),
      ),
    )
  const archivedFromHereIds = archivedFromHereIdRows.map((r) => r.id)

  const scannedFolded = [...new Set(parsedScan.rows.map((r) => r.barcode.trim().toLowerCase()))]
  const scannedDbIds = new Set<number>()
  for (const chunk of chunkArray(scannedFolded, SQL_IN_CHUNK_SIZE)) {
    const [mRows, cRows] = await Promise.all([
      db
        .select({ id: micronixTube.id })
        .from(micronixTube)
        .where(inArray(sql`lower(trim(${micronixTube.barcode}))`, chunk)),
      db
        .select({ id: cryovialTube.id })
        .from(cryovialTube)
        .where(inArray(sql`lower(trim(${cryovialTube.barcode}))`, chunk)),
    ])
    for (const r of mRows) scannedDbIds.add(r.id)
    for (const r of cRows) scannedDbIds.add(r.id)
  }

  // Hydrate all relevant Containers through the canonical ContainerReadView loader (ADR 0009).
  const allIds = [...new Set([...activeTubeIds, ...archivedFromHereIds, ...scannedDbIds])]
  const viewsById = await loadContainerReadViewsByIds(db, allIds)

  interface ActiveDbTube {
    containerId: number
    barcode: string | null
    position: string | null
    normalizedPosition: string | null
  }

  const activeDbTubes: ActiveDbTube[] = []
  for (const id of activeTubeIds) {
    const view = viewsById.get(id)
    if (!view) continue
    const pos = view.placement.collection?.position ?? null
    activeDbTubes.push({
      containerId: id,
      barcode: barcodeOfView(view),
      position: pos,
      normalizedPosition: gridPositionKey(pos, gridType),
    })
  }

  const expectedByPosition = new Map<string, ActiveDbTube>()
  const unplacedActive: ActiveDbTube[] = []
  for (const c of activeDbTubes) {
    if (c.normalizedPosition && !expectedByPosition.has(c.normalizedPosition)) {
      expectedByPosition.set(c.normalizedPosition, c)
    } else {
      unplacedActive.push(c)
    }
  }

  // Index hydrated scanned Containers by folded barcode.
  const dbByFoldedBarcode = new Map<string, ContainerReadView[]>()
  for (const id of scannedDbIds) {
    const view = viewsById.get(id)
    const barcode = view ? barcodeOfView(view) : null
    if (!view || !barcode) continue
    const key = barcode.trim().toLowerCase()
    const list = dbByFoldedBarcode.get(key)
    if (list) list.push(view)
    else dbByFoldedBarcode.set(key, [view])
  }

  const matched: ReconcileMatchedItem[] = []
  const missingFromScan: ReconcileMissingFromScanItem[] = []
  const notInDatabase: ReconcileNotInDatabaseItem[] = []
  const placedElsewhere: ReconcilePlacedElsewhereItem[] = []
  const archivedInScan: ReconcileArchivedInScanItem[] = []

  // Tracks every active tube on this Collection that appeared anywhere in the scan
  // (either matched at its expected cell OR found moved to another cell on the same Collection)
  // so moved-on-same-plate tubes are never double-counted in missingFromScan.
  const accountedActiveIds = new Set<number>()
  const scannedAtPosition = new Map<string, ParsedScanRow>(
    parsedScan.rows.map((r) => [r.position, r]),
  )

  for (const scanRow of parsedScan.rows) {
    const folded = scanRow.barcode.trim().toLowerCase()
    const expected = expectedByPosition.get(scanRow.position)

    if (
      expected &&
      expected.barcode &&
      expected.barcode.trim().toLowerCase() === folded
    ) {
      matched.push({
        position: scanRow.position,
        barcode: expected.barcode,
        containerId: expected.containerId,
      })
      accountedActiveIds.add(expected.containerId)
      continue
    }

    const dbMatches = dbByFoldedBarcode.get(folded) ?? []
    if (dbMatches.length === 0) {
      notInDatabase.push({
        position: scanRow.position,
        barcode: scanRow.barcode,
        ...(expected?.barcode ? { expectedBarcodeAtPosition: expected.barcode } : {}),
      })
      continue
    }

    // Prefer an active match over an archived one if a legacy duplicate exists.
    const activeMatch = dbMatches.find((m) => m.container.archivedAt == null)
    if (activeMatch) {
      const placedColl = activeMatch.placement.collection
      const sameCollection =
        placedColl?.type === gridType &&
        placedColl.id === resolvedCollection.id
      if (sameCollection) {
        accountedActiveIds.add(activeMatch.container.id)
      }
      placedElsewhere.push({
        scannedPosition: scanRow.position,
        barcode: barcodeOfView(activeMatch) ?? scanRow.barcode,
        containerId: activeMatch.container.id,
        dbCollectionType: placedColl?.type ?? 'unknown',
        dbCollectionName: placedColl?.name ?? 'Unknown',
        ...(placedColl?.position ? { dbPosition: placedColl.position } : {}),
        sameCollection,
        ...(expected?.barcode ? { expectedBarcodeAtPosition: expected.barcode } : {}),
      })
      continue
    }

    const archivedMatch = dbMatches[0]!
    const lp = lastPlacementOf(archivedMatch.container)
    archivedInScan.push({
      scannedPosition: scanRow.position,
      barcode: barcodeOfView(archivedMatch) ?? scanRow.barcode,
      containerId: archivedMatch.container.id,
      archivedAt: archivedMatch.container.archivedAt!,
      ...(archivedMatch.container.archiveReason
        ? { archiveReason: archivedMatch.container.archiveReason }
        : {}),
      ...(lp?.collectionName ? { lastCollectionName: lp.collectionName } : {}),
      ...(lp?.position ? { lastPosition: lp.position } : {}),
    })
  }

  for (const [pos, expected] of expectedByPosition.entries()) {
    if (accountedActiveIds.has(expected.containerId)) continue
    const scannedHere = scannedAtPosition.get(pos)
    missingFromScan.push({
      containerId: expected.containerId,
      position: pos,
      ...(expected.barcode ? { barcode: expected.barcode } : {}),
      ...(scannedHere ? { scannedBarcodeAtPosition: scannedHere.barcode } : {}),
    })
  }

  for (const u of unplacedActive) {
    if (accountedActiveIds.has(u.containerId)) continue
    missingFromScan.push({
      containerId: u.containerId,
      ...(u.position ? { storedPosition: u.position } : {}),
      ...(u.barcode ? { barcode: u.barcode } : {}),
      unplaced: true,
    })
  }

  const archivedInScanIds = new Set(archivedInScan.map((a) => a.containerId))
  const previouslyArchivedFromCollection: ReconcilePreviouslyArchivedItem[] = []
  for (const id of archivedFromHereIds) {
    if (archivedInScanIds.has(id)) continue
    const view = viewsById.get(id)
    if (!view || !view.container.archivedAt) continue
    const lp = lastPlacementOf(view.container)
    const barcode = barcodeOfView(view) ?? undefined
    previouslyArchivedFromCollection.push({
      containerId: id,
      ...(barcode ? { barcode } : {}),
      archivedAt: view.container.archivedAt,
      ...(view.container.archiveReason ? { archiveReason: view.container.archiveReason } : {}),
      ...(lp?.position ? { lastPosition: lp.position } : {}),
    })
  }

  // Deterministic ordering by position / barcode
  matched.sort((a, b) => a.position.localeCompare(b.position))
  missingFromScan.sort((a, b) => (a.position ?? 'ZZZ').localeCompare(b.position ?? 'ZZZ'))
  notInDatabase.sort((a, b) => a.position.localeCompare(b.position))
  placedElsewhere.sort((a, b) => a.scannedPosition.localeCompare(b.scannedPosition))
  archivedInScan.sort((a, b) => a.scannedPosition.localeCompare(b.scannedPosition))
  previouslyArchivedFromCollection.sort((a, b) =>
    (a.lastPosition ?? 'ZZZ').localeCompare(b.lastPosition ?? 'ZZZ'),
  )

  return {
    collection: {
      type: gridType,
      id: resolvedCollection.id,
      name: resolvedCollection.name,
      ...(resolvedCollection.barcode ? { barcode: resolvedCollection.barcode } : {}),
      ...(resolvedCollection.locationPath ? { locationPath: resolvedCollection.locationPath } : {}),
    },
    scan: {
      totalDataRows: parsedScan.totalDataRows,
      nonEmptyTubeRows: parsedScan.nonEmptyTubeRows,
      ...(parsedScan.detectedPlateLabel
        ? { detectedPlateLabel: parsedScan.detectedPlateLabel }
        : {}),
      ...(parsedScan.detectedRackId ? { detectedRackId: parsedScan.detectedRackId } : {}),
      warnings: parsedScan.warnings,
    },
    counts: {
      matched: matched.length,
      missingFromScan: missingFromScan.length,
      notInDatabase: notInDatabase.length,
      placedElsewhere: placedElsewhere.length,
      archivedInScan: archivedInScan.length,
      previouslyArchivedFromCollection: previouslyArchivedFromCollection.length,
      expectedActiveOnCollection: activeDbTubes.length,
      staticWellCount,
    },
    matched,
    missingFromScan,
    notInDatabase,
    placedElsewhere,
    archivedInScan,
    previouslyArchivedFromCollection,
  }
}
