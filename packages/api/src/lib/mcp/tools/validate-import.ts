import { z } from 'zod'
import {
  bulkCombinedValidateSummarySchema,
  bulkImportProblemKindSchema,
} from '@sampledb/contract'
import {
  bulkImportAtomicModeSchema,
  bulkImportContainerTypeSchema,
  collectionLocationInputSchema,
  failedSubjectSchema,
  MAX_PROBLEMS_LIMIT,
  missingCollectionOutputSchema,
  validateStagedImport,
  validationProblemGroupSchema,
} from '../bulk-import'
import { defineMcpTool, jsonToolResult } from '../types'

export const validateImportInputSchema = z.object({
  importId: z
    .string()
    .min(1)
    .describe('The importId returned by start_import after uploading the CSV to uploadUrl.'),
  collectionLocations: z
    .array(collectionLocationInputSchema)
    .optional()
    .describe(
      'Location path for each Collection referenced by the CSV that does not exist yet. Every Location must exist and have canContainCollections=true.',
    ),
  problemKind: bulkImportProblemKindSchema
    .optional()
    .describe(
      'Optional problem kind to filter and page through the remaining rows of one problem group.',
    ),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Starting index within the problem group when paging (default 0).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PROBLEMS_LIMIT)
    .optional()
    .describe(
      `Maximum problems to return per group (default 5 for all groups, 25 when problemKind is set; max ${MAX_PROBLEMS_LIMIT}).`,
    ),
})

export const validateImportOutputSchema = z.object({
  importId: z.string(),
  valid: z.boolean(),
  canImport: z.boolean(),
  atomicMode: bulkImportAtomicModeSchema,
  containerType: bulkImportContainerTypeSchema,
  contentSha256: z.string(),
  rowCount: z.number().int(),
  totalProblems: z.number().int(),
  problemGroups: z.array(validationProblemGroupSchema),
  skippedSubjects: z
    .array(failedSubjectSchema)
    .describe(
      'In per_subject mode, Subjects that failed validation and would be skipped if import proceeds, with their row numbers and reasons.',
    ),
  missingCollections: z.array(missingCollectionOutputSchema),
  summary: bulkCombinedValidateSummarySchema,
})

export const validateImportTool = defineMcpTool({
  name: 'validate_import',
  title: 'Validate Bulk Import',
  description:
    'Validate an uploaded bulk import template CSV without writing operational records. Maps the CSV with the shared template mapper, reports missing Collections, resolves any supplied collectionLocations, groups problems by kind with counts and first rows (supporting problemKind + offset/limit to page the rest of one kind), lists skippedSubjects with reasons in per_subject mode, and returns the create/reuse summary including new Subject names. Records the validated file hash on the staged import when ready to import.',
  access: 'write',
  inputSchema: validateImportInputSchema,
  outputSchema: validateImportOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    const payload = await validateStagedImport(ctx, args)
    return jsonToolResult(payload)
  },
})
