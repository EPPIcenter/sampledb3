import type { Database } from '../../db/client'
import { withWriteTransaction } from '../../db/write-transaction'
import { study, studySubject, specimen, storageContainer } from '../../db/schema'
import { eq, and, isNull } from 'drizzle-orm'
import { utcNow } from '../datetime'
import { ValidationError } from '../error-handler'
import { recordActivity, type ActivityTarget } from '../activity'

export interface MergeSubjectsResult {
  specimensTransferred: number
  specimensMerged: number
  containersMerged: number
  totalContainersTransferred: number
  targetSubject: typeof studySubject.$inferSelect
}

export async function validateSubjectsForMerge(
  database: Database,
  targetId: number,
  sourceId: number
): Promise<{
  valid: boolean
  error?: string
  targetSubject?: typeof studySubject.$inferSelect
  sourceSubject?: typeof studySubject.$inferSelect
}> {
  if (targetId === sourceId) {
    return { valid: false, error: 'Cannot merge a subject with itself' }
  }

  const [targetSubject, sourceSubject] = await Promise.all([
    database.select().from(studySubject).where(eq(studySubject.id, targetId)).get(),
    database.select().from(studySubject).where(eq(studySubject.id, sourceId)).get(),
  ])

  if (!targetSubject) {
    return { valid: false, error: 'Target subject not found' }
  }
  if (!sourceSubject) {
    return { valid: false, error: 'Source subject not found' }
  }
  if (targetSubject.studyId !== sourceSubject.studyId) {
    return { valid: false, error: 'Subjects must be in the same study' }
  }

  return { valid: true, targetSubject, sourceSubject }
}

export async function mergeSubjects(
  database: Database,
  targetId: number,
  sourceId: number,
  userId: number | undefined
): Promise<MergeSubjectsResult> {
  const validation = await validateSubjectsForMerge(database, targetId, sourceId)
  if (!validation.valid || !validation.targetSubject || !validation.sourceSubject) {
    throw new ValidationError(validation.error ?? 'Invalid merge')
  }

  const sourceSpecimens = await database
    .select()
    .from(specimen)
    .where(eq(specimen.studySubjectId, sourceId))

  const stats = await withWriteTransaction(database, async (tx) => {
    const now = utcNow()
    let specimensTransferred = 0
    let specimensMerged = 0
    let containersMerged = 0
    let totalContainersTransferred = 0
    const activityTargets: ActivityTarget[] = [
      { entityType: 'subject', entityId: targetId, relation: 'merged_into' },
      { entityType: 'subject', entityId: sourceId, relation: 'merged_from' },
      { entityType: 'study', entityId: validation.targetSubject!.studyId, relation: 'study' },
    ]

    for (const sourceSpecimen of sourceSpecimens) {
      const matchingSpecimen = tx
        .select()
        .from(specimen)
        .where(
          and(
            eq(specimen.studySubjectId, targetId),
            eq(specimen.specimenTypeId, sourceSpecimen.specimenTypeId),
            sourceSpecimen.collectionDate === null
              ? isNull(specimen.collectionDate)
              : eq(specimen.collectionDate, sourceSpecimen.collectionDate)
          ) as any
        )
        .get()

      const containerRows = tx
        .select({ id: storageContainer.id })
        .from(storageContainer)
        .where(eq(storageContainer.specimenId, sourceSpecimen.id))
        .all()
      const containerCount = containerRows.length

      if (matchingSpecimen) {
        containersMerged += containerCount
        totalContainersTransferred += containerCount

        if (containerCount > 0) {
          tx.update(storageContainer)
            .set({ specimenId: matchingSpecimen.id, lastUpdated: now, updatedBy: userId })
            .where(eq(storageContainer.specimenId, sourceSpecimen.id))
            .run()
          for (const row of containerRows) {
            activityTargets.push({ entityType: 'container', entityId: row.id, relation: 'moved' })
          }
        }

        tx.delete(specimen).where(eq(specimen.id, sourceSpecimen.id)).run()
        activityTargets.push({ entityType: 'specimen', entityId: sourceSpecimen.id, relation: 'deleted' })
        activityTargets.push({ entityType: 'specimen', entityId: matchingSpecimen.id, relation: 'updated' })
        specimensMerged++
      } else {
        totalContainersTransferred += containerCount
        for (const row of containerRows) {
          activityTargets.push({ entityType: 'container', entityId: row.id, relation: 'moved' })
        }

        tx.update(specimen)
          .set({
            studySubjectId: targetId,
            lastUpdated: now,
            updatedBy: userId,
          })
          .where(eq(specimen.id, sourceSpecimen.id))
          .run()

        activityTargets.push({ entityType: 'specimen', entityId: sourceSpecimen.id, relation: 'moved' })
        specimensTransferred++
      }
    }

    tx.update(studySubject)
      .set({ lastUpdated: now, updatedBy: userId })
      .where(eq(studySubject.id, targetId))
      .run()

    tx.delete(studySubject).where(eq(studySubject.id, sourceId)).run()

    const studyRow = await tx
      .select({ shortCode: study.shortCode })
      .from(study)
      .where(eq(study.id, validation.targetSubject!.studyId))
      .get()

    await recordActivity(tx, {
      action: 'subject.merged',
      targetType: 'subject',
      targetId,
      targetLabel: validation.targetSubject!.name,
      summary: {
        ...(studyRow?.shortCode ? { studyShortCode: studyRow.shortCode } : {}),
        sourceSubjectName: validation.sourceSubject!.name,
        targetSubjectName: validation.targetSubject!.name,
        specimensMoved: specimensTransferred,
        specimensMerged,
        containersMoved: totalContainersTransferred,
      },
      targets: activityTargets,
    })

    return {
      specimensTransferred,
      specimensMerged,
      containersMerged,
      totalContainersTransferred,
    }
  })

  const targetSubject = await database
    .select()
    .from(studySubject)
    .where(eq(studySubject.id, targetId))
    .get()

  if (!targetSubject) {
    throw new Error('Target subject not found after merge')
  }

  return { ...stats, targetSubject }
}
