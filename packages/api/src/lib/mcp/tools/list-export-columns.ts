import { EXPORT_ENTRY_COLUMNS } from '@sampledb/contract'
import { z } from 'zod'
import type { Database } from '../../../db/client'
import {
  getPersonalExportConfigurations,
  getSharedExportConfigurations,
} from '../../settings'
import { defineMcpTool } from '../types'

export interface EffectiveExportConfiguration {
  name: string
  columns: string[]
  isDefault: boolean
  scope: 'shared' | 'personal'
}

/**
 * Load shared and personal Export configurations for a user, mirroring
 * `getExportConfigurations` / `getDefaultExportConfiguration`: a personal
 * default clears `isDefault` on shared configurations.
 */
export async function listEffectiveExportConfigurations(
  db: Database,
  userId: number,
): Promise<{
  configurations: EffectiveExportConfiguration[]
  defaultConfiguration?: string
}> {
  const [sharedConfigs, personalConfigs] = await Promise.all([
    getSharedExportConfigurations(db),
    getPersonalExportConfigurations(db, userId),
  ])

  const sharedList = sharedConfigs?.configurations ?? []
  const personalList = personalConfigs?.configurations ?? []
  const hasPersonalDefault = personalList.some((c) => c.isDefault === true)

  const configurations: EffectiveExportConfiguration[] = [
    ...sharedList.map((c) => ({
      name: c.name,
      columns: c.columns,
      isDefault: hasPersonalDefault ? false : c.isDefault === true,
      scope: 'shared' as const,
    })),
    ...personalList.map((c) => ({
      name: c.name,
      columns: c.columns,
      isDefault: c.isDefault === true,
      scope: 'personal' as const,
    })),
  ]

  const defaultConfig = configurations.find((c) => c.isDefault)
  return {
    configurations,
    ...(defaultConfig ? { defaultConfiguration: defaultConfig.name } : {}),
  }
}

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
    'Return the available Container export columns with their kinds (identifier, numeric, date, timestamp, text) and the signed-in user Export configurations (shared and personal, indicating the default).',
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

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    }
  },
})
