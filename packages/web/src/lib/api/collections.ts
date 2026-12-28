import { api } from './client'
import type { CollectionDeletePreflight } from '@sampledb/contract'
import type { Location, UserAttributionWire } from './types'

// Collection response types
interface MicronixPlateResponse {
  id: number
  name: string
  barcode?: string | null
  locationId: number
  location?: Location | null
  locationPath?: string | null
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
}

interface CryovialBoxResponse {
  id: number
  name: string
  barcode?: string | null
  locationId: number
  location?: Location | null
  locationPath?: string | null
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
}

interface BoxResponse {
  id: number
  name: string
  locationId: number
  location?: Location | null
  locationPath?: string | null
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
}

interface BagResponse {
  id: number
  name: string
  locationId: number
  location?: Location | null
  locationPath?: string | null
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
}

interface SheetResponse {
  id: number
  name: string
  boxId?: number | null
  bagId?: number | null
  location?: Location | null
  locationPath?: string | null
  box?: { id: number; name: string } | null
  bag?: { id: number; name: string } | null
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
}

export interface WellEntry {
  type: 'micronix_tube' | 'static_well'
  id: number
  barcode?: string | null
  position?: string | null
  container?: unknown
}

export interface CryovialTubeEntry {
  kind: 'cryovial_tube'
  id: number
  barcode?: string | null
  position?: string | null
  container?: unknown
}

interface PaperEntry {
  type: 'paper'
  id: number
  sublabel?: string | null
  container?: unknown
}

export interface MicronixPlateDetail {
  plate: MicronixPlateResponse
  /** Placed Containers keyed by grid cell (A01–H12). */
  wells: Record<string, WellEntry>
  /** Containers with no grid position, or a stored position that is not a plate cell. */
  unplaced: WellEntry[]
}

export interface CryovialBoxDetail {
  box: CryovialBoxResponse
  /** Placed Containers keyed by grid cell (A01–J10). */
  positions: Record<string, CryovialTubeEntry[]>
  /** Containers with no grid position, or a stored position that is not a box cell. */
  unplaced: CryovialTubeEntry[]
}

export interface ScanBarcodeArchive {
  containerId: number
  archivedAt: string
  archiveReason?: string | null
  archivedFromCollectionName?: string | null
  archivedFromPosition?: string | null
}

export interface ValidatePlateScanResult {
  plate: { id: number; name: string }
  summary: {
    totalExpected: number
    matched: number
    missingInScan: number
    extraInScan: number
    /** Unplaced tubes of this plate that the scan found at some position. */
    unplacedInScan: number
    /** Scanned barcodes belonging to Archived containers. */
    archivedInScan: number
    mismatch: number
    exhaustedCount: number
    taggedCount: number
  }
  wells: Array<{
    position: string
    scanBarcode: string | null
    expectedBarcode: string | null
    /**
     * `unplaced_in_scan`: the scanned tube belongs to this plate but has no grid position.
     * `archived_in_scan`: the scanned barcode belongs to an Archived container.
     */
    status: 'match' | 'mismatch' | 'missing_in_scan' | 'extra_in_scan' | 'unplaced_in_scan' | 'archived_in_scan'
    exhausted: boolean
    tags: string[]
    /** When status is mismatch or extra_in_scan, where the scanned barcode is registered (plate + position). */
    scanBarcodeOrigin: { plateId: number; plateName: string; position: string } | null
    /** When status is archived_in_scan, archive details for the scanned container. */
    scanBarcodeArchive?: ScanBarcodeArchive | null
  }>
  /** Tubes in the plate with no grid position, or a stored position that is not a plate cell. */
  unplaced: Array<{ barcode: string; storedPosition: string | null; scannedPosition: string | null }>
  /** True when plate was inferred from scan barcodes (plateId was not sent). */
  inferredPlate?: boolean
}

/** Per-plate summary in inference report when a single plate cannot be inferred. */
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

/** Response from validate-scan: either validation result or inference report. */
export type ValidatePlateScanResponse =
  | ValidatePlateScanResult
  | { inferenceReport: InferenceReport }

