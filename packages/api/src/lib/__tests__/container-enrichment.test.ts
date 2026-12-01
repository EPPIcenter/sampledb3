import { describe, it, expect } from 'bun:test'
import { buildInventoryBreakdown } from '../container-enrichment'
import type { ContainerPlacement, StorageContainerSummaryRow } from '../container-enrichment'

describe('buildInventoryBreakdown', () => {
  it('aggregates by container type and unit', () => {
    const placementMap = new Map<number, ContainerPlacement>([
      [
        1,
        {
          containerType: 'micronix_tube',
          collection: { type: 'micronix_plate', id: 10, name: 'Plate 1', position: null },
          location: { id: 1, name: 'Lab', path: 'Lab' },
          parentCollection: null,
          locationPath: 'Lab',
        },
      ],
      [
        2,
        {
          containerType: 'micronix_tube',
          collection: { type: 'micronix_plate', id: 10, name: 'Plate 1', position: null },
          location: { id: 1, name: 'Lab', path: 'Lab' },
          parentCollection: null,
          locationPath: 'Lab',
        },
      ],
    ])
    const containers: StorageContainerSummaryRow[] = [
      { id: 1, specimenId: 1, totalQuantity: 100, remainingQuantity: 50, unitSymbol: 'µL' },
      { id: 2, specimenId: 1, totalQuantity: 100, remainingQuantity: 30, unitSymbol: 'µL' },
    ]
    const inventory = buildInventoryBreakdown(containers, placementMap)
    expect(inventory).toHaveLength(1)
    expect(inventory[0]).toMatchObject({
      type: 'micronix_tube',
      unit: 'µL',
      totalQuantity: 200,
      remainingQuantity: 80,
      containerCount: 2,
      collections: ['Plate 1'],
      locationPaths: ['Lab'],
    })
  })

  it('excludes Archived containers from inventory breakdown even with remainingQuantity > 0', () => {
    const placementMap = new Map<number, ContainerPlacement>([
      [
        1,
        {
          containerType: 'micronix_tube',
          collection: { type: 'micronix_plate', id: 10, name: 'Plate 1', position: 'A01' },
          location: { id: 1, name: 'Lab', path: 'Lab' },
          parentCollection: null,
          locationPath: 'Lab',
        },
      ],
      [
        2,
        {
          containerType: 'micronix_tube',
          collection: null,
          location: null,
          parentCollection: null,
          locationPath: undefined,
        },
      ],
    ])
    const containers: StorageContainerSummaryRow[] = [
      { id: 1, specimenId: 1, totalQuantity: 100, remainingQuantity: 40, unitSymbol: 'µL' },
      {
        id: 2,
        specimenId: 1,
        totalQuantity: 100,
        remainingQuantity: 60,
        unitSymbol: 'µL',
        archivedAt: '2026-04-01 12:00:00',
      },
    ]

    const inventory = buildInventoryBreakdown(containers, placementMap)
    expect(inventory).toHaveLength(1)
    expect(inventory[0]).toMatchObject({
      type: 'micronix_tube',
      unit: 'µL',
      totalQuantity: 100,
      remainingQuantity: 40,
      containerCount: 1,
      collections: ['Plate 1'],
      locationPaths: ['Lab'],
    })
  })
})
