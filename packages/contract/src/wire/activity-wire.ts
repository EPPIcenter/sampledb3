import { z } from 'zod'
import { userAttributionWireSchema } from './container-wire'

export const ACTIVITY_CATEGORIES = [
  'data',
  'import',
  'move',
  'delete',
  'reference',
  'security',
  'settings',
  'connected_app',
] as const

export const PUBLIC_ACTIVITY_CATEGORIES = [
  'data',
  'import',
  'move',
  'delete',
  'reference',
] as const

export const ADMIN_ONLY_ACTIVITY_CATEGORIES = [
  'security',
  'settings',
  'connected_app',
] as const

export const activityCategorySchema = z.enum(ACTIVITY_CATEGORIES)
export type ActivityCategoryWire = z.infer<typeof activityCategorySchema>

export const publicActivityCategorySchema = z.enum(PUBLIC_ACTIVITY_CATEGORIES)
export type PublicActivityCategoryWire = z.infer<typeof publicActivityCategorySchema>

export const ACTIVITY_OUTCOMES = ['succeeded', 'partial', 'failed', 'denied'] as const
export const activityOutcomeSchema = z.enum(ACTIVITY_OUTCOMES)
export type ActivityOutcomeWire = z.infer<typeof activityOutcomeSchema>

export const ACTIVITY_ACTOR_TYPES = ['user', 'system', 'anonymous'] as const
export const activityActorTypeSchema = z.enum(ACTIVITY_ACTOR_TYPES)
export type ActivityActorTypeWire = z.infer<typeof activityActorTypeSchema>

export const ACTIVITY_ACTOR_ROLES = ['admin', 'member', 'viewer'] as const
export const activityActorRoleSchema = z.enum(ACTIVITY_ACTOR_ROLES)
export type ActivityActorRoleWire = z.infer<typeof activityActorRoleSchema>

export const ACTIVITY_CHANNELS = ['web', 'mcp', 'transfer', 'system'] as const
export const activityChannelSchema = z.enum(ACTIVITY_CHANNELS)
export type ActivityChannelWire = z.infer<typeof activityChannelSchema>

/**
 * Resolved actor on the wire. Always identified by name (never email).
 * Optional keys are omitted when unset (ADR 0005).
 */
export const activityActorWireSchema = z
  .object({
    type: activityActorTypeSchema,
    id: z.number().int().positive().optional(),
    name: z.string().optional(),
    role: activityActorRoleSchema.optional(),
    deactivated: z.boolean().optional(),
  })
  .strict()

export type ActivityActorWire = z.infer<typeof activityActorWireSchema>

/** Connected app snapshot on the wire when an event happened through a Connected app. */
export const activityConnectedAppWireSchema = z
  .object({
    id: z.string().min(1).optional(),
    name: z.string().min(1),
  })
  .strict()

export type ActivityConnectedAppWire = z.infer<typeof activityConnectedAppWireSchema>

/** Primary target snapshot on the wire. */
export const activityTargetWireSchema = z
  .object({
    type: z.string().min(1).optional(),
    id: z.string().min(1).optional(),
    label: z.string().optional(),
  })
  .strict()

export type ActivityTargetWire = z.infer<typeof activityTargetWireSchema>

/** Single Activity event on the wire (ADR 0005, ADR 0013). */
export const activityEventWireSchema = z
  .object({
    id: z.number().int().positive(),
    occurredAt: z.string(),
    category: activityCategorySchema,
    action: z.string().min(1),
    outcome: activityOutcomeSchema,
    actor: activityActorWireSchema,
    channel: activityChannelSchema,
    connectedApp: activityConnectedAppWireSchema.optional(),
    target: activityTargetWireSchema.optional(),
    requestId: z.string().optional(),
    summary: z.record(z.string(), z.unknown()).optional(),
    redactedAt: z.string().optional(),
    redactedByUser: userAttributionWireSchema.optional(),
    /** Admin-only flag computed from the action registry's `freeTextFields` and event summary; omitted for non-admins (ADR 0005). */
    redactable: z.boolean().optional(),
    count: z.number().int().positive(),
    relations: z.array(z.string().min(1)).optional(),
  })
  .strict()

export type ActivityEventWire = z.infer<typeof activityEventWireSchema>

export const activityPaginationWireSchema = z
  .object({
    page: z.number().int().positive(),
    limit: z.number().int().positive(),
    total: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative(),
    hasMore: z.boolean(),
  })
  .strict()

export type ActivityPaginationWire = z.infer<typeof activityPaginationWireSchema>

/** Response shape for `GET /api/activity`. */
export const activityListWireSchema = z
  .object({
    events: z.array(activityEventWireSchema),
    pagination: activityPaginationWireSchema,
    trackingStartedAt: z.string().optional(),
  })
  .strict()

export type ActivityListWire = z.infer<typeof activityListWireSchema>

export function parseActivityListWire(body: unknown): ActivityListWire {
  return activityListWireSchema.parse(body)
}

/** Response shape for `GET /api/activity/records/:type/:id`. */
export const recordHistoryWireSchema = z
  .object({
    record: z
      .object({
        type: z.string().min(1),
        id: z.string().min(1),
        createdAt: z.string().optional(),
      })
      .strict(),
    events: z.array(activityEventWireSchema),
    pagination: activityPaginationWireSchema,
    trackingStartedAt: z.string().optional(),
    createdBeforeTracking: z.boolean(),
  })
  .strict()

export type RecordHistoryWire = z.infer<typeof recordHistoryWireSchema>

export function parseRecordHistoryWire(body: unknown): RecordHistoryWire {
  return recordHistoryWireSchema.parse(body)
}

/** Response shape for `GET /api/activity/recent`. */
export const recentActivityWireSchema = z
  .object({
    events: z.array(activityEventWireSchema),
    trackingStartedAt: z.string().optional(),
  })
  .strict()

export type RecentActivityWire = z.infer<typeof recentActivityWireSchema>

export function parseRecentActivityWire(body: unknown): RecentActivityWire {
  return recentActivityWireSchema.parse(body)
}

/** Response shape for `POST /api/activity/:id/redact`. */
export const activityRedactionWireSchema = z
  .object({
    event: z
      .object({
        id: z.number().int().positive(),
        action: z.string().min(1),
        category: activityCategorySchema,
        redactedAt: z.string(),
        redactedByUser: userAttributionWireSchema.optional(),
        summary: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    redactedFields: z.array(z.string().min(1)),
    redactionEventId: z.number().int().positive(),
  })
  .strict()

export type ActivityRedactionWire = z.infer<typeof activityRedactionWireSchema>

export function parseActivityRedactionWire(body: unknown): ActivityRedactionWire {
  return activityRedactionWireSchema.parse(body)
}
