import { z } from 'zod'
import { ValidationError } from '../../error-handler'
import { runContainerExportFile } from '../../export/container-export'
import { createDownloadTransfer } from '../../transfers/transfer-service'
import {
  containerSelectionInputSchema,
  formatMcpExportSummary,
  mcpExportSummarySchema,
  resolveMcpContainerSelection,
  resolveMcpExportColumns,
} from '../container-selection-input'
import { defineMcpTool } from '../types'
import {
  DEFAULT_PREVIEW_ROWS,
  MAX_PREVIEW_ROWS,
  previewRowSchema,
  toWirePreviewRow,
} from './preview-containers'

export const exportContainersInputSchema = z.object({
  selection: containerSelectionInputSchema.describe(
    'Container selection: a Study with optional filters, a Subject list (inline up to 500 entries or filterFileRef from upload_filter_file) with optional per-Subject dates and filters, or a micronix barcode list (inline up to 500 entries or filterFileRef, no filters).',
  ),
  format: z
    .enum(['csv', 'xlsx', 'json'])
    .default('csv')
    .describe('Export file format: csv (UTF-8 with BOM, CRLF, formula-neutralized), xlsx, or json.'),
  configurationName: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Optional Export configuration name (from list_export_columns). Cannot be combined with columns. When neither is given, the user default Export configuration applies.',
    ),
  columns: z
    .array(z.string().min(1))
    .optional()
    .describe(
      'Optional explicit list of Export column keys (from list_export_columns). Cannot be combined with configurationName. When neither is given, the user default Export configuration applies.',
    ),
  previewLimit: z
    .number()
    .int()
    .min(0)
    .max(MAX_PREVIEW_ROWS)
    .default(DEFAULT_PREVIEW_ROWS)
    .describe(
      `Number of preview rows to include in the tool reply (default ${DEFAULT_PREVIEW_ROWS}, max ${MAX_PREVIEW_ROWS}, 0 to omit preview rows).`,
    ),
})

export const exportContainersOutputSchema = z.object({
  format: z.enum(['csv', 'xlsx', 'json']),
  rowCount: z.number(),
  columns: z.array(z.string()),
  configurationName: z.string().optional(),
  preview: z.array(previewRowSchema),
  previewTruncated: z.boolean(),
  summary: mcpExportSummarySchema,
  downloadUrl: z.string(),
  fileName: z.string(),
  contentType: z.string(),
  sizeBytes: z.number(),
  expiresAt: z.string(),
  expiresInSeconds: z.number(),
})

export const exportContainersTool = defineMcpTool({
  name: 'export_containers',
  title: 'Export Containers',
  description:
    'Run a Container export (Study, Subject list, or micronix barcode list) as CSV, XLSX, or JSON and return the Export summary, row count, columns, a short preview, and a 10-minute download link. Fetch the downloadUrl directly to disk (no auth header needed) so file contents never pass through the model.',
  access: 'read',
  inputSchema: exportContainersInputSchema,
  outputSchema: exportContainersOutputSchema,
  annotations: {
    readOnlyHint: true,
  },
  handler: async (args, ctx) => {
    if (!ctx.publicOrigin) {
      throw new ValidationError('PUBLIC_ORIGIN is not configured; cannot issue transfer links.')
    }

    const previewLimit = Math.min(Math.max(0, args.previewLimit), MAX_PREVIEW_ROWS)
    const now = ctx.now()

    const [resolvedSelection, resolvedColumns] = await Promise.all([
      resolveMcpContainerSelection(ctx.db, args.selection, {
        userId: ctx.user.id,
        connectedAppId: ctx.connection.id,
        stagingDir: ctx.stagingDir,
        now,
      }),
      resolveMcpExportColumns(ctx.db, ctx.user.id, {
        configurationName: args.configurationName,
        columns: args.columns,
      }),
    ])

    const exported = await runContainerExportFile(ctx.db, {
      selection: resolvedSelection,
      format: args.format,
      columns: resolvedColumns.columns,
      userId: ctx.user.id,
      previewLimit,
      now,
    })

    const transfer = await createDownloadTransfer(ctx.db, {
      stagingDir: ctx.stagingDir,
      publicOrigin: ctx.publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'export_containers',
      fileName: exported.fileName,
      contentType: exported.contentType,
      content: exported.content,
      now,
    })

    const preview = exported.previewRows.map((row) => toWirePreviewRow(row, exported.columns))
    const payload: z.infer<typeof exportContainersOutputSchema> = {
      format: exported.format,
      rowCount: exported.rowCount,
      columns: exported.columns,
      ...(resolvedColumns.configurationName !== undefined
        ? { configurationName: resolvedColumns.configurationName }
        : {}),
      preview,
      previewTruncated: preview.length < exported.rowCount,
      summary: formatMcpExportSummary(exported.summary),
      downloadUrl: transfer.url,
      fileName: transfer.fileName,
      contentType: transfer.contentType,
      sizeBytes: transfer.sizeBytes,
      expiresAt: transfer.expiresAt,
      expiresInSeconds: transfer.expiresInSeconds,
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    }
  },
})
