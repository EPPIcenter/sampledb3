/**
 * Read-side queries for Activity events and per-record Record history (#166, #171).
 *
 * Enforces role scoping (ADR 0013):
 * - Viewers, Members, and MCP (`allowAdminCategories: false`) see only `data`, `import`,
 *   `move`, `delete`, and `reference`.
 * - Admins in the web API (`allowAdminCategories: true`) see all categories including
 *   `security`, `settings`, and `connected_app`.
 *
 * Maps Drizzle rows into explicit `@sampledb/contract/wire` DTOs (ADR 0005) and never
 * includes actor email addresses on the wire.
 */
import { and, desc, eq, getTableColumns, gte, inArray, lte, or, sql, type SQL } from 'drizzle-orm'
import { union } from 'drizzle-orm/sqlite-core'
import {
  ACTIVITY_CATEGORIES,
  PUBLIC_ACTIVITY_CATEGORIES,
  type ActivityCategoryWire,
  type ActivityChannelWire,
  type ActivityEventWire,
  type ActivityListWire,
  type ActivityOutcomeWire,
  type ActivityPaginationWire,
  type RecentActivityWire,
  type RecordHistoryWire,
} from '@sampledb/contract/wire'
import type { Database } from '../../db/client'
import {
  activityEvents,
  activityEventTargets,
  bag,
  box,
  containerDerivation,
  controlBatch,
  controlDefinition,
  cryovialBox,
  location,
  micronixPlate,
  qpcrExperiment,
  reagent,
  sheet,
  specimen,
  specimenType,
  storageContainer,
  study,
  studySubject,
} from '../../db/schema'
import { parseStoredTimestamp, shiftCalendarDate, toStoredTimestamp } from '../datetime'
import { ValidationError } from '../error-handler'
import { getActivityTrackingStartedAt } from '../settings'
import { loadUserAttributions } from '../user-attribution'
import { isActivityEventRedactable } from './redaction'
import { ACTIVITY_ENTITY_TYPES, type ActivityEntityType } from './types'

export const DEFAULT_ACTIVITY_PAGE_SIZE = 25
export const MAX_ACTIVITY_PAGE_SIZE = 100
export const DEFAULT_RECORD_HISTORY_PAGE_SIZE = 20

export interface ActivityTargetFilter {
  entityType: string
  entityId?: string
}

export interface ActivityListQueryOptions {
  /** When false (viewers, members, MCP), restricts results to PUBLIC_ACTIVITY_CATEGORIES. */
  allowAdminCategories: boolean
  /** Emit admin-only `redactable` boolean on each event (ADR 0005). Defaults to `allowAdminCategories`. */
  includeRedactable?: boolean
  page?: number
  limit?: number
  maxLimit?: number
  actorUserId?: number
  /** Matches any of these actor user IDs OR exact case-insensitive actor_name (used by MCP person filter). */
  actorUserIdsOrName?: {
    userIds: readonly number[]
    exactName: string
  }
  /** Case-insensitive substring match on actor_name. */
  actorNameQuery?: string
  channels?: readonly ActivityChannelWire[]
  categories?: readonly ActivityCategoryWire[]
  actions?: readonly string[]
  outcomes?: readonly ActivityOutcomeWire[]
  studyId?: number
  studyShortCode?: string
  /** Filter to events linked to ANY of these target records (OR across entries). */
  targets?: readonly ActivityTargetFilter[]
  /**
   * Filter to events matching EVERY target group (AND across groups, OR within each group).
   * Used when combining e.g. a Collection filter (which may match multiple collection types)
   * with a Container filter.
   */
  targetGroups?: readonly (readonly ActivityTargetFilter[])[]
  /** Fallback exact case-insensitive target_label match for deleted records (e.g. deleted container barcode). */
  exactTargetLabel?: {
    entityType: string
    label: string
  }
  /** Multiple fallback exact case-insensitive target_label filters (AND across entries, OR across entityTypes). */
  exactTargetLabels?: readonly {
    entityTypes: readonly string[]
    label: string
  }[]
  connectedAppId?: string
  connectedAppName?: string
  requestId?: string
  /** Case-insensitive substring search on target_label. */
  search?: string
  /** Inclusive lower bound: YYYY-MM-DD or full timestamp. */
  dateFrom?: string
  /** Inclusive upper bound: YYYY-MM-DD (includes whole day) or full timestamp. */
  dateTo?: string
}

