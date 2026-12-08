import type { ContainerExportData } from '@sampledb/contract'
import { z } from 'zod'
import { runContainerExportPreview } from '../../export/container-export'
import {
  containerSelectionInputSchema,
  MCP_CONTAINER_CUSTODY_NOTE,
  formatMcpExportSummaryWithDownload,
  mcpExportSummarySchema,
  resolveMcpContainerSelection,
  resolveMcpExportColumns,
} from '../container-selection-input'
import { defineMcpTool, jsonToolResult } from '../types'

export const DEFAULT_PREVIEW_ROWS = 5
export const MAX_PREVIEW_ROWS = 50

export const previewContainersInputSchema = z.object({
  selection: containerSelectionInputSchema.describe(
    'Container selection: a Study, a Subject list (inline or filterFileRef), a micronix barcode list (inline or filterFileRef), a Collection (by name or barcode, with optional includeArchived and includeEmptyPositions), a Location path (covering Study and Control Specimens), Control batch names, or Control definition names.',
  ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PREVIEW_ROWS)
    .default(DEFAULT_PREVIEW_ROWS)
    .describe(`Maximum number of rows to return (default ${DEFAULT_PREVIEW_ROWS}, max ${MAX_PREVIEW_ROWS}).`),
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
})

export const previewRowSchema = z.record(z.string(), z.union([z.string(), z.number()]))

export const previewContainersOutputSchema = z.object({
  count: z.number(),
  returned: z.number(),
  truncated: z.boolean(),
  columns: z.array(z.string()),
  configurationName: z.string().optional(),
  rows: z.array(previewRowSchema),
  summary: mcpExportSummarySchema,
})

/**
 * Strip unset (`undefined` / `null`) properties from preview rows so `/api/mcp` wire JSON
 * matches `structuredContent` and `outputSchema` without `omitOnWireMiddleware` drift (ADR 0005).
 */
export function toWirePreviewRow(
  row: ContainerExportData,
  columns: readonly string[],
): Record<string, string | number> {
  const source = row as unknown as Record<string, unknown>
  const out: Record<string, string | number> = {}
  for (const key of columns) {
    const value = source[key]
    if (typeof value === 'string' || typeof value === 'number') {
      out[key] = value
    }
  }
  return out
}

export const previewContainersTool = defineMcpTool({
  name: 'preview_containers',
  title: 'Preview Containers',
  description:
    `Return the first rows of a Container export (5 by default, up to 50) along with the total count and Export summary. Columns come from configurationName, an explicit columns list (including opt-in created_by and updated_by user-name columns), or the user default Export configuration. Older records have no recorded creator; when created_by or updated_by is omitted on a row, report it as "not recorded" and do not guess. ${MCP_CONTAINER_CUSTODY_NOTE}`,
  access: 'read',
  inputSchema: previewContainersInputSchema,
  outputSchema: previewContainersOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const limit = Math.min(Math.max(1, args.limit), MAX_PREVIEW_ROWS)

    const [resolvedSelection, resolvedColumns] = await Promise.all([
      resolveMcpContainerSelection(ctx.db, args.selection, {
        userId: ctx.user.id,
        connectedAppId: ctx.connection.id,
        stagingDir: ctx.stagingDir,
        now: ctx.now(),
        requestId: ctx.requestId,
      }),
      resolveMcpExportColumns(ctx.db, ctx.user.id, {
        configurationName: args.configurationName,
        columns: args.columns,
      }),
    ])

    const result = await runContainerExportPreview(ctx.db, {
      selection: resolvedSelection,
      limit,
      columns: resolvedColumns.columns,
      userId: ctx.user.id,
    })

    const rows = result.rows.map((row) => toWirePreviewRow(row, result.columns))
    const payload: z.infer<typeof previewContainersOutputSchema> = {
      count: result.count,
      returned: rows.length,
      truncated: rows.length < result.count,
      columns: result.columns,
      ...(resolvedColumns.configurationName !== undefined
        ? { configurationName: resolvedColumns.configurationName }
        : {}),
      rows,
      summary: await formatMcpExportSummaryWithDownload(result.summary, resolvedSelection, ctx),
    }

    return jsonToolResult(payload)
  },
})
