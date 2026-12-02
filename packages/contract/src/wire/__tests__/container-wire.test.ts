import { describe, expect, it } from 'bun:test'
import {
  enrichedContainerWireSchema,
  specimenSummaryWireSchema,
  userAttributionWireSchema,
} from '../container-wire'

describe('enrichedContainerWireSchema', () => {
  it('accepts paper container with omit-on-wire optional fields', () => {
    const result = enrichedContainerWireSchema.safeParse({
      id: 94079,
      specimenId: 1,
      containerType: 'paper',
      collection: { type: 'sheet', id: 143, name: '2058121' },
    })
    expect(result.success).toBe(true)
  })

  it('accepts paper container with sublabel at root', () => {
    const result = enrichedContainerWireSchema.safeParse({
      id: 1,
      containerType: 'paper',
      sublabel: 'Spot-A',
      collection: { type: 'sheet', id: 2, name: 'Sheet1' },
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.sublabel).toBe('Spot-A')
    }
  })

  it('rejects explicit null on optional collection placement fields', () => {
    const result = enrichedContainerWireSchema.safeParse({
      id: 94079,
      containerType: 'paper',
      collection: { type: 'sheet', id: 143, name: '2058121', position: null },
    })
    expect(result.success).toBe(false)
  })

  it('accepts micronix tube with barcode at root and position on collection', () => {
    const result = enrichedContainerWireSchema.safeParse({
      id: 9,
      containerType: 'micronix_tube',
      barcode: 'MTX-001',
      collection: { type: 'micronix_plate', id: 2, name: 'Plate1', position: 'A01' },
    })
    expect(result.success).toBe(true)
  })

  it('rejects position on sheet placement', () => {
    const result = enrichedContainerWireSchema.safeParse({
      id: 1,
      containerType: 'paper',
      collection: { type: 'sheet', id: 2, name: 'S1', position: 'A01' },
    })
    expect(result.success).toBe(false)
  })

  it('accepts resolved createdByUser/updatedByUser and still rejects raw createdBy/updatedBy', () => {
    const valid = enrichedContainerWireSchema.safeParse({
      id: 9,
      containerType: 'micronix_tube',
      barcode: 'MTX-001',
      createdByUser: { id: 1, name: 'Maya Chen' },
      updatedByUser: { id: 2, name: 'Jane Doe', deactivated: true },
    })
    expect(valid.success).toBe(true)

    const rawContainer = enrichedContainerWireSchema.safeParse({
      id: 9,
      containerType: 'micronix_tube',
      barcode: 'MTX-001',
      createdBy: 1,
    })
    expect(rawContainer.success).toBe(false)

    const validSpecimen = specimenSummaryWireSchema.safeParse({
      id: 10,
      specimenTypeId: 1,
      created: '2026-01-01 00:00:00',
      lastUpdated: '2026-01-01 00:00:00',
      createdByUser: { id: 1, name: 'Maya Chen' },
    })
    expect(validSpecimen.success).toBe(true)

    const rawSpecimen = specimenSummaryWireSchema.safeParse({
      id: 10,
      specimenTypeId: 1,
      created: '2026-01-01 00:00:00',
      lastUpdated: '2026-01-01 00:00:00',
      createdBy: 1,
    })
    expect(rawSpecimen.success).toBe(false)

    expect(userAttributionWireSchema.safeParse({ id: 1, name: 'A', extra: true }).success).toBe(false)
  })
})

describe('archived Container wire fields (ADR 0015)', () => {
  const archivedTube = {
    id: 7,
    containerType: 'micronix_tube',
    barcode: 'MT-ARCH',
    archivedAt: '2026-11-30 12:00:00',
    archiveReason: 'consumed',
    archivedByUser: { id: 3, name: 'Ada' },
    lastPlacement: {
      collectionType: 'micronix_plate',
      collectionId: 4,
      collectionName: 'Plate 4',
      position: 'B03',
      locationPath: 'Freezer A → Shelf 1',
    },
  }

  it('accepts an Archived container with no collection and its archive fields', () => {
    expect(enrichedContainerWireSchema.safeParse(archivedTube).success).toBe(true)
  })

  it('accepts a last placement that names only the collection type', () => {
    const result = enrichedContainerWireSchema.safeParse({
      id: 8,
      containerType: 'paper',
      archivedAt: '2026-11-30 12:00:00',
      lastPlacement: { collectionType: 'sheet' },
    })
    expect(result.success).toBe(true)
  })

  it('rejects explicit nulls on the archive fields (ADR 0005)', () => {
    for (const key of ['archivedAt', 'archiveReason', 'archivedByUser', 'lastPlacement'] as const) {
      expect(enrichedContainerWireSchema.safeParse({ ...archivedTube, [key]: null }).success).toBe(false)
    }
  })

  it('rejects an Archive reason outside the vocabulary and unknown last placement keys', () => {
    expect(enrichedContainerWireSchema.safeParse({ ...archivedTube, archiveReason: 'archived' }).success).toBe(false)
    expect(
      enrichedContainerWireSchema.safeParse({
        ...archivedTube,
        lastPlacement: { ...archivedTube.lastPlacement, collectionId: null },
      }).success,
    ).toBe(false)
    expect(
      enrichedContainerWireSchema.safeParse({
        ...archivedTube,
        lastPlacement: { ...archivedTube.lastPlacement, locationId: 9 },
      }).success,
    ).toBe(false)
  })
})
