import { randomBytes } from 'node:crypto'
import { and, eq, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import {
  archiveReasonSchema,
  gridPositionKey,
  type ArchiveReason,
  type GridCollectionType,
} from '@sampledb/contract'
import type { Database } from '../../db/client'
import {
  controlBatch,
  controlDefinition,
  cryovialBox,
  cryovialTube,
  mcpChangePlans,
  micronixPlate,
  micronixTube,
  staticWell,
  storageContainer,
  storageContainerTag,
  tag,
} from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import {
  buildFieldChanges,
  capCollectionRefs,
  recordActivity,
  type ActivityTarget,
  type CollectionRef,
} from '../activity'
import { executeBulkArchive } from '../container-custody'
import { insertControlBatchInTx } from '../controls/batch-create'
import { createBloodControlBatchSchema } from '../controls/batch-schemas'
import { isIsoCalendarDate } from '../date-filters'
import { utcNow } from '../datetime'
import { ConflictError, NotFoundError, ValidationError } from '../error-handler'
import { generateUniqueBatchName, localToday, validateControlBatchName } from '../validation'
import {
  resolveControlDefinitionByName,
  resolveLiveCollection,
  resolveTagsByName,
  UnknownNameError,
} from './name-resolvers'
import type { McpConnectionContext } from './types'

/** Proposed change plans live 30 minutes (matching staged bulk imports). */
export const CHANGE_PLAN_TTL_SECONDS = 30 * 60
const MAX_OPERATIONS_PER_PLAN = 50
const MAX_ITEMS_PER_OPERATION = 500
export const MAX_TOTAL_ITEMS_PER_PLAN = 1_000
const MAX_SUMMARY_MOVE_DETAILS = 25
const MOVE_STAGING_PREFIX = '__mv_'

export const archiveContainersOperationSchema = z.strictObject({
  op: z.literal('archive_containers'),
  barcodes: z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(MAX_ITEMS_PER_OPERATION)
    .describe('List of micronix or cryovial tube barcodes to archive.'),
  reason: archiveReasonSchema
    .optional()
    .describe('Archive reason: consumed, discarded, shipped, lost, damaged, or other.'),
  zeroRemainingQuantity: z
    .boolean()
    .optional()
    .describe('When true, also sets remainingQuantity to 0 on each archived Container.'),
})

export const moveContainerItemSchema = z.strictObject({
  barcode: z.string().min(1).max(200).describe('Tube barcode (micronix or cryovial) to move.'),
  collection: z.string().min(1).max(255).describe('Destination Collection name (micronix plate or cryovial box).'),
  collectionType: z
    .enum(['micronix_plate', 'cryovial_box'])
    .optional()
    .describe('Optional Collection type disambiguator.'),
  position: z.string().min(1).max(20).describe('Destination Grid position (e.g. A01–H12 or A01–J10).'),
})

export const moveContainersOperationSchema = z.strictObject({
  op: z.literal('move_containers'),
  moves: z.array(moveContainerItemSchema).min(1).max(MAX_ITEMS_PER_OPERATION),
})

export const updateContainerItemSchema = z.strictObject({
  barcode: z.string().min(1).max(200).describe('Tube barcode (micronix or cryovial) to update.'),
  comment: z
    .union([z.string().max(2_000), z.null()])
    .optional()
    .describe('New comment text (max 2,000 chars), or null / empty string to clear the comment.'),
  tags: z
    .array(z.string().min(1).max(100))
    .max(50)
    .optional()
    .describe('Complete replacement list of Tag names (resolved case-insensitively, max 50 tags). Omit to leave Tags unchanged.'),
})

export const updateContainersOperationSchema = z.strictObject({
  op: z.literal('update_containers'),
  updates: z.array(updateContainerItemSchema).min(1).max(MAX_ITEMS_PER_OPERATION),
})

export const createControlBatchOperationSchema = z.strictObject({
  op: z.literal('create_control_batch'),
  definitionName: z
    .string()
    .min(1)
    .describe('Existing Control definition name (resolved case-insensitively).'),
  batchDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'batchDate must be formatted as YYYY-MM-DD')
    .optional()
    .describe('Batch production date (YYYY-MM-DD).'),
  name: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional explicit Control batch name (must be unique). When omitted, generated from definitionName and batchDate.',
    ),
  properties: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('Optional batch-level properties object.'),
})

export const changePlanOperationSchema = z.discriminatedUnion('op', [
  archiveContainersOperationSchema,
  moveContainersOperationSchema,
  updateContainersOperationSchema,
  createControlBatchOperationSchema,
])

export type ChangePlanOperationInput = z.infer<typeof changePlanOperationSchema>

export const proposeChangesOperationsArraySchema = z
  .array(changePlanOperationSchema)
  .min(1)
  .max(MAX_OPERATIONS_PER_PLAN)

export interface ChangePlanConflict {
  operationIndex: number
  op: ChangePlanOperationInput['op']
  target?: string
  code: string
  message: string
  suggestions?: string[]
}

export interface ChangePlanDiffGroup {
  op: ChangePlanOperationInput['op']
  count: number
  items: Array<Record<string, unknown>>
}

export interface ChangePlanDiff {
  totalChanges: number
  groups: ChangePlanDiffGroup[]
}

// Canonical resolved operations persisted inside mcp_change_plans.operations_json
type ResolvedPlanOperation =
  | {
      op: 'archive_containers'
      containerIds: number[]
      barcodes: string[]
      reason?: ArchiveReason
      zeroRemainingQuantity?: boolean
    }
  | {
      op: 'move_containers'
      moves: Array<{
        containerId: number
        barcode: string
        containerType: 'micronix_tube' | 'cryovial_tube'
        fromCollectionType: GridCollectionType
        fromCollectionId: number | null
        fromCollectionName: string | null
        fromPosition: string | null
        toCollectionType: GridCollectionType
        toCollectionId: number
        toCollectionName: string
        toPosition: string
      }>
    }
  | {
      op: 'update_containers'
      updates: Array<{
        containerId: number
        barcode: string
        containerType: 'micronix_tube' | 'cryovial_tube'
        specimenId: number
        comment?: string | null
        tagIds?: number[]
        tagNames?: string[]
      }>
    }
  | {
      op: 'create_control_batch'
      controlDefinitionId: number
      definitionName: string
      controlType: string
      name: string
      productionDate: string | null
      properties: Record<string, unknown> | null
    }

