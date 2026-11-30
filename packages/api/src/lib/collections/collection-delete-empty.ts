import { eq, sql } from 'drizzle-orm'
import type { Database } from '../../db/client'
import {
  micronixPlate,
  micronixTube,
  staticWell,
  cryovialBox,
  cryovialTube,
  box,
  bag,
  sheet,
} from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { NotFoundError, ValidationError } from '../error-handler'
import { capStringList, recordActivity, type ActivityTarget } from '../activity'
import type { CollectionEntityType } from './collection-lifecycle'

export interface DeleteEmptyCollectionRequest {
  type: CollectionEntityType
  id: number
}

export interface DeleteEmptyCollectionResult {
  deleted: true
  collectionType: CollectionEntityType
  id: number
}

interface CollectionSnapshot {
  name: string
  locationId: number | null
}

interface EmptyCollectionKind {
  label: string
  nonEmptyMessage: string
  getSnapshot(tx: Database, id: number): CollectionSnapshot | null
  countItems(tx: Database, id: number): number
  deleteRow(tx: Database, id: number): boolean
}

const EMPTY_COLLECTION_KINDS: Record<CollectionEntityType, EmptyCollectionKind> = {
  micronix_plate: {
    label: 'Micronix plate',
    nonEmptyMessage: 'Cannot delete micronix plate: it still contains containers. Move or remove them first.',
    getSnapshot: (tx, id) =>
      tx
        .select({ name: micronixPlate.name, locationId: micronixPlate.locationId })
        .from(micronixPlate)
        .where(eq(micronixPlate.id, id))
        .get() ?? null,
    countItems: (tx, id) => {
      const tubes = tx
        .select({ n: sql<number>`COUNT(*)`.mapWith(Number) })
        .from(micronixTube)
        .where(eq(micronixTube.collectionId, id))
        .get()
      const wells = tx
        .select({ n: sql<number>`COUNT(*)`.mapWith(Number) })
        .from(staticWell)
        .where(eq(staticWell.collectionId, id))
        .get()
      return (tubes?.n ?? 0) + (wells?.n ?? 0)
    },
    deleteRow: (tx, id) =>
      tx.delete(micronixPlate).where(eq(micronixPlate.id, id)).returning({ id: micronixPlate.id }).all().length > 0,
  },
  cryovial_box: {
    label: 'Cryovial box',
    nonEmptyMessage: 'Cannot delete cryovial box: it still contains containers. Move or remove them first.',
    getSnapshot: (tx, id) =>
      tx
        .select({ name: cryovialBox.name, locationId: cryovialBox.locationId })
        .from(cryovialBox)
        .where(eq(cryovialBox.id, id))
        .get() ?? null,
    countItems: (tx, id) => {
      const tubes = tx
        .select({ n: sql<number>`COUNT(*)`.mapWith(Number) })
        .from(cryovialTube)
        .where(eq(cryovialTube.collectionId, id))
        .get()
      return tubes?.n ?? 0
    },
    deleteRow: (tx, id) =>
      tx.delete(cryovialBox).where(eq(cryovialBox.id, id)).returning({ id: cryovialBox.id }).all().length > 0,
  },
  box: {
    label: 'Box',
    nonEmptyMessage: 'Cannot delete box: it still contains sheets. Move or remove them first.',
    getSnapshot: (tx, id) =>
      tx.select({ name: box.name, locationId: box.locationId }).from(box).where(eq(box.id, id)).get() ?? null,
    countItems: (tx, id) => {
      const sheets = tx
        .select({ n: sql<number>`COUNT(*)`.mapWith(Number) })
        .from(sheet)
        .where(eq(sheet.boxId, id))
        .get()
      return sheets?.n ?? 0
    },
    deleteRow: (tx, id) => tx.delete(box).where(eq(box.id, id)).returning({ id: box.id }).all().length > 0,
  },
  bag: {
    label: 'Bag',
    nonEmptyMessage: 'Cannot delete bag: it still contains sheets. Move or remove them first.',
    getSnapshot: (tx, id) =>
      tx.select({ name: bag.name, locationId: bag.locationId }).from(bag).where(eq(bag.id, id)).get() ?? null,
    countItems: (tx, id) => {
      const sheets = tx
        .select({ n: sql<number>`COUNT(*)`.mapWith(Number) })
        .from(sheet)
        .where(eq(sheet.bagId, id))
        .get()
      return sheets?.n ?? 0
    },
    deleteRow: (tx, id) => tx.delete(bag).where(eq(bag.id, id)).returning({ id: bag.id }).all().length > 0,
  },
}

/**
 * Delete a single Collection only if it is currently empty (no tubes/wells for plates or
 * cryovial boxes; no sheets for boxes or bags). Checked and deleted in one transaction.
 * Throws `NotFoundError` when missing or `ValidationError` when non-empty.
 */
export async function deleteEmptyCollection(
  database: Database,
  request: DeleteEmptyCollectionRequest,
): Promise<DeleteEmptyCollectionResult> {
  const { type, id } = request
  const kind = EMPTY_COLLECTION_KINDS[type]

  await withWriteTransaction(database, async (tx) => {
    const snapshot = kind.getSnapshot(tx, id)
    if (!snapshot) {
      throw new NotFoundError(kind.label, id)
    }

    if (kind.countItems(tx, id) > 0) {
      throw new ValidationError(kind.nonEmptyMessage)
    }

    if (!kind.deleteRow(tx, id)) {
      throw new NotFoundError(kind.label, id)
    }

    const targets: ActivityTarget[] = [{ entityType: type, entityId: id, relation: 'deleted' }]
    if (snapshot.locationId != null) {
      targets.push({ entityType: 'location', entityId: snapshot.locationId, relation: 'source_location' })
    }

    const cappedNames = capStringList([snapshot.name], { maxItems: 20, maxBytes: 1200 })

    await recordActivity(tx, {
      action: 'collection.deleted_empty',
      targetType: type,
      targetId: id,
      targetLabel: snapshot.name,
      summary: {
        collectionType: type,
        emptyCollectionsDeleted: 1,
        ...(cappedNames.items.length > 0 ? { collectionNames: cappedNames.items } : {}),
        ...(cappedNames.truncated ? { collectionNamesTruncated: true } : {}),
      },
      targets,
    })
  })

  return { deleted: true, collectionType: type, id }
}
