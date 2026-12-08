import type { Database } from '../../db/client'
import { controlBatch, controlDefinition } from '../../db/schema'
import { eq, and } from 'drizzle-orm'
import { validateControlBatchName, generateUniqueBatchName } from '../validation'
import { ConflictError, NotFoundError, ValidationError } from '../error-handler'
import type { CreateBloodControlBatchInput } from './batch-schemas'
import { insertedRow } from '../inserted-row'
import { withWriteTransaction } from '../../db/write-transaction'
import { recordActivity } from '../activity'

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const err = error as Error & { code?: string }
  return err.message.includes('UNIQUE constraint') || err.code === 'SQLITE_CONSTRAINT_UNIQUE'
}

export interface InsertControlBatchInTxInput {
  controlDefinitionId: number
  definitionName: string
  name: string
  productionDate: string | null
  properties: Record<string, unknown> | null
  userId?: number
}

/**
 * Insert a validated Control batch row inside an active write transaction and record its Activity event.
 * Shared by both the web `createBloodControlBatch` endpoint and MCP `apply_changes`.
 */
export async function insertControlBatchInTx(
  tx: Database,
  input: InsertControlBatchInTxInput,
) {
  const inserted = await tx
    .insert(controlBatch)
    .values({
      controlDefinitionId: input.controlDefinitionId,
      name: input.name,
      productionDate: input.productionDate,
      properties: input.properties,
      createdBy: input.userId,
      updatedBy: input.userId,
    })
    .returning()
  const newBatch = insertedRow(inserted, 'control batch')

  await recordActivity(tx, {
    action: 'control_batch.created',
    targetType: 'control_batch',
    targetId: newBatch.id,
    targetLabel: newBatch.name,
    summary: {
      controlDefinitionName: input.definitionName,
      productionDate: newBatch.productionDate ?? null,
    },
    targets: [
      { entityType: 'control_batch', entityId: newBatch.id, relation: 'created' },
      { entityType: 'control_definition', entityId: input.controlDefinitionId, relation: 'parent' },
    ],
  })

  return newBatch
}

/** Create an empty blood control batch for a definition. */
export async function createBloodControlBatch(
  database: Database,
  definitionId: number,
  input: CreateBloodControlBatchInput,
  userId?: number,
) {
  const definition = await database
    .select()
    .from(controlDefinition)
    .where(and(eq(controlDefinition.id, definitionId), eq(controlDefinition.controlType, 'blood')))
    .get()

  if (!definition) {
    throw new NotFoundError('Blood control definition', definitionId)
  }

  let batchName: string
  if (input.name) {
    const nameValidation = await validateControlBatchName(database, input.name)
    if (!nameValidation.valid) {
      const details = { suggestion: nameValidation.suggestion }
      const message = nameValidation.error || 'Batch name must be unique'
      if (nameValidation.conflict) {
        throw new ConflictError(message, details)
      }
      throw new ValidationError(message, details)
    }
    batchName = input.name
  } else {
    batchName = await generateUniqueBatchName(database, definition.name, input.productionDate)
  }

  try {
    return await withWriteTransaction(database, async (tx) => {
      return insertControlBatchInTx(tx, {
        controlDefinitionId: definitionId,
        definitionName: definition.name,
        name: batchName,
        productionDate: input.productionDate || null,
        properties: input.properties ?? null,
        userId,
      })
    })
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      const suggestion = await generateUniqueBatchName(database, definition.name, input.productionDate).catch(
        () => undefined,
      )
      throw new ConflictError('Batch name already exists', { suggestion })
    }
    throw error
  }
}
