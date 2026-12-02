import type { SpecimenSummaryWire, UserAttributionWire } from '@sampledb/contract/wire'
import type { SpecimenSource } from '../specimens/provenance'

export type ContainerSource = SpecimenSource | null

export type EnrichedStorageContainer = {
  id: number
  specimenId: number
  unit: typeof import('../../db/schema').unit.$inferSelect | null
  totalQuantity: number | null
  remainingQuantity: number | null
  comment: string | null
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
  archivedAt?: string
  specimen: SpecimenSummaryWire | null
  specimenTypeName: string | null
  source: ContainerSource
  tags: Array<{ id: number; name: string }>
}

export type CollectionLocationSummary = {
  id: number
  path: string | undefined
} | null

export type CollectionListEntry = {
  id: number
  name: string
  barcode?: string | null
  locationId: number | null
  /**
   * Direct child item count returned by `listAllCollections` / `listCollectionsByType`:
   * Containers (tubes/wells) for micronix plates and cryovial boxes, Sheets for boxes and bags,
   * and paper Containers for sheets.
   */
  itemCount: number
  location: CollectionLocationSummary
}

export type CollectionListAllEntry = CollectionListEntry & {
  type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'
}

export type CollectionType = 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet'

export type CreateCollectionInput = {
  name: string
  locationId: number
  barcode?: string
  userId?: number
}
