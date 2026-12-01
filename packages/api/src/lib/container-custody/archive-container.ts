import { eq } from 'drizzle-orm'
import type { ArchiveReason } from '@sampledb/contract'
import type { Database } from '../../db/client'
import { cryovialTube, micronixTube, paper, staticWell, storageContainer, type StorageContainer } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { recordActivity, type ActivityTarget } from '../activity'
import {
  resolveContainerPlacementBundle,
  type CollectionType,
  type ContainerSubtypeMaps,
  type KnownContainerSubtype,
} from '../container-placement'
import { utcNow } from '../datetime'
import { ConflictError, NotFoundError, ValidationError } from '../error-handler'

export type ArchiveContainerInput = {
  containerId: number
  reason?: ArchiveReason
  /** Set remaining quantity to zero as part of the archive. */
  zeroRemainingQuantity?: boolean
  /** Recorded as `archived_by` and `updated_by`. */
  userId?: number
}

/** The Collection type each Container type lives in, for a snapshot when the Collection is already gone. */
const COLLECTION_TYPE_BY_CONTAINER_TYPE: Record<KnownContainerSubtype, CollectionType> = {
  micronix_tube: 'micronix_plate',
  cryovial_tube: 'cryovial_box',
  static_well: 'micronix_plate',
  paper: 'sheet',
}

const CONTAINER_TYPE_LABEL: Record<KnownContainerSubtype, string> = {
  micronix_tube: 'Micronix tube',
  cryovial_tube: 'Cryovial tube',
  static_well: 'Static well',
  paper: 'Paper',
}

/** The Container's own barcode or sublabel, else its type and position; never a list of identifiers. */
function containerLabel(
  id: number,
  containerType: KnownContainerSubtype,
  position: string | null,
  subtypes: ContainerSubtypeMaps,
): string {
  const identifier =
    containerType === 'micronix_tube'
      ? subtypes.micronixById.get(id)?.barcode
      : containerType === 'cryovial_tube'
        ? subtypes.cryovialById.get(id)?.barcode
        : containerType === 'paper'
          ? subtypes.paperById.get(id)?.sublabel
          : null
  if (identifier) return identifier
  const typeLabel = CONTAINER_TYPE_LABEL[containerType]
  return position ? `${typeLabel} ${position}` : typeLabel
}

async function detachFromCollection(tx: Database, id: number, containerType: KnownContainerSubtype): Promise<void> {
  switch (containerType) {
    case 'micronix_tube':
      await tx.update(micronixTube).set({ collectionId: null, position: null }).where(eq(micronixTube.id, id))
      return
    case 'cryovial_tube':
      await tx.update(cryovialTube).set({ collectionId: null, position: null }).where(eq(cryovialTube.id, id))
      return
    case 'static_well':
      await tx.update(staticWell).set({ collectionId: null, position: null }).where(eq(staticWell.id, id))
      return
    case 'paper':
      await tx.update(paper).set({ sheetId: null }).where(eq(paper.id, id))
      return
  }
}

/**
 * Archive one Container (ADR 0015): detach it from its Collection and Grid position, record where it
 * was in the last-placement snapshot, and record one `container.archived` Activity event. Its record,
 * identifier, Tags and provenance links stay.
 *
 * Throws NotFoundError when the Container does not exist, ConflictError when it is already archived,
 * and ValidationError when it has no type (and so no Collection to leave).
 */
export async function archiveContainer(database: Database, input: ArchiveContainerInput): Promise<StorageContainer> {
  const { containerId: id, reason, zeroRemainingQuantity = false, userId } = input

  return withWriteTransaction(database, async (tx) => {
    const container = await tx.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
    if (!container) throw new NotFoundError('Container', id)
    if (container.archivedAt != null) {
      throw new ConflictError('Container is already archived', undefined, { archivedAt: container.archivedAt })
    }

    const { placements, subtypes } = await resolveContainerPlacementBundle(tx, [id])
    const placement = placements.get(id)
    if (!placement || placement.containerType === 'unknown') {
      throw new ValidationError('This Container has no type, so it has no Collection to archive it from')
    }
    const containerType = placement.containerType
    const collection = placement.collection
    const position = collection?.position ?? null
    const now = utcNow()

    const [archived] = await tx
      .update(storageContainer)
      .set({
        archivedAt: now,
        archivedBy: userId ?? null,
        archiveReason: reason ?? null,
        archivedFromCollectionType: collection?.type ?? COLLECTION_TYPE_BY_CONTAINER_TYPE[containerType],
        archivedFromCollectionId: collection?.id ?? null,
        archivedFromCollectionName: collection?.name ?? null,
        archivedFromPosition: position,
        archivedFromLocationPath: placement.locationPath ?? null,
        ...(zeroRemainingQuantity ? { remainingQuantity: 0 } : {}),
        lastUpdated: now,
        updatedBy: userId ?? null,
      })
      .where(eq(storageContainer.id, id))
      .returning()
    await detachFromCollection(tx, id, containerType)

    const quantityChanged = zeroRemainingQuantity && container.remainingQuantity !== 0
    const targets: ActivityTarget[] = [
      { entityType: 'container', entityId: id, relation: 'moved' },
      ...(collection ? [{ entityType: collection.type, entityId: collection.id, relation: 'source_collection' as const }] : []),
      { entityType: 'specimen', entityId: container.specimenId, relation: 'specimen' },
    ]
    await recordActivity(tx, {
      action: 'container.archived',
      targetType: 'container',
      targetId: id,
      targetLabel: containerLabel(id, containerType, position, subtypes),
      summary: {
        containerType,
        ...(reason ? { reason } : {}),
        ...(quantityChanged ? { remainingQuantity: { from: container.remainingQuantity, to: 0 } } : {}),
        ...(collection ? { sourceCollection: { type: collection.type, id: collection.id, name: collection.name } } : {}),
        ...(position ? { sourcePosition: position } : {}),
      },
      targets,
    })

    return archived
  })
}
