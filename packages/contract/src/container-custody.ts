import { z } from 'zod'

/**
 * Container custody vocabulary (ADR 0015). An Archived container has left tracked storage; its
 * record stays. The Archive reason says why, and is optional.
 */
export const ARCHIVE_REASONS = ['consumed', 'discarded', 'shipped', 'lost', 'damaged', 'other'] as const

/**
 * Custody status: where a Container is held, derived from its record rather than stored (ADR 0015).
 * `off_site` is reserved for Containers under an External Location.
 */
export const CUSTODY_STATUSES = ['on_site', 'off_site', 'archived'] as const

export type CustodyStatus = (typeof CUSTODY_STATUSES)[number]

export const archiveReasonSchema = z.enum(ARCHIVE_REASONS)

export type ArchiveReason = z.infer<typeof archiveReasonSchema>

/**
 * Whether archiving with this reason sets remaining quantity to zero unless the user says otherwise.
 * A consumed Container has nothing left; a shipped, lost or damaged one keeps its recorded quantity.
 */
export function archiveZeroesRemainingQuantityByDefault(reason: ArchiveReason | undefined): boolean {
  return reason === 'consumed'
}

/** Body of `POST /api/containers/:id/archive`. */
export const archiveContainerRequestSchema = z
  .object({
    reason: archiveReasonSchema.optional(),
    /** Set remaining quantity to zero as part of the archive. */
    zeroRemainingQuantity: z.boolean().optional(),
  })
  .strict()

export type ArchiveContainerRequest = z.infer<typeof archiveContainerRequestSchema>

/** Direct Collection types a Container can be returned to (ADR 0006, ADR 0015). */
export const RESTORE_COLLECTION_TYPES = ['micronix_plate', 'cryovial_box', 'sheet'] as const

export const restoreCollectionTypeSchema = z.enum(RESTORE_COLLECTION_TYPES)

export type RestoreCollectionType = z.infer<typeof restoreCollectionTypeSchema>

/** Body of `POST /api/containers/:id/restore`. Uses ADR 0006 placement vocabulary. */
export const restoreContainerRequestSchema = z
  .object({
    collection: z
      .object({
        type: restoreCollectionTypeSchema,
        id: z.number().int().positive(),
      })
      .strict(),
    /** Grid position for a plate or box; omitted or empty leaves the Container unplaced. */
    position: z.string().optional(),
    /** Optional updated remaining quantity; omit to leave it unchanged. */
    remainingQuantity: z.number().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.collection.type === 'sheet' && data.position != null && data.position.trim() !== '') {
      ctx.addIssue({
        code: 'custom',
        message: 'Paper containers use sublabel, not position',
        path: ['position'],
      })
    }
  })

export type RestoreContainerRequest = z.infer<typeof restoreContainerRequestSchema>

/** Collections whose Containers can be archived together. */
export const BULK_ARCHIVE_COLLECTION_TYPES = ['micronix_plate', 'cryovial_box', 'sheet'] as const

export type BulkArchiveCollectionType = (typeof BULK_ARCHIVE_COLLECTION_TYPES)[number]

/**
 * Which Containers of a Collection to archive: every one, or only its Unplaced containers (on a plate
 * or cryovial box, those with no Grid position or one that is not a cell of the grid).
 */
export const BULK_ARCHIVE_COLLECTION_SCOPES = ['all', 'unplaced'] as const

export type BulkArchiveCollectionScope = (typeof BULK_ARCHIVE_COLLECTION_SCOPES)[number]

/** The most Container ids one bulk archive accepts. */
export const MAX_BULK_ARCHIVE_CONTAINER_IDS = 2000

const positiveId = z.number().int().positive()

/**
 * The Containers a bulk archive targets, discriminated by `kind`: explicit Container ids, a whole
 * Collection (or its Unplaced containers), or a list of tube barcodes.
 */
export const bulkArchiveSelectionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('containers'),
      containerIds: z.array(positiveId).min(1).max(MAX_BULK_ARCHIVE_CONTAINER_IDS),
    })
    .strict(),
  z
    .object({
      kind: z.literal('collection'),
      collection: z
        .object({
          type: z.enum(BULK_ARCHIVE_COLLECTION_TYPES),
          id: positiveId,
          scope: z.enum(BULK_ARCHIVE_COLLECTION_SCOPES),
        })
        .strict()
        .refine((collection) => !(collection.type === 'sheet' && collection.scope === 'unplaced'), {
          message: 'A Sheet has no grid, so it has no Unplaced containers',
          path: ['scope'],
        }),
    })
    .strict(),
  z
    .object({
      kind: z.literal('barcodes'),
      barcodes: z.array(z.string().trim().min(1)).min(1).max(MAX_BULK_ARCHIVE_CONTAINER_IDS),
    })
    .strict(),
])