export const collectionsApi = {
  getMicronixPlate: (id: number) =>
    api.get<MicronixPlateDetail>(`/collections/plates/micronix/${id}`),
  getCryovialBox: (id: number) =>
    api.get<CryovialBoxDetail>(`/collections/boxes/cryovial/${id}`),
  getBox: (id: number) =>
    api.get<{ box: BoxResponse; contents: { sheets: Array<SheetResponse & { papers: PaperEntry[] }> } }>(`/collections/boxes/${id}`),
  getBag: (id: number) =>
    api.get<{ bag: BagResponse; contents: { sheets: Array<SheetResponse & { papers: PaperEntry[] }> } }>(`/collections/bags/${id}`),
  getSheet: (id: number) =>
    api.get<{ sheet: SheetResponse; papers: PaperEntry[] }>(`/collections/sheets/${id}`),
  check: (data: { collections: Array<{ identifier: string; type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' }> }) =>
    api.post<{ results: Array<{ identifier: string; type: string; exists: boolean; id: number | null }> }>('/collections/check', data),
  /** Resolve collection by name and type; returns found + id/location when existing (for batch creation). */
  resolve: (data: { name: string; type: 'box' | 'bag' | 'micronix_plate' | 'cryovial_box' }) =>
    api.post<{ found: boolean; id?: number; name?: string; type?: string; locationId?: number; locationName?: string }>('/collections/resolve', data),
  createMicronixPlate: (data: { name: string; locationId: number; barcode?: string }) =>
    api.post<{ plate: MicronixPlateResponse }>('/collections/plates/micronix', data),
  validatePlateScan: (data: { csvText: string; plateId?: number; scannerConfigurationId: string }) =>
    api.post<ValidatePlateScanResponse>('/collections/plates/micronix/validate-scan', data),
  createCryovialBox: (data: { name: string; locationId: number; barcode?: string }) =>
    api.post<{ box: CryovialBoxResponse }>('/collections/boxes/cryovial', data),
  createBox: (data: { name: string; locationId: number }) =>
    api.post<{ box: BoxResponse }>('/collections/boxes', data),
  createBag: (data: { name: string; locationId: number }) =>
    api.post<{ bag: BagResponse }>('/collections/bags', data),
  resolveContainers: (data: {
    identifiers: Array<
      | { type: 'barcode'; barcode: string }
      | { type: 'position'; sourceCollectionName: string; sourcePosition: string }
    >
  }) =>
    api.post<{
      containers: Array<{
        identifier: { type: string; value: string } | string
        container: unknown
        /** Set, with `container` null, when a barcode matches more than one Container or names an Archived container. */
        error?: string
        candidates?: Array<{ containerId: number; containerType: string; barcode: string }>
      }>
    }>('/collections/containers/resolve', data),
  listCollectionsByType: (type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet') =>
    api.get<{ collections: Array<{ id: number; name: string; locationId?: number | null; itemCount?: number; location?: { id: number; path: string | null } | null }> }>(`/collections/list/${type}`),
  listAllCollections: () =>
    api.get<{ collections: Array<{ id: number; name: string; type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'; barcode: string | null; locationId: number | null; itemCount: number; location: { id: number; path: string | null } | null }> }>('/collections/list-all'),
  moveContainers: (data: {
    collectionType?: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet'
    atomicMode?: 'all_or_nothing' | 'best_effort'
    mappings: Array<{
      fromCollectionName: string
      toCollectionName: string
    }>
    moves: Array<{
      identifier:
      | { type: 'barcode'; barcode: string }
      | { type: 'position'; sourceCollectionName: string; sourcePosition: string }
      | { type: 'container_id'; containerId: number }
      targetPosition?: string
    }>
  }) =>
    api.post<{ success: boolean; moved: number; errors?: Array<{ row: number; error: string }> }>(
      '/collections/containers/move',
      data
    ),
  moveSheets: (data: {
    sheetIds: number[]
    targetCollectionId: number
    targetCollectionType: 'box' | 'bag'
  }) => api.post<{ success: boolean; moved: number }>('/collections/sheets/move', data),
  /**
   * Move Collections of any type in one transaction. Each move names its type, or inherits
   * `collectionType`. Resolves to 200 bodies, including a best-effort move that moved some
   * Collections (`success: false`, `moved > 0`, `errors`); a move that moved nothing rejects with 400.
   */
  moveCollections: (data: {
    collectionType?: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'
    atomicMode?: 'all_or_nothing' | 'best_effort'
    moves: Array<{
      collectionType?: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'
      identifier:
        | { type: 'id'; id: number }
        | { type: 'name'; name: string; locationId?: number; locationPath?: string }
        | { type: 'barcode'; barcode: string; locationId?: number; locationPath?: string }
      targetLocationId: number
    }>
  }) =>
    api.post<{ success: boolean; moved: number; errors?: Array<{ row: number; error: string }> }>(
      '/collections/move',
      data
    ),
  /** Rename a Collection or change its barcode (plates and cryovial boxes only; null clears it). Members and admins. */
  update: ({ collectionType, id, data }: {
    collectionType: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet'
    id: number
    data: { name?: string; barcode?: string | null }
  }) =>
    api.patch<{
      collection: {
        id: number
        collectionType: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet'
        name: string
        barcode: string | null
      }
    }>(`/collections/${collectionType}/${id}`, data),
  /** Delete a Collection only when it is empty (no containers or sheets). Allowed for members and admins. */
  deleteEmpty: (data: {
    collectionType: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'
    id: number
  }) =>
    api.delete<{
      deleted: true
      collectionType: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'
      id: number
    }>(`/collections/${data.collectionType}/${data.id}`),
  /** Remove a collection, all of its child containers, orphan specimens, and optionally empty study subjects. */
  deletePreflight: (data: {
    collectionType: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'
    id: number
  }) => api.post<CollectionDeletePreflight>('/collections/delete-with-contents/preflight', data),
  deleteWithContents: (data: {
    collectionType: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'
    id: number
    removeEmptySubjects?: boolean
  }) =>
    api.post<{
      containersDeleted: number
      specimensDeleted: number
      sheetsDeleted: number
      collectionDeleted: true
      subjectsDeleted: number
    }>('/collections/delete-with-contents', data),
}

export type CollectionDeleteWithContentsBlocker = CollectionDeletePreflight['blockers'][number] & {
  qpcrExperimentId?: number
  qpcrWellId?: number
  wellPosition?: string
  storageContainerId?: number
  specimenId?: number
  containerDerivationId?: number
  inCollectionContainerId?: number
  outsideContainerId?: number
  outsideRole?: 'parent' | 'child'
}

