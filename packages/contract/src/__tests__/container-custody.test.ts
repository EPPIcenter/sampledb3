import { describe, expect, it } from 'bun:test'
import {
  ARCHIVE_REASONS,
  archiveContainerRequestSchema,
  archiveReasonSchema,
  archiveZeroesRemainingQuantityByDefault,
} from '../container-custody'

describe('Archive reason', () => {
  it('lists the six Archive reasons in display order', () => {
    expect(ARCHIVE_REASONS).toEqual(['consumed', 'discarded', 'shipped', 'lost', 'damaged', 'other'])
    expect(archiveReasonSchema.safeParse('lost').success).toBe(true)
    expect(archiveReasonSchema.safeParse('Archived').success).toBe(false)
  })

  it('defaults to zeroing remaining quantity only for consumed', () => {
    expect(archiveZeroesRemainingQuantityByDefault('consumed')).toBe(true)
    for (const reason of ['shipped', 'lost', 'damaged'] as const) {
      expect(archiveZeroesRemainingQuantityByDefault(reason)).toBe(false)
    }
    expect(archiveZeroesRemainingQuantityByDefault('discarded')).toBe(false)
    expect(archiveZeroesRemainingQuantityByDefault('other')).toBe(false)
    expect(archiveZeroesRemainingQuantityByDefault(undefined)).toBe(false)
  })
})

describe('archiveContainerRequestSchema', () => {
  it('accepts an empty body, a reason, and the zeroing flag', () => {
    expect(archiveContainerRequestSchema.parse({})).toEqual({})
    expect(archiveContainerRequestSchema.parse({ reason: 'consumed', zeroRemainingQuantity: true })).toEqual({
      reason: 'consumed',
      zeroRemainingQuantity: true,
    })
  })

  it('rejects unknown keys, an unknown reason, and a null reason', () => {
    expect(archiveContainerRequestSchema.safeParse({ reason: 'gone' }).success).toBe(false)
    expect(archiveContainerRequestSchema.safeParse({ reason: null }).success).toBe(false)
    expect(archiveContainerRequestSchema.safeParse({ collectionId: 3 }).success).toBe(false)
    expect(archiveContainerRequestSchema.safeParse({ zeroRemainingQuantity: 'yes' }).success).toBe(false)
  })
})
