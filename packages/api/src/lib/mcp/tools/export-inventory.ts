import { z } from 'zod'
import { requireTransferPublicOrigin } from '../origin'
import { formatExportTimestamp } from '../../export/container-export'
import { runInventoryCsvExport } from '../../export/inventory-csv'
import { createDownloadTransfer } from '../../transfers/transfer-service'
import { defineMcpTool, jsonToolResult } from '../types'

export const exportInventoryOutputSchema = z.object({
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

export const exportInventoryTool = defineMcpTool({
  name: 'export_inventory',
  title: 'Export Inventory',
  description:
    'Run an Inventory export (flat CSV audit snapshot of Specimen counts by Source type) and return a 10-minute download link. Fetch the downloadUrl directly to disk (no auth header needed).',
  access: 'read',
  outputSchema: exportInventoryOutputSchema,
  annotations: {
    readOnlyHint: true,
  },
  handler: async (_args, ctx) => {
    const publicOrigin = requireTransferPublicOrigin(ctx.publicOrigin)

    const now = ctx.now()
    const exported = await runInventoryCsvExport(ctx.db, {
      delimiter: ',',
      bom: true,
      lineEnding: 'crlf',
    })

    const transfer = await createDownloadTransfer(ctx.db, {
      stagingDir: ctx.stagingDir,
      publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'export_inventory',
      fileName: `inventory_${formatExportTimestamp(now)}.csv`,
      contentType: 'text/csv; charset=utf-8',
      content: exported.csv,
      now,
      requestId: ctx.requestId,
    })

    const payload: z.infer<typeof exportInventoryOutputSchema> = {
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
