import { z } from 'zod'
import { requireTransferPublicOrigin } from '../origin'
import { runContainerExportFile } from '../../export/container-export'
import { createDownloadTransfer } from '../../transfers/transfer-service'
import {
  containerSelectionInputSchema,
  MCP_CONTAINER_CUSTODY_NOTE,
  formatMcpExportSummaryWithDownload,
  mcpExportSummarySchema,
  resolveMcpContainerSelection,
  resolveMcpExportColumns,
} from '../container-selection-input'
import { defineMcpTool, jsonToolResult } from '../types'
import {
  DEFAULT_PREVIEW_ROWS,
  MAX_PREVIEW_ROWS,
  previewRowSchema,
  toWirePreviewRow,
} from './preview-containers'

export const exportContainersInputSchema = z.object({
  selection: containerSelectionInputSchema.describe(
    'Container selection: a Study, a Subject list (inline or filterFileRef), a micronix barcode list (inline or filterFileRef), a Collection (by name or barcode, with optional includeArchived and includeEmptyPositions), a Location path (covering Study and Control Specimens), Control batch names, or Control definition names.',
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
  downloadUrl: z.string(),
  fileName: z.string(),
  rowCount: z.number(),
  expiresAt: z.string(),
  expiresInSeconds: z.number(),
  format: z.enum(['csv', 'xlsx', 'json']),
  contentType: z.string(),
  sizeBytes: z.number(),
  columns: z.array(z.string()),
  configurationName: z.string().optional(),
  preview: z.array(previewRowSchema),
  previewTruncated: z.boolean(),
  summary: mcpExportSummarySchema,
})

export const exportContainersTool = defineMcpTool({
  name: 'export_containers',
  title: 'Export Containers',
  description:
    `Run a Container export (Study, Subject list, micronix barcode list, Collection, Location, Control batch, or Control definition) as CSV, XLSX, or JSON and return the Export summary, row count, columns, a short preview, and a 10-minute download link. Fetch the downloadUrl directly to disk (no auth header needed) so file contents never pass through the model. ${MCP_CONTAINER_CUSTODY_NOTE}`,
  access: 'read',
  inputSchema: exportContainersInputSchema,
  outputSchema: exportContainersOutputSchema,
  annotations: {
    readOnlyHint: true,
  },
  handler: async (args, ctx) => {
    const publicOrigin = requireTransferPublicOrigin(ctx.publicOrigin)

    const previewLimit = Math.min(Math.max(0, args.previewLimit), MAX_PREVIEW_ROWS)
    const now = ctx.now()

    const [resolvedSelection, resolvedColumns] = await Promise.all([
      resolveMcpContainerSelection(ctx.db, args.selection, {
        userId: ctx.user.id,
        connectedAppId: ctx.connection.id,
        stagingDir: ctx.stagingDir,
        now,
        requestId: ctx.requestId,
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
      publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'export_containers',
      fileName: exported.fileName,
      contentType: exported.contentType,
      content: exported.content,
      now,
      requestId: ctx.requestId,
    })

    const preview = exported.previewRows.map((row) => toWirePreviewRow(row, exported.columns))
    const payload: z.infer<typeof exportContainersOutputSchema> = {
      downloadUrl: transfer.url,
      fileName: transfer.fileName,
      rowCount: exported.rowCount,
      expiresAt: transfer.expiresAt,
      expiresInSeconds: transfer.expiresInSeconds,
      format: exported.format,
      contentType: transfer.contentType,
      sizeBytes: transfer.sizeBytes,
      columns: exported.columns,
      ...(resolvedColumns.configurationName !== undefined
        ? { configurationName: resolvedColumns.configurationName }
        : {}),
      preview,
      previewTruncated: preview.length < exported.rowCount,
      summary: await formatMcpExportSummaryWithDownload(exported.summary, resolvedSelection, ctx),
    }

    return jsonToolResult(payload)
  },
})
