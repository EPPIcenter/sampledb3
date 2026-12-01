import { and, eq, ne } from 'drizzle-orm'
import {
  containerQuantityBoundsError,
  parseGridPosition,
  type RestoreCollectionType,
} from '@sampledb/contract'
import type { Database } from '../../db/client'
import {
  cryovialBox,
  cryovialTube,
  micronixPlate,
  micronixTube,
  paper,
  sheet,
  staticWell,
  storageContainer,
  type StorageContainer,
} from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { recordActivity, type ActivityTarget } from '../activity'
import { checkGridPositionOccupancy, occupiedGridPositionMessage } from '../container-occupancy'
import {
  resolveContainerPlacementBundle,
  type ContainerSubtypeMaps,
  type KnownContainerSubtype,
} from '../container-placement'
import { utcNow } from '../datetime'
import { ConflictError, NotFoundError, ValidationError } from '../error-handler'

export type RestoreContainerInput = {
  containerId: number
  collection: {
    type: RestoreCollectionType
    id: number
  }
  /** Grid position for a micronix plate or cryovial box; omit or leave empty for an Unplaced container. */
  position?: string
  /** Optional updated remaining quantity; omit to leave it unchanged. */
  remainingQuantity?: number
  /** Recorded as `updated_by`. */
  userId?: number
}

