import { EXPORT_ENTRY_COLUMNS } from '@sampledb/contract'
import { z } from 'zod'
import { listEffectiveExportConfigurations } from '../../settings'
import { defineMcpTool, jsonToolResult } from '../types'

const listExportColumnsOutputSchema = z.object({
  columns: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      kind: z.enum(['identifier', 'numeric', 'date', 'timestamp', 'text']),
    }),
  ),
  configurations: z.array(
    z.object({
      name: z.string(),
      columns: z.array(z.string()),
      isDefault: z.boolean(),
      scope: z.enum(['shared', 'personal']),
    }),
  ),
  defaultConfiguration: z.string().optional(),
})

export const listExportColumnsTool = defineMcpTool({
  name: 'list_export_columns',
  title: 'List Export Columns',
  description:
    'Return the available Container export columns (including opt-in created_by and updated_by user names) with their kinds (identifier, numeric, date, timestamp, text) and the signed-in user Export configurations (shared and personal, indicating the default).',
  access: 'read',
  outputSchema: listExportColumnsOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (_args, ctx) => {
    const { configurations, defaultConfiguration } = await listEffectiveExportConfigurations(
      ctx.db,
      ctx.user.id,
    )

    const payload: z.infer<typeof listExportColumnsOutputSchema> = {
      columns: EXPORT_ENTRY_COLUMNS,
      configurations,
      ...(defaultConfiguration !== undefined ? { defaultConfiguration } : {}),
    }

    return jsonToolResult(payload)
  },
})