export interface RecentActivityQueryOptions {
  limit?: number
  maxLimit?: number
  /** Emit admin-only `redactable` boolean on each event (ADR 0005). */
  includeRedactable?: boolean
}

export interface RecordHistoryQueryOptions {
  entityType: ActivityEntityType
  entityId: string
  allowAdminCategories: boolean
  /** Emit admin-only `redactable` boolean on each event (ADR 0005). Defaults to `allowAdminCategories`. */
  includeRedactable?: boolean
  page?: number
  limit?: number
}

type ActivityEventRow = typeof activityEvents.$inferSelect

const VALID_ENTITY_TYPE_SET = new Set<string>(ACTIVITY_ENTITY_TYPES)

export function isValidActivityEntityType(value: string): value is ActivityEntityType {
  return VALID_ENTITY_TYPE_SET.has(value)
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function normalizeDateBound(raw: string, bound: 'from' | 'to'): { sqlOp: 'gte' | 'lt' | 'lte'; value: string } {
  const trimmed = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = parseStoredTimestamp(`${trimmed} 00:00:00`)
    if (!parsed || parsed.toISOString().slice(0, 10) !== trimmed) {
      throw new ValidationError(`Invalid ${bound} date: "${raw}"`)
    }
    if (bound === 'from') {
      return { sqlOp: 'gte', value: `${trimmed} 00:00:00` }
    }
    const nextDay = shiftCalendarDate(trimmed, 1)
    if (!nextDay) {
      throw new ValidationError(`Invalid ${bound} date: "${raw}"`)
    }
    return { sqlOp: 'lt', value: `${nextDay} 00:00:00` }
  }

  const parsed = parseStoredTimestamp(trimmed)
  if (!parsed) {
    throw new ValidationError(`Invalid ${bound} timestamp: "${raw}"`)
  }
  return {
    sqlOp: bound === 'from' ? 'gte' : 'lte',
    value: toStoredTimestamp(parsed),
  }
}

function buildTargetFilterWhere(target: ActivityTargetFilter): SQL {
  if (target.entityId !== undefined) {
    return and(
      eq(activityEventTargets.entityType, target.entityType),
      eq(activityEventTargets.entityId, target.entityId),
    )!
  }
  return eq(activityEventTargets.entityType, target.entityType)
}

/**
 * Build a deduplicated subquery over `activity_event_targets` driven by its primary key
 * `(entity_type, entity_id, event_id, relation)` so target-filtered queries join into
 * `activity_events` by INTEGER PRIMARY KEY instead of scanning `activity_events`.
 */
function buildTargetGroupSubquery(
  db: Database,
  targets: readonly ActivityTargetFilter[],
  alias: string,
) {
  if (targets.length === 1) {
    return db
      .selectDistinct({ eventId: activityEventTargets.eventId })
      .from(activityEventTargets)
      .where(buildTargetFilterWhere(targets[0]!))
      .as(alias)
  }

  const [first, second, ...rest] = targets.map((target) =>
    db
      .select({ eventId: activityEventTargets.eventId })
      .from(activityEventTargets)
      .where(buildTargetFilterWhere(target)),
  )
  return union(first!, second!, ...rest).as(alias)
}

function buildPagination(page: number, limit: number, total: number): ActivityPaginationWire {
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit)
  return {
    page,
    limit,
    total,
    totalPages,
    hasMore: page < totalPages,
  }
}

