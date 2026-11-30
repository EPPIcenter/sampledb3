import type { Database } from '../../db/client'
import {
  controlBatch,
  controlDefinition,
  specimen,
  specimenType,
  storageContainer,
  storageContainerTag,
  containerDerivation,
  micronixTube,
  cryovialTube,
  paper,
  staticWell,
} from '../../db/schema'
import { eq, and, or, inArray } from 'drizzle-orm'
import { NotFoundError } from '../error-handler'
import { withWriteTransaction } from '../../db/write-transaction'
import { assertNotUsedInQpcr } from '../qpcr-usage'
import { capDeleteCascadeTargets, recordActivity, type ActivityTarget } from '../activity'

/** Delete a blood control batch and all associated specimens and containers. */
export async function deleteBloodControlBatch(database: Database, batchId: number): Promise<void> {
  const batchWithDefinition = await database
    .select({
      batch: controlBatch,
      definition: controlDefinition,
    })
    .from(controlBatch)
    .leftJoin(controlDefinition, eq(controlBatch.controlDefinitionId, controlDefinition.id))
    .where(and(eq(controlBatch.id, batchId), eq(controlDefinition.controlType, 'blood')))
    .get()

  if (!batchWithDefinition) {
    throw new NotFoundError('Blood control batch', batchId)
  }

  const specimens = await database
    .select({ id: specimen.id })
    .from(specimen)
    .where(eq(specimen.controlBatchId, batchId))

  const specimenIds = specimens.map((s) => s.id)
  let containerIds: number[] = []
  if (specimenIds.length > 0) {
    const containers = await database
      .select({ id: storageContainer.id })
      .from(storageContainer)
      .where(inArray(storageContainer.specimenId, specimenIds))
    containerIds = containers.map((c) => c.id)
  }

  await assertNotUsedInQpcr(database, { containerIds, specimenIds }, `batch '${batchWithDefinition.batch.name}'`)

  await withWriteTransaction(database, async (tx) => {
    if (containerIds.length > 0) {
      tx.delete(storageContainerTag)
        .where(inArray(storageContainerTag.storageContainerId, containerIds))
        .run()
      tx.delete(containerDerivation)
        .where(
          or(
            inArray(containerDerivation.parentContainerId, containerIds),
            inArray(containerDerivation.childContainerId, containerIds)
          )
        )
        .run()
      tx.delete(paper).where(inArray(paper.id, containerIds)).run()
      tx.delete(micronixTube).where(inArray(micronixTube.id, containerIds)).run()
      tx.delete(cryovialTube).where(inArray(cryovialTube.id, containerIds)).run()
      tx.delete(staticWell).where(inArray(staticWell.id, containerIds)).run()
      tx.delete(storageContainer).where(inArray(storageContainer.id, containerIds)).run()
    }
    if (specimenIds.length > 0) {
      tx.delete(specimen).where(inArray(specimen.id, specimenIds)).run()
    }
    const deleted = await tx.delete(controlBatch).where(eq(controlBatch.id, batchId)).returning()
    if (deleted.length === 0) {
      throw new NotFoundError('Blood control batch', batchId)
    }

    const descendants: ActivityTarget[] = [
      ...specimenIds.map((id): ActivityTarget => ({ entityType: 'specimen', entityId: id, relation: 'deleted' })),
      ...containerIds.map((id): ActivityTarget => ({ entityType: 'container', entityId: id, relation: 'deleted' })),
    ]
    const { targets: cappedDescendants, targetsTruncated } = capDeleteCascadeTargets(descendants)

    await recordActivity(tx, {
      action: 'control_batch.deleted',
      targetType: 'control_batch',
      targetId: batchId,
      targetLabel: batchWithDefinition.batch.name,
      summary: {
        ...(batchWithDefinition.definition?.name
          ? { controlDefinitionName: batchWithDefinition.definition.name }
          : {}),
        specimensDeleted: specimenIds.length,
        containersDeleted: containerIds.length,
        ...(targetsTruncated ? { targetsTruncated: true } : {}),
        destructive: true,
      },
      targets: [
        { entityType: 'control_batch', entityId: batchId, relation: 'deleted' },
        ...(batchWithDefinition.definition
          ? [{ entityType: 'control_definition' as const, entityId: batchWithDefinition.definition.id, relation: 'parent' as const }]
          : []),
        ...cappedDescendants,
      ],
    })
  })
}

/** Delete a single specimen (and its containers) from a control batch. */
export async function deleteSpecimenFromBatch(
  database: Database,
  batchId: number,
  specimenId: number,
): Promise<void> {
  const spec = await database
    .select()
    .from(specimen)
    .where(and(eq(specimen.id, specimenId), eq(specimen.controlBatchId, batchId)))
    .get()

  if (!spec) {
    throw new NotFoundError('Specimen in batch', specimenId)
  }

  const containerRows = await database
    .select({ id: storageContainer.id })
    .from(storageContainer)
    .where(eq(storageContainer.specimenId, specimenId))
  const containerIds = containerRows.map((r) => r.id)

  await assertNotUsedInQpcr(database, { containerIds, specimenIds: [specimenId] }, 'this specimen')

  const batchRow = await database
    .select({ name: controlBatch.name })
    .from(controlBatch)
    .where(eq(controlBatch.id, batchId))
    .get()
  const specTypeRow = await database
    .select({ name: specimenType.name })
    .from(specimenType)
    .where(eq(specimenType.id, spec.specimenTypeId))
    .get()

  await withWriteTransaction(database, async (tx) => {
    if (containerIds.length > 0) {
      for (const cId of containerIds) {
        tx.delete(storageContainerTag).where(eq(storageContainerTag.storageContainerId, cId)).run()
        tx.delete(containerDerivation)
          .where(or(eq(containerDerivation.parentContainerId, cId), eq(containerDerivation.childContainerId, cId)))
          .run()
        tx.delete(micronixTube).where(eq(micronixTube.id, cId)).run()
        tx.delete(cryovialTube).where(eq(cryovialTube.id, cId)).run()
        tx.delete(paper).where(eq(paper.id, cId)).run()
        tx.delete(staticWell).where(eq(staticWell.id, cId)).run()
      }
      tx.delete(storageContainer).where(eq(storageContainer.specimenId, specimenId)).run()
    }

    tx.delete(specimen).where(eq(specimen.id, specimenId)).run()

    const { targets: cappedContainers, targetsTruncated } = capDeleteCascadeTargets(
      containerIds.map((id): ActivityTarget => ({ entityType: 'container', entityId: id, relation: 'deleted' })),
    )
    const labelParts = [specTypeRow?.name, batchRow?.name].filter(Boolean)
    await recordActivity(tx, {
      action: 'control_batch.specimen_deleted',
      targetType: 'specimen',
      targetId: specimenId,
      targetLabel: labelParts.length > 0 ? labelParts.join(' • ') : 'Control specimen',
      summary: {
        ...(batchRow?.name ? { controlBatchName: batchRow.name } : {}),
        containersDeleted: containerIds.length,
        ...(targetsTruncated ? { targetsTruncated: true } : {}),
        destructive: true,
      },
      targets: [
        { entityType: 'specimen', entityId: specimenId, relation: 'deleted' },
        { entityType: 'control_batch', entityId: batchId, relation: 'updated' },
        ...cappedContainers,
      ],
    })
  })
}
