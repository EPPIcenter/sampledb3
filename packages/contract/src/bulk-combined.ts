import { z } from 'zod'
import { BULK_IMPORT_COLUMN_NAMES } from './bulk-import-template'
import { refinePaperContainerInboundWrite } from './paper-container-inbound'
import { containerWriteInputSchema } from './write/container-write-input'

const atomicModeEnum = z.enum(['full_file', 'per_subject'])

const bulkCombinedContainerBatchFieldsSchema = z.object({
  unitId: z.number().int().optional(),
  totalQuantity: z.number().optional(),
  remainingQuantity: z.number().optional(),
})

const bulkCombinedContainerCoreSchema = containerWriteInputSchema.and(
  bulkCombinedContainerBatchFieldsSchema,
)

/** Bulk combined container: unified write shape plus optional quantity overrides. */
export const bulkCombinedContainerSchema = z
  .unknown()
  .superRefine((val, ctx) => {
    if (val == null) return
    if (typeof val !== 'object') {
      ctx.addIssue({ code: 'custom', message: 'Invalid container object' })
      return
    }
    const record = val as Record<string, unknown>
    if (
      'collectionName' in record ||
      'collectionLocationId' in record ||
      'sheetName' in record ||
      'collectionBarcode' in record
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Use nested collection placement instead of flat collectionName/sheetName fields',
      })
    }
    refinePaperContainerInboundWrite(record as Parameters<typeof refinePaperContainerInboundWrite>[0], ctx)
  })
  .pipe(bulkCombinedContainerCoreSchema)
  .optional()

export const bulkCombinedSubjectSpecimenSchema = z.object({
  specimenTypeName: z.string().min(1),
  collectionDate: z.string().optional(),
  container: bulkCombinedContainerSchema,
})

export const bulkCombinedSubjectSchema = z.object({
  /** Study for this subject; overrides the request-level studyShortCode. */
  studyShortCode: z.string().min(1).optional(),
  subjectName: z.string().min(1),
  specimens: z.array(bulkCombinedSubjectSpecimenSchema),
})

export const bulkCombinedControlBatchSchema = z.object({
  controlBatchName: z.string().min(1),
  specimens: z.array(bulkCombinedSubjectSpecimenSchema),
})

/** Every subject needs a study, either its own or the request-level default. */
function refineEverySubjectHasStudy(
  val: { studyShortCode?: string; subjects: Array<{ studyShortCode?: string }> },
  ctx: z.RefinementCtx,
): void {
  if (val.studyShortCode) return
  val.subjects.forEach((subject, index) => {
    if (!subject.studyShortCode) {
      ctx.addIssue({
        code: 'custom',
        path: ['subjects', index, 'studyShortCode'],
        message: 'studyShortCode is required on each subject when no request-level studyShortCode is given',
      })
    }
  })
}

const bulkCombinedRequestObjectSchema = z.object({
  /** Default study for subjects that do not set their own studyShortCode. */
  studyShortCode: z.string().min(1).optional(),
  atomicMode: atomicModeEnum,
  /** Optional uploaded CSV file name for Activity event summaries. */
  fileName: z.string().min(1).optional(),
  subjects: z.array(bulkCombinedSubjectSchema),
  controlBatches: z.array(bulkCombinedControlBatchSchema).optional(),
})

/** POST /imports/bulk-combined request body */
export const bulkCombinedRequestSchema = bulkCombinedRequestObjectSchema.superRefine(
  refineEverySubjectHasStudy,
)

/** POST /imports/bulk-combined/validate — specimens may include rowIndex for CSV alignment */
export const bulkCombinedValidateRequestSchema = bulkCombinedRequestObjectSchema
  .extend({
    subjects: z.array(
      bulkCombinedSubjectSchema.extend({
        specimens: z.array(
          bulkCombinedSubjectSpecimenSchema.extend({
            rowIndex: z.number().int().optional(),
          }),
        ),
      }),
    ),
    controlBatches: z
      .array(
        bulkCombinedControlBatchSchema.extend({
          specimens: z.array(
            bulkCombinedSubjectSpecimenSchema.extend({
              rowIndex: z.number().int().optional(),
            }),
          ),
        }),
      )
      .optional(),
  })
  .superRefine(refineEverySubjectHasStudy)

export type BulkCombinedContainer = z.infer<typeof bulkCombinedContainerSchema>
export type BulkCombinedSubjectSpecimen = z.infer<typeof bulkCombinedSubjectSpecimenSchema>
export type BulkCombinedSubject = z.infer<typeof bulkCombinedSubjectSchema>
export type BulkCombinedControlBatch = z.infer<typeof bulkCombinedControlBatchSchema>
export type BulkCombinedRequest = z.infer<typeof bulkCombinedRequestSchema>
export type BulkCombinedValidateRequest = z.infer<typeof bulkCombinedValidateRequestSchema>

const singleSpecimenContainerBatchFieldsSchema = z.object({
  unitId: z.number().int().optional(),
  totalQuantity: z.number().optional(),
  remainingQuantity: z.number().optional(),
})

const singleSpecimenContainerCoreSchema = containerWriteInputSchema.and(
  singleSpecimenContainerBatchFieldsSchema,
)

