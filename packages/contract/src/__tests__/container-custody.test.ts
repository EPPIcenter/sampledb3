import { describe, expect, it } from 'bun:test'
import {
  ARCHIVE_REASONS,
  RESTORE_COLLECTION_TYPES,
  archiveContainerRequestSchema,
  archiveReasonSchema,
  archiveZeroesRemainingQuantityByDefault,
  restoreCollectionTypeSchema,
  restoreContainerRequestSchema,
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

describe('restoreContainerRequestSchema', () => {
  it('lists the direct Container Collection types from ADR 0006', () => {
    expect(RESTORE_COLLECTION_TYPES).toEqual(['micronix_plate', 'cryovial_box', 'sheet'])
    expect(restoreCollectionTypeSchema.safeParse('micronix_plate').success).toBe(true)
    expect(restoreCollectionTypeSchema.safeParse('box').success).toBe(false)
    expect(restoreCollectionTypeSchema.safeParse('bag').success).toBe(false)
  })

  it('accepts ADR 0006 placement vocabulary with optional position and remainingQuantity', () => {
    expect(restoreContainerRequestSchema.parse({ collection: { type: 'micronix_plate', id: 4 } })).toEqual({
      collection: { type: 'micronix_plate', id: 4 },
    })
    expect(
      restoreContainerRequestSchema.parse({
        collection: { type: 'cryovial_box', id: 9 },
        position: 'B03',
        remainingQuantity: 0.75,
      }),
    ).toEqual({
      collection: { type: 'cryovial_box', id: 9 },
      position: 'B03',
      remainingQuantity: 0.75,
    })
    expect(
      restoreContainerRequestSchema.parse({
        collection: { type: 'sheet', id: 12 },
        remainingQuantity: 3,
      }),
    ).toEqual({
      collection: { type: 'sheet', id: 12 },
      remainingQuantity: 3,
    })
  })

  it('rejects missing collection, non-positive ids, unknown keys, and grid position on a sheet', () => {
    expect(restoreContainerRequestSchema.safeParse({}).success).toBe(false)
    expect(restoreContainerRequestSchema.safeParse({ collection: { type: 'micronix_plate', id: 0 } }).success).toBe(false)
    expect(restoreContainerRequestSchema.safeParse({ collection: { type: 'micronix_plate', id: -2 } }).success).toBe(false)
    expect(restoreContainerRequestSchema.safeParse({ collection: { type: 'micronix_plate', id: 1.5 } }).success).toBe(false)
    expect(restoreContainerRequestSchema.safeParse({ collection: { type: 'box', id: 1 } }).success).toBe(false)
    expect(
      restoreContainerRequestSchema.safeParse({ collection: { type: 'micronix_plate', id: 1, name: 'Plate 1' } }).success,
    ).toBe(false)
    expect(
      restoreContainerRequestSchema.safeParse({ collection: { type: 'micronix_plate', id: 1 }, collectionId: 1 }).success,
    ).toBe(false)
    expect(
      restoreContainerRequestSchema.safeParse({ collection: { type: 'sheet', id: 1 }, position: 'A01' }).success,
    ).toBe(false)
    expect(
      restoreContainerRequestSchema.safeParse({ collection: { type: 'micronix_plate', id: 1 }, remainingQuantity: '1' })
        .success,
    ).toBe(false)
  })
})
