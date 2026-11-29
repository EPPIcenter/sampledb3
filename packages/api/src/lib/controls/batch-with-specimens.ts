import type { ContainerWriteInput } from '@sampledb/contract'
import type { Database } from '../../db/client'
import {
  controlBatch,
  controlDefinition,
  specimen,
  specimenType,
  unit,
} from '../../db/schema'
import { eq } from 'drizzle-orm'
import { getDefaultUnit } from '../defaults'
import {
  validateContainerTypeForSpecimenType,
  validateUnitForContainerType,
  validateControlBatchName,
  generateUniqueBatchName,
} from '../validation'
import { findExistingControlSpecimen } from '../specimen-helpers'
import { utcNow } from '../datetime'
import {
  createContainerForSpecimen,
  pickContainerQuantity,
  type ContainerQuantity,
  type ContainerType,
} from '../container-creation'
import type { BatchContainerInput } from './batch-schemas'
import { withWriteTransaction } from '../../db/write-transaction'
import { validateCollectionDate } from '../validation'
import { ConflictError, NotFoundError, ValidationError, sqliteConstraintConflict } from '../error-handler'
import { insertedRow } from '../inserted-row'
import {
  capCollectionRefs,
  extractBaseFileName,
  withActivityScope,
  type ActivityTarget,
  type CollectionRef,
} from '../activity'

export interface CreateBatchWithSpecimensRequest {
  fileName?: string
  batch: {
    controlDefinitionId: number
    /** Omit to have the server generate a unique name from the definition and production date. */
    name?: string
    productionDate?: string
    properties?: Record<string, unknown>
  }
  specimens: Array<{
    specimenTypeName: string
    collectionDate?: string
    containers: BatchContainerInput[]
  }>
}

function inferBatchContainerType(types: ReadonlySet<string>): string {
  if (types.size === 0) return 'none'
  if (types.size === 1) return [...types][0]!
  return 'mixed'
}

function appendUniqueCollections(
  dest: CreatedCollection[],
  seen: Set<string>,
  incoming?: readonly CreatedCollection[],
): void {
  if (!incoming) return
  for (const col of incoming) {
    const key = `${col.type}:${col.id}`
    if (seen.has(key)) continue
    seen.add(key)
    dest.push({ type: col.type, id: col.id, name: col.name })
  }
}

export interface CreatedCollection {
  type: string
  id: number
  name: string
}

export interface CreatedSpecimen {
  id: number
  specimenTypeName: string
  containerCount: number
  containerIds: number[]
}

/** A clash with stored data is a 409; any other refused input is a 400. */
function batchInputError(message: string, conflict?: boolean): ConflictError | ValidationError {
  return conflict ? new ConflictError(message) : new ValidationError(message)
}

async function getUnitIdBySymbol(
  database: Database,
  symbol: string,
  containerType: ContainerType
): Promise<number> {
  const unitRecord = await database.select().from(unit).where(eq(unit.symbol, symbol)).get()
  if (unitRecord) return unitRecord.id as number
  return getDefaultUnit(database, containerType)
}

type PreparedBatchContainer = {
  writeInput: ContainerWriteInput
  quantity?: ContainerQuantity
}

async function prepareBatchContainer(
  database: Database,
  specimenTypeId: number,
  input: BatchContainerInput,
): Promise<PreparedBatchContainer> {
  const containerTypeValidation = await validateContainerTypeForSpecimenType(
    database,
    specimenTypeId,
    input.containerType
  )
  if (!containerTypeValidation.valid) {
    throw new ValidationError(containerTypeValidation.error || 'Container type validation failed')
  }

  const { quantity, unitSymbol, ...writeInput } = input

  let unitId: number | undefined
  if (unitSymbol) {
    unitId = await getUnitIdBySymbol(database, unitSymbol, writeInput.containerType)
    const unitValidation = await validateUnitForContainerType(database, writeInput.containerType, unitId)
    if (!unitValidation.valid) {
      throw new ValidationError(unitValidation.error || 'Unit validation failed')
    }
  }

  return {
    writeInput: writeInput as ContainerWriteInput,
    quantity: pickContainerQuantity({
      unitId,
      ...(quantity != null ? { totalQuantity: quantity, remainingQuantity: quantity } : {}),
    }),
  }
}

function extractId(record: { id: unknown }): number {
  if (typeof record.id === 'number') return record.id
  if (typeof record.id === 'object' && record.id !== null) {
    const idObj = record.id as { value?: number }
    if (typeof idObj.value === 'number') return idObj.value
  }
  throw new Error(`Failed to extract numeric id from record: ${String(record.id)}`)
}

