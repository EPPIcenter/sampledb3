import { z } from 'zod'
import {
  ACTIVITY_ACTOR_TYPES,
  ACTIVITY_CHANNELS,
  ACTIVITY_OUTCOMES,
  PUBLIC_ACTIVITY_CATEGORIES,
} from '@sampledb/contract/wire'
import { listActivityEvents, type ActivityTargetFilter } from '../../activity/query'
import {
  resolveCollectionsByName,
  resolveContainerByBarcode,
  resolvePersonByName,
  resolvePublicActivityAction,
  resolveStudyForActivityByShortCode,
} from '../name-resolvers'
import { defineMcpTool, jsonToolResult } from '../types'

const DEFAULT_PAGE_LIMIT = 20
const MAX_PAGE_LIMIT = 50

const listActivityInputSchema = z.object({
  person: z
    .string()
    .optional()
    .describe(
      'Optional person display name (active or deactivated user); fails with closest matches if unknown.',
    ),
  studyShortCode: z
    .string()
    .optional()
    .describe(
      'Optional Study short code (including deleted Studies whose short code was recorded in Activity); fails with closest matches if unknown.',
    ),
  collectionName: z
    .string()
    .optional()
    .describe(
      'Optional Collection name (micronix plate, cryovial box, box, bag, or Sheet, including deleted Collections recorded in Activity); fails with closest matches if unknown.',
    ),
  collectionType: z
    .enum(['micronix_plate', 'cryovial_box', 'box', 'bag', 'sheet'])
    .optional()
    .describe('Optional Collection type disambiguator when filtering by collectionName.'),
  containerBarcode: z
    .string()
    .optional()
    .describe(
      'Optional Container barcode (micronix or cryovial tube, including deleted tubes whose barcode was recorded); fails with closest matches if unknown.',
    ),
  category: z
    .enum(PUBLIC_ACTIVITY_CATEGORIES)
    .optional()
    .describe('Optional category filter: data, import, move, delete, or reference.'),
  action: z
    .string()
    .optional()
    .describe(
      'Optional dot-namespaced action (for example import.bulk_combined, scan_move.executed, container.updated); fails with closest matches if unknown.',
    ),
  dateFrom: z
    .string()
    .optional()
    .describe('Optional inclusive start date (YYYY-MM-DD) or UTC timestamp (YYYY-MM-DD HH:MM:SS).'),
  dateTo: z
    .string()
    .optional()
    .describe(
      'Optional inclusive end date (YYYY-MM-DD, covers the whole day) or UTC timestamp (YYYY-MM-DD HH:MM:SS).',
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

const listActivityOutputSchema = z.object({
  events: z.array(
    z.object({
      id: z.number(),
      occurredAt: z.string(),
      category: z.enum(PUBLIC_ACTIVITY_CATEGORIES),
      action: z.string(),
      outcome: z.enum(ACTIVITY_OUTCOMES),
      actor: z.object({
        type: z.enum(ACTIVITY_ACTOR_TYPES),
        name: z.string().optional(),
        deactivated: z.boolean().optional(),
      }),
      channel: z.enum(ACTIVITY_CHANNELS),
      connectedAppName: z.string().optional(),
      target: z
        .object({
          type: z.string().optional(),
          label: z.string().optional(),
        })
        .optional(),
      summary: z.record(z.string(), z.unknown()).optional(),
      redactedAt: z.string().optional(),
      count: z.number(),
    }),
  ),
  pagination: z.object({
    page: z.number(),
    limit: z.number(),
    total: z.number(),
    totalPages: z.number(),
    hasMore: z.boolean(),
  }),
  trackingStartedAt: z
    .string()
    .optional()
    .describe(
      'UTC timestamp when Activity tracking began. Events before this date were not recorded.',
    ),
})

export const listActivityTool = defineMcpTool({
  name: 'list_activity',
  title: 'List Activity',
  description:
    'Query the SampleDB Activity log (newest first) to answer who created, imported, moved, edited, or deleted records, or what happened to a Study, Collection, or Container barcode. Filter by person name, Study short code, Collection name, Container barcode, category, action, or date range (page default 20, max 50). If a Study, Collection, or Container barcode was deleted, falls back to matching its recorded Activity target label; unknown names fail with closest matches. Returns only data, import, move, delete, and reference events (never security, settings, or Connected app admin events) and identifies actors by name, never by email. For records created before trackingStartedAt, also check find_collections or list_studies for Record authorship.',
  access: 'read',
  inputSchema: listActivityInputSchema,
  outputSchema: listActivityOutputSchema,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
  },
  handler: async (args, ctx) => {
    const [resolvedPerson, resolvedStudy, resolvedCollections, resolvedContainer] =
      await Promise.all([
        args.person !== undefined ? resolvePersonByName(ctx.db, args.person) : undefined,
        args.studyShortCode !== undefined
          ? resolveStudyForActivityByShortCode(ctx.db, args.studyShortCode)
          : undefined,
        args.collectionName !== undefined
          ? resolveCollectionsByName(ctx.db, args.collectionName, args.collectionType)
          : undefined,
        args.containerBarcode !== undefined
          ? resolveContainerByBarcode(ctx.db, args.containerBarcode)
          : undefined,
      ])

    const resolvedAction =
      args.action !== undefined ? resolvePublicActivityAction(args.action) : undefined

    const targetGroups: ActivityTargetFilter[][] = []
    const exactTargetLabels: Array<{ entityTypes: readonly string[]; label: string }> = []

    if (resolvedStudy?.kind === 'historical') {
      if (resolvedStudy.studyIds.length > 0) {
        targetGroups.push(
          resolvedStudy.studyIds.map((id) => ({ entityType: 'study', entityId: id })),
        )
      } else {
        exactTargetLabels.push({ entityTypes: ['study'], label: resolvedStudy.shortCode })
      }
    }

    if (resolvedCollections?.kind === 'live' && resolvedCollections.collections.length > 0) {
      targetGroups.push(
        resolvedCollections.collections.map((c) => ({ entityType: c.type, entityId: String(c.id) })),
      )
    } else if (resolvedCollections?.kind === 'historical') {
      if (resolvedCollections.targets.length > 0) {
        targetGroups.push(resolvedCollections.targets)
      } else {
        exactTargetLabels.push({
          entityTypes: resolvedCollections.entityTypes,
          label: resolvedCollections.name,
        })
      }
    }

    if (resolvedContainer?.kind === 'live') {
      targetGroups.push(
        resolvedContainer.containerIds.map((id) => ({
          entityType: 'container',
          entityId: String(id),
        })),
      )
    } else if (resolvedContainer?.kind === 'historical') {
      exactTargetLabels.push({
        entityTypes: ['container'],
        label: resolvedContainer.barcode,
      })
    }

    // MCP never returns admin-only categories (security, settings, connected_app), even for admins.
    const result = await listActivityEvents(ctx.db, {
      allowAdminCategories: false,
      page: args.page,
      limit: Math.min(Math.max(1, args.limit), MAX_PAGE_LIMIT),
      maxLimit: MAX_PAGE_LIMIT,
      ...(resolvedPerson
        ? {
            actorUserIdsOrName: {
              userIds: resolvedPerson.userIds,
              exactName: resolvedPerson.name,
            },
          }
        : {}),
      ...(resolvedStudy?.kind === 'live' ? { studyId: resolvedStudy.study.id } : {}),
      ...(targetGroups.length > 0 ? { targetGroups } : {}),
      ...(exactTargetLabels.length > 0 ? { exactTargetLabels } : {}),
      ...(args.category ? { categories: [args.category] } : {}),
      ...(resolvedAction ? { actions: [resolvedAction] } : {}),
      ...(args.dateFrom ? { dateFrom: args.dateFrom } : {}),
      ...(args.dateTo ? { dateTo: args.dateTo } : {}),
    })

    const payload = {
      events: result.events.map((e) => ({
        id: e.id,
        occurredAt: e.occurredAt,
        category: e.category as (typeof PUBLIC_ACTIVITY_CATEGORIES)[number],
        action: e.action,
        outcome: e.outcome,
        actor: {
          type: e.actor.type,
          ...(e.actor.name ? { name: e.actor.name } : {}),
          ...(e.actor.deactivated ? { deactivated: true } : {}),
        },
        channel: e.channel,
        ...(e.connectedApp?.name ? { connectedAppName: e.connectedApp.name } : {}),
        ...(e.target && (e.target.type || e.target.label)
          ? {
              target: {
                ...(e.target.type ? { type: e.target.type } : {}),
                ...(e.target.label ? { label: e.target.label } : {}),
              },
            }
          : {}),
        ...(e.summary ? { summary: e.summary } : {}),
        ...(e.redactedAt ? { redactedAt: e.redactedAt } : {}),
        count: e.count,
      })),
      pagination: result.pagination,
      ...(result.trackingStartedAt ? { trackingStartedAt: result.trackingStartedAt } : {}),
    }

    return jsonToolResult(payload)
  },
})