interface ContainerPrecondition {
  containerId: number
  barcode: string
  containerType: 'micronix_tube' | 'cryovial_tube'
  lastUpdated: string
  archivedAt: string | null
  collectionId: number | null
  position: string | null
  comment: string | null
  tagIds: number[]
}

interface CellPrecondition {
  collectionType: GridCollectionType
  collectionId: number
  collectionName: string
  position: string
  expectedOccupantId: number | null
}

interface ControlBatchPrecondition {
  controlDefinitionId: number
  definitionName: string
  batchName: string
}

interface DestinationCollectionPrecondition {
  collectionType: GridCollectionType
  collectionId: number
  collectionName: string
}

interface PlanPreconditions {
  containers: ContainerPrecondition[]
  cells: CellPrecondition[]
  destinationCollections?: DestinationCollectionPrecondition[]
  controlBatches: ControlBatchPrecondition[]
}

interface LiveTubeRecord {
  containerId: number
  specimenId: number
  barcode: string
  containerType: 'micronix_tube' | 'cryovial_tube'
  collectionType: GridCollectionType
  collectionId: number | null
  collectionName: string | null
  position: string | null
  archivedAt: string | null
  comment: string | null
  lastUpdated: string
  tagIds: number[]
  tagNames: string[]
}

async function lookupLiveTubeByBarcode(
  db: Database,
  rawBarcode: string,
): Promise<{ status: 'found'; tube: LiveTubeRecord } | { status: 'not_found' } | { status: 'ambiguous'; count: number }> {
  const folded = rawBarcode.trim().toLowerCase()
  const [mRows, cRows] = await Promise.all([
    db
      .select({
        containerId: micronixTube.id,
        specimenId: storageContainer.specimenId,
        barcode: micronixTube.barcode,
        collectionId: micronixTube.collectionId,
        collectionName: micronixPlate.name,
        position: micronixTube.position,
        archivedAt: storageContainer.archivedAt,
        comment: storageContainer.comment,
        lastUpdated: storageContainer.lastUpdated,
      })
      .from(micronixTube)
      .innerJoin(storageContainer, eq(micronixTube.id, storageContainer.id))
      .leftJoin(micronixPlate, eq(micronixTube.collectionId, micronixPlate.id))
      .where(sql`lower(trim(${micronixTube.barcode})) = ${folded}`),
    db
      .select({
        containerId: cryovialTube.id,
        specimenId: storageContainer.specimenId,
        barcode: cryovialTube.barcode,
        collectionId: cryovialTube.collectionId,
        collectionName: cryovialBox.name,
        position: cryovialTube.position,
        archivedAt: storageContainer.archivedAt,
        comment: storageContainer.comment,
        lastUpdated: storageContainer.lastUpdated,
      })
      .from(cryovialTube)
      .innerJoin(storageContainer, eq(cryovialTube.id, storageContainer.id))
      .leftJoin(cryovialBox, eq(cryovialTube.collectionId, cryovialBox.id))
      .where(sql`lower(trim(${cryovialTube.barcode})) = ${folded}`),
  ])

  const matches: Array<{
    containerId: number
    specimenId: number
    barcode: string
    containerType: 'micronix_tube' | 'cryovial_tube'
    collectionType: GridCollectionType
    collectionId: number | null
    collectionName: string | null
    position: string | null
    archivedAt: string | null
    comment: string | null
    lastUpdated: string
  }> = [
    ...mRows.map((r) => ({
      ...r,
      containerType: 'micronix_tube' as const,
      collectionType: 'micronix_plate' as const,
    })),
    ...cRows
      .filter((r) => r.barcode != null)
      .map((r) => ({
        ...r,
        barcode: r.barcode!,
        containerType: 'cryovial_tube' as const,
        collectionType: 'cryovial_box' as const,
      })),
  ]

  if (matches.length === 0) return { status: 'not_found' }
  if (matches.length > 1) return { status: 'ambiguous', count: matches.length }

  const match = matches[0]!
  const tagRows = await db
    .select({ id: tag.id, name: tag.name })
    .from(tag)
    .innerJoin(storageContainerTag, eq(tag.id, storageContainerTag.tagId))
    .where(eq(storageContainerTag.storageContainerId, match.containerId))

  const sortedTags = [...tagRows].sort((a, b) => a.name.localeCompare(b.name))
  return {
    status: 'found',
    tube: {
      ...match,
      tagIds: sortedTags.map((t) => t.id).sort((a, b) => a - b),
      tagNames: sortedTags.map((t) => t.name),
    },
  }
}

async function lookupCellOccupant(
  db: Database,
  collectionType: GridCollectionType,
  collectionId: number,
  position: string,
): Promise<number | null> {
  if (collectionType === 'micronix_plate') {
    const tube = await db
      .select({ id: micronixTube.id })
      .from(micronixTube)
      .where(and(eq(micronixTube.collectionId, collectionId), eq(micronixTube.position, position)))
      .get()
    if (tube) return tube.id
    const well = await db
      .select({ id: staticWell.id })
      .from(staticWell)
      .where(and(eq(staticWell.collectionId, collectionId), eq(staticWell.position, position)))
      .get()
    return well?.id ?? null
  }
  const cryo = await db
    .select({ id: cryovialTube.id })
    .from(cryovialTube)
    .where(and(eq(cryovialTube.collectionId, collectionId), eq(cryovialTube.position, position)))
    .get()
  return cryo?.id ?? null
}

function generatePlanId(): string {
  return `plan_${randomBytes(12).toString('base64url')}`
}

export interface ProposeChangesResult {
  planId?: string
  canApply: boolean
  expiresAt?: string
  expiresInSeconds?: number
  diff: ChangePlanDiff
  conflicts: ChangePlanConflict[]
}

function countOperationItems(op: ChangePlanOperationInput): number {
  switch (op.op) {
    case 'archive_containers':
      return op.barcodes.length
    case 'move_containers':
      return op.moves.length
    case 'update_containers':
      return op.updates.length
    case 'create_control_batch':
      return 1
  }
}

/**
 * Validate a batch of typed MCP write operations without mutating operational data.
 * When valid, persists a short-lived plan bound to the caller's user and Connected app.
 */