function mergeSpecimensByTypeAndDate<T extends { specimenTypeName: string; collectionDate?: string; containers: BatchContainerInput[] }>(
  specimens: T[]
): T[] {
  const specKey = (s: { specimenTypeName: string; collectionDate?: string }) =>
    `${s.specimenTypeName}:${s.collectionDate ?? ''}`
  const merged = new Map<string, T>()
  for (const s of specimens) {
    const key = specKey(s)
    const existing = merged.get(key)
    if (existing) {
      existing.containers.push(...s.containers)
    } else {
      merged.set(key, { ...s, containers: [...s.containers] })
    }
  }
  return Array.from(merged.values())
}

async function prepareSpecimensForBatch(
  database: Database,
  specimens: CreateBatchWithSpecimensRequest['specimens'],
) {
  // Normalize dates first so "1/5/2024" and "2024-01-05" merge as one collection event.
  const normalizedSpecimens = specimens.map((spec, index) => {
    const date = validateCollectionDate(spec.collectionDate)
    if (!date.valid) {
      throw new ValidationError(`Specimen ${index + 1}: ${date.error}`)
    }
    return { ...spec, collectionDate: date.normalized }
  })
  const specimensToCreate = mergeSpecimensByTypeAndDate(normalizedSpecimens)
  const preparedSpecimens: Array<{
    specType: { id: number; name: string }
    specData: (typeof specimensToCreate)[number]
    preparedContainers: PreparedBatchContainer[]
  }> = []

  for (const specData of specimensToCreate) {
    const specType = await database
      .select()
      .from(specimenType)
      .where(eq(specimenType.name, specData.specimenTypeName))
      .get()

    if (!specType) {
      throw new ValidationError(`Specimen type not found: ${specData.specimenTypeName}`)
    }

    const preparedContainers: PreparedBatchContainer[] = []
    for (const containerInput of specData.containers) {
      try {
        preparedContainers.push(
          await prepareBatchContainer(database, specType.id, containerInput)
        )
      } catch (error: unknown) {
        if (error instanceof ValidationError) {
          throw new ValidationError(`Failed to prepare container: ${error.message}`, error.details)
        }
        throw error
      }
    }

    preparedSpecimens.push({
      specType: { id: specType.id, name: specType.name },
      specData,
      preparedContainers,
    })
  }

  return preparedSpecimens
}

/**
 * Create batch with specimens and containers
 */
export async function createBatchWithSpecimens(
  database: Database,
  data: CreateBatchWithSpecimensRequest,
  userId?: number,
): Promise<{
  batch: {
    id: number
    controlDefinitionId: number
    name: string
    productionDate: string | null
    properties: Record<string, unknown> | null
    created: string
    lastUpdated: string
  }
  specimens: CreatedSpecimen[]
  createdCollections: CreatedCollection[]
}> {

  const definition = await database
    .select()
    .from(controlDefinition)
    .where(eq(controlDefinition.id, data.batch.controlDefinitionId))
    .get()

  if (!definition) {
    throw new ValidationError(`Control definition with ID ${data.batch.controlDefinitionId} not found`)
  }

  let batchName: string
  if (data.batch.name) {
    const nameValidation = await validateControlBatchName(database, data.batch.name)
    if (!nameValidation.valid) {
      throw batchInputError(nameValidation.error || 'Batch name must be unique', nameValidation.conflict)
    }
    batchName = data.batch.name
  } else {
    batchName = await generateUniqueBatchName(database, definition.name, data.batch.productionDate)
  }

  const preparedSpecimens = await prepareSpecimensForBatch(database, data.specimens)

  return withWriteTransaction(database, async (tx) =>
    withActivityScope(
      tx,
      { action: 'control_batch.created_with_specimens' },
      async (scope) => {
        const batchResult = await tx
          .insert(controlBatch)
          .values({
            controlDefinitionId: data.batch.controlDefinitionId,
            name: batchName,
            productionDate: data.batch.productionDate || null,
            properties: data.batch.properties ?? null,
            createdBy: userId ?? null,
            updatedBy: userId ?? null,
          })
          .returning()

        const batchRecord = insertedRow(batchResult, 'control batch')
        const batchId = extractId(batchRecord)

        const createdSpecimens: CreatedSpecimen[] = []
        const createdCollections: CreatedCollection[] = []
        const seenCollections = new Set<string>()
        const containerTypes = new Set<string>()
        const targets: ActivityTarget[] = [
          { entityType: 'control_batch', entityId: batchId, relation: 'created' },
          { entityType: 'control_definition', entityId: definition.id, relation: 'parent' },
        ]
        let containersCreated = 0

        for (const { specType, specData, preparedContainers } of preparedSpecimens) {
          const specimenResult = await tx
            .insert(specimen)
            .values({
              controlBatchId: batchId,
              specimenTypeId: specType.id,
              collectionDate: specData.collectionDate || null,
              createdBy: userId ?? null,
              updatedBy: userId ?? null,
            })
            .returning()

          const specimenRecord = insertedRow(specimenResult, 'specimen')
          const specimenId = extractId(specimenRecord)
          targets.push({ entityType: 'specimen', entityId: specimenId, relation: 'created' })

          const containerIds: number[] = []
          for (const prepared of preparedContainers) {
            containerTypes.add(prepared.writeInput.containerType)
            const containerResult = await createContainerForSpecimen(specimenId, prepared.writeInput, tx, {
              userId,
              quantity: prepared.quantity,
              newlyCreatedSpecimen: true,
              skipControlBatchTargets: true,
            })
            if (!containerResult.success || containerResult.containerId == null) {
              throw batchInputError(containerResult.error || 'Failed to create container', containerResult.conflict)
            }
            containerIds.push(containerResult.containerId)
            targets.push({ entityType: 'container', entityId: containerResult.containerId, relation: 'created' })
            appendUniqueCollections(createdCollections, seenCollections, containerResult.collectionsCreated)
          }
          containersCreated += containerIds.length

          createdSpecimens.push({
            id: specimenId,
            specimenTypeName: specData.specimenTypeName,
            containerCount: containerIds.length,
            containerIds,
          })
        }

        const cappedCollections = capCollectionRefs(createdCollections as CollectionRef[])
        const baseFileName = extractBaseFileName(data.fileName)

        scope.setTarget({
          targetType: 'control_batch',
          targetId: batchId,
          targetLabel: batchRecord.name,
        })
        scope.setSummary({
          batchCount: 1,
          containerType: inferBatchContainerType(containerTypes),
          specimensCreated: createdSpecimens.length,
          containersCreated,
          ...(cappedCollections.items.length > 0
            ? { collectionsCreated: cappedCollections.items }
            : {}),
          ...(cappedCollections.truncated
            ? {
                collectionsCreatedTotal: cappedCollections.totalCount,
                collectionsCreatedTruncated: true,
              }
            : {}),
          controlDefinitionName: definition.name,
          ...(baseFileName !== undefined ? { fileName: baseFileName } : {}),
        })
        scope.addTargets(targets)

        return {
          batch: {
            id: batchId,
            controlDefinitionId: batchRecord.controlDefinitionId,
            name: batchRecord.name,
            productionDate: batchRecord.productionDate,
            properties: (batchRecord.properties as Record<string, unknown> | null) ?? null,
            created: batchRecord.created,
            lastUpdated: batchRecord.lastUpdated,
          },
          specimens: createdSpecimens,
          createdCollections,
        }
      },
    ),
  )
}