const EXPECTED_COLLECTION_TYPE: Record<KnownContainerSubtype, RestoreCollectionType> = {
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

const COLLECTION_TYPE_LABEL: Record<RestoreCollectionType, string> = {
  micronix_plate: 'micronix plate',
  cryovial_box: 'cryovial box',
  sheet: 'Sheet',
}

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

async function loadTargetCollectionName(
  tx: Database,
  collection: { type: RestoreCollectionType; id: number },
): Promise<string> {
  switch (collection.type) {
    case 'micronix_plate': {
      const row = await tx
        .select({ name: micronixPlate.name })
        .from(micronixPlate)
        .where(eq(micronixPlate.id, collection.id))
        .get()
      if (!row) throw new NotFoundError('Micronix plate', collection.id)
      return row.name
    }
    case 'cryovial_box': {
      const row = await tx
        .select({ name: cryovialBox.name })
        .from(cryovialBox)
        .where(eq(cryovialBox.id, collection.id))
        .get()
      if (!row) throw new NotFoundError('Cryovial box', collection.id)
      return row.name
    }
    case 'sheet': {
      const row = await tx
        .select({ name: sheet.name })
        .from(sheet)
        .where(eq(sheet.id, collection.id))
        .get()
      if (!row) throw new NotFoundError('Sheet', collection.id)
      return row.name
    }
  }
}

async function attachToCollection(
  tx: Database,
  id: number,
  containerType: KnownContainerSubtype,
  collectionId: number,
  position: string | null,
): Promise<void> {
  switch (containerType) {
    case 'micronix_tube':
      await tx.update(micronixTube).set({ collectionId, position }).where(eq(micronixTube.id, id))
      return
    case 'cryovial_tube':
      await tx.update(cryovialTube).set({ collectionId, position }).where(eq(cryovialTube.id, id))
      return
    case 'static_well':
      await tx.update(staticWell).set({ collectionId, position }).where(eq(staticWell.id, id))
      return
    case 'paper':
      await tx.update(paper).set({ sheetId: collectionId }).where(eq(paper.id, id))
      return
  }
}

/**
 * Return an Archived container to storage (ADR 0015): place it back into an existing compatible
 * Collection (and free Grid position for grid Collections), clear all archive and last-placement
 * snapshot fields, optionally update remaining quantity, and record one `container.restored`
 * Activity event.
 */
export async function restoreContainer(database: Database, input: RestoreContainerInput): Promise<StorageContainer> {
  const { containerId: id, collection, position, remainingQuantity, userId } = input

  return withWriteTransaction(database, async (tx) => {
    const container = await tx.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
    if (!container) throw new NotFoundError('Container', id)
    if (container.archivedAt == null) {
      throw new ConflictError('Container is not archived')
    }

    const { placements, subtypes } = await resolveContainerPlacementBundle(tx, [id])
    const placement = placements.get(id)
    if (!placement || placement.containerType === 'unknown') {
      throw new ValidationError('This Container has no type, so it cannot be returned to a Collection')
    }
    const containerType = placement.containerType
    const expectedType = EXPECTED_COLLECTION_TYPE[containerType]
    if (collection.type !== expectedType) {
      throw new ConflictError(
        `Cannot return a ${CONTAINER_TYPE_LABEL[containerType].toLowerCase()} to a ${COLLECTION_TYPE_LABEL[collection.type]}; expected a ${COLLECTION_TYPE_LABEL[expectedType]}`,
      )
    }

    const targetCollectionName = await loadTargetCollectionName(tx, collection)

    let normalizedPosition: string | null = null
    if (collection.type === 'sheet') {
      if (position !== undefined && position.trim() !== '') {
        throw new ValidationError('Paper containers use sublabel, not position')
      }
      const sublabel = subtypes.paperById.get(id)?.sublabel?.trim()
      if (sublabel) {
        const taken = await tx
          .select({ id: paper.id })
          .from(paper)
          .where(and(eq(paper.sheetId, collection.id), eq(paper.sublabel, sublabel), ne(paper.id, id)))
          .get()
        if (taken) {
          throw new ConflictError(`Sublabel '${sublabel}' is already used on this sheet.`)
        }
      }
    } else {
      const rawPosition = position?.trim()
      if (rawPosition) {
        const parsed = parseGridPosition(rawPosition, collection.type)
        if (!parsed.ok) {
          throw new ValidationError(parsed.error)
        }
        normalizedPosition = parsed.position
        const occupancy = await checkGridPositionOccupancy(tx, {
          collectionKind: collection.type,
          collectionId: collection.id,
          position: normalizedPosition,
          excludeContainerIds: [id],
        })
        if (occupancy.occupied) {
          throw new ConflictError(occupiedGridPositionMessage(normalizedPosition, collection.type))
        }
      }
    }

    if (remainingQuantity !== undefined) {
      const quantityError = containerQuantityBoundsError({
        totalQuantity: container.totalQuantity,
        remainingQuantity,
      })
      if (quantityError) {
        throw new ValidationError(quantityError)
      }
    }

    const now = utcNow()
    const [restored] = await tx
      .update(storageContainer)
      .set({
        archivedAt: null,
        archivedBy: null,
        archiveReason: null,
        archivedFromCollectionType: null,
        archivedFromCollectionId: null,
        archivedFromCollectionName: null,
        archivedFromPosition: null,
        archivedFromLocationPath: null,
        ...(remainingQuantity !== undefined ? { remainingQuantity } : {}),
        lastUpdated: now,
        updatedBy: userId ?? null,
      })
      .where(eq(storageContainer.id, id))
      .returning()
    await attachToCollection(tx, id, containerType, collection.id, normalizedPosition)

    const quantityChanged = remainingQuantity !== undefined && remainingQuantity !== container.remainingQuantity
    const targets: ActivityTarget[] = [
      { entityType: 'container', entityId: id, relation: 'moved' },
      { entityType: collection.type, entityId: collection.id, relation: 'target_collection' },
      { entityType: 'specimen', entityId: container.specimenId, relation: 'specimen' },
    ]
    await recordActivity(tx, {
      action: 'container.restored',
      targetType: 'container',
      targetId: id,
      targetLabel: containerLabel(id, containerType, normalizedPosition, subtypes),
      summary: {
        containerType,
        targetCollection: { type: collection.type, id: collection.id, name: targetCollectionName },
        ...(normalizedPosition ? { targetPosition: normalizedPosition } : {}),
        ...(quantityChanged ? { remainingQuantity: { from: container.remainingQuantity, to: remainingQuantity } } : {}),
      },
      targets,
    })

    return restored
  })
}