async function mapEventRowsToWire(
  db: Database,
  rows: readonly ActivityEventRow[],
  options?: {
    relationsByEventId?: ReadonlyMap<number, string[]>
    includeRedactable?: boolean
  },
): Promise<ActivityEventWire[]> {
  if (rows.length === 0) return []

  const relationsByEventId = options?.relationsByEventId
  const includeRedactable = options?.includeRedactable === true

  const userIds: number[] = []
  for (const row of rows) {
    if (row.actorUserId != null) userIds.push(row.actorUserId)
    if (row.redactedBy != null) userIds.push(row.redactedBy)
  }
  const userMap = await loadUserAttributions(db, userIds)

  return rows.map((row) => {
    const resolvedActor = row.actorUserId != null ? userMap.get(row.actorUserId) : undefined
    const resolvedRedactedBy = row.redactedBy != null ? userMap.get(row.redactedBy) : undefined
    const actorName = row.actorName ?? resolvedActor?.name

    const event: ActivityEventWire = {
      id: row.id,
      occurredAt: row.occurredAt,
      category: row.category,
      action: row.action,
      outcome: row.outcome,
      actor: {
        type: row.actorType,
        ...(row.actorUserId != null ? { id: row.actorUserId } : {}),
        ...(actorName ? { name: actorName } : {}),
        ...(row.actorRole ? { role: row.actorRole } : {}),
        ...(resolvedActor?.deactivated ? { deactivated: true } : {}),
      },
      channel: row.channel,
      ...(row.connectedAppName
        ? {
            connectedApp: {
              ...(row.connectedAppId ? { id: row.connectedAppId } : {}),
              name: row.connectedAppName,
            },
          }
        : {}),
      ...(row.targetType || row.targetId != null || row.targetLabel != null
        ? {
            target: {
              ...(row.targetType ? { type: row.targetType } : {}),
              ...(row.targetId != null ? { id: row.targetId } : {}),
              ...(row.targetLabel != null ? { label: row.targetLabel } : {}),
            },
          }
        : {}),
      ...(row.requestId ? { requestId: row.requestId } : {}),
      ...(row.summary != null ? { summary: row.summary } : {}),
      ...(row.redactedAt ? { redactedAt: row.redactedAt } : {}),
      ...(resolvedRedactedBy ? { redactedByUser: resolvedRedactedBy } : {}),
      ...(includeRedactable
        ? { redactable: isActivityEventRedactable(row.action, row.summary) }
        : {}),
      count: row.count,
    }

    const relations = relationsByEventId?.get(row.id)
    if (relations && relations.length > 0) {
      event.relations = relations
    }

    return event
  })
}

