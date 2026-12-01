import { archiveReasonSchema, type ArchiveReason } from '@sampledb/contract'
import type { ContainerLastPlacementWire } from '@sampledb/contract/wire'
import { and, inArray, isNotNull } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { storageContainer } from '../../db/schema'
import { lastPlacementOf } from '../container-wire-mapper'

/** How an MCP read result marks an Archived container (ADR 0015). Unset fields are omitted. */
export interface ArchivedContainerMarker {
  archived: true
  archivedAt: string
  archiveReason?: ArchiveReason
  lastPlacement?: ContainerLastPlacementWire
}

/**
 * Archive markers for the Archived containers among `containerIds`, keyed by Container id.
 * Containers in storage have no entry.
 */
export async function loadArchivedContainerMarkers(
  db: Database,
  containerIds: readonly number[],
): Promise<Map<number, ArchivedContainerMarker>> {
  const markers = new Map<number, ArchivedContainerMarker>()
  if (containerIds.length === 0) return markers

  const rows = await db
    .select({
      id: storageContainer.id,
      archivedAt: storageContainer.archivedAt,
      archiveReason: storageContainer.archiveReason,
      archivedFromCollectionType: storageContainer.archivedFromCollectionType,
      archivedFromCollectionId: storageContainer.archivedFromCollectionId,
      archivedFromCollectionName: storageContainer.archivedFromCollectionName,
      archivedFromPosition: storageContainer.archivedFromPosition,
      archivedFromLocationPath: storageContainer.archivedFromLocationPath,
    })
    .from(storageContainer)
    .where(and(inArray(storageContainer.id, [...new Set(containerIds)]), isNotNull(storageContainer.archivedAt)))

  for (const row of rows) {
    if (row.archivedAt == null) continue
    const reason = archiveReasonSchema.safeParse(row.archiveReason)
    const lastPlacement = lastPlacementOf(row)
    markers.set(row.id, {
      archived: true,
      archivedAt: row.archivedAt,
      ...(reason.success ? { archiveReason: reason.data } : {}),
      ...(lastPlacement ? { lastPlacement } : {}),
    })
  }
  return markers
}
