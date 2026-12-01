import type { Database } from '../db/client'
import {
  micronixPlate,
  micronixTube,
  staticWell,
  storageContainer,
  storageContainerTag,
  tag,
} from '../db/schema'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { gridCellKeys, gridPositionKey } from '@sampledb/contract'
import { getScannerConfigurationById } from './settings'
import { parsePlateCSV, normalizeWellPosition } from './plate-csv'

/**
 * `unplaced_in_scan`: the scanned tube belongs to this plate but has no grid position
 * (or a stored position that is not a plate cell), so it is expected, not extra.
 * `archived_in_scan`: the scanned barcode belongs to an Archived container.
 */
export type WellValidationStatus =
  | 'match'
  | 'mismatch'
  | 'missing_in_scan'
  | 'extra_in_scan'
  | 'unplaced_in_scan'
  | 'archived_in_scan'

/** Where the scanned barcode is registered (plate + position), when it differs from expected or is extra. */
export interface ScanBarcodeOrigin {
  plateId: number
  plateName: string
  position: string
}

/** Archive metadata for a scanned barcode belonging to an Archived container. */
export interface ScanBarcodeArchive {
  containerId: number
  archivedAt: string
  archiveReason: string | null
  archivedFromCollectionName: string | null
  archivedFromPosition: string | null
}

export interface WellValidationResult {
  position: string
  scanBarcode: string | null
  expectedBarcode: string | null
  status: WellValidationStatus
  exhausted: boolean
  tags: string[]
  /** When status is mismatch or extra_in_scan and the scanned barcode exists in DB, where it is registered. */
  scanBarcodeOrigin: ScanBarcodeOrigin | null
  /** When status is archived_in_scan, archive details for the scanned container. */
  scanBarcodeArchive: ScanBarcodeArchive | null
}

export interface ValidateScanSummary {
  /** Every tube in the plate, placed or unplaced, plus placed static wells. */
  totalExpected: number
  matched: number
  /** Placed wells empty in the scan, plus unplaced tubes whose barcode is nowhere in the scan. */
  missingInScan: number
  extraInScan: number
  /** Unplaced tubes of this plate whose barcode the scan found at some position. */
  unplacedInScan: number
  /** Scanned barcodes belonging to Archived containers. */
  archivedInScan: number
  mismatch: number
  exhaustedCount: number
  taggedCount: number
}

/** A tube in the plate with no grid position, or a stored position that is not a plate cell. */
export interface UnplacedTubeResult {
  barcode: string
  /** The stored position as recorded, or null when none is recorded. */
  storedPosition: string | null
  /** Where the scan found this barcode, or null when it is not in the scan. */
  scannedPosition: string | null
}

export interface ValidateScanResult {
  plate: { id: number; name: string }
  summary: ValidateScanSummary
  wells: WellValidationResult[]
  unplaced: UnplacedTubeResult[]
}

export interface InferPlateResult {
  plate: { id: number; name: string }
}

/** Per-plate summary when inference cannot determine a single plate. */
export interface InferenceReportPlateBreakdownEntry {
  plateId: number
  plateName: string
  tubeCount: number
  inExpectedPositionCount: number
}

/** Detailed report when plate cannot be inferred (unknown/archived barcodes and/or multiple plates). */
export interface InferenceReport {
  unknownBarcodes: string[]
  archivedBarcodes: string[]
  plateBreakdown: InferenceReportPlateBreakdownEntry[]
}

export type InferPlateOrReportResult =
  | { plate: { id: number; name: string } }
  | { inferenceReport: InferenceReport }

