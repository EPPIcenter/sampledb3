import { archiveReasonSchema } from '@sampledb/contract'
import { containerLastPlacementWireSchema } from '@sampledb/contract/wire'
import { z } from 'zod'
import { searchUnified } from '../../search/unified-search'
import { loadArchivedContainerMarkers } from '../archived-container-markers'
import { defineMcpTool, jsonToolResult } from '../types'

const DEFAULT_SEARCH_LIMIT = 25
const MAX_SEARCH_LIMIT = 50

const COLLECTION_SUBTYPES = new Set<string>([
  'micronix_plate',
  'cryovial_box',
  'box',
  'bag',
  'control_batch',
])

const SEARCH_TYPES = [
  'all',
  'specimen',
  'container',
  'study',
  'subject',
  'collection',
  'micronix_plate',
  'cryovial_box',
  'box',
  'bag',
  'control_batch',
] as const

const searchInputSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, 'Query is required')
    .describe('Partial identifier, name, barcode, or numeric id to search for.'),
  type: z
    .enum(SEARCH_TYPES)
    .default('all')
    .describe('Optional entity type filter (defaults to "all", matching the web app search).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SEARCH_LIMIT)
    .default(DEFAULT_SEARCH_LIMIT)
    .describe(`Maximum number of results returned (default ${DEFAULT_SEARCH_LIMIT}, max ${MAX_SEARCH_LIMIT}).`),
})

const searchOutputSchema = z.object({
  query: z.string(),
  type: z.enum(SEARCH_TYPES),
  results: z.array(
    z.object({
      type: z.string(),
      id: z.number(),
      title: z.string(),
      subtitle: z.string(),
      name: z.string().optional(),
      barcode: z.string().optional(),
      locationPath: z.string().optional(),
      archived: z
        .literal(true)
        .optional()
        .describe('Present on an Archived container: it has left storage and has no Collection or Location.'),
      archivedAt: z.string().optional().describe('When the Archived container was archived (UTC).'),
      archiveReason: archiveReasonSchema.optional(),
      lastPlacement: containerLastPlacementWireSchema
        .optional()
        .describe('Where the Archived container was stored when it was archived (a snapshot).'),
    }),
  ),
  count: z.number(),
  total: z.number(),
  truncated: z.boolean(),
})

export const searchTool = defineMcpTool({
  name: 'search',
  title: 'Search SampleDB',
  description:
    'Run the same unified search the SampleDB web app uses across Studies, Subjects, Specimens, Containers, and Collections from a partial identifier, name, barcode, or numeric id. Archived containers are included and marked archived: true with archivedAt, archiveReason, and lastPlacement (their last Collection, position, and Location path); they are no longer in storage.',
  access: 'read',
  inputSchema: searchInputSchema,
  outputSchema: searchOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const type = args.type
    const limit = Math.min(Math.max(1, args.limit), MAX_SEARCH_LIMIT)
    const response = await searchUnified(ctx.db, args.query, type)
    const filteredResults = COLLECTION_SUBTYPES.has(type)
      ? response.results.filter((r) => r.type === type)
      : response.results
    const sliced = filteredResults.slice(0, limit)
    const archivedMarkers = await loadArchivedContainerMarkers(
      ctx.db,
      sliced.filter((r) => r.type === 'container').map((r) => r.id),
    )

    const payload: z.infer<typeof searchOutputSchema> = {
      query: response.query,
      type,
      results: sliced.map((r) => ({
        type: r.type,
        id: r.id,
        title: r.title,
        subtitle: r.subtitle,
        ...(r.name ? { name: r.name } : {}),
        ...(r.barcode ? { barcode: r.barcode } : {}),
        ...(r.locationPath ? { locationPath: r.locationPath } : {}),
        ...(r.type === 'container' ? archivedMarkers.get(r.id) : undefined),
      })),
      count: sliced.length,
      total: filteredResults.length,
      truncated: sliced.length < filteredResults.length,
    }

    return jsonToolResult(payload)
  },
})
