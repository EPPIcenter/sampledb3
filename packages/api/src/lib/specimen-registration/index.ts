/**
 * Specimen registration (CONTEXT.md, ADR 0010): record Specimens from a known Source with
 * their Containers and placement, all or nothing. The check is the same write, rolled back,
 * so a registration that passes the check succeeds when written.
 */
import { eq, inArray } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { controlBatch, sheet, specimenType, study, studySubject } from '../../db/schema'
import { withRolledBackTransaction, withWriteTransaction } from '../../db/write-transaction'
import {
  isInsideActivityScope,
  recordActivity,
  type ActivityEntityType,
  type ActivityTarget,
} from '../activity'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../sql-helpers'
import { planRegistration, type RegistrationPlan } from './plan'
import { GRID_COLLECTION_OF, PHYSICAL_COLLECTION_TABLES } from './tables'
import { writeRegistration } from './write'
import {
  SpecimenRegistrationError,
  type RegistrationEntry,
  type RegistrationError,
  type RegistrationOptions,
  type RegistrationResult,
} from './types'

export * from './types'
export { validateContainerWriteFields } from './container-fields'

function lookupCollectionName(
  db: Database,
  type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet',
  id: number,
): string | undefined {
  if (type === 'sheet') {
    return db.select({ name: sheet.name }).from(sheet).where(eq(sheet.id, id)).get()?.name
  }
  const table = PHYSICAL_COLLECTION_TABLES[type]
  return db.select({ name: table.name }).from(table).where(eq(table.id, id)).get()?.name
}

