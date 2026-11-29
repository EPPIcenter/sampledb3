import { Hono } from 'hono'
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
import { handleRouteError } from '../lib/error-handler'
import { parseStoredTimestamp } from '../lib/datetime'
import { resolveSpecimenSources } from '../lib/specimens/provenance'
import { registerActivityRedactionRoutes } from './activity-redaction'

/** Upper bound for GET /activity/recent?limit=. */
const MAX_RECENT_ACTIVITY = 50

/**
 * Create activity routes with database injection
 * @param database - Database instance (required)
 */
export function createActivityRoutes(database: Database): Hono {
  const activity = new Hono()
  const authMiddleware = createAuthMiddleware(database)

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
