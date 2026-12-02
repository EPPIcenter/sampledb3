import type { UserAttributionWire } from '@sampledb/contract/wire'
import type { Database } from '../db/client'
import type { StorageContainer, Unit } from '../db/schema'
import type {
  CryovialSubtypeDetails,
  MicronixSubtypeDetails,
  PaperSubtypeDetails,
  StaticWellSubtypeDetails,
  ContainerSubtype,
} from './container-placement'
import {
  loadContainerReadViews,
  type ContainerReadView,
  type ContainerReadViewLocation,
} from './container-read-view'
import type { CollectionInfo } from '../types/collections'

export type EnrichedContainerApi = StorageContainer & {
  containerType: ContainerSubtype
  tags: Array<{ id: number; name: string }>
  unit: Unit | undefined
  location: ContainerReadViewLocation | null
  locationPath: string
  collection: CollectionInfo | null
  micronixTube?: MicronixSubtypeDetails
  cryovialTube?: CryovialSubtypeDetails
  paper?: PaperSubtypeDetails
  staticWell?: StaticWellSubtypeDetails
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
  archivedByUser?: UserAttributionWire
}

export function toEnrichedContainerApi(view: ContainerReadView): EnrichedContainerApi {
  return {
    ...view.container,
    containerType: view.containerType,
    tags: view.tags,
    unit: view.unit,
    location: view.location,
    locationPath: view.locationPath,
    collection: view.collection,
    micronixTube: view.micronixTube,
    cryovialTube: view.cryovialTube,
    paper: view.paper,
    staticWell: view.staticWell,
    ...(view.createdByUser ? { createdByUser: view.createdByUser } : {}),
    ...(view.updatedByUser ? { updatedByUser: view.updatedByUser } : {}),
    ...(view.archivedByUser ? { archivedByUser: view.archivedByUser } : {}),
  }
}

/** Batch-enrich storage containers for API responses from the Container read view. */
export async function enrichContainersForApi(
  database: Database,
  containers: StorageContainer[],
): Promise<EnrichedContainerApi[]> {
  const views = await loadContainerReadViews(database, containers)
  return views.map(toEnrichedContainerApi)
}

export async function enrichContainerForApi(
  database: Database,
  container: StorageContainer,
): Promise<EnrichedContainerApi> {
  const [enriched] = await enrichContainersForApi(database, [container])
  return enriched
}
