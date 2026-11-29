import { z } from 'zod'
import { listStudies } from '../../studies/study-read'
import { resolveStudyByShortCode } from '../name-resolvers'
import { defineMcpTool } from '../types'

const DEFAULT_PAGE_LIMIT = 25
const MAX_PAGE_LIMIT = 50

const listStudiesInputSchema = z.object({
  search: z
    .string()
    .optional()
    .describe('Optional case-insensitive search across Study short code, title, lead person, or description.'),
  shortCode: z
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
}): z.infer<typeof studyItemSchema> {
  return {
    id: row.id,
    shortCode: row.shortCode,
    title: row.title,
    leadPerson: row.leadPerson,
    isLongitudinal: row.isLongitudinal,
    ...(row.description ? { description: row.description } : {}),
  }
}

export const listStudiesTool = defineMcpTool({
  name: 'list_studies',
  title: 'List Studies',
  description:
    'List SampleDB Studies with their short codes and titles. Supports substring search, pagination, or resolving one Study by exact shortCode (failing with closest matches if unknown).',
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

    if (args.shortCode !== undefined) {
      const resolved = await resolveStudyByShortCode(ctx.db, args.shortCode)
      const result = await listStudies(ctx.db, {
        search: resolved.shortCode,
        page: 1,
        limit: MAX_PAGE_LIMIT,
      })
      const exactRow = result.studies.find((row) => row.id === resolved.id)
      const studies = exactRow
        ? [mapStudyItem(exactRow)]
        : [{ id: resolved.id, shortCode: resolved.shortCode, title: resolved.title, leadPerson: '', isLongitudinal: false }]
      const payload: z.infer<typeof listStudiesOutputSchema> = {
        studies,
        pagination: {
          page: 1,
          limit: 1,
          total: 1,
          totalPages: 1,
          hasMore: false,
        },
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        structuredContent: payload,
      }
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

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      structuredContent: payload,
    }
  },
})