/** Infer which plate the scanned barcodes belong to. All non-empty barcodes must exist, not be archived, and belong to the same plate. */
export async function inferPlateFromScan(
  database: Database,
  params: { csvText: string; scannerConfigurationId: string }
): Promise<InferPlateResult> {
  const config = await getScannerConfigurationById(database, params.scannerConfigurationId)
  if (!config) {
    throw new Error('Scanner configuration not found')
  }

  const parsed = parsePlateCSV(params.csvText, config)
  const barcodes = new Set<string>()
  for (const row of parsed) {
    const b = row.barcode.trim()
    if (b !== '') barcodes.add(b)
  }

  if (barcodes.size === 0) {
    throw new Error('Cannot infer plate: scan has no barcodes')
  }

  const barcodeList = [...barcodes]
  const rows = await database
    .select({
      barcode: micronixTube.barcode,
      plateId: micronixPlate.id,
      plateName: micronixPlate.name,
      archivedAt: storageContainer.archivedAt,
    })
    .from(micronixTube)
    .innerJoin(storageContainer, eq(micronixTube.id, storageContainer.id))
    .leftJoin(micronixPlate, eq(micronixTube.collectionId, micronixPlate.id))
    .where(inArray(micronixTube.barcode, barcodeList))

  const foundOnPlateBarcodes = new Set<string>()
  const archivedBarcodesSet = new Set<string>()
  const platesByKey = new Map<string, { id: number; name: string }>()
  for (const row of rows) {
    if (row.archivedAt != null) {
      archivedBarcodesSet.add(row.barcode)
    } else if (row.plateId != null && row.plateName != null) {
      foundOnPlateBarcodes.add(row.barcode)
      platesByKey.set(`${row.plateId}`, { id: row.plateId, name: row.plateName })
    }
  }

  const archived = barcodeList.filter((b) => archivedBarcodesSet.has(b))
  if (archived.length > 0) {
    throw new Error(`Archived barcode(s): ${archived.join(', ')}`)
  }

  const unknown = barcodeList.filter((b) => !foundOnPlateBarcodes.has(b))
  if (unknown.length > 0) {
    throw new Error(`Unknown barcode(s): ${unknown.join(', ')}`)
  }

  const plates = [...platesByKey.values()]
  if (plates.length > 1) {
    throw new Error(`Tubes from multiple plates: ${plates.map((p) => p.name).join(', ')}`)
  }
  const plate = plates[0]!
  return { plate }
}

/**
 * Infer plate from scan or return a detailed inference report when that is not possible
 * (no barcodes → throws; unknown/archived barcodes and/or multiple plates → returns inferenceReport).
 */
export async function inferPlateOrGetReport(
  database: Database,
  params: { csvText: string; scannerConfigurationId: string }
): Promise<InferPlateOrReportResult> {
  const config = await getScannerConfigurationById(database, params.scannerConfigurationId)
  if (!config) {
    throw new Error('Scanner configuration not found')
  }

  const parsed = parsePlateCSV(params.csvText, config)
  const barcodes = new Set<string>()
  const scannedByPosition = new Map<string, string>()
  for (const row of parsed) {
    const pos = normalizeWellPosition(row.wellPosition)
    if (pos) scannedByPosition.set(pos, row.barcode)
    const b = row.barcode.trim()
    if (b !== '') barcodes.add(b)
  }

  if (barcodes.size === 0) {
    throw new Error('Cannot infer plate: scan has no barcodes')
  }

  const barcodeList = [...barcodes]
  const rows = await database
    .select({
      barcode: micronixTube.barcode,
      position: micronixTube.position,
      plateId: micronixPlate.id,
      plateName: micronixPlate.name,
      archivedAt: storageContainer.archivedAt,
    })
    .from(micronixTube)
    .innerJoin(storageContainer, eq(micronixTube.id, storageContainer.id))
    .leftJoin(micronixPlate, eq(micronixTube.collectionId, micronixPlate.id))
    .where(inArray(micronixTube.barcode, barcodeList))

  const foundOnPlateBarcodes = new Set<string>()
  const archivedBarcodesSet = new Set<string>()
  const byPlateId = new Map<
    number,
    { plateName: string; entries: { barcode: string; position: string }[] }
  >()
  for (const row of rows) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- barcode column nullable at runtime
    if (row.barcode == null) continue
    if (row.archivedAt != null) {
      archivedBarcodesSet.add(row.barcode)
      continue
    }
    if (row.plateId == null || row.plateName == null) continue
    foundOnPlateBarcodes.add(row.barcode)
    const pos = (row.position ?? '').trim()
    const existing = byPlateId.get(row.plateId)
    if (existing) {
      existing.entries.push({ barcode: row.barcode, position: pos })
    } else {
      byPlateId.set(row.plateId, {
        plateName: row.plateName,
        entries: [{ barcode: row.barcode, position: pos }],
      })
    }
  }

  const archivedBarcodes = barcodeList.filter((b) => archivedBarcodesSet.has(b))
  const unknownBarcodes = barcodeList.filter((b) => !archivedBarcodesSet.has(b) && !foundOnPlateBarcodes.has(b))
  const plateBreakdown: InferenceReportPlateBreakdownEntry[] = []
  for (const [plateId, { plateName, entries }] of byPlateId) {
    const tubeCount = entries.length
    const inExpectedPositionCount = entries.filter((e) => {
      const norm = normalizeWellPosition(e.position)
      return norm && (scannedByPosition.get(norm) ?? '').trim() === e.barcode
    }).length
    plateBreakdown.push({
      plateId,
      plateName,
      tubeCount,
      inExpectedPositionCount,
    })
  }

  const singlePlateNoIssues =
    unknownBarcodes.length === 0 && archivedBarcodes.length === 0 && plateBreakdown.length === 1
  if (singlePlateNoIssues) {
    const plate = plateBreakdown[0]!
    return { plate: { id: plate.plateId, name: plate.plateName } }
  }

  return {
    inferenceReport: {
      unknownBarcodes,
      archivedBarcodes,
      plateBreakdown,
    },
  }
}

