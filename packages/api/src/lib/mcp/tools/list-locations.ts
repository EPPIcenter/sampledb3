import { z } from 'zod'
import { listLocationTree, type LocationTreeNode } from '../../locations/location-read'
import { resolveLocationByPath } from '../name-resolvers'
import { defineMcpTool } from '../types'

const DEFAULT_LOCATION_LIMIT = 100
const MAX_LOCATION_LIMIT = 200

const listLocationsInputSchema = z.object({
  locationPath: z
    .string()
    .optional()
    .describe(
      'Optional Location path (e.g. "Freezer 1 → Shelf A" or "Freezer 1 -> Shelf A") to return only that Location and its descendants; fails with closest matches if unknown.',
    ),
  search: z
    .string()
    .optional()
    .describe('Optional multi-word search across Location name, path, storage type, and description.'),
  canContainCollectionsOnly: z
    .boolean()
    .optional()
    .describe('When true, return only Locations that can directly hold Collections.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LOCATION_LIMIT)
    .default(DEFAULT_LOCATION_LIMIT)
    .describe(`Maximum number of Location nodes returned (default ${DEFAULT_LOCATION_LIMIT}, max ${MAX_LOCATION_LIMIT}).`),
})

const locationTreeNodeSchema: z.ZodType<LocationTreeNode> = z.lazy(() =>
  z.object({
    id: z.number(),
    name: z.string(),
    path: z.string(),
    canContainCollections: z.boolean(),
    storageType: z.string().optional(),
    description: z.string().optional(),
    hasMoreChildren: z.boolean().optional(),
    children: z.array(locationTreeNodeSchema),
  }),
)

const listLocationsOutputSchema = z.object({
  locations: z.array(locationTreeNodeSchema),
  total: z.number(),
  returned: z.number(),
  truncated: z.boolean(),
})

export const listLocationsTool = defineMcpTool({
  name: 'list_locations',
  title: 'List Locations',
  description:
    'Return the SampleDB Location tree with ids, canonical paths, storage types, and whether each Location can hold Collections. Breadth-first capped for large hierarchies; pass locationPath to inspect a subtree.',
  access: 'read',
  inputSchema: listLocationsInputSchema,
  outputSchema: listLocationsOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const limit = Math.min(Math.max(1, args.limit), MAX_LOCATION_LIMIT)

    const rootLocation =
      args.locationPath !== undefined
        ? await resolveLocationByPath(ctx.db, args.locationPath)
        : undefined

    const payload = await listLocationTree(ctx.db, {
      rootLocationId: rootLocation?.id,
      search: args.search?.trim() || undefined,
      canContainCollectionsOnly: args.canContainCollectionsOnly,
      limit,
    })

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    }
  },
})
