import { z } from 'zod'
import {
  proposeChanges,
  proposeChangesOperationsArraySchema,
} from '../change-plans'
import { defineMcpTool, jsonToolResult } from '../types'

const proposeChangesInputSchema = z.object({
  operations: proposeChangesOperationsArraySchema.describe(
    'Ordered list of typed write operations: archive_containers, move_containers, update_containers, or create_control_batch. Validated without writing operational data.',
  ),
})

const proposeChangesOutputSchema = z.object({
  planId: z.string().optional(),
  canApply: z.boolean(),
  expiresAt: z.string().optional(),
  expiresInSeconds: z.number().int().optional(),
  diff: z.object({
    totalChanges: z.number().int(),
    groups: z.array(
      z.object({
        op: z.enum([
          'archive_containers',
          'move_containers',
          'update_containers',
          'create_control_batch',
        ]),
        count: z.number().int(),
        items: z.array(z.record(z.string(), z.unknown())),
      }),
    ),
  }),
  conflicts: z.array(
    z.object({
      operationIndex: z.number().int(),
      op: z.enum([
        'archive_containers',
        'move_containers',
        'update_containers',
        'create_control_batch',
      ]),
      target: z.string().optional(),
      code: z.string(),
      message: z.string(),
      suggestions: z.array(z.string()).optional(),
    }),
  ),
})

export const proposeChangesTool = defineMcpTool({
  name: 'propose_changes',
  title: 'Propose Changes',
  description:
    'Validate a batch of typed SampleDB write operations (archive_containers, move_containers, update_containers, create_control_batch) without writing operational data. Returns a readable diff grouped by operation kind with counts, any conflicts, and—when valid—a short-lived planId bound to your user account and Connected app. Show the full diff to the user and get explicit approval before calling apply_changes(planId).',
  access: 'write',
  inputSchema: proposeChangesInputSchema,
  outputSchema: proposeChangesOutputSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  handler: async (args, ctx) => {
    const result = await proposeChanges(ctx, args.operations)
    return jsonToolResult(result)
  },
})
