import { Hono } from 'hono'
import {
  ACTIVITY_CATEGORIES,
  ACTIVITY_CHANNELS,
  ACTIVITY_OUTCOMES,
  type ActivityCategoryWire,
  type ActivityChannelWire,
  type ActivityOutcomeWire,
} from '@sampledb/contract/wire'
import type { Database } from '../db/client'
import {
  specimen,
  study,
  storageContainer,
  specimenType,
  micronixTube,
  cryovialTube,
  paper,
  staticWell,
} from '../db/schema'
import { sql, eq } from 'drizzle-orm'
import { createAuthMiddleware } from '../middleware/auth'
import { ValidationError, handleRouteError } from '../lib/error-handler'
import { parseStoredTimestamp } from '../lib/datetime'
import { resolveSpecimenSources } from '../lib/specimens/provenance'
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

  // Get recent activity across all entity types
  activity.get('/recent', authMiddleware, async (c) => {
  try {
    // Keep the feed short, and never unbounded (SQLite treats LIMIT -1 as no limit).
    const requested = parseInt(c.req.query('limit') || '10')
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), MAX_RECENT_ACTIVITY) : 10
    
    // Recent specimens with their type; the Source comes from the shared resolver (ADR 0007).
    // Labels never expose DB IDs.
    const recentSpecimens = await database
      .select({
        id: specimen.id,
        created: specimen.created,
        lastUpdated: specimen.lastUpdated,
        specimenTypeName: specimenType.name,
        collectionDate: specimen.collectionDate,
        controlBatchId: specimen.controlBatchId,
      })
      .from(specimen)
      .leftJoin(specimenType, eq(specimen.specimenTypeId, specimenType.id))
      .orderBy(sql`COALESCE(${specimen.lastUpdated}, ${specimen.created}) DESC`)
      .limit(limit)

    // Get recent studies with enriched data
    const recentStudies = await database
      .select({
        id: study.id,
        type: sql<string>`'study'`.as('type'),
        created: study.created,
        lastUpdated: study.lastUpdated,
        title: study.title,
        shortCode: study.shortCode,
      })
      .from(study)
      .orderBy(sql`COALESCE(${study.lastUpdated}, ${study.created}) DESC`)
      .limit(limit)
      .then(studies =>
        studies.map(s => ({
          id: s.id,
          type: 'study' as const,
          timestamp: s.lastUpdated || s.created || '',
          label: `${s.title} (${s.shortCode})`,
          context: undefined,
        }))
      )
    
    // Recent containers, joined to their subtype row and specimen type in one query
    const recentContainers = await database
      .select({
        id: storageContainer.id,
        created: storageContainer.created,
        lastUpdated: storageContainer.lastUpdated,
        micronixId: micronixTube.id,
        micronixBarcode: micronixTube.barcode,
        micronixPosition: micronixTube.position,
        cryovialId: cryovialTube.id,
        cryovialBarcode: cryovialTube.barcode,
        cryovialPosition: cryovialTube.position,
        paperId: paper.id,
        paperSublabel: paper.sublabel,
        wellId: staticWell.id,
        wellPosition: staticWell.position,
        specimenId: storageContainer.specimenId,
        specimenTypeName: specimenType.name,
      })
      .from(storageContainer)
      .leftJoin(micronixTube, eq(micronixTube.id, storageContainer.id))
      .leftJoin(cryovialTube, eq(cryovialTube.id, storageContainer.id))
      .leftJoin(paper, eq(paper.id, storageContainer.id))
      .leftJoin(staticWell, eq(staticWell.id, storageContainer.id))
      .leftJoin(specimen, eq(storageContainer.specimenId, specimen.id))
      .leftJoin(specimenType, eq(specimen.specimenTypeId, specimenType.id))
      .orderBy(sql`COALESCE(${storageContainer.lastUpdated}, ${storageContainer.created}) DESC`)
      .limit(limit)

    // One batched Source lookup for every specimen in the feed: a fixed number of queries.
    const sources = await resolveSpecimenSources(database, [
      ...recentSpecimens.map((s) => s.id),
      ...recentContainers.map((c) => c.specimenId),
    ])

    const enrichedSpecimens = recentSpecimens.map((spec) => {
      const specimenTypeName = spec.specimenTypeName || 'Specimen'
      const source = sources.get(spec.id) ?? null
      let label: string = specimenTypeName
      let context: string | undefined = undefined

      if (spec.controlBatchId) {
        if (source?.type === 'control' && source.definitionName) {
          label = `${specimenTypeName} • ${source.definitionName} (${source.name})`
          context = spec.collectionDate || source.productionDate || undefined
        } else {
          label = `${specimenTypeName} • Control batch`
        }
      } else if (source?.type === 'subject') {
        label = `${specimenTypeName} • ${source.name} (${source.study.code})`
        context = source.study.title
      }

      return {
        id: spec.id,
        type: 'specimen' as const,
        timestamp: spec.lastUpdated || spec.created || '',
        label,
        context,
      }
    })

    const enrichedContainers = recentContainers.map((container) => {
      let containerType = 'container'
      let barcode: string | null = null
      let position: string | null = null

      if (container.micronixId != null) {
        containerType = 'micronix_tube'
        barcode = container.micronixBarcode || null
        position = container.micronixPosition || null
      } else if (container.cryovialId != null) {
        containerType = 'cryovial_tube'
        barcode = container.cryovialBarcode || null
        position = container.cryovialPosition || null
      } else if (container.paperId != null) {
        containerType = 'paper'
        barcode = container.paperSublabel || null
      } else if (container.wellId != null) {
        containerType = 'static_well'
        position = container.wellPosition || null
      }

      // Format container type name (never expose DB IDs)
      const containerTypeName = containerType
        .split('_')
        .map(word => word.charAt(0).toUpperCase() + word.slice(1))
        .join(' ')

      let label: string
      if (barcode) {
        label = `${containerTypeName} (${barcode})`
      } else if (position) {
        label = `${containerTypeName} at ${position}`
      } else {
        label = `Unnamed ${containerTypeName.toLowerCase()}`
      }

      let context: string | undefined = container.specimenTypeName ?? undefined
      const source = sources.get(container.specimenId)
      if (source?.type === 'subject') {
        context = `${container.specimenTypeName || ''} • ${source.name} (${source.study.code})`.trim()
      }

      return {
        id: container.id,
        type: 'container' as const,
        timestamp: container.lastUpdated || container.created || '',
        label,
        context,
      }
    })
    
    // Combine and sort by timestamp
    const allActivity = [
      ...enrichedSpecimens,
      ...recentStudies,
      ...enrichedContainers,
    ]
      .filter(item => item.timestamp) // Filter out items without timestamps
      .sort((a, b) => {
        const timeA = parseStoredTimestamp(a.timestamp)?.getTime() ?? 0
        const timeB = parseStoredTimestamp(b.timestamp)?.getTime() ?? 0
        return timeB - timeA
      })
      .slice(0, limit)
    
    return c.json({ activity: allActivity })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

  registerActivityRedactionRoutes(activity, database)

  return activity
}