export async function proposeChanges(
  ctx: McpConnectionContext,
  operations: readonly ChangePlanOperationInput[],
): Promise<ProposeChangesResult> {
  const totalItems = operations.reduce((sum, op) => sum + countOperationItems(op), 0)
  if (totalItems > MAX_TOTAL_ITEMS_PER_PLAN) {
    throw new ValidationError(
      `A single change plan may include at most ${MAX_TOTAL_ITEMS_PER_PLAN} total items (received ${totalItems}). Split this request into smaller plans.`,
    )
  }

  // Opportunistically prune expired pending plans so mcp_change_plans does not grow unbounded.
  const now = ctx.now()
  const nowEpoch = Math.floor(now.getTime() / 1000)
  await ctx.db
    .delete(mcpChangePlans)
    .where(and(eq(mcpChangePlans.status, 'pending'), lt(mcpChangePlans.expiresAt, nowEpoch)))

  const conflicts: ChangePlanConflict[] = []
  const resolvedOps: ResolvedPlanOperation[] = []
  const diffGroupsMap = new Map<ChangePlanOperationInput['op'], Array<Record<string, unknown>>>()
  const addDiffItem = (op: ChangePlanOperationInput['op'], item: Record<string, unknown>) => {
    const list = diffGroupsMap.get(op)
    if (list) list.push(item)
    else diffGroupsMap.set(op, [item])
  }

  const containerPreconditionsById = new Map<number, ContainerPrecondition>()
  const recordContainerPrecondition = (tube: LiveTubeRecord) => {
    if (!containerPreconditionsById.has(tube.containerId)) {
      containerPreconditionsById.set(tube.containerId, {
        containerId: tube.containerId,
        barcode: tube.barcode,
        containerType: tube.containerType,
        lastUpdated: tube.lastUpdated,
        archivedAt: tube.archivedAt,
        collectionId: tube.collectionId,
        position: tube.position,
        comment: tube.comment,
        tagIds: [...tube.tagIds],
      })
    }
  }

  const archivedInPlan = new Set<number>()
  const movedInPlan = new Set<number>()
  const updatedInPlan = new Set<number>()
  const plannedTargetCells = new Map<string, { containerId: number; barcode: string; opIndex: number }>()
  const destinationCollectionsByKey = new Map<string, DestinationCollectionPrecondition>()
  const collectionResolveCache = new Map<
    string,
    Awaited<ReturnType<typeof resolveLiveCollection>>
  >()
  const resolveCollectionCached = async (
    name: string,
    collectionType: GridCollectionType,
  ): Promise<Awaited<ReturnType<typeof resolveLiveCollection>>> => {
    const cacheKey = `${collectionType}:${name.trim().toLowerCase()}`
    const cached = collectionResolveCache.get(cacheKey)
    if (cached) return cached
    const resolved = await resolveLiveCollection(ctx.db, { name, collectionType })
    collectionResolveCache.set(cacheKey, resolved)
    return resolved
  }

  const pendingMoveChecks: Array<{
    opIndex: number
    barcode: string
    containerId: number
    collectionType: GridCollectionType
    collectionId: number
    collectionName: string
    position: string
  }> = []
  const plannedBatchNames = new Set<string>()
  const controlBatchPreconditions: ControlBatchPrecondition[] = []

  for (let opIndex = 0; opIndex < operations.length; opIndex++) {
    const op = operations[opIndex]

    switch (op.op) {
      case 'archive_containers': {
        const containerIds: number[] = []
        const barcodes: string[] = []
        const seenInOp = new Set<string>()

        for (const rawBarcode of op.barcodes) {
          const trimmed = rawBarcode.trim()
          const folded = trimmed.toLowerCase()
          if (seenInOp.has(folded)) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: trimmed,
              code: 'duplicate_barcode',
              message: `Barcode "${trimmed}" is listed more than once in archive_containers.`,
            })
            continue
          }
          seenInOp.add(folded)

          const lookup = await lookupLiveTubeByBarcode(ctx.db, trimmed)
          if (lookup.status === 'not_found') {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: trimmed,
              code: 'unknown_barcode',
              message: `No tube found with barcode "${trimmed}".`,
            })
            continue
          }
          if (lookup.status === 'ambiguous') {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: trimmed,
              code: 'ambiguous_barcode',
              message: `Barcode "${trimmed}" matches ${lookup.count} tubes and cannot be archived unambiguously by barcode.`,
            })
            continue
          }

          const tube = lookup.tube
          if (tube.archivedAt != null) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'already_archived',
              message: `Container "${tube.barcode}" is already archived.`,
            })
            continue
          }
          if (archivedInPlan.has(tube.containerId)) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'duplicate_container',
              message: `Container "${tube.barcode}" is already being archived by an earlier operation in this plan.`,
            })
            continue
          }
          if (movedInPlan.has(tube.containerId)) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'conflicting_operations',
              message: `Container "${tube.barcode}" cannot be both moved and archived in the same plan.`,
            })
            continue
          }

          archivedInPlan.add(tube.containerId)
          recordContainerPrecondition(tube)
          containerIds.push(tube.containerId)
          barcodes.push(tube.barcode)
          addDiffItem('archive_containers', {
            barcode: tube.barcode,
            fromCollection: tube.collectionName ?? undefined,
            fromPosition: tube.position ?? undefined,
            ...(op.reason ? { reason: op.reason } : {}),
            ...(op.zeroRemainingQuantity ? { zeroRemainingQuantity: true } : {}),
          })
        }

        if (containerIds.length > 0) {
          resolvedOps.push({
            op: 'archive_containers',
            containerIds,
            barcodes,
            ...(op.reason ? { reason: op.reason } : {}),
            ...(op.zeroRemainingQuantity ? { zeroRemainingQuantity: true } : {}),
          })
        }
        break
      }

      case 'move_containers': {
        const resolvedMoves: Extract<ResolvedPlanOperation, { op: 'move_containers' }>['moves'] = []

        for (const item of op.moves) {
          const trimmedBarcode = item.barcode.trim()
          const lookup = await lookupLiveTubeByBarcode(ctx.db, trimmedBarcode)
          if (lookup.status === 'not_found') {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: trimmedBarcode,
              code: 'unknown_barcode',
              message: `No tube found with barcode "${trimmedBarcode}".`,
            })
            continue
          }
          if (lookup.status === 'ambiguous') {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: trimmedBarcode,
              code: 'ambiguous_barcode',
              message: `Barcode "${trimmedBarcode}" matches ${lookup.count} tubes and cannot be moved unambiguously by barcode.`,
            })
            continue
          }

          const tube = lookup.tube
          if (tube.archivedAt != null) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'container_archived',
              message: `Container "${tube.barcode}" is archived and cannot be moved.`,
            })
            continue
          }
          if (archivedInPlan.has(tube.containerId)) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'conflicting_operations',
              message: `Container "${tube.barcode}" cannot be both archived and moved in the same plan.`,
            })
            continue
          }
          if (movedInPlan.has(tube.containerId)) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'duplicate_container',
              message: `Container "${tube.barcode}" is moved more than once in this plan.`,
            })
            continue
          }

          let destCollection: Awaited<ReturnType<typeof resolveLiveCollection>>
          try {
            destCollection = await resolveCollectionCached(
              item.collection,
              item.collectionType ?? tube.collectionType,
            )
          } catch (error) {
            if (error instanceof UnknownNameError) {
              conflicts.push({
                operationIndex: opIndex,
                op: op.op,
                target: item.collection,
                code: 'unknown_collection',
                message: error.message,
                ...(error.closestMatches.length > 0 ? { suggestions: error.closestMatches } : {}),
              })
              continue
            }
            if (error instanceof ValidationError) {
              conflicts.push({
                operationIndex: opIndex,
                op: op.op,
                target: item.collection,
                code: 'invalid_collection',
                message: error.message,
              })
              continue
            }
            throw error
          }

          if (destCollection.type !== tube.collectionType) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'incompatible_collection_type',
              message: `Container "${tube.barcode}" (${tube.containerType}) cannot be placed in ${destCollection.type} "${destCollection.name}".`,
            })
            continue
          }

          const destGridType: GridCollectionType = destCollection.type
          const normalizedPosition = gridPositionKey(item.position, destGridType)
          if (!normalizedPosition) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'invalid_position',
              message: `Invalid Grid position "${item.position}" for ${destGridType} "${destCollection.name}".`,
            })
            continue
          }

          if (
            tube.collectionId === destCollection.id &&
            gridPositionKey(tube.position, destGridType) === normalizedPosition
          ) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'no_changes',
              message: `Container "${tube.barcode}" is already at ${normalizedPosition} on "${destCollection.name}".`,
            })
            continue
          }

          const cellKey = `${destGridType}:${destCollection.id}:${normalizedPosition}`
          const existingPlanned = plannedTargetCells.get(cellKey)
          if (existingPlanned) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'duplicate_target_position',
              message: `Position ${normalizedPosition} on "${destCollection.name}" is targeted by both "${existingPlanned.barcode}" and "${tube.barcode}".`,
            })
            continue
          }

          movedInPlan.add(tube.containerId)
          destinationCollectionsByKey.set(`${destGridType}:${destCollection.id}`, {
            collectionType: destGridType,
            collectionId: destCollection.id,
            collectionName: destCollection.name,
          })
          plannedTargetCells.set(cellKey, {
            containerId: tube.containerId,
            barcode: tube.barcode,
            opIndex,
          })
          recordContainerPrecondition(tube)
          pendingMoveChecks.push({
            opIndex,
            barcode: tube.barcode,
            containerId: tube.containerId,
            collectionType: destGridType,
            collectionId: destCollection.id,
            collectionName: destCollection.name,
            position: normalizedPosition,
          })

          resolvedMoves.push({
            containerId: tube.containerId,
            barcode: tube.barcode,
            containerType: tube.containerType,
            fromCollectionType: tube.collectionType,
            fromCollectionId: tube.collectionId,
            fromCollectionName: tube.collectionName,
            fromPosition: tube.position,
            toCollectionType: destGridType,
            toCollectionId: destCollection.id,
            toCollectionName: destCollection.name,
            toPosition: normalizedPosition,
          })

          addDiffItem('move_containers', {
            barcode: tube.barcode,
            fromCollection: tube.collectionName ?? undefined,
            fromPosition: tube.position ?? undefined,
            toCollection: destCollection.name,
            toPosition: normalizedPosition,
          })
        }

        if (resolvedMoves.length > 0) {
          resolvedOps.push({ op: 'move_containers', moves: resolvedMoves })
        }
        break
      }

      case 'update_containers': {
        const resolvedUpdates: Extract<ResolvedPlanOperation, { op: 'update_containers' }>['updates'] = []

        for (const item of op.updates) {
          const trimmedBarcode = item.barcode.trim()
          if (item.comment === undefined && item.tags === undefined) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: trimmedBarcode,
              code: 'empty_update',
              message: `Update for "${trimmedBarcode}" must specify comment and/or tags.`,
            })
            continue
          }

          const lookup = await lookupLiveTubeByBarcode(ctx.db, trimmedBarcode)
          if (lookup.status === 'not_found') {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: trimmedBarcode,
              code: 'unknown_barcode',
              message: `No tube found with barcode "${trimmedBarcode}".`,
            })
            continue
          }
          if (lookup.status === 'ambiguous') {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: trimmedBarcode,
              code: 'ambiguous_barcode',
              message: `Barcode "${trimmedBarcode}" matches ${lookup.count} tubes and cannot be updated unambiguously by barcode.`,
            })
            continue
          }

          const tube = lookup.tube
          if (updatedInPlan.has(tube.containerId)) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'duplicate_container',
              message: `Container "${tube.barcode}" is updated more than once in this plan.`,
            })
            continue
          }
          let resolvedTagIds: number[] | undefined
          let resolvedTagNames: string[] | undefined
          if (item.tags !== undefined) {
            try {
              const tags = await resolveTagsByName(ctx.db, item.tags)
              const uniqueById = new Map(tags.map((t) => [t.id, t.name]))
              resolvedTagIds = [...uniqueById.keys()].sort((a, b) => a - b)
              resolvedTagNames = [...uniqueById.values()].sort((a, b) => a.localeCompare(b))
            } catch (error) {
              if (error instanceof UnknownNameError) {
                conflicts.push({
                  operationIndex: opIndex,
                  op: op.op,
                  target: tube.barcode,
                  code: 'unknown_tag',
                  message: error.message,
                  ...(error.closestMatches.length > 0 ? { suggestions: error.closestMatches } : {}),
                })
                continue
              }
              throw error
            }
          }

          const nextComment =
            item.comment === undefined
              ? undefined
              : item.comment === null || item.comment.trim() === ''
                ? null
                : item.comment

          const commentChanged =
            nextComment !== undefined && nextComment !== (tube.comment ?? null)
          const tagsChanged =
            resolvedTagIds !== undefined &&
            (resolvedTagIds.length !== tube.tagIds.length ||
              resolvedTagIds.some((id, idx) => id !== tube.tagIds[idx]))

          if (!commentChanged && !tagsChanged) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: tube.barcode,
              code: 'no_changes',
              message: `Container "${tube.barcode}" already has the requested comment/tags.`,
            })
            continue
          }

          updatedInPlan.add(tube.containerId)
          recordContainerPrecondition(tube)
          resolvedUpdates.push({
            containerId: tube.containerId,
            barcode: tube.barcode,
            containerType: tube.containerType,
            specimenId: tube.specimenId,
            ...(nextComment !== undefined ? { comment: nextComment } : {}),
            ...(resolvedTagIds !== undefined ? { tagIds: resolvedTagIds, tagNames: resolvedTagNames } : {}),
          })

          addDiffItem('update_containers', {
            barcode: tube.barcode,
            ...(nextComment !== undefined
              ? {
                  comment: {
                    from: tube.comment ?? null,
                    to: nextComment,
                  },
                }
              : {}),
            ...(resolvedTagNames !== undefined
              ? {
                  tags: {
                    from: tube.tagNames,
                    to: resolvedTagNames,
                  },
                }
              : {}),
          })
        }

        if (resolvedUpdates.length > 0) {
          resolvedOps.push({ op: 'update_containers', updates: resolvedUpdates })
        }
        break
      }

      case 'create_control_batch': {
        let definition: Awaited<ReturnType<typeof resolveControlDefinitionByName>>
        try {
          definition = await resolveControlDefinitionByName(ctx.db, op.definitionName)
        } catch (error) {
          if (error instanceof UnknownNameError) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: op.definitionName,
              code: 'unknown_control_definition',
              message: error.message,
              ...(error.closestMatches.length > 0 ? { suggestions: error.closestMatches } : {}),
            })
            continue
          }
          throw error
        }

        if (definition.controlType !== 'blood') {
          conflicts.push({
            operationIndex: opIndex,
            op: op.op,
            target: definition.name,
            code: 'unsupported_control_type',
            message: `Empty Control batches can only be created for blood Control definitions (got "${definition.controlType}").`,
          })
          continue
        }

        const productionDate = op.batchDate ?? null
        if (productionDate !== null) {
          if (!isIsoCalendarDate(productionDate)) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: productionDate,
              code: 'invalid_batch_date',
              message: `batchDate "${productionDate}" is not a valid calendar date (YYYY-MM-DD).`,
            })
            continue
          }
          if (productionDate > localToday()) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: productionDate,
              code: 'future_batch_date',
              message: `batchDate "${productionDate}" cannot be in the future.`,
            })
            continue
          }
        }

        let validatedProperties: Record<string, unknown> | null = null
        if (op.properties !== undefined) {
          const parsedProps = createBloodControlBatchSchema.shape.properties.safeParse(op.properties)
          if (!parsedProps.success) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: definition.name,
              code: 'invalid_properties',
              message: `Invalid Control batch properties: ${parsedProps.error.issues[0]?.message ?? 'invalid object'}.`,
            })
            continue
          }
          try {
            const serialized = JSON.stringify(parsedProps.data)
            if (serialized.length > 16_384) {
              conflicts.push({
                operationIndex: opIndex,
                op: op.op,
                target: definition.name,
                code: 'invalid_properties',
                message: 'Control batch properties exceed maximum serialized size of 16 KB.',
              })
              continue
            }
            validatedProperties = JSON.parse(serialized) as Record<string, unknown>
          } catch {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: definition.name,
              code: 'invalid_properties',
              message: 'Control batch properties must be JSON-serializable.',
            })
            continue
          }
        }

        let batchName: string
        if (op.name) {
          const check = await validateControlBatchName(ctx.db, op.name)
          if (!check.valid) {
            conflicts.push({
              operationIndex: opIndex,
              op: op.op,
              target: op.name,
              code: check.conflict ? 'batch_name_conflict' : 'invalid_batch_name',
              message: check.error ?? `Control batch name "${op.name}" is invalid.`,
              ...(check.suggestion ? { suggestions: [check.suggestion] } : {}),
            })
            continue
          }
          batchName = op.name.trim()
        } else {
          const baseGenerated = await generateUniqueBatchName(
            ctx.db,
            definition.name,
            productionDate ?? undefined,
          )
          batchName = baseGenerated
          if (plannedBatchNames.has(batchName.toLowerCase())) {
            let suffix = 2
            while (
              plannedBatchNames.has(`${baseGenerated}-${suffix}`.toLowerCase()) ||
              !(await validateControlBatchName(ctx.db, `${baseGenerated}-${suffix}`)).valid
            ) {
              suffix++
            }
            batchName = `${baseGenerated}-${suffix}`
          }
        }

        const loweredName = batchName.toLowerCase()
        if (plannedBatchNames.has(loweredName)) {
          conflicts.push({
            operationIndex: opIndex,
            op: op.op,
            target: batchName,
            code: 'duplicate_batch_name',
            message: `Control batch name "${batchName}" is created more than once in this plan.`,
          })
          continue
        }
        plannedBatchNames.add(loweredName)

        controlBatchPreconditions.push({
          controlDefinitionId: definition.id,
          definitionName: definition.name,
          batchName,
        })

        resolvedOps.push({
          op: 'create_control_batch',
          controlDefinitionId: definition.id,
          definitionName: definition.name,
          controlType: definition.controlType,
          name: batchName,
          productionDate,
          properties: validatedProperties,
        })

        addDiffItem('create_control_batch', {
          name: batchName,
          definitionName: definition.name,
          controlType: definition.controlType,
          ...(productionDate ? { batchDate: productionDate } : {}),
          ...(validatedProperties ? { properties: validatedProperties } : {}),
        })
        break
      }
    }
  }

  // Second pass: check destination grid occupancy for all planned moves (allowing swaps & displacing archived tubes).
  const cellPreconditions: CellPrecondition[] = []
  for (const check of pendingMoveChecks) {
    const occupantId = await lookupCellOccupant(
      ctx.db,
      check.collectionType,
      check.collectionId,
      check.position,
    )
    const vacatedByPlan =
      occupantId !== null &&
      (occupantId === check.containerId ||
        movedInPlan.has(occupantId) ||
        archivedInPlan.has(occupantId))

    if (occupantId !== null && !vacatedByPlan) {
      conflicts.push({
        operationIndex: check.opIndex,
        op: 'move_containers',
        target: check.barcode,
        code: 'position_occupied',
        message: `Position ${check.position} on "${check.collectionName}" is already occupied (Container #${occupantId}).`,
      })
    } else {
      cellPreconditions.push({
        collectionType: check.collectionType,
        collectionId: check.collectionId,
        collectionName: check.collectionName,
        position: check.position,
        expectedOccupantId: occupantId,
      })
    }
  }

  const groups: ChangePlanDiffGroup[] = [...diffGroupsMap.entries()].map(([op, items]) => ({
    op,
    count: items.length,
    items,
  }))
  const totalChanges = groups.reduce((acc, g) => acc + g.count, 0)
  const diff: ChangePlanDiff = { totalChanges, groups }

  if (conflicts.length > 0 || resolvedOps.length === 0) {
    return {
      canApply: false,
      diff,
      conflicts,
    }
  }

  const expiresAtEpoch = nowEpoch + CHANGE_PLAN_TTL_SECONDS
  const expiresAtIso = new Date(expiresAtEpoch * 1000).toISOString()
  const planId = generatePlanId()

  const preconditions: PlanPreconditions = {
    containers: [...containerPreconditionsById.values()],
    cells: cellPreconditions,
    destinationCollections: [...destinationCollectionsByKey.values()],
    controlBatches: controlBatchPreconditions,
  }

  await ctx.db.insert(mcpChangePlans).values({
    id: planId,
    userId: ctx.user.id,
    connectedAppId: ctx.connection.id,
    status: 'pending',
    operationsJson: JSON.stringify(resolvedOps),
    diffJson: JSON.stringify(diff),
    preconditionsJson: JSON.stringify(preconditions),
    expiresAt: expiresAtEpoch,
    createdAt: utcNow(),
  })

  return {
    planId,
    canApply: true,
    expiresAt: expiresAtIso,
    expiresInSeconds: CHANGE_PLAN_TTL_SECONDS,
    diff,
    conflicts: [],
  }
}

