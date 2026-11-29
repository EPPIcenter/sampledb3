import { z } from 'zod'
import { requireTransferPublicOrigin } from '../origin'
import { formatExportTimestamp } from '../../export/container-export'
import { runSpecimensCsvExport } from '../../export/specimens-csv'
import { createDownloadTransfer } from '../../transfers/transfer-service'
import { resolveStudyByShortCode } from '../name-resolvers'
import { defineMcpTool, jsonToolResult } from '../types'

export const exportSpecimensInputSchema = z.object({
  studyShortCode: z
    .string()
    .min(1)
    .optional()
    .describe('Optional Study short code to filter Specimens to one Study (resolved case-insensitively).'),
  sourceType: z
    .enum(['subject', 'control'])
    .optional()
    .describe('Optional Source filter: "subject" for Study Subject Specimens or "control" for Control batch Specimens.'),
})

export const exportSpecimensOutputSchema = z.object({
  downloadUrl: z.string(),
  fileName: z.string(),
  rowCount: z.number(),
  expiresAt: z.string(),
  expiresInSeconds: z.number(),
  format: z.literal('csv'),
  contentType: z.string(),
  sizeBytes: z.number(),
  columns: z.array(z.string()),
})

export const exportSpecimensTool = defineMcpTool({
  name: 'export_specimens',
  title: 'Export Specimens',
  description:
    'Run a Specimen export (flat CSV audit snapshot, optionally filtered by Study short code or Source type) and return a 10-minute download link. Fetch the downloadUrl directly to disk (no auth header needed).',
  access: 'read',
  inputSchema: exportSpecimensInputSchema,
  outputSchema: exportSpecimensOutputSchema,
  annotations: {
    readOnlyHint: true,
  },
  handler: async (args, ctx) => {
    const publicOrigin = requireTransferPublicOrigin(ctx.publicOrigin)

    const now = ctx.now()
    const studyCode =
      args.studyShortCode !== undefined
        ? (await resolveStudyByShortCode(ctx.db, args.studyShortCode)).shortCode
        : undefined

    const exported = await runSpecimensCsvExport(
      ctx.db,
      {
        studyCode,
        sourceType: args.sourceType,
      },
      { delimiter: ',', bom: true, lineEnding: 'crlf' },
    )

    const transfer = await createDownloadTransfer(ctx.db, {
      stagingDir: ctx.stagingDir,
      publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'export_specimens',
      fileName: `specimens_${formatExportTimestamp(now)}.csv`,
      contentType: 'text/csv; charset=utf-8',
      content: exported.csv,
      now,
      requestId: ctx.requestId,
    })

    const payload: z.infer<typeof exportSpecimensOutputSchema> = {
      downloadUrl: transfer.url,
      fileName: transfer.fileName,
      rowCount: exported.rowCount,
      expiresAt: transfer.expiresAt,
      expiresInSeconds: transfer.expiresInSeconds,
      format: 'csv',
      contentType: transfer.contentType,
      sizeBytes: transfer.sizeBytes,
      columns: exported.columns,
    }

    return jsonToolResult(payload)
  },
})
