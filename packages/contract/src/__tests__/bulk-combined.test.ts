import { describe, it, expect } from 'bun:test'
import {
  BULK_IMPORT_BASE_TEMPLATE_COLUMNS,
  BULK_IMPORT_COLUMN_NAMES,
  BULK_IMPORT_CONTAINER_TEMPLATES,
  getBulkImportCollectionNameColumn,
} from '../bulk-import-template'
import {
  BULK_IMPORT_NEW_SUBJECTS_CAP,
  BULK_IMPORT_PROBLEM_KINDS,
  bulkImportColumnNameSchema,
  bulkImportProblemKindSchema,
  bulkCombinedContainerSchema,
  bulkCombinedRequestSchema,
  bulkCombinedValidateRequestSchema,
  bulkCombinedValidateResponseSchema,
  bulkCombinedImportResponseSchema,
  optionalContainerInputSchema,
} from '../bulk-combined'

const validPayload = {
  studyShortCode: 'STUDY1',
  atomicMode: 'full_file' as const,
  subjects: [
    {
      subjectName: 'SUBJ-1',
      specimens: [
        {
          specimenTypeName: 'Whole Blood',
          collectionDate: '2025-01-01',
          container: {
            containerType: 'micronix_tube' as const,
            barcode: 'BC-1',
            collection: {
              type: 'micronix_plate' as const,
              name: 'Plate-A',
              position: 'A01',
            },
          },
        },
      ],
    },
  ],
}

describe('bulkCombinedRequestSchema', () => {
  it('accepts a valid combined import payload', () => {
    const result = bulkCombinedRequestSchema.safeParse(validPayload)
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.studyShortCode).toBe('STUDY1')
      expect(result.data.subjects).toHaveLength(1)
    }
  })

  it('rejects legacy flat collectionName on container', () => {
    const result = bulkCombinedRequestSchema.safeParse({
      ...validPayload,
      subjects: [
        {
          subjectName: 'SUBJ-1',
          specimens: [
            {
              specimenTypeName: 'Whole Blood',
              container: {
                containerType: 'micronix_tube' as const,
                collectionName: 'Plate-A',
                barcode: 'BC-1',
                position: 'A01',
              },
            },
          ],
        },
      ],
    })
    expect(result.success).toBe(false)
  })

  it('rejects empty studyShortCode', () => {
    const result = bulkCombinedRequestSchema.safeParse({
      ...validPayload,
      studyShortCode: '',
    })
    expect(result.success).toBe(false)
  })

  it('accepts per-subject study codes without a top-level study', () => {
    const { studyShortCode: _omit, ...rest } = validPayload
    const result = bulkCombinedRequestSchema.safeParse({
      ...rest,
      subjects: [
        { ...validPayload.subjects[0], studyShortCode: 'STA' },
        { subjectName: 'SUBJ-2', studyShortCode: 'STB', specimens: [] },
      ],
    })
    expect(result.success).toBe(true)
  })

  it('rejects a subject with no study when there is no top-level study', () => {
    const { studyShortCode: _omit, ...rest } = validPayload
    const result = bulkCombinedRequestSchema.safeParse({
      ...rest,
      subjects: [
        { ...validPayload.subjects[0], studyShortCode: 'STA' },
        { subjectName: 'SUBJ-2', specimens: [] },
      ],
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid atomicMode', () => {
    const result = bulkCombinedRequestSchema.safeParse({
      ...validPayload,
      atomicMode: 'per_row',
    })
    expect(result.success).toBe(false)
  })

  it('rejects subject without specimens array', () => {
    const result = bulkCombinedRequestSchema.safeParse({
      studyShortCode: 'S',
      atomicMode: 'per_subject',
      subjects: [{ subjectName: 'A' }],
    })
    expect(result.success).toBe(false)
  })

  it('rejects specimen without specimenTypeName', () => {
    const result = bulkCombinedRequestSchema.safeParse({
      studyShortCode: 'S',
      atomicMode: 'per_subject',
      subjects: [
        {
          subjectName: 'A',
          specimens: [{ collectionDate: '2025-01-01' }],
        },
      ],
    })
    expect(result.success).toBe(false)
  })

  it('rejects invalid container type', () => {
    const result = bulkCombinedRequestSchema.safeParse({
      ...validPayload,
      subjects: [
        {
          subjectName: 'SUBJ-1',
          specimens: [
            {
              specimenTypeName: 'Whole Blood',
              container: { containerType: 'vial' },
            },
          ],
        },
      ],
    })
    expect(result.success).toBe(false)
  })
})

describe('bulkCombinedValidateRequestSchema', () => {
  it('accepts rowIndex on specimens', () => {
    const result = bulkCombinedValidateRequestSchema.safeParse({
      ...validPayload,
      subjects: [
        {
          subjectName: 'SUBJ-1',
          specimens: [
            {
              specimenTypeName: 'Whole Blood',
              rowIndex: 2,
            },
          ],
        },
      ],
    })
    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.subjects[0]?.specimens[0]?.rowIndex).toBe(2)
    }
  })

  it('rejects non-integer rowIndex', () => {
    const result = bulkCombinedValidateRequestSchema.safeParse({
      ...validPayload,
      subjects: [
        {
          subjectName: 'SUBJ-1',
          specimens: [{ specimenTypeName: 'Whole Blood', rowIndex: 1.5 }],
        },
      ],
    })
    expect(result.success).toBe(false)
  })
})