async function verifyPreconditions(tx: Database, preconditions: PlanPreconditions): Promise<void> {
  for (const cp of preconditions.containers) {
    const row = await tx
      .select({
        id: storageContainer.id,
        lastUpdated: storageContainer.lastUpdated,
        archivedAt: storageContainer.archivedAt,
        comment: storageContainer.comment,
      })
      .from(storageContainer)
      .where(eq(storageContainer.id, cp.containerId))
      .get()

    if (!row) {
      throw new ConflictError(
        `Plan is stale: Container "${cp.barcode}" no longer exists. Re-run propose_changes.`,
      )
    }
    if (row.lastUpdated !== cp.lastUpdated || row.archivedAt !== cp.archivedAt || row.comment !== cp.comment) {
      throw new ConflictError(
        `Plan is stale: Container "${cp.barcode}" was modified after the plan was proposed. Re-run propose_changes.`,
      )
    }

    const sub =
      cp.containerType === 'micronix_tube'
        ? await tx
            .select({ collectionId: micronixTube.collectionId, position: micronixTube.position })
            .from(micronixTube)
            .where(eq(micronixTube.id, cp.containerId))
            .get()
        : await tx
            .select({ collectionId: cryovialTube.collectionId, position: cryovialTube.position })
            .from(cryovialTube)
            .where(eq(cryovialTube.id, cp.containerId))
            .get()

    if (!sub || sub.collectionId !== cp.collectionId || sub.position !== cp.position) {
      throw new ConflictError(
        `Plan is stale: placement of Container "${cp.barcode}" changed after the plan was proposed. Re-run propose_changes.`,
      )
    }

    const liveTags = await tx
      .select({ tagId: storageContainerTag.tagId })
      .from(storageContainerTag)
      .where(eq(storageContainerTag.storageContainerId, cp.containerId))
    const liveTagIds = liveTags.map((t) => t.tagId).sort((a, b) => a - b)
    if (
      liveTagIds.length !== cp.tagIds.length ||
      liveTagIds.some((id, idx) => id !== cp.tagIds[idx])
    ) {
      throw new ConflictError(
        `Plan is stale: Tags on Container "${cp.barcode}" changed after the plan was proposed. Re-run propose_changes.`,
      )
    }
  }

  for (const dest of preconditions.destinationCollections ?? []) {
    const exists =
      dest.collectionType === 'micronix_plate'
        ? await tx
            .select({ id: micronixPlate.id })
            .from(micronixPlate)
            .where(eq(micronixPlate.id, dest.collectionId))
            .get()
        : await tx
            .select({ id: cryovialBox.id })
            .from(cryovialBox)
            .where(eq(cryovialBox.id, dest.collectionId))
            .get()
    if (!exists) {
      throw new ConflictError(
        `Plan is stale: destination Collection "${dest.collectionName}" no longer exists. Re-run propose_changes.`,
      )
    }
  }

  for (const cell of preconditions.cells) {
    const occupantId = await lookupCellOccupant(
      tx,
      cell.collectionType,
      cell.collectionId,
      cell.position,
    )
    if (occupantId !== cell.expectedOccupantId) {
      throw new ConflictError(
        `Plan is stale: occupancy of ${cell.position} on "${cell.collectionName}" changed after the plan was proposed. Re-run propose_changes.`,
      )
    }
  }

  for (const cb of preconditions.controlBatches) {
    const defExists = await tx
      .select({ id: controlDefinition.id })
      .from(controlDefinition)
      .where(eq(controlDefinition.id, cb.controlDefinitionId))
      .get()
    if (!defExists) {
      throw new ConflictError(
        `Plan is stale: Control definition "${cb.definitionName}" no longer exists. Re-run propose_changes.`,
      )
    }
    const existingBatch = await tx
      .select({ id: controlBatch.id })
      .from(controlBatch)
      .where(sql`lower(trim(${controlBatch.name})) = ${cb.batchName.trim().toLowerCase()}`)
      .get()
    if (existingBatch) {
      throw new ConflictError(
        `Plan is stale: Control batch "${cb.batchName}" already exists. Re-run propose_changes.`,
      )
    }
  }
}