interface ExpectedWell {
  barcode: string | null
  remainingQuantity: number | null
  tags: string[]
}

export async function validatePlateScan(
  database: Database,
  params: { csvText: string; plateId: number; scannerConfigurationId: string }
): Promise<ValidateScanResult> {
  const config = await getScannerConfigurationById(database, params.scannerConfigurationId)
  if (!config) {
    throw new Error('Scanner configuration not found')
  }

  const plate = await database
    .select({ id: micronixPlate.id, name: micronixPlate.name })
    .from(micronixPlate)
    .where(eq(micronixPlate.id, params.plateId))
    .get()

  if (!plate) {
    throw new Error('Plate not found')
  }

  const parsed = parsePlateCSV(params.csvText, config)
  const scannedByPosition = new Map<string, string>()
  for (const row of parsed) {
    const pos = normalizeWellPosition(row.wellPosition)
    if (pos) scannedByPosition.set(pos, row.barcode)
  }

  const [tubes, wells] = await Promise.all([
    database
      .select({
        id: micronixTube.id,
        collectionId: micronixTube.collectionId,
        barcode: micronixTube.barcode,
        position: micronixTube.position,
      })
      .from(micronixTube)
      .innerJoin(storageContainer, eq(micronixTube.id, storageContainer.id))
      .where(and(eq(micronixTube.collectionId, params.plateId), isNull(storageContainer.archivedAt))),
    database
      .select({
        id: staticWell.id,
        collectionId: staticWell.collectionId,
        position: staticWell.position,
      })
      .from(staticWell)
      .innerJoin(storageContainer, eq(staticWell.id, storageContainer.id))
      .where(and(eq(staticWell.collectionId, params.plateId), isNull(storageContainer.archivedAt))),
  ])

  const containerIds = [
    ...tubes.map((t) => t.id),
    ...wells.map((w) => w.id),
  ]

  const expectedByPosition = new Map<string, ExpectedWell & { position: string; containerId: number }>()
  // Tubes whose position is missing or not a plate cell (or a cell another tube already holds).
  const unplacedByBarcode = new Map<string, Omit<ExpectedWell, 'barcode'> & { barcode: string; storedPosition: string | null; containerId: number }>()

  for (const t of tubes) {
    const pos = gridPositionKey(t.position, 'micronix_plate')
    if (pos != null && !expectedByPosition.has(pos)) {
      expectedByPosition.set(pos, { position: pos, containerId: t.id, barcode: t.barcode, remainingQuantity: null, tags: [] })
    } else {
      unplacedByBarcode.set(t.barcode, {
        storedPosition: t.position,
        containerId: t.id,
        barcode: t.barcode,
        remainingQuantity: null,
        tags: [],
      })
    }
  }
  for (const w of wells) {
    const pos = gridPositionKey(w.position, 'micronix_plate')
    if (pos != null && !expectedByPosition.has(pos)) {
      expectedByPosition.set(pos, { position: pos, containerId: w.id, barcode: null, remainingQuantity: null, tags: [] })
    }
  }

  if (containerIds.length > 0) {
    const [containers, tagRows] = await Promise.all([
      database.select({ id: storageContainer.id, remainingQuantity: storageContainer.remainingQuantity }).from(storageContainer).where(inArray(storageContainer.id, containerIds)),
      database
        .select({ storageContainerId: storageContainerTag.storageContainerId, tagName: tag.name })
        .from(storageContainerTag)
        .innerJoin(tag, eq(storageContainerTag.tagId, tag.id))
        .where(inArray(storageContainerTag.storageContainerId, containerIds)),
    ])

    const remainingByContainerId = new Map(containers.map((c) => [c.id, c.remainingQuantity]))
    const tagsByContainerId = new Map<number, string[]>()
    for (const tr of tagRows) {
      const list = tagsByContainerId.get(tr.storageContainerId) ?? []
      list.push(tr.tagName)
      tagsByContainerId.set(tr.storageContainerId, list)
    }

    for (const entry of [...expectedByPosition.values(), ...unplacedByBarcode.values()]) {
      entry.remainingQuantity = remainingByContainerId.get(entry.containerId) ?? null
      entry.tags = tagsByContainerId.get(entry.containerId) ?? []
    }
  }

  const scannedPositionByUnplacedBarcode = new Map<string, string>()
  for (const [pos, barcode] of scannedByPosition) {
    const trimmed = barcode.trim()
    if (unplacedByBarcode.has(trimmed) && !scannedPositionByUnplacedBarcode.has(trimmed)) {
      scannedPositionByUnplacedBarcode.set(trimmed, pos)
    }
  }

  // Positions to report: all expected, plus scanned positions that have a barcode (empty scan rows with nothing in DB are skipped)
  const allPositions = new Set<string>(expectedByPosition.keys())
  for (const [pos, barcode] of scannedByPosition) {
    if (barcode.trim() !== '') allPositions.add(pos)
    else if (expectedByPosition.has(pos)) allPositions.add(pos)
  }
  const sortedPositions = gridCellKeys('micronix_plate').filter((p) => allPositions.has(p))
  const rest = [...allPositions].filter((p) => !sortedPositions.includes(p)).sort()
  const positionOrder = [...sortedPositions, ...rest]

  // Look up non-matching scanned barcodes once to resolve current plate origin or Archived container details.
  const barcodesToLookup = [
    ...new Set(
      [...scannedByPosition.entries()]
        .filter(([pos, barcode]) => {
          const trimmed = barcode.trim()
          if (trimmed === '') return false
          const expected = expectedByPosition.get(pos)
          return !(expected && (expected.barcode ?? '') === barcode)
        })
        .map(([, barcode]) => barcode.trim())
    ),
  ]
  const originByBarcode = new Map<string, ScanBarcodeOrigin>()
  const archiveByBarcode = new Map<string, ScanBarcodeArchive>()
  if (barcodesToLookup.length > 0) {
    const rows = await database
      .select({
        containerId: micronixTube.id,
        barcode: micronixTube.barcode,
        position: micronixTube.position,
        plateId: micronixPlate.id,
        plateName: micronixPlate.name,
        archivedAt: storageContainer.archivedAt,
        archiveReason: storageContainer.archiveReason,
        archivedFromCollectionName: storageContainer.archivedFromCollectionName,
        archivedFromPosition: storageContainer.archivedFromPosition,
      })
      .from(micronixTube)
      .innerJoin(storageContainer, eq(micronixTube.id, storageContainer.id))
      .leftJoin(micronixPlate, eq(micronixTube.collectionId, micronixPlate.id))
      .where(inArray(micronixTube.barcode, barcodesToLookup))

    for (const row of rows) {
      const barcode = row.barcode
      if (barcode === '') continue
      if (row.archivedAt != null) {
        archiveByBarcode.set(barcode, {
          containerId: row.containerId,
          archivedAt: row.archivedAt,
          archiveReason: row.archiveReason ?? null,
          archivedFromCollectionName: row.archivedFromCollectionName ?? null,
          archivedFromPosition: row.archivedFromPosition ?? null,
        })
      } else if (row.plateId != null && row.plateName != null) {
        originByBarcode.set(barcode, {
          plateId: row.plateId,
          plateName: row.plateName,
          position: row.position ?? '',
        })
      }
    }
  }

  let matched = 0
  let missingInScan = 0
  let extraInScan = 0
  let unplacedInScan = 0
  let archivedInScan = 0
  let mismatch = 0
  let exhaustedCount = 0
  let taggedCount = 0

  const wellResults: WellValidationResult[] = []

  for (const position of positionOrder) {
    const expected = expectedByPosition.get(position)
    const scanBarcodeRaw = scannedByPosition.get(position)
    const scanPresent = scannedByPosition.has(position)
    const trimmedScanBarcode = (scanBarcodeRaw ?? '').trim()
    const scanHasBarcode = scanPresent && trimmedScanBarcode !== ''
    const scanBarcode = scanPresent ? (scanBarcodeRaw ?? null) : null
    const expectedBarcode = expected?.barcode ?? null
    const unplacedTube = !expected && scanHasBarcode ? unplacedByBarcode.get(trimmedScanBarcode) : undefined
    const described = expected ?? unplacedTube
    const exhausted = described != null && described.remainingQuantity != null && described.remainingQuantity <= 0
    const tagsList = described?.tags ?? []
    if (exhausted) exhaustedCount++
    if (tagsList.length > 0) taggedCount++

    const archivedInfo = scanHasBarcode ? (archiveByBarcode.get(trimmedScanBarcode) ?? null) : null
    let status: WellValidationStatus
    let scanBarcodeOrigin: ScanBarcodeOrigin | null = null
    let scanBarcodeArchive: ScanBarcodeArchive | null = null

    if (expected && scanHasBarcode && (expectedBarcode ?? '') === (scanBarcode ?? '')) {
      status = 'match'
      matched++
    } else if (archivedInfo != null) {
      status = 'archived_in_scan'
      archivedInScan++
      scanBarcodeArchive = archivedInfo
    } else if (expected && scanHasBarcode) {
      status = 'mismatch'
      mismatch++
      scanBarcodeOrigin = originByBarcode.get(trimmedScanBarcode) ?? null
    } else if (expected && (!scanPresent || !scanHasBarcode)) {
      status = 'missing_in_scan'
      missingInScan++
    } else if (unplacedTube) {
      status = 'unplaced_in_scan'
      scanBarcodeOrigin = originByBarcode.get(trimmedScanBarcode) ?? null
    } else {
      status = 'extra_in_scan'
      extraInScan++
      scanBarcodeOrigin = originByBarcode.get(trimmedScanBarcode) ?? null
    }

    wellResults.push({
      position,
      scanBarcode: scanPresent ? scanBarcode : null,
      expectedBarcode: expectedBarcode ?? null,
      status,
      exhausted,
      tags: tagsList,
      scanBarcodeOrigin,
      scanBarcodeArchive,
    })
  }

  const unplaced: UnplacedTubeResult[] = [...unplacedByBarcode.values()].map((t) => ({
    barcode: t.barcode,
    storedPosition: t.storedPosition,
    scannedPosition: scannedPositionByUnplacedBarcode.get(t.barcode) ?? null,
  }))
  for (const t of unplaced) {
    if (t.scannedPosition != null) unplacedInScan++
    else missingInScan++
  }

  const totalExpected = expectedByPosition.size + unplacedByBarcode.size
  const summary: ValidateScanSummary = {
    totalExpected,
    matched,
    missingInScan,
    extraInScan,
    unplacedInScan,
    archivedInScan,
    mismatch,
    exhaustedCount,
    taggedCount,
  }

  return {
    plate: { id: plate.id, name: plate.name },
    summary,
    wells: wellResults,
    unplaced,
  }
}
