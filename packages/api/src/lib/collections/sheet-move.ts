import { eq, inArray } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { box, bag, sheet } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import {
  capCollectionRefs,
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
  type ActivityTarget,
  type CollectionRef,
} from '../activity'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../sql-helpers'
import { utcNow } from '../datetime'
import { ConflictError } from '../error-handler'

export class SheetMoveTargetNotFoundError extends Error {
  constructor(targetType: 'box' | 'bag') {
    super(`Target ${targetType} not found`)
    this.name = 'SheetMoveTargetNotFoundError'
  }
}

export class SheetNotFoundError extends Error {
  constructor(sheetId: number) {
    super(`Sheet not found: ${sheetId}`)
    this.name = 'SheetNotFoundError'
  }
}

export class SheetNameConflictError extends ConflictError {
  constructor(name: string) {
    super(`The target box already has a sheet named '${name}'. Rename one of them first.`)
    this.name = 'SheetNameConflictError'
  }
}

export async function moveSheetsToCollection(
  database: Database,
  sheetIds: number[],
  targetCollectionId: number,
  targetCollectionType: 'box' | 'bag',
  userId?: number,
): Promise<{ moved: number }> {
  // A Sheet listed twice moves once and counts once.
  const uniqueSheetIds = [...new Set(sheetIds)]

  // Checks and updates run synchronously inside the transaction: with no await between
  // them, a concurrent move cannot slip in, so its loser gets SheetNameConflictError
  // rather than the UNIQUE constraint error.
  await withWriteTransaction(database, async (tx) => {
    const target =
      targetCollectionType === 'box'
        ? tx.select({ id: box.id, name: box.name }).from(box).where(eq(box.id, targetCollectionId)).get()
        : tx.select({ id: bag.id, name: bag.name }).from(bag).where(eq(bag.id, targetCollectionId)).get()
    if (!target) throw new SheetMoveTargetNotFoundError(targetCollectionType)

    if (uniqueSheetIds.length === 0) {
      exemptCurrentRequestFromActivityGuard('No-op sheet move: empty sheetIds')
      return
    }

    const moving = tx
      .select({ id: sheet.id, name: sheet.name, boxId: sheet.boxId, bagId: sheet.bagId })
      .from(sheet)
      .where(inArray(sheet.id, uniqueSheetIds))
      .all()

    if (targetCollectionType === 'box') {
      // Sheet names are unique within a box (bags still allow repeated legacy names).
      const staying = tx
        .select({ id: sheet.id, name: sheet.name })
        .from(sheet)
        .where(eq(sheet.boxId, targetCollectionId))
        .all()
      const movingIds = new Set(moving.map((s) => s.id))
      const taken = new Set(staying.filter((s) => !movingIds.has(s.id)).map((s) => s.name))
      for (const s of moving) {
        if (taken.has(s.name)) throw new SheetNameConflictError(s.name)
        taken.add(s.name)
      }
    }

    const now = utcNow()
    for (const sheetId of uniqueSheetIds) {
      const updated = tx
        .update(sheet)
        .set({
          boxId: targetCollectionType === 'box' ? targetCollectionId : null,
          bagId: targetCollectionType === 'bag' ? targetCollectionId : null,
          lastUpdated: now,
          ...(userId !== undefined ? { updatedBy: userId } : {}),
        })
        .where(eq(sheet.id, sheetId))
        .returning({ id: sheet.id })
        .all()
      if (updated.length === 0) {
        throw new SheetNotFoundError(sheetId)
      }
    }

    const sourceBoxIds = [...new Set(moving.map((s) => s.boxId).filter((id): id is number => id !== null))]
    const sourceBagIds = [...new Set(moving.map((s) => s.bagId).filter((id): id is number => id !== null))]
    const sourceBoxes: Array<{ id: number; name: string }> = []
    for (const idChunk of chunkArray(sourceBoxIds, SQL_IN_CHUNK_SIZE)) {
      sourceBoxes.push(
        ...tx.select({ id: box.id, name: box.name }).from(box).where(inArray(box.id, idChunk)).all(),
      )
    }
    const sourceBags: Array<{ id: number; name: string }> = []
    for (const idChunk of chunkArray(sourceBagIds, SQL_IN_CHUNK_SIZE)) {
      sourceBags.push(
        ...tx.select({ id: bag.id, name: bag.name }).from(bag).where(inArray(bag.id, idChunk)).all(),
      )
    }

    const cappedSources = capCollectionRefs([
      ...sourceBoxes.map((b): CollectionRef => ({ type: 'box', id: b.id, name: b.name })),
      ...sourceBags.map((b): CollectionRef => ({ type: 'bag', id: b.id, name: b.name })),
    ])

    const targets: ActivityTarget[] = [
      ...uniqueSheetIds.map(
        (sheetId): ActivityTarget => ({
          entityType: 'sheet',
          entityId: sheetId,
          relation: 'moved',
        }),
      ),
      ...sourceBoxes.map(
        (b): ActivityTarget => ({
          entityType: 'box',
          entityId: b.id,
          relation: 'source_collection',
        }),
      ),
      ...sourceBags.map(
        (b): ActivityTarget => ({
          entityType: 'bag',
          entityId: b.id,
          relation: 'source_collection',
        }),
      ),
      {
        entityType: targetCollectionType,
        entityId: targetCollectionId,
        relation: 'target_collection',
      },
    ]

    const singleSheet = moving.length === 1 ? moving[0] : undefined

    await recordActivity(tx, {
      action: 'sheet.moved',
      targetType: singleSheet ? 'sheet' : targetCollectionType,
      targetId: singleSheet ? singleSheet.id : targetCollectionId,
      targetLabel: singleSheet ? singleSheet.name : target.name,
      summary: {
        movedCount: uniqueSheetIds.length,
        targetCollectionType,
        targetCollectionName: target.name,
        ...(cappedSources.items.length > 0 ? { sourceCollections: cappedSources.items } : {}),
        ...(cappedSources.truncated
          ? {
              sourceCollectionsTotal: cappedSources.totalCount,
              sourceCollectionsTruncated: true,
            }
          : {}),
      },
      targets,
    })
  })

  return { moved: uniqueSheetIds.length }
}
