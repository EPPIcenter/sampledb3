import { z } from 'zod'
import { getReferenceDataCatalog } from '../../reference-data'
import { resolveSpecimenTypeByName, resolveTagByName } from '../name-resolvers'
import { defineMcpTool } from '../types'

const DEFAULT_SECTION_LIMIT = 100
const MAX_SECTION_LIMIT = 200

const listReferenceDataInputSchema = z.object({
  specimenType: z
    .string()
    .optional()
    .describe('Optional exact specimen type name to look up; fails with closest matches if unknown.'),
  tag: z
    .string()
    .optional()
    .describe('Optional exact Tag name to look up; fails with closest matches if unknown.'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_SECTION_LIMIT)
    .default(DEFAULT_SECTION_LIMIT)
    .describe(`Max items returned per Reference data list (default ${DEFAULT_SECTION_LIMIT}, max ${MAX_SECTION_LIMIT}).`),
})

const countSummarySchema = z.object({
  total: z.number(),
  returned: z.number(),
  truncated: z.boolean(),
})

const listReferenceDataOutputSchema = z.object({
  specimenTypes: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      allowedContainerTypes: z.array(z.string()),
    }),
  ),
  units: z.array(
    z.object({
      id: z.number(),
      symbol: z.string(),
      name: z.string(),
      category: z.string(),
    }),
  ),
  tags: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
    }),
  ),
  storageTypes: z.array(
    z.object({
      id: z.number(),
      name: z.string(),
      description: z.string().optional(),
    }),
  ),
  containerTypes: z.array(
    z.object({
      type: z.string(),
      allowedUnits: z.array(
        z.object({
          id: z.number(),
          symbol: z.string(),
          name: z.string(),
          category: z.string(),
        }),
      ),
      defaultUnit: z.string().optional(),
      defaultTotalQuantity: z.number().optional(),
      defaultRemainingQuantity: z.number().optional(),
    }),
  ),
  counts: z.object({
    specimenTypes: countSummarySchema,
    units: countSummarySchema,
    tags: countSummarySchema,
    storageTypes: countSummarySchema,
  }),
})

function capList<T>(items: readonly T[], limit: number): {
  items: T[]
  summary: { total: number; returned: number; truncated: boolean }
} {
  const sliced = items.slice(0, limit)
  return {
    items: sliced,
    summary: {
      total: items.length,
      returned: sliced.length,
      truncated: sliced.length < items.length,
    },
  }
}

export const listReferenceDataTool = defineMcpTool({
  name: 'list_reference_data',
  title: 'List Reference Data',
  description:
    'Return SampleDB Reference data: specimen types (with allowed container types), units, Tags, storage types, and container types with their allowed and default units. Optionally validates a specific specimenType or tag name (failing with closest matches if unknown).',
  access: 'read',
  inputSchema: listReferenceDataInputSchema,
  outputSchema: listReferenceDataOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const limit = Math.min(Math.max(1, args.limit), MAX_SECTION_LIMIT)

    const resolvedSpecimenType =
      args.specimenType !== undefined
        ? await resolveSpecimenTypeByName(ctx.db, args.specimenType)
        : undefined
    const resolvedTag =
      args.tag !== undefined ? await resolveTagByName(ctx.db, args.tag) : undefined

    const catalog = await getReferenceDataCatalog(ctx.db)

    const filteredSpecimenTypes = resolvedSpecimenType
      ? catalog.specimenTypes.filter((item) => item.id === resolvedSpecimenType.id)
      : catalog.specimenTypes
    const filteredTags = resolvedTag
      ? catalog.tags.filter((item) => item.id === resolvedTag.id)
      : catalog.tags

    const specimenTypes = capList(filteredSpecimenTypes, limit)
    const units = capList(catalog.units, limit)
    const tags = capList(filteredTags, limit)
    const storageTypes = capList(catalog.storageTypes, limit)

    const payload: z.infer<typeof listReferenceDataOutputSchema> = {
      specimenTypes: specimenTypes.items,
      units: units.items,
      tags: tags.items,
      storageTypes: storageTypes.items,
      containerTypes: catalog.containerTypes,
      counts: {
        specimenTypes: specimenTypes.summary,
        units: units.summary,
        tags: tags.summary,
        storageTypes: storageTypes.summary,
      },
    }

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    }
  },
})
