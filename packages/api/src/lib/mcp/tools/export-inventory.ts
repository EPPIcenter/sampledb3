import { z } from 'zod'
import { ValidationError } from '../../error-handler'
import { formatExportTimestamp } from '../../export/container-export'
import { runInventoryCsvExport } from '../../export/inventory-csv'
import { createDownloadTransfer } from '../../transfers/transfer-service'
import { defineMcpTool } from '../types'

export const exportInventoryOutputSchema = z.object({
  format: z.literal('csv'),
  rowCount: z.number(),
  columns: z.array(z.string()),
  downloadUrl: z.string(),
  fileName: z.string(),
  contentType: z.string(),
  sizeBytes: z.number(),
  expiresAt: z.string(),
  expiresInSeconds: z.number(),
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
    if (!ctx.publicOrigin) {
      throw new ValidationError('PUBLIC_ORIGIN is not configured; cannot issue transfer links.')
    }

    const now = ctx.now()
    const exported = await runInventoryCsvExport(ctx.db, {
      delimiter: ',',
      bom: true,
      lineEnding: 'crlf',
    })

    const transfer = await createDownloadTransfer(ctx.db, {
      stagingDir: ctx.stagingDir,
      publicOrigin: ctx.publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'export_inventory',
      fileName: `inventory_${formatExportTimestamp(now)}.csv`,
      contentType: 'text/csv; charset=utf-8',
      content: exported.csv,
      now,
    })

    const payload: z.infer<typeof exportInventoryOutputSchema> = {
      format: 'csv',
      rowCount: exported.rowCount,
      columns: exported.columns,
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