export interface ApplyChangesSummary {
  archivedCount: number
  movedCount: number
  updatedCount: number
  controlBatchesCreated: Array<{ id: number; name: string; definitionName: string; batchDate?: string }>
}

export interface ApplyChangesResult {
  planId: string
  applied: boolean
  appliedAt: string
  summary: ApplyChangesSummary
}

/**
 * Execute a previously proposed change plan in one atomic transaction.
 * Refuses missing, cross-user, rejected, expired, already-applied, or stale plans.
 */
export async function applyChanges(
  ctx: McpConnectionContext,
  planId: string,
): Promise<ApplyChangesResult> {
  const trimmedId = planId.trim()
  const now = ctx.now()
  const nowEpoch = Math.floor(now.getTime() / 1000)

  const plan = await ctx.db
    .select()
    .from(mcpChangePlans)
    .where(eq(mcpChangePlans.id, trimmedId))
    .get()

  if (!plan) {
    throw new NotFoundError('Change plan', trimmedId)
  }
  if (plan.userId !== ctx.user.id || plan.connectedAppId !== ctx.connection.id) {
    throw new ValidationError(
      'This change plan was created by a different user or Connected app and cannot be applied here.',
    )
  }
  if (plan.status === 'applied') {
    throw new ConflictError('This change plan has already been applied.')
  }
  if (plan.status === 'rejected') {
    throw new ConflictError('This change plan was rejected and cannot be applied.')
  }
  if (plan.expiresAt < nowEpoch) {
    throw new ConflictError('This change plan has expired. Re-run propose_changes to create a fresh plan.')
  }

  const operations = JSON.parse(plan.operationsJson) as ResolvedPlanOperation[]
  const preconditions = JSON.parse(plan.preconditionsJson) as PlanPreconditions

  const appliedAt = utcNow()

  const summary = await withWriteTransaction(ctx.db, async (tx) => {
    // Atomically claim the plan inside the transaction so concurrent calls cannot double-apply.
    const claimed = await tx
      .update(mcpChangePlans)
      .set({ status: 'applied', appliedAt })
      .where(
        and(
          eq(mcpChangePlans.id, trimmedId),
          eq(mcpChangePlans.userId, ctx.user.id),
          eq(mcpChangePlans.connectedAppId, ctx.connection.id),
          eq(mcpChangePlans.status, 'pending'),
          sql`${mcpChangePlans.expiresAt} >= ${nowEpoch}`,
        ),
      )
      .returning({ id: mcpChangePlans.id })

    if (claimed.length === 0) {
      throw new ConflictError('This change plan is no longer pending, expired, or was already applied.')
    }

    await verifyPreconditions(tx, preconditions)

    let archivedCount = 0
    let movedCount = 0
    let updatedCount = 0
    const controlBatchesCreated: ApplyChangesSummary['controlBatchesCreated'] = []

    const createBatchOps = operations.filter(
      (op): op is Extract<ResolvedPlanOperation, { op: 'create_control_batch' }> =>
        op.op === 'create_control_batch',
    )
    const archiveOps = operations.filter(
      (op): op is Extract<ResolvedPlanOperation, { op: 'archive_containers' }> =>
        op.op === 'archive_containers',
    )
    const moveOps = operations.filter(
      (op): op is Extract<ResolvedPlanOperation, { op: 'move_containers' }> =>
        op.op === 'move_containers',
    )
    const updateOps = operations.filter(
      (op): op is Extract<ResolvedPlanOperation, { op: 'update_containers' }> =>
        op.op === 'update_containers',
    )

    // Phase 1: Create new Control batches (does not affect grid occupancy).
    for (const op of createBatchOps) {
      const created = await insertControlBatchInTx(tx, {
        controlDefinitionId: op.controlDefinitionId,
        definitionName: op.definitionName,
        name: op.name,
        productionDate: op.productionDate,
        properties: op.properties,
        userId: ctx.user.id,
      })

      controlBatchesCreated.push({
        id: created.id,
        name: created.name,
        definitionName: op.definitionName,
        ...(created.productionDate ? { batchDate: created.productionDate } : {}),
      })
    }

    // Phase 2: Archive Containers first so their vacated grid positions are free before any moves run.
    for (const op of archiveOps) {
      const result = await executeBulkArchive(tx, {
        selection: { kind: 'containers', containerIds: op.containerIds },
        reason: op.reason,
        zeroRemainingQuantity: op.zeroRemainingQuantity,
        userId: ctx.user.id,
      })
      archivedCount += result.archivedCount
    }

    // Phase 3: Stage ALL moves across ALL move_containers operations to temporary positions first,
    // then place all of them into their destinations so cross-operation swaps/chains never trip
    // UNIQUE(collection_id, position).
    if (moveOps.length > 0) {
      const timestamp = utcNow()
      const allMoves = moveOps.flatMap((op) => op.moves)

      for (const m of allMoves) {
        const stagingPos = `${MOVE_STAGING_PREFIX}${m.containerId}`
        if (m.containerType === 'micronix_tube') {
          await tx
            .update(micronixTube)
            .set({ position: stagingPos })
            .where(eq(micronixTube.id, m.containerId))
        } else {
          await tx
            .update(cryovialTube)
            .set({ position: stagingPos })
            .where(eq(cryovialTube.id, m.containerId))
        }
      }

      for (const m of allMoves) {
        if (m.containerType === 'micronix_tube') {
          await tx
            .update(micronixTube)
            .set({ collectionId: m.toCollectionId, position: m.toPosition })
            .where(eq(micronixTube.id, m.containerId))
        } else {
          await tx
            .update(cryovialTube)
            .set({ collectionId: m.toCollectionId, position: m.toPosition })
            .where(eq(cryovialTube.id, m.containerId))
        }
        await tx
          .update(storageContainer)
          .set({ lastUpdated: timestamp, updatedBy: ctx.user.id })
          .where(eq(storageContainer.id, m.containerId))
      }

      // Group Activity events by grid collection type (micronix_plate / cryovial_box).
      const byGridType = new Map<GridCollectionType, typeof allMoves>()
      for (const m of allMoves) {
        const list = byGridType.get(m.toCollectionType)
        if (list) list.push(m)
        else byGridType.set(m.toCollectionType, [m])
      }

      for (const [gridType, moves] of byGridType.entries()) {
        const sourceMap = new Map<number, CollectionRef>()
        const targetMap = new Map<number, CollectionRef>()
        const targets: ActivityTarget[] = []

        for (const m of moves) {
          targets.push({ entityType: 'container', entityId: m.containerId, relation: 'moved' })
          if (m.fromCollectionId != null && m.fromCollectionName) {
            sourceMap.set(m.fromCollectionId, {
              type: m.fromCollectionType,
              id: m.fromCollectionId,
              name: m.fromCollectionName,
            })
          }
          targetMap.set(m.toCollectionId, {
            type: m.toCollectionType,
            id: m.toCollectionId,
            name: m.toCollectionName,
          })
        }

        for (const ref of sourceMap.values()) {
          if (ref.id != null) {
            targets.push({ entityType: gridType, entityId: ref.id, relation: 'source_collection' })
          }
        }
        for (const ref of targetMap.values()) {
          if (ref.id != null) {
            targets.push({ entityType: gridType, entityId: ref.id, relation: 'target_collection' })
          }
        }

        const cappedSources = capCollectionRefs([...sourceMap.values()])
        const cappedTargets = capCollectionRefs([...targetMap.values()])
        const singleTarget = targetMap.size === 1 ? [...targetMap.values()][0] : undefined
        const containerMoves = moves.slice(0, MAX_SUMMARY_MOVE_DETAILS).map((m) => ({
          containerId: m.containerId,
          barcode: m.barcode,
          fromCollection: m.fromCollectionName,
          fromPosition: m.fromPosition,
          toCollection: m.toCollectionName,
          toPosition: m.toPosition,
        }))

        await recordActivity(tx, {
          action: 'scan_move.executed',
          targetType: singleTarget ? gridType : null,
          targetId: singleTarget?.id ?? null,
          targetLabel: singleTarget?.name ?? `${moves.length} Containers moved`,
          count: moves.length,
          summary: {
            collectionType: gridType,
            atomicMode: 'all_or_nothing',
            movedCount: moves.length,
            containerMoves,
            ...(moves.length > MAX_SUMMARY_MOVE_DETAILS ? { containerMovesTruncated: true } : {}),
            ...(cappedSources.items.length > 0 ? { sourceCollections: cappedSources.items } : {}),
            ...(cappedSources.truncated
              ? {
                  sourceCollectionsTotal: cappedSources.totalCount,
                  sourceCollectionsTruncated: true,
                }
              : {}),
            ...(cappedTargets.items.length > 0 ? { targetCollections: cappedTargets.items } : {}),
            ...(cappedTargets.truncated
              ? {
                  targetCollectionsTotal: cappedTargets.totalCount,
                  targetCollectionsTruncated: true,
                }
              : {}),
          },
          targets,
        })
      }

      movedCount += allMoves.length
    }

    // Phase 4: Update comments and Tags.
    for (const op of updateOps) {
      const timestamp = utcNow()
      for (const u of op.updates) {
        const existing = await tx
          .select({ comment: storageContainer.comment })
          .from(storageContainer)
          .where(eq(storageContainer.id, u.containerId))
          .get()
        const existingTagRows = await tx
          .select({ name: tag.name })
          .from(tag)
          .innerJoin(storageContainerTag, eq(tag.id, storageContainerTag.tagId))
          .where(eq(storageContainerTag.storageContainerId, u.containerId))
        const prevTagNames =
          existingTagRows.map((t) => t.name).sort((a, b) => a.localeCompare(b)).join(', ') || null
        const nextTagNames =
          u.tagNames !== undefined
            ? [...u.tagNames].sort((a, b) => a.localeCompare(b)).join(', ') || null
            : undefined

        await tx
          .update(storageContainer)
          .set({
            ...(u.comment !== undefined ? { comment: u.comment } : {}),
            lastUpdated: timestamp,
            updatedBy: ctx.user.id,
          })
          .where(eq(storageContainer.id, u.containerId))

        if (u.tagIds !== undefined) {
          await tx
            .delete(storageContainerTag)
            .where(eq(storageContainerTag.storageContainerId, u.containerId))
          if (u.tagIds.length > 0) {
            await tx
              .insert(storageContainerTag)
              .values(u.tagIds.map((tagId) => ({ storageContainerId: u.containerId, tagId })))
          }
        }

        const beforeFields: Record<string, unknown> = {
          ...(u.comment !== undefined ? { comment: existing?.comment ?? null } : {}),
          ...(u.tagIds !== undefined ? { tags: prevTagNames } : {}),
        }
        const afterFields: Record<string, unknown> = {
          ...(u.comment !== undefined ? { comment: u.comment } : {}),
          ...(u.tagIds !== undefined ? { tags: nextTagNames ?? null } : {}),
        }
        const trackedFields = [
          ...(u.comment !== undefined ? ['comment'] : []),
          ...(u.tagIds !== undefined ? ['tags'] : []),
        ]
        const changes = buildFieldChanges(beforeFields, afterFields, trackedFields, {
          freeTextFields: new Set(['comment']),
        })

        if (Object.keys(changes).length > 0) {
          await recordActivity(tx, {
            action: 'container.updated',
            targetType: 'container',
            targetId: u.containerId,
            targetLabel: u.barcode,
            summary: {
              containerType: u.containerType,
              changes,
            },
            targets: [
              { entityType: 'container', entityId: u.containerId, relation: 'updated' },
              { entityType: 'specimen', entityId: u.specimenId, relation: 'specimen' },
            ],
          })
          updatedCount += 1
        }
      }
    }

    return {
      archivedCount,
      movedCount,
      updatedCount,
      controlBatchesCreated,
    }
  })

  return {
    planId: trimmedId,
    applied: true,
    appliedAt,
    summary,
  }
}
