import { z } from 'zod'
import { applyChanges } from '../change-plans'
import { defineMcpTool, jsonToolResult, REQUIRE_USER_INTERACTION_META } from '../types'

const applyChangesInputSchema = z.object({
  planId: z
    .string()
    .min(1)
    .describe(
      'The planId returned by propose_changes for a valid plan proposed by your user account and Connected app.',
    ),
})

const applyChangesOutputSchema = z.object({
  planId: z.string(),
  applied: z.boolean(),
  appliedAt: z.string(),
  summary: z.object({
    archivedCount: z.number().int(),
    movedCount: z.number().int(),
    updatedCount: z.number().int(),
    controlBatchesCreated: z.array(
      z.object({
        id: z.number().int(),
        name: z.string(),
        definitionName: z.string(),
        batchDate: z.string().optional(),
      }),
    ),
  }),
})

export const applyChangesTool = defineMcpTool({
  name: 'apply_changes',
  title: 'Apply Proposed Changes',
  description:
    'Execute a previously proposed change plan (from propose_changes) in one atomic transaction and record Activity events attributed to your user account. Refuses plans that are stale (underlying data changed since propose_changes), expired, already applied, or created by a different user or Connected app.',
  access: 'write',
  inputSchema: applyChangesInputSchema,
  outputSchema: applyChangesOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: false,
  },
  _meta: REQUIRE_USER_INTERACTION_META,
  handler: async (args, ctx) => {
    const result = await applyChanges(ctx, args.planId)
    return jsonToolResult(result)
  },
})