describe('bulkCombinedValidateResponseSchema', () => {
  it('accepts valid validate response', () => {
    const result = bulkCombinedValidateResponseSchema.safeParse({
      valid: true,
      errors: [],
    })
    expect(result.success).toBe(true)
  })

  it('accepts rich validation problems and summary with newSubjects and collectionsCreated', () => {
    const result = bulkCombinedValidateResponseSchema.safeParse({
      valid: false,
      errors: [
        {
          subjectIndex: 0,
          specimenIndex: 0,
          rowIndex: 2,
          kind: 'unknown_specimen_type',
          column: 'specimen_type_name',
          value: 'Whol Blood',
          suggestions: ['Whole Blood'],
          message: "Specimen type 'Whol Blood' not found",
        },
      ],
      summary: {
        subjectsCreated: 2,
        subjectsUpdated: 1,
        specimensCreated: 3,
        specimensReused: 1,
        containersCreated: 4,
        collectionsCreated: [
          { type: 'micronix_plate', name: 'Plate-1', locationPath: 'Freezer 1 → Shelf A' },
        ],
        newSubjects: {
          names: ['S1', 'S2'],
          total: 2,
          truncated: false,
        },
      },
    })
    expect(result.success).toBe(true)
    expect(BULK_IMPORT_NEW_SUBJECTS_CAP).toBeGreaterThan(0)
  })

  it('rejects problem kinds outside the closed set and column names outside the template definitions', () => {
    expect(bulkImportProblemKindSchema.safeParse('unknown_specimen_type').success).toBe(true)
    expect(bulkImportProblemKindSchema.safeParse('made_up_kind').success).toBe(false)
    expect(BULK_IMPORT_PROBLEM_KINDS.length).toBeGreaterThan(10)

    const badKind = bulkCombinedValidateResponseSchema.safeParse({
      valid: false,
      errors: [{ subjectIndex: 0, kind: 'not_a_kind', message: 'oops' }],
    })
    expect(badKind.success).toBe(false)

    const badColumn = bulkCombinedValidateResponseSchema.safeParse({
      valid: false,
      errors: [{ subjectIndex: 0, kind: 'missing_required_value', column: 'not_a_column', message: 'oops' }],
    })
    expect(badColumn.success).toBe(false)
  })
})

describe('template column definitions as single source of truth', () => {
  it('derives BULK_IMPORT_COLUMN_NAMES from the template definitions', () => {
    const expected = new Set<string>([
      ...BULK_IMPORT_BASE_TEMPLATE_COLUMNS,
      ...Object.values(BULK_IMPORT_CONTAINER_TEMPLATES).flatMap((t) => [
        ...t.templateColumns,
        ...t.acceptedExtraColumns,
      ]),
    ])
    expect(new Set(BULK_IMPORT_COLUMN_NAMES)).toEqual(expected)
    for (const col of expected) {
      expect(bulkImportColumnNameSchema.safeParse(col).success).toBe(true)
    }
    expect(bulkImportColumnNameSchema.safeParse('collection_name').success).toBe(false)
  })

  it('maps each Collection type to its template column name', () => {
    expect(getBulkImportCollectionNameColumn('micronix_plate')).toBe('plate_name')
    expect(getBulkImportCollectionNameColumn('cryovial_box')).toBe('box_name')
    expect(getBulkImportCollectionNameColumn('box')).toBe('box_name')
    expect(getBulkImportCollectionNameColumn('bag')).toBe('bag_name')
    expect(getBulkImportCollectionNameColumn('sheet')).toBe('sheet_name')
  })
})

describe('bulkCombinedImportResponseSchema', () => {
  it('accepts import summary without errors', () => {
    const result = bulkCombinedImportResponseSchema.safeParse({
      summary: {
        subjectsCreated: 1,
        subjectsUpdated: 0,
        specimensCreated: 1,
        containersCreated: 1,
      },
    })
    expect(result.success).toBe(true)
  })

  it('accepts import summary with specimensReused and collectionsCreated', () => {
    const result = bulkCombinedImportResponseSchema.safeParse({
      summary: {
        subjectsCreated: 1,
        subjectsUpdated: 0,
        specimensCreated: 1,
        specimensReused: 2,
        containersCreated: 3,
        collectionsCreated: [
          { type: 'box', name: 'Box-1', locationPath: 'Room 1 → Shelf B' },
          { type: 'sheet', name: 'Sheet-1', locationPath: 'Room 1 → Shelf B' },
        ],
      },
    })
    expect(result.success).toBe(true)
  })
})

describe('paper inbound fields', () => {
  it('rejects barcode on paper container rows', () => {
    const result = bulkCombinedContainerSchema.safeParse({
      containerType: 'paper' as const,
      barcode: 'P-1',
      collection: {
        type: 'sheet' as const,
        name: 'Sheet-A',
        parent: { type: 'bag' as const, name: 'Bag1' },
      },
    })
    expect(result.success).toBe(false)
  })
})

describe('optionalContainerInputSchema', () => {
  it('accepts undefined container', () => {
    expect(optionalContainerInputSchema.safeParse(undefined).success).toBe(true)
  })

  it('accepts micronix write shape', () => {
    const result = optionalContainerInputSchema.safeParse({
      containerType: 'micronix_tube' as const,
      barcode: 'BC-1',
      collection: { type: 'micronix_plate' as const, name: 'Plate-A', position: 'A01' },
    })
    expect(result.success).toBe(true)
  })

  it('rejects legacy flat collectionName', () => {
    const result = optionalContainerInputSchema.safeParse({
      containerType: 'micronix_tube' as const,
      collectionName: 'Plate-A',
      barcode: 'BC-1',
      position: 'A01',
    })
    expect(result.success).toBe(false)
  })
})
