import { z } from 'zod'
import { runContainerExportCount } from '../../export/container-export'
import {
  containerSelectionInputSchema,
  MCP_CONTAINER_CUSTODY_NOTE,
  formatMcpExportSummaryWithDownload,
  mcpExportSummarySchema,
  resolveMcpContainerSelection,
} from '../container-selection-input'
import { defineMcpTool, jsonToolResult } from '../types'

export const countContainersInputSchema = z.object({
  selection: containerSelectionInputSchema.describe(
    'Container selection: a Study, a Subject list (inline or filterFileRef), a micronix barcode list (inline or filterFileRef), a Collection (by name or barcode, with optional includeArchived and includeEmptyPositions), a Location path (covering Study and Control Specimens), Control batch names, or Control definition names.',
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
    `Count matching Containers and return the Export summary for a Container selection (Study, Subject list, micronix barcode list, Collection, Location, Control batch, or Control definition), with no rows. ${MCP_CONTAINER_CUSTODY_NOTE}`,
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
      summary: await formatMcpExportSummaryWithDownload(result.summary, resolvedSelection, ctx),
    }

    return jsonToolResult(payload)
  },
})
