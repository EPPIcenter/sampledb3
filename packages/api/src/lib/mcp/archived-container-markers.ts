import { archiveReasonSchema, type ArchiveReason } from '@sampledb/contract'
import type { ContainerLastPlacementWire } from '@sampledb/contract/wire'
import type { Database } from '../../db/client'
import { loadContainerReadViewsByIds } from '../container-read-view'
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

  // ADR 0009: what a response reports about a Container comes from its read view.
  const views = await loadContainerReadViewsByIds(db, [...containerIds])

  for (const [id, { container }] of views) {
    if (container.archivedAt == null) continue
    const reason = archiveReasonSchema.safeParse(container.archiveReason)
    const lastPlacement = lastPlacementOf(container)
    markers.set(id, {
      archived: true,
      archivedAt: container.archivedAt,
      ...(reason.success ? { archiveReason: reason.data } : {}),
      ...(lastPlacement ? { lastPlacement } : {}),
    })
  }
  return markers
}
