import { describe, expect, it } from 'bun:test'
import {
  bulkCombinedRequestSchema,
  bulkCombinedValidateRequestSchema,
} from '../bulk-combined'
import {
  BULK_IMPORT_CONTAINER_TEMPLATES,
  getBulkImportOptionalColumns,
  getBulkImportRequiredColumns,
  getBulkImportTemplateColumns,
  mapBulkImportTemplateCsv,
  parseBulkImportTemplateCsv,
} from '../bulk-import-template'
import {
  BULK_IMPORT_CONTAINER_TYPES,
  BULK_IMPORT_EXAMPLE_CSVS,
  BULK_IMPORT_STORAGE_RULES,
  describeBulkImportFormat,
} from '../bulk-import-format'

describe('describeBulkImportFormat — columns and collection mapping', () => {
  it('returns column lists matching the template definitions for every container type', () => {
    const format = describeBulkImportFormat()

    expect(format.containerTypes.map((entry) => entry.containerType)).toEqual([
      'micronix_tube',
      'cryovial_tube',
      'paper',
      'static_well',
      'none',
    ])
    expect(BULK_IMPORT_CONTAINER_TYPES).toEqual([
      'micronix_tube',
      'cryovial_tube',
      'paper',
      'static_well',
      'none',
    ])

    for (const entry of format.containerTypes) {
      expect(entry.templateColumns).toEqual(
        getBulkImportTemplateColumns({ containerType: entry.containerType }),
      )
      expect(entry.requiredColumns).toEqual(
        getBulkImportRequiredColumns({ containerType: entry.containerType }),
      )
      expect(entry.requiredColumnsWithDefaultStudy).toEqual(
        getBulkImportRequiredColumns({
          containerType: entry.containerType,
          defaultStudyShortCode: 'DEFAULT',
        }),
      )
      expect(entry.optionalColumns).toEqual([
        'collection_date',
        ...getBulkImportOptionalColumns(entry.containerType),
      ])
      expect(entry.acceptedExtraColumns).toEqual([
        ...BULK_IMPORT_CONTAINER_TEMPLATES[entry.containerType].acceptedExtraColumns,
      ])
    }

    const byType = new Map(format.containerTypes.map((e) => [e.containerType, e]))

    expect(byType.get('micronix_tube')?.collection).toEqual({
      immediateCollectionType: 'micronix_plate',
      parentCollectionTypes: ['micronix_plate'],
      nameColumns: ['plate_name'],
      barcodeColumn: 'collection_barcode',
      gridPositionRange: 'A01–H12',
    })
    expect(byType.get('cryovial_tube')?.collection).toEqual({
      immediateCollectionType: 'cryovial_box',
      parentCollectionTypes: ['cryovial_box'],
      nameColumns: ['box_name'],
      barcodeColumn: 'collection_barcode',
      gridPositionRange: 'A01–J10',
    })
    expect(byType.get('paper')?.collection).toEqual({
      immediateCollectionType: 'sheet',
      parentCollectionTypes: ['box', 'bag'],
      nameColumns: ['box_name', 'bag_name'],
      sheetNameColumn: 'sheet_name',
    })
    expect(byType.get('static_well')?.collection).toEqual({
      immediateCollectionType: 'micronix_plate',
      parentCollectionTypes: ['micronix_plate'],
      nameColumns: ['plate_name'],
      barcodeColumn: 'collection_barcode',
      gridPositionRange: 'A01–H12',
    })
    expect(byType.get('none')?.collection).toEqual({
      parentCollectionTypes: [],
      nameColumns: [],
    })
  })
})

describe('BULK_IMPORT_STORAGE_RULES', () => {
  it('states every storage and modeling rule needed to plan storage', () => {
    const format = describeBulkImportFormat()
    expect(format.storageRules).toEqual(BULK_IMPORT_STORAGE_RULES)

    const allText = [
      format.storageRules.hierarchy,
      ...format.storageRules.rules,
      ...format.storageRules.modelingAdvice,
    ].join('\n')

    // Paper -> Sheet -> one box or one bag
    expect(allText).toMatch(/Paper.*Sheet/i)
    expect(allText).toMatch(/Sheet.*one box or one bag/i)
    // Boxes and bags at a Location and cannot hold each other
    expect(allText).toMatch(/Boxes.*bags.*Location/i)
    expect(allText).toMatch(/cannot hold each other/i)
    expect(allText).toMatch(/canContainCollections/i)
    // Collection name uniqueness (per type across instance, not per Location; Sheets scoped to parent)
    expect(allText).toMatch(/unique per Collection type across the entire instance/i)
    expect(allText).toMatch(/Sheet names are scoped to their parent box or bag/i)
    // Modeling advice: physical box holding bags is a Location, each bag is a Collection in it
    expect(allText).toMatch(/physical box that holds bags.*Location/i)
    expect(allText).toMatch(/each bag.*Collection/i)
  })
})

describe('BULK_IMPORT_EXAMPLE_CSVS', () => {
  it('provides an example CSV for every container type that passes through mapBulkImportTemplateCsv without error', () => {
    const format = describeBulkImportFormat()

    for (const entry of format.containerTypes) {
      expect(entry.exampleCsv).toBe(BULK_IMPORT_EXAMPLE_CSVS[entry.containerType])

      const parsed = parseBulkImportTemplateCsv(entry.exampleCsv)
      expect(parsed.headers).toEqual(
        getBulkImportTemplateColumns({ containerType: entry.containerType }),
      )
      expect(parsed.rows.length).toBeGreaterThanOrEqual(2)

      const mapped = mapBulkImportTemplateCsv(entry.exampleCsv, {
        containerType: entry.containerType,
      })
      expect(mapped.ok).toBe(true)
      if (!mapped.ok) continue

      expect(bulkCombinedValidateRequestSchema.safeParse(mapped.validateRequest).success).toBe(true)
      expect(bulkCombinedRequestSchema.safeParse(mapped.importRequest).success).toBe(true)

      if (entry.containerType === 'none') {
        expect(mapped.collections).toEqual([])
      } else if (entry.containerType === 'paper') {
        expect(mapped.collections.map((c) => c.type).sort()).toEqual(['bag', 'box'])
      } else {
        expect(mapped.collections.length).toBeGreaterThanOrEqual(1)
        expect(mapped.collections[0]?.type).toBe(
          BULK_IMPORT_CONTAINER_TEMPLATES[entry.containerType].collectionTypes[0],
        )
      }
    }
  })

  it('supports filtering describeBulkImportFormat to a single containerType', () => {
    const filtered = describeBulkImportFormat({ containerType: 'paper' })
    expect(filtered.containerTypes).toHaveLength(1)
    expect(filtered.containerTypes[0]?.containerType).toBe('paper')
    expect(filtered.storageRules).toEqual(BULK_IMPORT_STORAGE_RULES)
  })
})
