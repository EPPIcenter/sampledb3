import { z } from 'zod'

/**
 * Container custody vocabulary (ADR 0015). An Archived container has left tracked storage; its
 * record stays. The Archive reason says why, and is optional.
 */
export const ARCHIVE_REASONS = ['consumed', 'discarded', 'shipped', 'lost', 'damaged', 'other'] as const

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
