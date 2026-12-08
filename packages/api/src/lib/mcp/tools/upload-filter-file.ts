import { z } from 'zod'
import { requireTransferPublicOrigin } from '../origin'
import { createUploadTransfer } from '../../transfers/transfer-service'
import { defineMcpTool, jsonToolResult } from '../types'

export const uploadFilterFileInputSchema = z.object({
  fileName: z
    .string()
    .min(1)
    .optional()
    .describe('Optional label for the Export filter CSV file being uploaded (e.g. "subjects.csv").'),
})

export const uploadFilterFileOutputSchema = z.object({
  filterFileRef: z.string(),
  uploadUrl: z.string(),
  method: z.literal('PUT'),
  maxUploadBytes: z.number(),
  expiresAt: z.string(),
  expiresInSeconds: z.number(),
})

export const uploadFilterFileTool = defineMcpTool({
  name: 'upload_filter_file',
  title: 'Upload Export Filter File',
  description:
    'Issue a 30-minute transfer link for uploading an Export filter file CSV (a Subject list with optional per-Subject dates or a micronix barcode list) or a plate-scanner CSV for reconcile_collection so large files do not pass through the model. Upload the raw CSV bytes with HTTP PUT to uploadUrl (no auth header needed; uploading again replaces the file), then pass filterFileRef inside selection to count_containers, preview_containers, or export_containers, or as scanFileRef to reconcile_collection.',
  access: 'read',
  inputSchema: uploadFilterFileInputSchema,
  outputSchema: uploadFilterFileOutputSchema,
  annotations: {
    readOnlyHint: true,
  },
  handler: async (args, ctx) => {
    const publicOrigin = requireTransferPublicOrigin(ctx.publicOrigin)

    const transfer = await createUploadTransfer(ctx.db, {
      publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'export_filter',
      fileName: args.fileName ?? 'export-filter.csv',
      contentType: 'text/csv; charset=utf-8',
      now: ctx.now(),
      requestId: ctx.requestId,
    })

    const payload: z.infer<typeof uploadFilterFileOutputSchema> = {
      filterFileRef: transfer.id,
      uploadUrl: transfer.url,
      method: 'PUT',
      maxUploadBytes: ctx.maxUploadBytes,
      expiresAt: transfer.expiresAt,
      expiresInSeconds: transfer.expiresInSeconds,
    }

    return jsonToolResult(payload)
  },
})
