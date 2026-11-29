import { Hono } from 'hono'
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_CHANNELS,
  ACTIVITY_OUTCOMES,
  type ActivityCategoryWire,
  type ActivityChannelWire,
  type ActivityOutcomeWire,
  type RecentActivityWire,
} from '@sampledb/contract/wire'
import type { Database } from '../db/client'
import { createAuthMiddleware } from '../middleware/auth'
import { ValidationError, handleRouteError } from '../lib/error-handler'
import {
  DEFAULT_ACTIVITY_PAGE_SIZE,
  DEFAULT_RECORD_HISTORY_PAGE_SIZE,
  MAX_ACTIVITY_PAGE_SIZE,
  getRecordHistory,
  isValidActivityEntityType,
  listActivityEvents,
} from '../lib/activity/query'
import { registerActivityRedactionRoutes } from './activity-redaction'

/** Upper bound for GET /activity/recent?limit=. */
const MAX_RECENT_ACTIVITY = 50

function parsePositiveIntParam(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  if (!/^\d+$/.test(raw.trim())) {
    throw new ValidationError(`Invalid ${name}: expected a positive integer`)
  }
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ValidationError(`Invalid ${name}: expected a positive integer`)
  }
  return value
}

function parseCsvEnumParam<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  name: string,
): T[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const allowedSet = new Set<string>(allowed)
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  if (items.length === 0) return undefined
  for (const item of items) {
    if (!allowedSet.has(item)) {
      throw new ValidationError(`Invalid ${name}: "${item}"`)
    }
  }
  return items as T[]
}

function parseCsvStringParam(raw: string | undefined): string[] | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  return items.length > 0 ? items : undefined
}

/**
 * Create activity routes with database injection
 * @param database - Database instance (required)
 */
export function createActivityRoutes(database: Database): Hono {
  const activity = new Hono()
  const authMiddleware = createAuthMiddleware(database)

  // Paged, filtered, role-scoped Activity log (ADR 0013)
  activity.get('/', authMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const allowAdminCategories = user?.role === 'admin'

      const page = parsePositiveIntParam(c.req.query('page'), 'page') ?? 1
      const limit = Math.min(
        parsePositiveIntParam(c.req.query('limit'), 'limit') ?? DEFAULT_ACTIVITY_PAGE_SIZE,
        MAX_ACTIVITY_PAGE_SIZE,
      )
      const actorUserId = parsePositiveIntParam(c.req.query('actorUserId'), 'actorUserId')
      const studyId = parsePositiveIntParam(c.req.query('studyId'), 'studyId')
      const categories = parseCsvEnumParam<ActivityCategoryWire>(
        c.req.query('category'),
        ACTIVITY_CATEGORIES,
        'category',
      )
      const channels = parseCsvEnumParam<ActivityChannelWire>(
        c.req.query('channel'),
        ACTIVITY_CHANNELS,
        'channel',
      )
      const outcomes = parseCsvEnumParam<ActivityOutcomeWire>(
        c.req.query('outcome'),
        ACTIVITY_OUTCOMES,
        'outcome',
      )
      const actions = parseCsvStringParam(c.req.query('action'))

      const targetType = (c.req.query('targetType') ?? c.req.query('entityType'))?.trim() || undefined
      const targetId = (c.req.query('targetId') ?? c.req.query('entityId'))?.trim() || undefined
      if (targetType && !isValidActivityEntityType(targetType)) {
        throw new ValidationError(`Invalid targetType: "${targetType}"`)
      }
      if (targetId && !targetType) {
        throw new ValidationError('targetType is required when targetId is provided')
      }

      const actorNameQuery = (c.req.query('actor') ?? c.req.query('actorName'))?.trim() || undefined
      const studyShortCode =
        (c.req.query('studyShortCode') ?? c.req.query('study'))?.trim() || undefined
      const connectedAppId = c.req.query('connectedAppId')?.trim() || undefined
      const connectedAppName = c.req.query('connectedAppName')?.trim() || undefined
      const requestId = c.req.query('requestId')?.trim() || undefined
      const search = (c.req.query('search') ?? c.req.query('q'))?.trim() || undefined
      const dateFrom = (c.req.query('from') ?? c.req.query('dateFrom'))?.trim() || undefined
      const dateTo = (c.req.query('to') ?? c.req.query('dateTo'))?.trim() || undefined

      const payload = await listActivityEvents(database, {
        allowAdminCategories,
        page,
        limit,
        actorUserId,
        actorNameQuery,
        channels,
        categories,
        actions,
        outcomes,
        studyId,
        studyShortCode,
        targets: targetType ? [{ entityType: targetType, ...(targetId ? { entityId: targetId } : {}) }] : undefined,
        connectedAppId,
        connectedAppName,
        requestId,
        search,
        dateFrom,
        dateTo,
      })

      return c.json(payload)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // Per-record Record history (ADR 0013)
  activity.get('/records/:type/:id', authMiddleware, async (c) => {
    try {
      const user = c.get('user')
      const allowAdminCategories = user?.role === 'admin'

      const typeParam = (c.req.param('type') ?? '').trim()
      const idParam = (c.req.param('id') ?? '').trim()
      if (!isValidActivityEntityType(typeParam)) {
        throw new ValidationError(`Invalid record type: "${typeParam}"`)
      }
      if (!idParam) {
        throw new ValidationError('Record id is required')
      }

      const page = parsePositiveIntParam(c.req.query('page'), 'page') ?? 1
      const limit = Math.min(
        parsePositiveIntParam(c.req.query('limit'), 'limit') ?? DEFAULT_RECORD_HISTORY_PAGE_SIZE,
        MAX_ACTIVITY_PAGE_SIZE,
      )

      const payload = await getRecordHistory(database, {
        entityType: typeParam,
        entityId: idParam,
        allowAdminCategories,
        page,
        limit,
      })

      return c.json(payload)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // Recent grouped operational Activity events for the Dashboard card (ADR 0013).
  // Scoped to public data categories for every role so lab work is not drowned out by sign-ins.
  activity.get('/recent', authMiddleware, async (c) => {
    try {
      const requested = parseInt(c.req.query('limit') || '10', 10)
      const limit = Number.isFinite(requested)
        ? Math.min(Math.max(requested, 1), MAX_RECENT_ACTIVITY)
        : 10

      const user = c.get('user')
      const result = await listActivityEvents(database, {
        allowAdminCategories: false,
        includeRedactable: user?.role === 'admin',
        page: 1,
        limit,
        maxLimit: MAX_RECENT_ACTIVITY,
      })

      const payload: RecentActivityWire = {
        events: result.events,
        ...(result.trackingStartedAt ? { trackingStartedAt: result.trackingStartedAt } : {}),
      }

      return c.json(payload)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  registerActivityRedactionRoutes(activity, database)

  return activity
}
