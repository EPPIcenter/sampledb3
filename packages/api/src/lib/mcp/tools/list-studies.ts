import type { UserAttributionWire } from '@sampledb/contract/wire'
import { z } from 'zod'
import { getStudyById, listStudies } from '../../studies/study-read'
import { formatUserAttributionName } from '../../user-attribution'
import { resolveStudyByShortCode } from '../name-resolvers'
import { defineMcpTool, jsonToolResult } from '../types'

const DEFAULT_PAGE_LIMIT = 25
const MAX_PAGE_LIMIT = 50

const listStudiesInputSchema = z.object({
  search: z
    .string()
    .optional()
    .describe('Optional case-insensitive search across Study short code, title, lead person, or description.'),
  studyShortCode: z
    .string()
    .optional()
    .describe('Optional exact Study short code to resolve; fails with closest matches if unknown.'),
  page: z.number().int().min(1).default(1).describe('1-based page number (default 1).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_PAGE_LIMIT)
    .default(DEFAULT_PAGE_LIMIT)
    .describe(`Page size (default ${DEFAULT_PAGE_LIMIT}, max ${MAX_PAGE_LIMIT}).`),
})

const studyItemSchema = z.object({
  id: z.number(),
  shortCode: z.string(),
  title: z.string(),
  leadPerson: z.string(),
  isLongitudinal: z.boolean(),
  description: z.string().optional(),
  created: z.string().optional().describe('UTC timestamp when the Study was created.'),
  lastUpdated: z.string().optional().describe('UTC timestamp when the Study was last updated.'),
  createdBy: z
    .string()
    .optional()
    .describe('Name of the user who created the Study (omitted when not recorded).'),
  updatedBy: z
    .string()
    .optional()
    .describe('Name of the user who last updated the Study (omitted when not recorded).'),
})

const listStudiesOutputSchema = z.object({
  studies: z.array(studyItemSchema),
  pagination: z.object({
    page: z.number(),
    limit: z.number(),
    total: z.number(),
    totalPages: z.number(),
    hasMore: z.boolean(),
  }),
})

function mapStudyItem(row: {
  id: number
  shortCode: string
  title: string
  leadPerson: string
  isLongitudinal: boolean
  description: string | null
  created?: string | null
  lastUpdated?: string | null
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
}): z.infer<typeof studyItemSchema> {
  const createdBy = formatUserAttributionName(row.createdByUser)
  const updatedBy = formatUserAttributionName(row.updatedByUser)
  return {
    id: row.id,
    shortCode: row.shortCode,
    title: row.title,
    leadPerson: row.leadPerson,
    isLongitudinal: row.isLongitudinal,
    ...(row.description ? { description: row.description } : {}),
    ...(row.created ? { created: row.created } : {}),
    ...(row.lastUpdated ? { lastUpdated: row.lastUpdated } : {}),
    ...(createdBy ? { createdBy } : {}),
    ...(updatedBy ? { updatedBy } : {}),
  }
}

export const listStudiesTool = defineMcpTool({
  name: 'list_studies',
  title: 'List Studies',
  description:
    'List SampleDB Studies with their short codes, titles, and created/lastUpdated timestamps with createdBy/updatedBy user names when recorded. Supports substring search, pagination, or resolving one Study by exact studyShortCode (failing with closest matches if unknown). Older records have no recorded creator; when createdBy or updatedBy is omitted, report it as "not recorded" and do not guess.',
  access: 'read',
  inputSchema: listStudiesInputSchema,
  outputSchema: listStudiesOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const page = args.page
    const limit = Math.min(Math.max(1, args.limit), MAX_PAGE_LIMIT)

    if (args.studyShortCode !== undefined) {
      const resolved = await resolveStudyByShortCode(ctx.db, args.studyShortCode)
      const exactRow = await getStudyById(ctx.db, resolved.id)
      const studies = exactRow ? [mapStudyItem(exactRow)] : []
      const total = studies.length
      const payload: z.infer<typeof listStudiesOutputSchema> = {
        studies,
        pagination: {
          page: 1,
          limit: 1,
          total,
          totalPages: total,
          hasMore: false,
        },
      }
      return jsonToolResult(payload)
    }

    const search = args.search?.trim() || undefined
    const result = await listStudies(ctx.db, { search, page, limit })
    const payload: z.infer<typeof listStudiesOutputSchema> = {
      studies: result.studies.map(mapStudyItem),
      pagination: {
        page: result.pagination.page,
        limit: result.pagination.limit,
        total: result.pagination.total,
        totalPages: result.pagination.totalPages,
        hasMore: result.pagination.page < result.pagination.totalPages,
      },
    }

    return jsonToolResult(payload)
  },
})