async function lookupRecordCreatedAt(
  db: Database,
  entityType: ActivityEntityType,
  entityId: string,
): Promise<string | undefined> {
  const numericId = /^\d+$/.test(entityId) ? Number(entityId) : null
  if (numericId === null || !Number.isSafeInteger(numericId) || numericId <= 0) {
    return undefined
  }

  let row: { created: string | null } | undefined
  switch (entityType) {
    case 'container':
      row = await db
        .select({ created: storageContainer.created })
        .from(storageContainer)
        .where(eq(storageContainer.id, numericId))
        .get()
      break
    case 'specimen':
      row = await db
        .select({ created: specimen.created })
        .from(specimen)
        .where(eq(specimen.id, numericId))
        .get()
      break
    case 'subject':
      row = await db
        .select({ created: studySubject.created })
        .from(studySubject)
        .where(eq(studySubject.id, numericId))
        .get()
      break
    case 'study':
      row = await db
        .select({ created: study.created })
        .from(study)
        .where(eq(study.id, numericId))
        .get()
      break
    case 'micronix_plate':
      row = await db
        .select({ created: micronixPlate.created })
        .from(micronixPlate)
        .where(eq(micronixPlate.id, numericId))
        .get()
      break
    case 'cryovial_box':
      row = await db
        .select({ created: cryovialBox.created })
        .from(cryovialBox)
        .where(eq(cryovialBox.id, numericId))
        .get()
      break
    case 'box':
      row = await db
        .select({ created: box.created })
        .from(box)
        .where(eq(box.id, numericId))
        .get()
      break
    case 'bag':
      row = await db
        .select({ created: bag.created })
        .from(bag)
        .where(eq(bag.id, numericId))
        .get()
      break
    case 'sheet':
      row = await db
        .select({ created: sheet.created })
        .from(sheet)
        .where(eq(sheet.id, numericId))
        .get()
      break
    case 'location':
      row = await db
        .select({ created: location.created })
        .from(location)
        .where(eq(location.id, numericId))
        .get()
      break
    case 'control_batch':
      row = await db
        .select({ created: controlBatch.created })
        .from(controlBatch)
        .where(eq(controlBatch.id, numericId))
        .get()
      break
    case 'control_definition':
      row = await db
        .select({ created: controlDefinition.created })
        .from(controlDefinition)
        .where(eq(controlDefinition.id, numericId))
        .get()
      break
    case 'derivation':
      row = await db
        .select({ created: containerDerivation.created })
        .from(containerDerivation)
        .where(eq(containerDerivation.id, numericId))
        .get()
      break
    case 'qpcr_experiment':
      row = await db
        .select({ created: qpcrExperiment.created })
        .from(qpcrExperiment)
        .where(eq(qpcrExperiment.id, numericId))
        .get()
      break
    case 'reagent':
      row = await db
        .select({ created: reagent.created })
        .from(reagent)
        .where(eq(reagent.id, numericId))
        .get()
      break
    case 'specimen_type':
      row = await db
        .select({ created: specimenType.created })
        .from(specimenType)
        .where(eq(specimenType.id, numericId))
        .get()
      break
    default:
      return undefined
  }

  return row?.created ?? undefined
}

/**
 * List Activity events newest-first with role scoping, filtering, and pagination.
 */
