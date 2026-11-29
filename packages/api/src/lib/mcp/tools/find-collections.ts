import { z } from 'zod'
import { findCollections } from '../../collections/collection-list'
import { resolveLocationByPath } from '../name-resolvers'
import { defineMcpTool, jsonToolResult } from '../types'

const DEFAULT_PAGE_LIMIT = 25
const MAX_PAGE_LIMIT = 50

const findCollectionsInputSchema = z.object({
  query: z
    .string()
    .optional()
    .describe('Optional case-insensitive substring matching Collection name or barcode.'),
  type: z
    .enum(['micronix_plate', 'cryovial_box', 'box', 'bag', 'sheet'])
    .optional()
    .describe('Optional Collection type filter.'),
  locationPath: z
    .string()
    .optional()
    .describe(
      'Optional Location path to filter Collections stored at that Location or any descendant Location; fails with closest matches if unknown.',
    ),
  page: z.number().int().min(1).default(1).describe('1-based page number (default 1).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_LIMIT)
    .default(DEFAULT_PAGE_LIMIT)
    .describe(`Page size (default ${DEFAULT_PAGE_LIMIT}, max ${MAX_PAGE_LIMIT}).`),
})

const findCollectionsOutputSchema = z.object({
  collections: z.array(
    z.object({
      id: z.number(),
      type: z.enum(['micronix_plate', 'cryovial_box', 'box', 'bag', 'sheet']),
      name: z.string(),
      barcode: z.string().optional(),
      locationPath: z.string().optional(),
      parentCollection: z
        .object({
          type: z.enum(['box', 'bag']),
          id: z.number(),
          name: z.string(),
        })
        .optional(),
      containerCount: z
        .number()
        .describe(
          'Total Containers held by this Collection: tubes and static wells on a micronix plate, tubes in a cryovial box, paper Containers across all Sheets in a box or bag, or papers on a Sheet.',
        ),
      sheetCount: z
        .number()
        .optional()
        .describe('Number of Sheets in a box or bag (omitted for plates, cryovial boxes, and sheets).'),
      capacity: z
        .number()
        .optional()
        .describe(
          'Grid capacity (96 for micronix plates, 100 for cryovial boxes; omitted for boxes, bags, and sheets).',
        ),
      created: z.string().optional().describe('UTC timestamp when the Collection was created.'),
      lastUpdated: z.string().optional().describe('UTC timestamp when the Collection was last updated.'),
      createdBy: z
        .string()
        .optional()
        .describe('Name of the user who created the Collection (omitted when not recorded).'),
      updatedBy: z
        .string()
        .optional()
        .describe('Name of the user who last updated the Collection (omitted when not recorded).'),
    }),
  ),
  pagination: z.object({
    page: z.number(),
    limit: z.number(),
    total: z.number(),
    totalPages: z.number(),
    hasMore: z.boolean(),
  }),
})

export const findCollectionsTool = defineMcpTool({
  name: 'find_collections',
  title: 'Find Collections',
  description:
    'Find SampleDB Collections (micronix plates, cryovial boxes, paper boxes, bags, and sheets) by name or barcode, optionally filtered by type or Location path. Returns type, Location path, containerCount (papers across all Sheets for boxes/bags), sheetCount (for boxes/bags), plate/box capacity, and created/lastUpdated timestamps with createdBy/updatedBy user names when recorded. Older records have no recorded creator; when createdBy or updatedBy is omitted, report it as "not recorded" and do not guess.',
  access: 'read',
  inputSchema: findCollectionsInputSchema,
  outputSchema: findCollectionsOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const resolvedLocation =
      args.locationPath !== undefined
        ? await resolveLocationByPath(ctx.db, args.locationPath)
        : undefined

    const payload = await findCollections(ctx.db, {
      query: args.query,
      type: args.type,
      locationId: resolvedLocation?.id,
      page: args.page,
      limit: Math.min(Math.max(1, args.limit), MAX_PAGE_LIMIT),
    })

    return jsonToolResult(payload)
  },
})
