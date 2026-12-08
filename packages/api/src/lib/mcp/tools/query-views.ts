import { z } from 'zod'
import {
  CURATED_READ_ONLY_VIEWS,
  DEFAULT_INLINE_QUERY_ROWS,
  MAX_INLINE_QUERY_ROWS,
  MAX_QUERY_ROWS,
  runReadOnlyViewQuery,
} from '../read-only-query'
import { defineMcpTool, jsonToolResult } from '../types'

const queryViewsInputSchema = z.object({
  sql: z
    .string()
    .min(1)
    .describe(
      `Single read-only SQLite SELECT (or WITH ... SELECT) query referencing only curated views: ${CURATED_READ_ONLY_VIEWS.join(', ')}.`,
    ),
  inlineLimit: z
    .number()
    .int()
    .min(1)
    .max(MAX_INLINE_QUERY_ROWS)
    .default(DEFAULT_INLINE_QUERY_ROWS)
    .describe(
      `Maximum rows returned inline (default ${DEFAULT_INLINE_QUERY_ROWS}, max ${MAX_INLINE_QUERY_ROWS}). Larger results (up to ${MAX_QUERY_ROWS} rows) are returned as a short-lived downloadUrl.`,
    ),
  downloadFormat: z
    .enum(['csv', 'json'])
    .default('csv')
    .describe('Format for the downloadUrl file when results exceed inlineLimit (default "csv").'),
})

const queryRowValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])

const queryViewsOutputSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.record(z.string(), queryRowValueSchema)),
  rowCount: z.number().int(),
  returned: z.number().int(),
  truncated: z.boolean(),
  rowCapReached: z.boolean(),
  durationMs: z.number().int(),
  referencedViews: z.array(z.enum(CURATED_READ_ONLY_VIEWS)),
  downloadUrl: z.string().optional(),
  fileName: z.string().optional(),
  expiresAt: z.string().optional(),
  expiresInSeconds: z.number().int().optional(),
})

export const queryViewsTool = defineMcpTool({
  name: 'query_views',
  title: 'Run Read-Only Query Over Curated Views',
  description:
    `Run a read-only SQLite SELECT query over SampleDB's curated non-sensitive views (${CURATED_READ_ONLY_VIEWS.join(', ')}) when no dedicated lookup or export tool covers the question. Enforces read-only SQLite execution in an isolated subprocess, single SELECT statement, view allowlist (raw tables, credentials, emails, tokens, and admin-only Activity categories are excluded), a 5-second timeout, and a ${MAX_QUERY_ROWS}-row cap. Results exceeding inlineLimit return a short-lived downloadUrl (CSV or JSON). Every query is logged with the acting user's ID and Connected app.`,
  access: 'read',
  inputSchema: queryViewsInputSchema,
  outputSchema: queryViewsOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const result = await runReadOnlyViewQuery(ctx, {
      sql: args.sql,
      inlineLimit: args.inlineLimit,
      downloadFormat: args.downloadFormat,
    })

    // Omit null cell properties in inline structuredContent rows so MCP wire JSON matches
    // omitOnWireMiddleware (ADR 0005) cleanly, while CSV/JSON downloads keep full columns.
    const wireRows = result.rows.map((row) => {
      const cleaned: Record<string, string | number | boolean> = {}
      for (const [k, v] of Object.entries(row)) {
        if (v !== null) cleaned[k] = v
      }
      return cleaned
    })

    return jsonToolResult({
      ...result,
      rows: wireRows,
    })
  },
})