export async function listActivityEvents(
  db: Database,
  options: ActivityListQueryOptions,
): Promise<ActivityListWire> {
  const maxLimit = options.maxLimit ?? MAX_ACTIVITY_PAGE_SIZE
  const page = Math.max(1, options.page ?? 1)
  const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_ACTIVITY_PAGE_SIZE), maxLimit)
  const offset = (page - 1) * limit

  const allowedCategories: readonly ActivityCategoryWire[] = options.allowAdminCategories
    ? ACTIVITY_CATEGORIES
    : PUBLIC_ACTIVITY_CATEGORIES

  const trackingStartedAt = (await getActivityTrackingStartedAt(db)) ?? undefined

  // Intersect requested categories with role-allowed categories.
  const effectiveCategories =
    options.categories && options.categories.length > 0
      ? options.categories.filter((c) => allowedCategories.includes(c))
      : [...allowedCategories]

  const emptyResult = (): ActivityListWire => ({
    events: [],
    pagination: buildPagination(page, limit, 0),
    ...(trackingStartedAt ? { trackingStartedAt } : {}),
  })

  if (effectiveCategories.length === 0) {
    return emptyResult()
  }

  const conditions: SQL[] = [inArray(activityEvents.category, effectiveCategories)]

  if (options.actorUserId !== undefined) {
    conditions.push(eq(activityEvents.actorUserId, options.actorUserId))
  }

  if (options.actorUserIdsOrName) {
    const { userIds, exactName } = options.actorUserIdsOrName
    const nameMatch = sql`LOWER(COALESCE(${activityEvents.actorName}, '')) = ${exactName.toLowerCase()}`
    if (userIds.length > 0) {
      conditions.push(or(inArray(activityEvents.actorUserId, [...userIds]), nameMatch)!)
    } else {
      conditions.push(nameMatch)
    }
  }

  if (options.actorNameQuery) {
    const pattern = `%${escapeSqlLike(options.actorNameQuery.toLowerCase())}%`
    conditions.push(sql`LOWER(COALESCE(${activityEvents.actorName}, '')) LIKE ${pattern} ESCAPE '\\'`)
  }

  if (options.channels && options.channels.length > 0) {
    conditions.push(inArray(activityEvents.channel, [...options.channels]))
  }

  if (options.actions && options.actions.length > 0) {
    conditions.push(inArray(activityEvents.action, [...options.actions]))
  }

  if (options.outcomes && options.outcomes.length > 0) {
    conditions.push(inArray(activityEvents.outcome, [...options.outcomes]))
  }

  // Study filter by id or short code (falling back to historical Study events when deleted)
  let resolvedStudyId = options.studyId
  const resolvedTargetGroups: Array<readonly ActivityTargetFilter[]> = []
  if (resolvedStudyId === undefined && options.studyShortCode) {
    const trimmedCode = options.studyShortCode.trim()
    const studyRow = await db
      .select({ id: study.id })
      .from(study)
      .where(sql`LOWER(${study.shortCode}) = ${trimmedCode.toLowerCase()}`)
      .get()
    if (studyRow) {
      resolvedStudyId = studyRow.id
    } else {
      const historicalRows = await db
        .selectDistinct({ targetId: activityEvents.targetId })
        .from(activityEvents)
        .where(
          and(
            inArray(activityEvents.category, effectiveCategories),
            eq(activityEvents.targetType, 'study'),
            sql`LOWER(COALESCE(${activityEvents.targetLabel}, '')) = ${trimmedCode.toLowerCase()}`,
          ),
        )
      if (historicalRows.length === 0) {
        return emptyResult()
      }
      const historicalIds = historicalRows
        .map((r) => r.targetId)
        .filter((id): id is string => id !== null && id.length > 0)
      if (historicalIds.length > 0) {
        resolvedTargetGroups.push(
          historicalIds.map((id) => ({ entityType: 'study', entityId: id })),
        )
      } else {
        conditions.push(
          and(
            eq(activityEvents.targetType, 'study'),
            sql`LOWER(COALESCE(${activityEvents.targetLabel}, '')) = ${trimmedCode.toLowerCase()}`,
          )!,
        )
      }
    }
  }
  if (resolvedStudyId !== undefined) {
    resolvedTargetGroups.push([{ entityType: 'study', entityId: String(resolvedStudyId) }])
  }

  if (options.targets && options.targets.length > 0) {
    resolvedTargetGroups.push(options.targets)
  }

  if (options.targetGroups && options.targetGroups.length > 0) {
    for (const group of options.targetGroups) {
      if (group.length > 0) {
        resolvedTargetGroups.push(group)
      }
    }
  }

  if (options.exactTargetLabel) {
    const { entityType, label } = options.exactTargetLabel
    conditions.push(
      and(
        eq(activityEvents.targetType, entityType),
        sql`LOWER(COALESCE(${activityEvents.targetLabel}, '')) = ${label.toLowerCase()}`,
      )!,
    )
  }

  if (options.exactTargetLabels && options.exactTargetLabels.length > 0) {
    for (const { entityTypes, label } of options.exactTargetLabels) {
      if (entityTypes.length === 0) continue
      const typeCond =
        entityTypes.length === 1
          ? eq(activityEvents.targetType, entityTypes[0]!)
          : inArray(activityEvents.targetType, [...entityTypes])
      conditions.push(
        and(
          typeCond,
          sql`LOWER(COALESCE(${activityEvents.targetLabel}, '')) = ${label.toLowerCase()}`,
        )!,
      )
    }
  }

  if (options.connectedAppId) {
    conditions.push(eq(activityEvents.connectedAppId, options.connectedAppId))
  }

  if (options.connectedAppName) {
    const pattern = `%${escapeSqlLike(options.connectedAppName.toLowerCase())}%`
    conditions.push(
      sql`LOWER(COALESCE(${activityEvents.connectedAppName}, '')) LIKE ${pattern} ESCAPE '\\'`,
    )
  }

  if (options.requestId) {
    conditions.push(eq(activityEvents.requestId, options.requestId))
  }

  if (options.search) {
    const pattern = `%${escapeSqlLike(options.search.toLowerCase())}%`
    conditions.push(
      sql`LOWER(COALESCE(${activityEvents.targetLabel}, '')) LIKE ${pattern} ESCAPE '\\'`,
    )
  }

  if (options.dateFrom) {
    const bound = normalizeDateBound(options.dateFrom, 'from')
    conditions.push(gte(activityEvents.occurredAt, bound.value))
  }

  if (options.dateTo) {
    const bound = normalizeDateBound(options.dateTo, 'to')
    if (bound.sqlOp === 'lt') {
      conditions.push(sql`${activityEvents.occurredAt} < ${bound.value}`)
    } else {
      conditions.push(lte(activityEvents.occurredAt, bound.value))
    }
  }

  const whereClause = and(...conditions)

  let total: number
  let rows: ActivityEventRow[]

  if (resolvedTargetGroups.length > 0) {
    const drivingTargets = buildTargetGroupSubquery(
      db,
      resolvedTargetGroups[0]!,
      'activity_target_filter_0',
    )
    const extraTargetSubqueries = resolvedTargetGroups
      .slice(1)
      .map((group, idx) => buildTargetGroupSubquery(db, group, `activity_target_filter_${idx + 1}`))

    let countBuilder = db
      .select({ count: sql<number>`COUNT(*)` })
      .from(drivingTargets)
      .innerJoin(activityEvents, eq(activityEvents.id, drivingTargets.eventId))
      .$dynamic()
    for (const sub of extraTargetSubqueries) {
      countBuilder = countBuilder.innerJoin(sub, eq(activityEvents.id, sub.eventId))
    }
    const countRow = await countBuilder.where(whereClause).get()
    total = Number(countRow?.count ?? 0)

    if (total === 0) {
      rows = []
    } else {
      let rowsBuilder = db
        .select(getTableColumns(activityEvents))
        .from(drivingTargets)
        .innerJoin(activityEvents, eq(activityEvents.id, drivingTargets.eventId))
        .$dynamic()
      for (const sub of extraTargetSubqueries) {
        rowsBuilder = rowsBuilder.innerJoin(sub, eq(activityEvents.id, sub.eventId))
      }
      rows = await rowsBuilder
        .where(whereClause)
        .orderBy(desc(activityEvents.occurredAt), desc(activityEvents.id))
        .limit(limit)
        .offset(offset)
    }
  } else {
    const countRow = await db
      .select({ count: sql<number>`COUNT(*)` })
      .from(activityEvents)
      .where(whereClause)
      .get()
    total = Number(countRow?.count ?? 0)

    rows =
      total === 0
        ? []
        : await db
            .select()
            .from(activityEvents)
            .where(whereClause)
            .orderBy(desc(activityEvents.occurredAt), desc(activityEvents.id))
            .limit(limit)
            .offset(offset)
  }

  const events = await mapEventRowsToWire(db, rows, {
    includeRedactable: options.includeRedactable ?? options.allowAdminCategories,
  })

  return {
    events,
    pagination: buildPagination(page, limit, total),
    ...(trackingStartedAt ? { trackingStartedAt } : {}),
  }
}

