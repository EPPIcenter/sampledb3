import { describe, expect, it } from 'bun:test'
import {
  ARCHIVE_REASONS,
  BULK_ARCHIVE_COLLECTION_TYPES,
  MAX_BULK_ARCHIVE_CONTAINER_IDS,
  RESTORE_COLLECTION_TYPES,
  archiveContainerRequestSchema,
  bulkArchivePreviewRequestSchema,
  bulkArchivePreviewSchema,
  bulkArchiveRequestSchema,
  bulkArchiveResultSchema,
  bulkArchiveSelectionSchema,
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

describe('bulkArchiveSelectionSchema', () => {
  it('selects Containers by id', () => {
    expect(bulkArchiveSelectionSchema.parse({ kind: 'containers', containerIds: [3, 4] })).toEqual({
      kind: 'containers',
      containerIds: [3, 4],
    })
  })

  it('selects a whole Collection or its Unplaced containers', () => {
    for (const type of BULK_ARCHIVE_COLLECTION_TYPES) {
      expect(bulkArchiveSelectionSchema.safeParse({ kind: 'collection', collection: { type, id: 1, scope: 'all' } }).success).toBe(
        true,
      )
    }
    expect(
      bulkArchiveSelectionSchema.safeParse({ kind: 'collection', collection: { type: 'cryovial_box', id: 1, scope: 'unplaced' } })
        .success,
    ).toBe(true)
  })

  it('refuses Unplaced on a Sheet, which has no grid', () => {
    const result = bulkArchiveSelectionSchema.safeParse({ kind: 'collection', collection: { type: 'sheet', id: 1, scope: 'unplaced' } })
    expect(result.success).toBe(false)
  })

  it('selects tubes by barcode and trims whitespace', () => {
    expect(bulkArchiveSelectionSchema.parse({ kind: 'barcodes', barcodes: [' MT-1 ', 'CV-2'] })).toEqual({
      kind: 'barcodes',
      barcodes: ['MT-1', 'CV-2'],
    })
  })

  it('rejects empty, oversized and malformed selections', () => {
    expect(bulkArchiveSelectionSchema.safeParse({ kind: 'containers', containerIds: [] }).success).toBe(false)
    expect(
      bulkArchiveSelectionSchema.safeParse({
        kind: 'containers',
        containerIds: Array.from({ length: MAX_BULK_ARCHIVE_CONTAINER_IDS + 1 }, (_, i) => i + 1),
      }).success,
    ).toBe(false)
    expect(bulkArchiveSelectionSchema.safeParse({ kind: 'containers', containerIds: [0] }).success).toBe(false)
    expect(bulkArchiveSelectionSchema.safeParse({ kind: 'containers', containerIds: [1], extra: true }).success).toBe(false)
    expect(bulkArchiveSelectionSchema.safeParse({ kind: 'collection', collection: { type: 'box', id: 1, scope: 'all' } }).success).toBe(
      false,
    )
    expect(bulkArchiveSelectionSchema.safeParse({ kind: 'barcodes', barcodes: [] }).success).toBe(false)
    expect(bulkArchiveSelectionSchema.safeParse({ kind: 'barcodes', barcodes: ['   '] }).success).toBe(false)
    expect(
      bulkArchiveSelectionSchema.safeParse({
        kind: 'barcodes',
        barcodes: Array.from({ length: MAX_BULK_ARCHIVE_CONTAINER_IDS + 1 }, (_, i) => `MT-${i}`),
      }).success,
    ).toBe(false)
    expect(bulkArchiveSelectionSchema.safeParse({ kind: 'barcodes', barcodes: ['MT-1'], extra: true }).success).toBe(false)
    expect(bulkArchiveSelectionSchema.safeParse({ kind: 'unknown', ids: [1] }).success).toBe(false)
  })
})

describe('bulk archive requests', () => {
  const selection = { kind: 'containers', containerIds: [1] } as const

  it('previews a selection only', () => {
    expect(bulkArchivePreviewRequestSchema.parse({ selection })).toEqual({ selection })
    expect(bulkArchivePreviewRequestSchema.safeParse({ selection, reason: 'lost' }).success).toBe(false)
    expect(bulkArchivePreviewRequestSchema.safeParse({}).success).toBe(false)
  })

  it('archives a selection with an optional reason and zeroing flag', () => {
    expect(bulkArchiveRequestSchema.parse({ selection })).toEqual({ selection })
    expect(bulkArchiveRequestSchema.parse({ selection, reason: 'consumed', zeroRemainingQuantity: true })).toEqual({
      selection,
      reason: 'consumed',
      zeroRemainingQuantity: true,
    })
    expect(bulkArchiveRequestSchema.safeParse({ selection, reason: null }).success).toBe(false)
    expect(bulkArchiveRequestSchema.safeParse({ selection, barcodes: ['x'] }).success).toBe(false)
  })
})

describe('bulk archive responses', () => {
  it('parses a preview with archivable Containers, source Collections and problems', () => {
    const preview = {
      selectedCount: 3,
      archivableCount: 1,
      containers: [
        {
          id: 1,
          containerType: 'micronix_tube',
          identifier: 'MT-1',
          collection: { type: 'micronix_plate', id: 2, name: 'Plate 2' },
          position: 'A01',
        },
      ],
      sourceCollections: [{ type: 'micronix_plate', id: 2, name: 'Plate 2', count: 1 }],
      problems: [
        { code: 'not_found', containerId: 9, message: 'Container 9 not found' },
        { code: 'already_archived', containerId: 5, identifier: 'MT-5', message: 'MT-5 is already archived' },
        { code: 'unknown_barcode', identifier: 'MT-MISSING', message: 'No tube found with barcode MT-MISSING' },
        { code: 'ambiguous_barcode', identifier: 'DUP-1', message: 'Barcode DUP-1 matches 2 tubes' },
      ],
    }
    expect(bulkArchivePreviewSchema.parse(preview)).toEqual(preview)
    expect(bulkArchivePreviewSchema.safeParse({ ...preview, problems: [{ code: 'gone', message: 'x' }] }).success).toBe(false)
  })

  it('parses a result', () => {
    const result = {
      archivedCount: 2,
      zeroedCount: 1,
      sourceCollections: [{ type: 'sheet', id: 4, name: 'Sheet 4', count: 2 }],
      skipped: [],
    }
    expect(bulkArchiveResultSchema.parse(result)).toEqual(result)
  })
})
