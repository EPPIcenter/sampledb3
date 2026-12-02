import { z } from 'zod'
import { runContainerExportCount } from '../../export/container-export'
import {
  containerSelectionInputSchema,
  MCP_CONTAINER_CUSTODY_NOTE,
  formatMcpExportSummary,
  mcpExportSummarySchema,
  resolveMcpContainerSelection,
} from '../container-selection-input'
import { defineMcpTool, jsonToolResult } from '../types'

export const countContainersInputSchema = z.object({
  selection: containerSelectionInputSchema.describe(
    'Container selection: a Study with optional filters, a Subject list (inline up to 500 entries or filterFileRef from upload_filter_file) with optional per-Subject dates and filters, or a micronix barcode list (inline up to 500 entries or filterFileRef, no filters).',
  ),
})

export const countContainersOutputSchema = z.object({
  count: z.number(),
  summary: mcpExportSummarySchema,
})

export const countContainersTool = defineMcpTool({
  name: 'count_containers',
  title: 'Count Containers',
  description:
    `Count matching Containers and return the Export summary for a Container selection (Study, Subject list, or micronix barcode list), with no rows. Reports Subjects or barcodes not found and Subjects with no matching Containers. ${MCP_CONTAINER_CUSTODY_NOTE}`,
  access: 'read',
  inputSchema: countContainersInputSchema,
  outputSchema: countContainersOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const resolvedSelection = await resolveMcpContainerSelection(ctx.db, args.selection, {
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      stagingDir: ctx.stagingDir,
      now: ctx.now(),
      requestId: ctx.requestId,
    })
    const result = await runContainerExportCount(ctx.db, resolvedSelection)

    const payload: z.infer<typeof countContainersOutputSchema> = {
      count: result.count,
      summary: formatMcpExportSummary(result.summary, resolvedSelection),
    }

    return jsonToolResult(payload)
  },
})
