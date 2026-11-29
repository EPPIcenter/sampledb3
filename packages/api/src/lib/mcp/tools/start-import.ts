import { z } from 'zod'
import {
  bulkImportAtomicModeSchema,
  bulkImportContainerTypeSchema,
  startStagedImport,
} from '../bulk-import'
import { defineMcpTool, jsonToolResult } from '../types'

export const startImportInputSchema = z.object({
  containerType: bulkImportContainerTypeSchema.describe(
    'Container type for this bulk import template CSV: micronix_tube, cryovial_tube, paper, static_well, or none (Specimens without Containers).',
  ),
  atomicMode: bulkImportAtomicModeSchema
    .default('full_file')
    .describe(
      'Import atomicity: full_file (default; all Subjects succeed or nothing is written) or per_subject (each Subject commits or rolls back independently).',
    ),
  defaultStudyShortCode: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional default Study short code for rows without a study_short_code column or value. Omit when every row in the CSV specifies its own study_short_code.',
    ),
  fileName: z
    .string()
    .min(1)
    .optional()
    .describe('Optional label for the template CSV being uploaded (e.g. "study-import.csv").'),
})

export const startImportOutputSchema = z.object({
  importId: z.string(),
  uploadUrl: z.string(),
  method: z.literal('PUT'),
  containerType: bulkImportContainerTypeSchema,
  atomicMode: bulkImportAtomicModeSchema,
  defaultStudyShortCode: z.string().optional(),
  maxUploadBytes: z.number(),
  expiresAt: z.string(),
  expiresInSeconds: z.number(),
})

export const startImportTool = defineMcpTool({
  name: 'start_import',
  title: 'Start Bulk Import',
  description:
    'Start a bulk template CSV import by recording the container type (or none), atomicity mode, and optional default Study, and issuing a 30-minute upload link. Upload the template CSV with HTTP PUT to uploadUrl (no auth header needed; uploading again replaces the file and clears prior validation), then call validate_import with importId.',
  access: 'write',
  inputSchema: startImportInputSchema,
  outputSchema: startImportOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    const payload = await startStagedImport(ctx, args)
    return jsonToolResult(payload)
  },
})
