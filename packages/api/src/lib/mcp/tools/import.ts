import { z } from 'zod'
import { bulkCombinedImportSummarySchema } from '@sampledb/contract'
import {
  bulkImportAtomicModeSchema,
  bulkImportContainerTypeSchema,
  collectionLocationInputSchema,
  executeStagedImport,
  failedSubjectSchema,
} from '../bulk-import'
import { defineMcpTool, jsonToolResult, REQUIRE_USER_INTERACTION_META } from '../types'

export { failedSubjectSchema }

export const importInputSchema = z.object({
  importId: z
    .string()
    .min(1)
    .describe(
      'The importId returned by start_import for an uploaded CSV that has already passed validate_import unchanged.',
    ),
  collectionLocations: z
    .array(collectionLocationInputSchema)
    .optional()
    .describe(
      'Location paths for any new Collections, matching the collectionLocations that passed validate_import.',
    ),
})

export const importOutputSchema = z.object({
  importId: z.string(),
  atomicMode: bulkImportAtomicModeSchema,
  containerType: bulkImportContainerTypeSchema,
  summary: bulkCombinedImportSummarySchema,
  failedSubjects: z.array(failedSubjectSchema),
  failedSubjectsCount: z.number().int(),
  failedSubjectsTruncated: z.boolean(),
  failedSubjectsReportUrl: z.string().optional(),
  failedSubjectsReportFileName: z.string().optional(),
  fileDeleted: z.boolean(),
})

export const importTool = defineMcpTool({
  name: 'import',
  title: 'Execute Bulk Import',
  description:
    'Register the Subjects, Specimens, Containers, and new Collections from a staged bulk import CSV that has passed validate_import unchanged by the same user. Refuses unvalidated, re-uploaded, cross-user, or changed-location imports. Deletes the staged file after a successful import.',
  access: 'write',
  inputSchema: importInputSchema,
  outputSchema: importOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  _meta: REQUIRE_USER_INTERACTION_META,
  handler: async (args, ctx) => {
    const payload = await executeStagedImport(ctx, args)
    return jsonToolResult(payload)
  },
})
