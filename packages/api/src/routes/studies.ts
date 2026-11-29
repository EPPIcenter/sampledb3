import { Hono } from 'hono'
import type { Database } from '../db/client'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import { 
  study, 
  studySubject, 
  specimen, 
  specimenType, 
  storageContainer,
  storageContainerTag,
  containerDerivation,
  micronixTube,
  cryovialTube,
  paper,
  staticWell,
} from '../db/schema'
import { eq, and, like, sql, or, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { validatePage, validateLimit } from '../lib/constants'
import { handleRouteError, NotFoundError, ConflictError, ValidationError } from '../lib/error-handler'
import { getStudyById, getStudySummaries, listStudies } from '../lib/studies/study-read'
import { collectAuditUserIds, loadUserAttributions, withUserAttribution } from '../lib/user-attribution'
import { createAuthMiddleware, createMemberMiddleware, createAdminMiddleware } from '../middleware/auth'
import { utcNow } from '../lib/datetime'
import { requireParam } from '../lib/common-validators'
import { withWriteTransaction } from '../db/write-transaction'
import { assertNotUsedInQpcr } from '../lib/qpcr-usage'
import { insertedRow } from '../lib/inserted-row'
import { timestampFilter } from '../lib/date-filters'
import { likeContains } from '../lib/sql-like'
import { collectionDateRangeOf, collectionTimeline, daysBetweenCalendarDates, enrollmentTimeline } from '../lib/studies/study-dates'
import {
  buildFieldChanges,
  capDeleteCascadeTargets,
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
  truncateFreeText,
  type ActivityTarget,
} from '../lib/activity'

/** Short code prefix for tutorial namespace. Any study whose short code starts with this (case-insensitive) may be deleted by any member. Only admins may rename a study into or out of this namespace. */
const TUTORIAL_SHORT_CODE_PREFIX = 'TUT'

function isTutorialShortCode(shortCode: string): boolean {
  return shortCode.toUpperCase().startsWith(TUTORIAL_SHORT_CODE_PREFIX)
}

/**
 * Create studies routes with database injection
 * @param database - Database instance (required)
 * @param sqliteDatabase - Raw SQLite database instance (required for raw queries)
 */
/**
 * Ids of every specimen in a study, as a subquery rather than an id list, so large
 * studies stay under SQLite's parameter limit.
 */
function studySpecimenIdsQuery(database: Database, studyId: number) {
  const studySubjectIds = database.select({ id: studySubject.id }).from(studySubject).where(eq(studySubject.studyId, studyId))
  return database.select({ id: specimen.id }).from(specimen).where(inArray(specimen.studySubjectId, studySubjectIds))
}

export function createStudiesRoutes(database: Database, sqliteDatabase: SQLiteDatabase): Hono {
  const studies = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)
  const adminMiddleware = createAdminMiddleware(database)

// List all studies
studies.get('/', authMiddleware, async (c) => {
  try {
    const search = c.req.query('search')
    const page = validatePage(c.req.query('page'))
    const limit = await validateLimit(database, c.req.query('limit'))

    return c.json(
      await listStudies(database, {
        search,
        createdFrom: timestampFilter('created_from', c.req.query('created_from')),
        createdTo: timestampFilter('created_to', c.req.query('created_to')),
        page,
        limit,
      }),
    )
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get batch summaries for multiple studies (lightweight version)
// NOTE: This must come before /:id route to avoid matching "summaries" as an ID
studies.get('/summaries', authMiddleware, async (c) => {
  try {
    const idsParam = c.req.query('ids')
    if (!idsParam) {
      return c.json({ error: 'ids parameter is required' }, 400)
    }

    const ids = idsParam.split(',').map(id => parseInt(id.trim())).filter(id => !isNaN(id))
    if (ids.length === 0) {
      return c.json({ summaries: [] })
    }

    return c.json(await getStudySummaries(database, sqliteDatabase, ids))
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get study by ID
studies.get('/:id', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid study ID' }, 400)
    }

    const studyRecord = await getStudyById(database, id)

    if (!studyRecord) {
      throw new NotFoundError('Study', id)
    }

    return c.json({ study: studyRecord })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get subjects for a study
studies.get('/:id/subjects', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid study ID' }, 400)
    }

    const pageParam = c.req.query('page')
    const limitParam = c.req.query('limit')
    
    // If no pagination params provided, return all subjects (for client-side pagination)
    const returnAll = !pageParam && !limitParam
    
    const page = pageParam ? validatePage(pageParam) : 1
    let limit: number | undefined
    if (returnAll) {
      limit = undefined
    } else if (limitParam) {
      limit = await validateLimit(database, limitParam)
    } else {
      limit = 50 // Default limit when page is provided but limit is not
    }
    const offset = returnAll ? undefined : (page - 1) * limit!

    // search matches a subject name containing the text, or the exact subject ID.
    const search = c.req.query('search')?.trim()
    const searchId = search && /^\d+$/.test(search) ? Number(search) : undefined
    const whereClause = and(
      eq(studySubject.studyId, id),
      search
        ? or(likeContains(studySubject.name, search), searchId !== undefined ? eq(studySubject.id, searchId) : undefined)
        : undefined,
    )

    // Get all subjects or paginated subset
    let query = database
      .select({
        id: studySubject.id,
        studyId: studySubject.studyId,
        name: studySubject.name,
        created: studySubject.created,
        lastUpdated: studySubject.lastUpdated,
      })
      .from(studySubject)
      .where(whereClause)
    
    if (!returnAll) {
      query = query.limit(limit!).offset(offset!) as any
    }
    
    const subjectsList = await query

    // Get total count for pagination info (even when returning all)
    const countResult = await database
      .select({ count: sql<number>`COUNT(*)`.as('count') })
      .from(studySubject)
      .where(whereClause)

    const total = countResult[0]?.count || 0

    // Get specimen counts for all subjects using a batch query
    const subjectIds = subjectsList.map(s => s.id)
    const specimenCounts: Record<number, number> = {}
    
    if (subjectIds.length > 0) {
      // Count specimens using the new schema
      const placeholders = subjectIds.map(() => '?').join(',')
      const query = `
        SELECT 
          s.study_subject_id as subject_id,
          COUNT(*) as count
        FROM specimen s
        WHERE s.study_subject_id IN (${placeholders})
        GROUP BY s.study_subject_id
      `
      
      // Use the underlying Bun SQLite database for this query
      const stmt = sqliteDatabase.prepare(query)
      const rows = stmt.all(...subjectIds) as Array<{ subject_id: number; count: number }>

      rows.forEach(row => {
        specimenCounts[row.subject_id] = row.count
      })
    }

    // Combine subjects with their counts
    const subjectsWithCounts = subjectsList.map(subject => ({
      ...subject,
      specimenCount: specimenCounts[subject.id] || 0,
    }))

    return c.json({
      subjects: subjectsWithCounts,
      pagination: returnAll ? undefined : {
        page,
        limit: limit!,
        total,
        totalPages: Math.ceil(total / limit!),
      },
    })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get study summary
studies.get('/:id/summary', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid study ID' }, 400)
    }

    // Get study with resolved Record authorship
    const studyRecord = await getStudyById(database, id)

    if (!studyRecord) {
      return c.json({ error: 'Study not found' }, 404)
    }

    // Get all subjects for this study
    const subjects = await database
      .select()
      .from(studySubject)
      .where(eq(studySubject.studyId, id))

    const subjectIds = subjects.map(s => s.id)
    const totalSubjects = subjects.length

    if (subjectIds.length === 0) {
      return c.json({
        study: studyRecord,
        summary: {
          totalSubjects: 0,
          totalSpecimens: 0,
          totalContainers: 0,
          averageSpecimensPerSubject: 0,
          specimenTypes: [],
          containerTypes: {},
          collectionDateRange: null,
          studyDurationDays: null,
          collectionTimeline: [],
          enrollmentTimeline: [],
        },
      })
    }

    // Get all specimens for these subjects. Subqueries (not id lists) keep large studies
    // under SQLite's bound-parameter limit.
    const specimensQuery = `
      SELECT 
        s.id,
        s.study_subject_id as studySubjectId,
        s.specimen_type_id as specimenTypeId,
        s.collection_date as collectionDate,
        s.created,
        s.last_updated as lastUpdated
      FROM specimen s
      WHERE s.study_subject_id IN (SELECT id FROM study_subject WHERE study_id = ?)
    `
    const stmt = sqliteDatabase.prepare(specimensQuery)
    const specimens = stmt.all(id) as Array<{
      id: number
      studySubjectId: number
      specimenTypeId: number
      collectionDate: string | null
      created: string
      lastUpdated: string
    }>

    const totalSpecimens = specimens.length

    if (specimens.length === 0) {
      return c.json({
        study: studyRecord,
        summary: {
          totalSubjects,
          totalSpecimens: 0,
          totalContainers: 0,
          averageSpecimensPerSubject: 0,
          specimenTypes: [],
          containerTypes: {},
          collectionDateRange: null,
          studyDurationDays: null,
          collectionTimeline: [],
          enrollmentTimeline: enrollmentTimeline(subjects.map(s => s.created)),
        },
      })
    }

    const specimenTypeIds = [...new Set(specimens.map(s => s.specimenTypeId))]

    // Get specimen types
    const specimenTypes = await database
      .select()
      .from(specimenType)
      .where(inArray(specimenType.id, specimenTypeIds))

    const specimenTypeMap = new Map(specimenTypes.map(st => [st.id, st.name]))

    // Get all containers for these specimens
    const studySpecimenIds = studySpecimenIdsQuery(database, id)
    const containers = await database
      .select()
      .from(storageContainer)
      .where(inArray(storageContainer.specimenId, studySpecimenIds))

    const totalContainers = containers.length
    const studyContainerIds = database
      .select({ id: storageContainer.id })
      .from(storageContainer)
      .where(inArray(storageContainer.specimenId, studySpecimenIds))

    // Get container type information
    const [micronixTubes, cryovialTubes, papers, staticWells] = totalContainers > 0
      ? await Promise.all([
          database.select({ id: micronixTube.id }).from(micronixTube).where(inArray(micronixTube.id, studyContainerIds)),
          database.select({ id: cryovialTube.id }).from(cryovialTube).where(inArray(cryovialTube.id, studyContainerIds)),
          database.select({ id: paper.id }).from(paper).where(inArray(paper.id, studyContainerIds)),
          database.select({ id: staticWell.id }).from(staticWell).where(inArray(staticWell.id, studyContainerIds)),
        ])
      : [[], [], [], []]

    // Create container type map
    const containerTypeMap = new Map<number, string>()
    micronixTubes.forEach(t => containerTypeMap.set(t.id, 'micronix_tube'))
    cryovialTubes.forEach(t => containerTypeMap.set(t.id, 'cryovial_tube'))
    papers.forEach(t => containerTypeMap.set(t.id, 'paper'))
    staticWells.forEach(t => containerTypeMap.set(t.id, 'static_well'))

    // Container type breakdown
    const containerTypeCounts: Record<string, number> = {}
    containers.forEach(container => {
      const type = containerTypeMap.get(container.id) || 'unknown'
      containerTypeCounts[type] = (containerTypeCounts[type] || 0) + 1
    })

    // Specimen type breakdown
    const specimenTypeCounts: Record<string, number> = {}
    specimens.forEach(spec => {
      const typeName = specimenTypeMap.get(spec.specimenTypeId) || 'Unknown'
      specimenTypeCounts[typeName] = (specimenTypeCounts[typeName] || 0) + 1
    })

    const specimenTypesArray = Object.entries(specimenTypeCounts).map(([name, count]) => ({
      name,
      count,
      percentage: totalSpecimens > 0 ? (count / totalSpecimens) * 100 : 0,
    }))

    const collectionDates = specimens.map(s => s.collectionDate)
    const collectionDateRange = collectionDateRangeOf(collectionDates)
    const rawStudyDurationDays = collectionDateRange
      ? daysBetweenCalendarDates(collectionDateRange.earliest, collectionDateRange.latest)
      : null
    const studyDurationDays =
      rawStudyDurationDays != null && Number.isFinite(rawStudyDurationDays) ? rawStudyDurationDays : null

    return c.json({
      study: studyRecord,
      summary: {
        totalSubjects,
        totalSpecimens,
        totalContainers,
        averageSpecimensPerSubject: totalSubjects > 0 ? totalSpecimens / totalSubjects : 0,
        specimenTypes: specimenTypesArray,
        containerTypes: containerTypeCounts,
        collectionDateRange,
        studyDurationDays,
        collectionTimeline: collectionTimeline(collectionDates),
        enrollmentTimeline: enrollmentTimeline(subjects.map(s => s.created)),
      },
    })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get study timeline data
studies.get('/:id/timeline', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid study ID' }, 400)
    }

    // Get study
    const studyRecord = await database
      .select()
      .from(study)
      .where(eq(study.id, id))
      .get()

    if (!studyRecord) {
      throw new NotFoundError('Study', id)
    }

    // Get all subjects for this study, sorted by name
    const subjects = await database
      .select()
      .from(studySubject)
      .where(eq(studySubject.studyId, id))
      .orderBy(studySubject.name)

    if (subjects.length === 0) {
      return c.json({
        subjects: [],
        specimenTypes: [],
        dateRange: null,
      })
    }

    // Get all specimens for these subjects with collection dates. A subquery (not an id
    // list) keeps large studies under SQLite's bound-parameter limit.
    const specimensQuery = `
      SELECT 
        s.id,
        s.study_subject_id as studySubjectId,
        s.specimen_type_id as specimenTypeId,
        s.collection_date as collectionDate
      FROM specimen s
      WHERE s.study_subject_id IN (SELECT id FROM study_subject WHERE study_id = ?)
      ORDER BY s.collection_date
    `
    const stmt = sqliteDatabase.prepare(specimensQuery)
    const specimens = stmt.all(id) as Array<{
      id: number
      studySubjectId: number
      specimenTypeId: number
      collectionDate: string | null
    }>

    if (specimens.length === 0) {
      return c.json({
        subjects: subjects.map(s => ({ id: s.id, name: s.name, specimens: [] })),
        specimenTypes: [],
        dateRange: null,
      })
    }

    const specimenTypeIds = [...new Set(specimens.map(s => s.specimenTypeId))]

    // Get specimen types
    const specimenTypes = await database
      .select()
      .from(specimenType)
      .where(inArray(specimenType.id, specimenTypeIds))

    const specimenTypeMap = new Map(specimenTypes.map(st => [st.id, st.name]))

    // Group specimens by subject
    const specimensBySubject = new Map<number, Array<{
      id: number
      collectionDate: string | null
      specimenTypeId: number
      specimenTypeName: string
    }>>()

    specimens.forEach(spec => {
      if (!specimensBySubject.has(spec.studySubjectId)) {
        specimensBySubject.set(spec.studySubjectId, [])
      }
      specimensBySubject.get(spec.studySubjectId)!.push({
        id: spec.id,
        collectionDate: spec.collectionDate,
        specimenTypeId: spec.specimenTypeId,
        specimenTypeName: specimenTypeMap.get(spec.specimenTypeId) || 'Unknown',
      })
    })

    // Build subjects array with their specimens
    const subjectsWithSpecimens = subjects.map(subject => ({
      id: subject.id,
      name: subject.name,
      specimens: specimensBySubject.get(subject.id) || [],
    }))

    const dateRange = collectionDateRangeOf(specimens.map(s => s.collectionDate))

    return c.json({
      subjects: subjectsWithSpecimens,
      specimenTypes: specimenTypes.map(st => ({ id: st.id, name: st.name })),
      dateRange,
    })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Create study
studies.post('/', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const schema = z.object({
      title: z.string().min(1),
      description: z.string().optional(),
      shortCode: z.string().min(1),
      isLongitudinal: z.boolean(),
      leadPerson: z.string().min(1),
    })
    
    const data = schema.parse(body)
    const user = c.get('user')
    
    const newStudy = await withWriteTransaction(database, async (tx) => {
      const created = insertedRow(
        await tx
          .insert(study)
          .values({
            ...data,
            created: utcNow(),
            lastUpdated: utcNow(),
            createdBy: user?.id,
            updatedBy: user?.id,
          })
          .returning(),
        'study',
      )

      await recordActivity(tx, {
        action: 'study.created',
        targetType: 'study',
        targetId: created.id,
        targetLabel: created.shortCode,
        summary: {
          shortCode: created.shortCode,
          title: created.title,
          isLongitudinal: Boolean(created.isLongitudinal),
          leadPerson: created.leadPerson,
          ...(created.description != null ? { description: truncateFreeText(created.description) } : {}),
        },
        targets: [{ entityType: 'study', entityId: created.id, relation: 'created' }],
      })

      return created
    })
    const userMap = await loadUserAttributions(database, collectAuditUserIds([newStudy]))
    return c.json({ study: withUserAttribution(newStudy, userMap) }, 201)
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Update study
studies.put('/:id', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid study ID' }, 400)
    }

    // Check if study exists
    const existingStudy = await database
      .select()
      .from(study)
      .where(eq(study.id, id))
      .get()

    if (!existingStudy) {
      throw new NotFoundError('Study', id)
    }

    const body = await c.req.json()
    const schema = z.object({
      title: z.string().min(1).optional(),
      description: z.string().optional(),
      shortCode: z.string().min(1).optional(),
      leadPerson: z.string().min(1).optional(),
    })
    
    const data = schema.parse(body)

    // Renaming into or out of the tutorial namespace changes who may delete the study.
    const user = c.get('user')
    if (
      data.shortCode !== undefined &&
      isTutorialShortCode(data.shortCode) !== isTutorialShortCode(existingStudy.shortCode) &&
      user?.role !== 'admin'
    ) {
      return c.json(
        { error: `Only administrators can move a study into or out of the ${TUTORIAL_SHORT_CODE_PREFIX}* tutorial namespace.` },
        403,
      )
    }
    
    // Check for duplicate title if title is being updated
    if (data.title && data.title !== existingStudy.title) {
      const duplicateTitle = await database
        .select({ id: study.id })
        .from(study)
        .where(eq(study.title, data.title))
        .get()
      
      if (duplicateTitle) {
        throw new ConflictError(`Study title '${data.title}' already exists`)
      }
    }
    
    // Check for duplicate shortCode if shortCode is being updated
    if (data.shortCode && data.shortCode !== existingStudy.shortCode) {
      const duplicateShortCode = await database
        .select({ id: study.id })
        .from(study)
        .where(eq(study.shortCode, data.shortCode))
        .get()
      
      if (duplicateShortCode) {
        throw new ConflictError(`Study short code '${data.shortCode}' already exists`)
      }
    }
    
    // Update study (isLongitudinal cannot be changed after creation)
    const updatedStudy = await withWriteTransaction(database, async (tx) => {
      const [row] = await tx
        .update(study)
        .set({
          ...data,
          lastUpdated: utcNow(),
          updatedBy: user?.id,
        })
        .where(eq(study.id, id))
        .returning()

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime invariant per avoid-masking-bugs: update must return row
      if (!row) {
        return null
      }

      const changes = buildFieldChanges(
        existingStudy as Record<string, unknown>,
        row as Record<string, unknown>,
        ['title', 'shortCode', 'leadPerson', 'description'],
        { freeTextFields: new Set(['description']) },
      )
      if (Object.keys(changes).length > 0) {
        await recordActivity(tx, {
          action: 'study.updated',
          targetType: 'study',
          targetId: id,
          targetLabel: row.shortCode,
          summary: {
            shortCode: row.shortCode,
            changes,
          },
          targets: [{ entityType: 'study', entityId: id, relation: 'updated' }],
        })
      } else {
        exemptCurrentRequestFromActivityGuard('No study fields changed')
      }

      return row
    })

    if (!updatedStudy) {
      return c.json({ error: 'Study not found' }, 404)
    }
    const userMap = await loadUserAttributions(database, collectAuditUserIds([updatedStudy]))
    return c.json({ study: withUserAttribution(updatedStudy, userMap) })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Delete study and all dependent data (cascade). Tutorial studies (short code in TUT* namespace) may be deleted by any member; others require admin.
studies.delete('/:id', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      return c.json({ error: 'Invalid study ID' }, 400)
    }

    const existingStudy = await database
      .select()
      .from(study)
      .where(eq(study.id, id))
      .get()

    if (!existingStudy) {
      throw new NotFoundError('Study', id)
    }

    if (!isTutorialShortCode(existingStudy.shortCode)) {
      const user = c.get('user')
      if (!user || user.role !== 'admin') {
        return c.json({ error: 'Only administrators can delete non-tutorial studies.' }, 403)
      }
    }

    const subjects = await database
      .select({ id: studySubject.id })
      .from(studySubject)
      .where(eq(studySubject.studyId, id))

    const subjectIds = subjects.map((s) => s.id)
    const studySpecimenIds = studySpecimenIdsQuery(database, id)
    const specimenIds = (await studySpecimenIds).map((s) => s.id)
    const containerIds = (
      await database
        .select({ id: storageContainer.id })
        .from(storageContainer)
        .where(inArray(storageContainer.specimenId, studySpecimenIds))
    ).map((c) => c.id)

    await assertNotUsedInQpcr(database, { containerIds, specimenIds }, `study '${existingStudy.shortCode}'`)

    const SQLITE_BATCH = 500
    const runBatch = <T>(ids: number[], fn: (batch: number[]) => void) => {
      for (let i = 0; i < ids.length; i += SQLITE_BATCH) {
        fn(ids.slice(i, i + SQLITE_BATCH))
      }
    }

    await withWriteTransaction(database, async (tx) => {
      if (containerIds.length > 0) {
        runBatch(containerIds, (batch) => {
          tx.delete(storageContainerTag)
            .where(inArray(storageContainerTag.storageContainerId, batch))
            .run()
        })
        runBatch(containerIds, (batch) => {
          tx.delete(containerDerivation)
            .where(
              or(
                inArray(containerDerivation.parentContainerId, batch),
                inArray(containerDerivation.childContainerId, batch)
              )
            )
            .run()
        })
        runBatch(containerIds, (batch) => {
          tx.delete(paper).where(inArray(paper.id, batch)).run()
          tx.delete(micronixTube).where(inArray(micronixTube.id, batch)).run()
          tx.delete(cryovialTube).where(inArray(cryovialTube.id, batch)).run()
          tx.delete(staticWell).where(inArray(staticWell.id, batch)).run()
        })
        runBatch(containerIds, (batch) => {
          tx.delete(storageContainer).where(inArray(storageContainer.id, batch)).run()
        })
      }
      if (specimenIds.length > 0) {
        runBatch(specimenIds, (batch) => {
          tx.delete(specimen).where(inArray(specimen.id, batch)).run()
        })
      }
      if (subjectIds.length > 0) {
        runBatch(subjectIds, (batch) => {
          tx.delete(studySubject).where(inArray(studySubject.id, batch)).run()
        })
      }
      const deleted = await tx.delete(study).where(eq(study.id, id)).returning()
      if (deleted.length === 0) {
        throw new NotFoundError('Study', id)
      }

      const isTutorial = isTutorialShortCode(existingStudy.shortCode)
      const descendants: ActivityTarget[] = [
        ...subjectIds.map((subjectId): ActivityTarget => ({ entityType: 'subject', entityId: subjectId, relation: 'deleted' })),
        ...specimenIds.map((specimenId): ActivityTarget => ({ entityType: 'specimen', entityId: specimenId, relation: 'deleted' })),
        ...containerIds.map((containerId): ActivityTarget => ({ entityType: 'container', entityId: containerId, relation: 'deleted' })),
      ]
      const { targets: cappedDescendants, targetsTruncated } = capDeleteCascadeTargets(descendants)

      await recordActivity(tx, {
        action: 'study.deleted',
        targetType: 'study',
        targetId: id,
        targetLabel: existingStudy.shortCode,
        summary: {
          shortCode: existingStudy.shortCode,
          isTutorial,
          subjectsDeleted: subjectIds.length,
          specimensDeleted: specimenIds.length,
          containersDeleted: containerIds.length,
          ...(targetsTruncated ? { targetsTruncated: true } : {}),
          destructive: !isTutorial,
        },
        targets: [
          { entityType: 'study', entityId: id, relation: 'deleted' },
          ...cappedDescendants,
        ],
      })
    })

    return c.json({ message: 'Study deleted successfully' })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

  return studies
}

// Default export removed - routes must be created with database injection via createStudiesRoutes()
// This will be handled in index.ts
