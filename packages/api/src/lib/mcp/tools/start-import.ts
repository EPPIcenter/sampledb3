import { z } from 'zod'
import { ValidationError } from '../../error-handler'
import { createUploadTransfer } from '../../transfers/transfer-service'
import {
  bulkImportAtomicModeSchema,
  bulkImportContainerTypeSchema,
  serializeStagedBulkImportMetadata,
} from '../bulk-import'
import { resolveStudyByShortCode } from '../name-resolvers'
import { defineMcpTool } from '../types'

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
    if (!ctx.publicOrigin) {
      throw new ValidationError('PUBLIC_ORIGIN is not configured; cannot issue transfer links.')
    }

    let resolvedDefaultStudyShortCode: string | undefined
    if (args.defaultStudyShortCode !== undefined) {
      const study = await resolveStudyByShortCode(ctx.db, args.defaultStudyShortCode)
      resolvedDefaultStudyShortCode = study.shortCode
    }

    const transfer = await createUploadTransfer(ctx.db, {
      publicOrigin: ctx.publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'bulk_import',
      fileName: args.fileName ?? 'bulk-import.csv',
      contentType: 'text/csv; charset=utf-8',
      metadata: serializeStagedBulkImportMetadata({
        containerType: args.containerType,
        atomicMode: args.atomicMode,
        ...(resolvedDefaultStudyShortCode !== undefined
          ? { defaultStudyShortCode: resolvedDefaultStudyShortCode }
          : {}),
      }),
      now: ctx.now(),
    })

    const payload: z.infer<typeof startImportOutputSchema> = {
      importId: transfer.id,
      uploadUrl: transfer.url,
      method: 'PUT',
      containerType: args.containerType,
      atomicMode: args.atomicMode,
      ...(resolvedDefaultStudyShortCode !== undefined
        ? { defaultStudyShortCode: resolvedDefaultStudyShortCode }
        : {}),
      maxUploadBytes: ctx.maxUploadBytes,
      expiresAt: transfer.expiresAt,
      expiresInSeconds: transfer.expiresInSeconds,
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    }
  },
})