async function recordSpecimenRegistrationActivity(
  db: Database,
  plan: RegistrationPlan,
  result: RegistrationResult,
  options: RegistrationOptions,
): Promise<void> {
  if (result.entries.length === 0) return

  const targets: ActivityTarget[] = []
  const createdSpecimenIds = new Set<number>()
  const reusedSpecimenIds = new Set<number>()
  const subjectIds = new Set<number>()
  const controlBatchIds = new Set<number>()
  const specimenTypeIds = new Set<number>()

  for (const entry of result.entries) {
    const spec = entry.specimen
    specimenTypeIds.add(spec.specimenTypeId)
    if (spec.studySubjectId !== null) subjectIds.add(spec.studySubjectId)
    if (spec.controlBatchId !== null) controlBatchIds.add(spec.controlBatchId)

    const isCreated = !entry.reused || options.newlyCreatedSpecimen === true
    if (isCreated) {
      createdSpecimenIds.add(spec.id)
      if (!options.skipSpecimenTargets) {
        targets.push({ entityType: 'specimen', entityId: spec.id, relation: 'created' })
      }
    } else if (!createdSpecimenIds.has(spec.id)) {
      reusedSpecimenIds.add(spec.id)
      if (!options.skipSpecimenTargets) {
        targets.push({ entityType: 'specimen', entityId: spec.id, relation: 'specimen' })
      }
    }

    for (const containerId of entry.containerIds) {
      targets.push({ entityType: 'container', entityId: containerId, relation: 'created' })
    }
  }

  for (const col of result.collectionsCreated) {
    targets.push({ entityType: col.type, entityId: col.id, relation: 'created' })
  }

  // Link existing Collections touched directly by containers or as parent boxes/bags of Sheets.
  const touchedExistingCollections = new Map<
    string,
    { type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet'; id: number }
  >()
  const touchedExistingSheetIds = new Set<number>()

  for (const planned of plan.collections) {
    if (planned.type === 'sheet' && 'existingId' in planned.parent) {
      const key = `${planned.parentType}:${planned.parent.existingId}`
      touchedExistingCollections.set(key, { type: planned.parentType, id: planned.parent.existingId })
    }
  }

  for (const container of plan.containers) {
    if ('existingId' in container.collection) {
      const colType =
        container.input.containerType === 'paper'
          ? 'sheet'
          : GRID_COLLECTION_OF[container.input.containerType]
      const key = `${colType}:${container.collection.existingId}`
      touchedExistingCollections.set(key, { type: colType, id: container.collection.existingId })
      if (colType === 'sheet') {
        touchedExistingSheetIds.add(container.collection.existingId)
      }
    }
  }

  if (touchedExistingSheetIds.size > 0) {
    for (const idChunk of chunkArray([...touchedExistingSheetIds], SQL_IN_CHUNK_SIZE)) {
      const sheetRows = db
        .select({ boxId: sheet.boxId, bagId: sheet.bagId })
        .from(sheet)
        .where(inArray(sheet.id, idChunk))
        .all()
      for (const row of sheetRows) {
        if (row.boxId !== null) {
          touchedExistingCollections.set(`box:${row.boxId}`, { type: 'box', id: row.boxId })
        }
        if (row.bagId !== null) {
          touchedExistingCollections.set(`bag:${row.bagId}`, { type: 'bag', id: row.bagId })
        }
      }
    }
  }

  for (const col of touchedExistingCollections.values()) {
    targets.push({ entityType: col.type, entityId: col.id, relation: 'target_collection' })
  }

  const foldingIntoOuterScope = isInsideActivityScope()

  // Resolve Source links (Subjects + Studies, or Control batches)
  const studyMap = new Map<number, string>()
  if (subjectIds.size > 0) {
    if (!options.skipSubjectTargets) {
      for (const subjId of subjectIds) {
        targets.push({ entityType: 'subject', entityId: subjId, relation: 'subject' })
      }
    }
    if (foldingIntoOuterScope) {
      const seenStudyIds = new Set<number>()
      for (const idChunk of chunkArray([...subjectIds], SQL_IN_CHUNK_SIZE)) {
        const subjectRows = db
          .select({ studyId: studySubject.studyId })
          .from(studySubject)
          .where(inArray(studySubject.id, idChunk))
          .all()
        for (const row of subjectRows) {
          if (!seenStudyIds.has(row.studyId)) {
            seenStudyIds.add(row.studyId)
            targets.push({ entityType: 'study', entityId: row.studyId, relation: 'study' })
          }
        }
      }
    } else {
      for (const idChunk of chunkArray([...subjectIds], SQL_IN_CHUNK_SIZE)) {
        const studyRows = db
          .select({ studyId: study.id, shortCode: study.shortCode })
          .from(studySubject)
          .innerJoin(study, eq(studySubject.studyId, study.id))
          .where(inArray(studySubject.id, idChunk))
          .all()
        for (const row of studyRows) {
          if (!studyMap.has(row.studyId)) {
            studyMap.set(row.studyId, row.shortCode)
            targets.push({ entityType: 'study', entityId: row.studyId, relation: 'study' })
          }
        }
      }
    }
  }

  if (controlBatchIds.size > 0 && !options.skipControlBatchTargets) {
    for (const batchId of controlBatchIds) {
      targets.push({ entityType: 'control_batch', entityId: batchId, relation: 'affected' })
    }
  }

  // When folding into an outer withActivityScope (such as bulk imports, derivations, or
  // control batches), the outer scope builds its own summary and discards ours — skip
  // summary-only DB lookups (S4).
  if (foldingIntoOuterScope) {
    await recordActivity(db, {
      action: 'specimen.registered',
      summary: { containersCreated: plan.containers.length },
      targets,
    })
    return
  }

  let controlBatchName: string | undefined
  if (controlBatchIds.size === 1) {
    const [onlyBatchId] = controlBatchIds
    controlBatchName = db
      .select({ name: controlBatch.name })
      .from(controlBatch)
      .where(eq(controlBatch.id, onlyBatchId!))
      .get()?.name
  }

  let specimenTypeName: string | undefined
  if (specimenTypeIds.size === 1) {
    const [onlyTypeId] = specimenTypeIds
    specimenTypeName = db
      .select({ name: specimenType.name })
      .from(specimenType)
      .where(eq(specimenType.id, onlyTypeId!))
      .get()?.name
  }

  const containerTypes = new Set(plan.containers.map((c) => c.input.containerType))
  const containerTypeSummary =
    containerTypes.size === 1
      ? [...containerTypes][0]
      : containerTypes.size > 1
        ? 'mixed'
        : undefined

  // Resolve single collection name for standalone summary (preferring immediate container collection)
  let collectionName: string | undefined
  if (plan.containers.length > 0) {
    const immediateCollections = new Map<
      string,
      { type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet'; id: number; name?: string }
    >()
    for (const container of plan.containers) {
      const colType =
        container.input.containerType === 'paper'
          ? 'sheet'
          : GRID_COLLECTION_OF[container.input.containerType]
      if ('existingId' in container.collection) {
        immediateCollections.set(`${colType}:${container.collection.existingId}`, {
          type: colType,
          id: container.collection.existingId,
        })
      } else {
        const createdCol = result.collectionsCreated.at(container.collection.plannedIndex)
        if (createdCol !== undefined) {
          immediateCollections.set(`${createdCol.type}:${createdCol.id}`, {
            type: createdCol.type,
            id: createdCol.id,
            name: createdCol.name,
          })
        }
      }
    }
    if (immediateCollections.size === 1) {
      const onlyCol = [...immediateCollections.values()][0]
      collectionName = onlyCol.name ?? lookupCollectionName(db, onlyCol.type, onlyCol.id)
    }
  }

  const distinctSpecimenIds = new Set(result.entries.map((e) => e.specimen.id))
  const singleSpecimenId =
    distinctSpecimenIds.size === 1 ? result.entries[0]!.specimen.id : null
  const singleStudy = studyMap.size === 1 ? [...studyMap.entries()][0] : undefined

  let targetType: ActivityEntityType | null = null
  let targetId: number | null = null
  let targetLabel: string | null = null
  if (singleSpecimenId !== null) {
    targetType = 'specimen'
    targetId = singleSpecimenId
    targetLabel = specimenTypeName ?? `Specimen #${singleSpecimenId}`
  } else if (singleStudy) {
    targetType = 'study'
    targetId = singleStudy[0]
    targetLabel = singleStudy[1]
  }

  const summary: Record<string, unknown> = {
    containersCreated: plan.containers.length,
    ...(specimenTypeName !== undefined ? { specimenType: specimenTypeName } : {}),
    ...(containerTypeSummary !== undefined ? { containerType: containerTypeSummary } : {}),
    ...(singleSpecimenId !== null
      ? { specimenReused: !createdSpecimenIds.has(singleSpecimenId) }
      : {}),
    ...(singleStudy ? { studyShortCode: singleStudy[1] } : {}),
    ...(controlBatchName !== undefined ? { controlBatchName } : {}),
    ...(collectionName !== undefined ? { collectionName } : {}),
  }

  await recordActivity(db, {
    action: 'specimen.registered',
    targetType,
    targetId,
    targetLabel,
    summary,
    targets,
  })
}

/**
 * Register every entry, or nothing. Throws SpecimenRegistrationError listing every problem
 * (400), or the constraint a write hit (409). Inside an open transaction, joins it.
 */
export async function registerSpecimens(
  database: Database,
  entries: RegistrationEntry[],
  options: RegistrationOptions = {},
): Promise<RegistrationResult> {
  return withWriteTransaction(database, async (db) => {
    const { plan, errors } = await planRegistration(db, entries, options.inputName)
    if (errors.length > 0) throw new SpecimenRegistrationError(400, errors)
    const result = await writeRegistration(db, plan, options.userId)
    await recordSpecimenRegistrationActivity(db, plan, result, options)
    return result
  })
}

/** Run registerSpecimens and roll it back, returning the errors it found (none if it would succeed). */
export async function checkSpecimenRegistration(
  database: Database,
  entries: RegistrationEntry[],
  options: RegistrationOptions = {},
): Promise<RegistrationError[]> {
  return withRolledBackTransaction(database, async (db) => {
    try {
      await registerSpecimens(db, entries, options)
      return []
    } catch (error) {
      if (error instanceof SpecimenRegistrationError) return error.errors
      throw error
    }
  })
}