/**
 * Add specimens to existing batch
 */
export async function addSpecimensToBatch(
  database: Database,
  batchId: number,
  data: Omit<CreateBatchWithSpecimensRequest, 'batch'>,
  userId?: number,
): Promise<{
  specimens: CreatedSpecimen[]
  createdCollections: CreatedCollection[]
}> {
  const existingBatch = await database
    .select()
    .from(controlBatch)
    .where(eq(controlBatch.id, batchId))
    .get()

  if (!existingBatch) {
    throw new NotFoundError('Control batch', batchId)
  }

  const preparedSpecimens = await prepareSpecimensForBatch(database, data.specimens)

  return withWriteTransaction(database, async (tx) =>
    withActivityScope(
      tx,
      { action: 'specimen.registered' },
      async (scope) => {
        const createdSpecimens: CreatedSpecimen[] = []
        const createdCollections: CreatedCollection[] = []
        const seenCollections = new Set<string>()
        const targets: ActivityTarget[] = [
          { entityType: 'control_batch', entityId: batchId, relation: 'updated' },
        ]
        let containersCreated = 0
        let reusedAny = false
        const specimenTypeNames = new Set<string>()

        for (const { specType, specData, preparedContainers } of preparedSpecimens) {
          specimenTypeNames.add(specData.specimenTypeName)
          const existingSpecimen = findExistingControlSpecimen(
            tx as unknown as Database,
            batchId,
            specType.id,
            specData.collectionDate
          )

          let specimenId: number
          if (existingSpecimen) {
            specimenId = existingSpecimen.id
            reusedAny = true
            targets.push({ entityType: 'specimen', entityId: specimenId, relation: 'updated' })
          } else {
            const specimenResult = await tx
              .insert(specimen)
              .values({
                controlBatchId: batchId,
                specimenTypeId: specType.id,
                collectionDate: specData.collectionDate || null,
                createdBy: userId ?? null,
                updatedBy: userId ?? null,
              })
              .returning()

            const specimenRecord = insertedRow(specimenResult, 'specimen')
            specimenId = extractId(specimenRecord)
            targets.push({ entityType: 'specimen', entityId: specimenId, relation: 'created' })
          }

          const containerIds: number[] = []
          for (const prepared of preparedContainers) {
            const containerResult = await createContainerForSpecimen(specimenId, prepared.writeInput, tx, {
              userId,
              quantity: prepared.quantity,
              newlyCreatedSpecimen: !existingSpecimen,
              skipControlBatchTargets: true,
              skipSpecimenTargets: Boolean(existingSpecimen),
            })
            if (!containerResult.success || containerResult.containerId == null) {
              throw batchInputError(containerResult.error || 'Failed to create container', containerResult.conflict)
            }
            containerIds.push(containerResult.containerId)
            targets.push({ entityType: 'container', entityId: containerResult.containerId, relation: 'created' })
            appendUniqueCollections(createdCollections, seenCollections, containerResult.collectionsCreated)
          }
          containersCreated += containerIds.length

          createdSpecimens.push({
            id: specimenId,
            specimenTypeName: specData.specimenTypeName,
            containerCount: containerIds.length,
            containerIds,
          })
        }

        const singleType = specimenTypeNames.size === 1 ? [...specimenTypeNames][0] : undefined
        scope.setTarget({
          targetType: 'control_batch',
          targetId: batchId,
          targetLabel: existingBatch.name,
        })
        scope.setSummary({
          ...(singleType ? { specimenType: singleType } : {}),
          containersCreated,
          ...(reusedAny ? { specimenReused: true } : {}),
          controlBatchName: existingBatch.name,
        })
        scope.addTargets(targets)

        return {
          specimens: createdSpecimens,
          createdCollections,
        }
      },
    ),
  )
}