export type BulkArchiveSelection = z.infer<typeof bulkArchiveSelectionSchema>

/** Body of `POST /api/containers/archive/preview`. Previewing never changes data. */
export const bulkArchivePreviewRequestSchema = z.object({ selection: bulkArchiveSelectionSchema }).strict()

export type BulkArchivePreviewRequest = z.infer<typeof bulkArchivePreviewRequestSchema>

/** Body of `POST /api/containers/archive`. */
export const bulkArchiveRequestSchema = z
  .object({
    selection: bulkArchiveSelectionSchema,
    reason: archiveReasonSchema.optional(),
    /** Set remaining quantity to zero on every archived Container. */
    zeroRemainingQuantity: z.boolean().optional(),
  })
  .strict()

export type BulkArchiveRequest = z.infer<typeof bulkArchiveRequestSchema>

/**
 * Why a selected item will not be archived: no Container has that id, the Container is already
 * archived, it has no type and so no Collection to leave, no tube has that barcode, or more than
 * one tube shares that barcode.
 */
export const BULK_ARCHIVE_PROBLEM_CODES = [
  'not_found',
  'already_archived',
  'untyped',
  'unknown_barcode',
  'ambiguous_barcode',
] as const

export type BulkArchiveProblemCode = (typeof BULK_ARCHIVE_PROBLEM_CODES)[number]

export const bulkArchiveProblemSchema = z
  .object({
    code: z.enum(BULK_ARCHIVE_PROBLEM_CODES),
    containerId: positiveId.optional(),
    /** The Container's barcode or sublabel, when it has one. */
    identifier: z.string().optional(),
    message: z.string(),
  })
  .strict()

export type BulkArchiveProblem = z.infer<typeof bulkArchiveProblemSchema>

const bulkArchiveCollectionRefSchema = z
  .object({
    type: z.enum(BULK_ARCHIVE_COLLECTION_TYPES),
    id: positiveId,
    name: z.string(),
  })
  .strict()

/** A source Collection and how many of the archived Containers leave it. */
export const bulkArchiveSourceCollectionSchema = bulkArchiveCollectionRefSchema.extend({ count: z.number().int().positive() }).strict()

export type BulkArchiveSourceCollection = z.infer<typeof bulkArchiveSourceCollectionSchema>

/** A Container the bulk archive will take out of storage. */
export const bulkArchiveContainerSchema = z
  .object({
    id: positiveId,
    containerType: z.enum(['micronix_tube', 'cryovial_tube', 'static_well', 'paper']),
    identifier: z.string().optional(),
    /** Missing for a typed Container that has no Collection but is not archived. */
    collection: bulkArchiveCollectionRefSchema.optional(),
    position: z.string().optional(),
  })
  .strict()

export type BulkArchiveContainer = z.infer<typeof bulkArchiveContainerSchema>

/** Response of `POST /api/containers/archive/preview`. */
export const bulkArchivePreviewSchema = z
  .object({
    /** Distinct items the selection names. */
    selectedCount: z.number().int().nonnegative(),
    archivableCount: z.number().int().nonnegative(),
    containers: z.array(bulkArchiveContainerSchema),
    sourceCollections: z.array(bulkArchiveSourceCollectionSchema),
    problems: z.array(bulkArchiveProblemSchema),
  })
  .strict()

export type BulkArchivePreview = z.infer<typeof bulkArchivePreviewSchema>

/** Response of `POST /api/containers/archive`. Selected items that could not be archived are `skipped`. */
export const bulkArchiveResultSchema = z
  .object({
    archivedCount: z.number().int().positive(),
    zeroedCount: z.number().int().nonnegative(),
    sourceCollections: z.array(bulkArchiveSourceCollectionSchema),
    skipped: z.array(bulkArchiveProblemSchema),
  })
  .strict()

export type BulkArchiveResult = z.infer<typeof bulkArchiveResultSchema>