function refineSingleSpecimenContainerInbound(val: unknown, ctx: z.RefinementCtx): void {
  if (val == null) return
  if (typeof val !== 'object') {
    ctx.addIssue({ code: 'custom', message: 'Invalid container object' })
    return
  }
  const record = val as Record<string, unknown>
  if (
    'collectionName' in record ||
    'collectionLocationId' in record ||
    'sheetName' in record ||
    'collectionBarcode' in record
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Use nested collection placement instead of flat collectionName/sheetName fields',
    })
  }
  refinePaperContainerInboundWrite(record as Parameters<typeof refinePaperContainerInboundWrite>[0], ctx)
}

/** Optional unified write container for POST /specimens (container not required). */
export const optionalContainerInputSchema = z
  .unknown()
  .superRefine(refineSingleSpecimenContainerInbound)
  .pipe(singleSpecimenContainerCoreSchema)
  .optional()

/** Closed set of bulk combined import validation problem kinds. */
export const BULK_IMPORT_PROBLEM_KINDS = [
  'missing_required_value',
  'unknown_study',
  'unknown_control_batch',
  'invalid_subject_name',
  'subject_name_conflict',
  'unknown_specimen_type',
  'invalid_collection_date',
  'disallowed_container_type',
  'unknown_unit',
  'disallowed_unit',
  'invalid_quantity',
  'missing_collection',
  'collection_conflict',
  'location_not_found',
  'location_cannot_contain_collections',
  'invalid_position',
  'position_occupied',
  'duplicate_position',
  'barcode_in_use',
  'duplicate_barcode',
  'sublabel_in_use',
  'duplicate_sublabel',
  'invalid_field_value',
  'conflict',
] as const

export const bulkImportProblemKindSchema = z.enum(BULK_IMPORT_PROBLEM_KINDS)
export type BulkImportProblemKind = z.infer<typeof bulkImportProblemKindSchema>

/** Canonical template column name schema derived from the template definitions. */
export const bulkImportColumnNameSchema = z.enum(BULK_IMPORT_COLUMN_NAMES)

/** Maximum number of new Subject names listed on a validate summary before truncation. */
export const BULK_IMPORT_NEW_SUBJECTS_CAP = 50

export const bulkCombinedCreatedCollectionTypeSchema = z.enum([
  'micronix_plate',
  'cryovial_box',
  'box',
  'bag',
  'sheet',
])
export type BulkCombinedCreatedCollectionType = z.infer<typeof bulkCombinedCreatedCollectionTypeSchema>

export const bulkCombinedCreatedCollectionSchema = z.object({
  type: bulkCombinedCreatedCollectionTypeSchema,
  name: z.string(),
  locationPath: z.string(),
})
export type BulkCombinedCreatedCollection = z.infer<typeof bulkCombinedCreatedCollectionSchema>

export const bulkCombinedNewSubjectsSummarySchema = z.object({
  names: z.array(z.string()),
  total: z.number().int(),
  truncated: z.boolean(),
})
export type BulkCombinedNewSubjectsSummary = z.infer<typeof bulkCombinedNewSubjectsSummarySchema>

export const bulkCombinedValidateErrorSchema = z.object({
  subjectIndex: z.number().int(),
  specimenIndex: z.number().int().optional(),
  rowIndex: z.number().int().optional(),
  kind: bulkImportProblemKindSchema.optional(),
  column: bulkImportColumnNameSchema.optional(),
  value: z.string().optional(),
  suggestions: z.array(z.string()).optional(),
  message: z.string(),
})

export const bulkCombinedImportSummarySchema = z.object({
  subjectsCreated: z.number().int(),
  subjectsUpdated: z.number().int(),
  controlBatchesImportedInto: z.number().int().optional(),
  specimensCreated: z.number().int(),
  specimensReused: z.number().int().optional(),
  containersCreated: z.number().int(),
  collectionsCreated: z.array(bulkCombinedCreatedCollectionSchema).optional(),
})

export const bulkCombinedValidateSummarySchema = bulkCombinedImportSummarySchema.extend({
  newSubjects: bulkCombinedNewSubjectsSummarySchema,
})

export const bulkCombinedValidateResponseSchema = z.object({
  valid: z.boolean(),
  errors: z.array(bulkCombinedValidateErrorSchema),
  summary: bulkCombinedValidateSummarySchema.optional(),
})

export const bulkCombinedImportErrorSchema = z.object({
  index: z.number().int(),
  error: z.string(),
})

export const bulkCombinedImportResponseSchema = z.object({
  summary: bulkCombinedImportSummarySchema,
  errors: z.array(bulkCombinedImportErrorSchema).optional(),
})

export const collectionDeleteBlockerSchema = z.object({
  code: z.string(),
  message: z.string(),
  count: z.number().int().optional(),
})

export const collectionDeletePreflightSchema = z.object({
  canDelete: z.boolean(),
  blockers: z.array(collectionDeleteBlockerSchema),
  summary: z.object({
    containerCount: z.number().int(),
    specimenCount: z.number().int(),
    /** Subjects left with no Specimens after the delete; removed only when `removeEmptySubjects` is set. */
    emptySubjectCount: z.number().int(),
  }),
})

export type BulkCombinedValidateError = z.infer<typeof bulkCombinedValidateErrorSchema>
export type BulkCombinedValidateSummary = z.infer<typeof bulkCombinedValidateSummarySchema>
export type BulkCombinedValidateResponse = z.infer<typeof bulkCombinedValidateResponseSchema>
export type BulkCombinedImportSummary = z.infer<typeof bulkCombinedImportSummarySchema>
export type BulkCombinedImportResponse = z.infer<typeof bulkCombinedImportResponseSchema>
export type CollectionDeletePreflight = z.infer<typeof collectionDeletePreflightSchema>