/**
 * Create several batches with their specimens in one transaction, so a failure on any
 * batch leaves none of them behind (retrying would otherwise duplicate the earlier ones).
 */
export async function createBatchesWithSpecimens(
  database: Database,
  batches: CreateBatchWithSpecimensRequest[],
  userId?: number,
  options?: { fileName?: string },
): Promise<Array<Awaited<ReturnType<typeof createBatchWithSpecimens>>>> {
  return withWriteTransaction(database, async (tx) =>
    withActivityScope(
      tx,
      { action: 'control_batch.created_with_specimens' },
      async (scope) => {
        const results: Array<Awaited<ReturnType<typeof createBatchWithSpecimens>>> = []
        const containerTypes = new Set<string>()
        const createdCollections: CreatedCollection[] = []
        const seenCollections = new Set<string>()
        const batchFileNames = new Set<string>()

        for (const [index, data] of batches.entries()) {
          const itemFileName = extractBaseFileName(data.fileName)
          if (itemFileName) batchFileNames.add(itemFileName)
          for (const spec of data.specimens) {
            for (const container of spec.containers) {
              containerTypes.add(container.containerType)
            }
          }
          try {
            const res = await createBatchWithSpecimens(tx, data, userId)
            results.push(res)
            appendUniqueCollections(createdCollections, seenCollections, res.createdCollections)
          } catch (error: unknown) {
            // Keep conflicts 409 and validation errors 400; let unexpected failures propagate as 500.
            if (!(error instanceof Error)) throw error
            const conflict = sqliteConstraintConflict(error)
            if (!conflict && !(error instanceof ConflictError) && !(error instanceof ValidationError)) {
              throw error
            }
            const reason = conflict ?? error.message
            const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`
            const label = data.batch.name ? ` ('${data.batch.name}')` : ''
            const message = `Control batch ${index + 1}${label}: ${sentence} No control batches were created.`
            if (conflict || error instanceof ConflictError) throw new ConflictError(message)
            throw new ValidationError(message)
          }
        }

        const specimensCreated = results.reduce((acc, r) => acc + r.specimens.length, 0)
        const containersCreated = results.reduce(
          (acc, r) => acc + r.specimens.reduce((s, sp) => s + sp.containerCount, 0),
          0,
        )
        const singleBatch = results.length === 1 ? results[0].batch : null
        const cappedCollections = capCollectionRefs(createdCollections as CollectionRef[])
        const baseFileName =
          extractBaseFileName(options?.fileName) ??
          (batchFileNames.size === 1 ? [...batchFileNames][0] : undefined)

        scope.setTarget({
          targetType: singleBatch ? 'control_batch' : null,
          targetId: singleBatch ? singleBatch.id : null,
          targetLabel: singleBatch ? singleBatch.name : `${results.length} control batches`,
        })
        scope.setSummary({
          batchCount: results.length,
          containerType: inferBatchContainerType(containerTypes),
          specimensCreated,
          containersCreated,
          ...(cappedCollections.items.length > 0
            ? { collectionsCreated: cappedCollections.items }
            : {}),
          ...(cappedCollections.truncated
            ? {
                collectionsCreatedTotal: cappedCollections.totalCount,
                collectionsCreatedTruncated: true,
              }
            : {}),
          ...(baseFileName !== undefined ? { fileName: baseFileName } : {}),
        })

        return results
      },
    ),
  )
}