/**
 * Fetch the newest public Activity events for the Dashboard card without running a `COUNT(*)` query.
 * Always scoped to `PUBLIC_ACTIVITY_CATEGORIES` for every role so operational work is not drowned
 * out by sign-ins.
 */
export async function listRecentActivityEvents(
  db: Database,
  options: RecentActivityQueryOptions = {},
): Promise<RecentActivityWire> {
  const maxLimit = options.maxLimit ?? MAX_ACTIVITY_PAGE_SIZE
  const limit = Math.min(Math.max(1, options.limit ?? 10), maxLimit)

  const [trackingStartedAt, rows] = await Promise.all([
    getActivityTrackingStartedAt(db).then((v) => v ?? undefined),
    db
      .select()
      .from(activityEvents)
      .where(inArray(activityEvents.category, [...PUBLIC_ACTIVITY_CATEGORIES]))
      .orderBy(desc(activityEvents.occurredAt), desc(activityEvents.id))
      .limit(limit),
  ])

  const events = await mapEventRowsToWire(db, rows, {
    includeRedactable: options.includeRedactable,
  })

  return {
    events,
    ...(trackingStartedAt ? { trackingStartedAt } : {}),
  }
}

/**
 * Fetch per-record Record history newest-first, deduplicating events with multiple relations
 * to the same record and reporting whether the record was created before activity tracking began.
 */
export async function getRecordHistory(
  db: Database,
  options: RecordHistoryQueryOptions,
): Promise<RecordHistoryWire> {
  const page = Math.max(1, options.page ?? 1)
  const limit = Math.min(
    Math.max(1, options.limit ?? DEFAULT_RECORD_HISTORY_PAGE_SIZE),
    MAX_ACTIVITY_PAGE_SIZE,
  )
  const offset = (page - 1) * limit

  const allowedCategories: readonly ActivityCategoryWire[] = options.allowAdminCategories
    ? ACTIVITY_CATEGORIES
    : PUBLIC_ACTIVITY_CATEGORIES

  const [trackingStartedAt, recordCreatedAt] = await Promise.all([
    getActivityTrackingStartedAt(db).then((v) => v ?? undefined),
    lookupRecordCreatedAt(db, options.entityType, options.entityId),
  ])

  let createdBeforeTracking = false
  if (trackingStartedAt && recordCreatedAt) {
    const createdDate = parseStoredTimestamp(recordCreatedAt)
    const trackingDate = parseStoredTimestamp(trackingStartedAt)
    if (createdDate && trackingDate) {
      createdBeforeTracking = createdDate.getTime() < trackingDate.getTime()
    }
  }

  const targetEventIds = buildTargetGroupSubquery(
    db,
    [{ entityType: options.entityType, entityId: options.entityId }],
    'record_history_targets',
  )
  const categoryFilter = inArray(activityEvents.category, [...allowedCategories])

  const countRow = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(targetEventIds)
    .innerJoin(activityEvents, eq(activityEvents.id, targetEventIds.eventId))
    .where(categoryFilter)
    .get()
  const total = Number(countRow?.count ?? 0)

  const rows =
    total === 0
      ? []
      : await db
          .select(getTableColumns(activityEvents))
          .from(targetEventIds)
          .innerJoin(activityEvents, eq(activityEvents.id, targetEventIds.eventId))
          .where(categoryFilter)
          .orderBy(desc(activityEvents.occurredAt), desc(activityEvents.id))
          .limit(limit)
          .offset(offset)

  const relationsByEventId = new Map<number, string[]>()
  if (rows.length > 0) {
    const eventIds = rows.map((r) => r.id)
    const targetRows = await db
      .select({
        eventId: activityEventTargets.eventId,
        relation: activityEventTargets.relation,
      })
      .from(activityEventTargets)
      .where(
        and(
          inArray(activityEventTargets.eventId, eventIds),
          eq(activityEventTargets.entityType, options.entityType),
          eq(activityEventTargets.entityId, options.entityId),
        ),
      )

    for (const t of targetRows) {
      const list = relationsByEventId.get(t.eventId) ?? []
      if (!list.includes(t.relation)) {
        list.push(t.relation)
      }
      relationsByEventId.set(t.eventId, list)
    }
  }

  const events = await mapEventRowsToWire(db, rows, {
    relationsByEventId,
    includeRedactable: options.includeRedactable ?? options.allowAdminCategories,
  })

  return {
    record: {
      type: options.entityType,
      id: options.entityId,
      ...(recordCreatedAt ? { createdAt: recordCreatedAt } : {}),
    },
    events,
    pagination: buildPagination(page, limit, total),
    ...(trackingStartedAt ? { trackingStartedAt } : {}),
    createdBeforeTracking,
  }
}
