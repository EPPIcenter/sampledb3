import { Hono } from 'hono'
import type { Database } from '../db/client'
import { withWriteTransaction } from '../db/write-transaction'
import { createAuthMiddleware, createMemberMiddleware } from '../middleware/auth'
import { 
  studySubject, 
  study, 
  specimen, 
  specimenType, 
  storageContainer,
  unit,
} from '../db/schema'
import { eq, sql, and, inArray, or, isNull } from 'drizzle-orm'
import { validatePage, validateLimit } from '../lib/constants'
import { dateRangeConditions } from '../lib/sql-helpers'
import { timestampFilter } from '../lib/date-filters'
import { z } from 'zod'
import { resolveStudyByShortCode, resolveSubjectByNameAndStudy, resolveSpecimenTypeByName } from '../lib/identifier-resolution'
import { subjectNameKey, validateSubjectName, validateStudyShortCode, validateSpecimenData, validateCollectionDate, validateContainerTypeForSpecimenType, validateUnitForContainerType } from '../lib/validation'
import { getDefaultUnit, getDefaultTotalQuantity, getDefaultRemainingQuantity } from '../lib/defaults'
import { resolveCollection, resolveCollectionByName } from '../lib/collections/collection-resolve'
import { findExistingStudySpecimen } from '../lib/specimen-helpers'
import { ExpectedNotFoundError, handleRouteError, NotFoundError, ValidationError } from '../lib/error-handler'
import { utcNow } from '../lib/datetime'
import { requireParam } from '../lib/common-validators'
import {
  runOneSubjectWithSpecimens,
  formatOneSubjectWithSpecimensResponse,
} from '../lib/bulk-combined-import'
import { mapIndexedZodRowIssues } from '../lib/bulk-validate-zod'
import { withSpecimensRequestSchema } from '../lib/schemas'
import { mergeSubjects } from '../lib/subjects/merge'
import {
  getSubjectQpcrResults,
  getSubjectSummary,
  getSubjectWithStudy,
} from '../lib/subjects/subject-read'
import { stripRawAuditColumns } from '../lib/user-attribution'
import {
  buildFieldChanges,
  capStringList,
  exemptCurrentRequestFromActivityGuard,
  extractBaseFileName,
  recordActivity,
  type ActivityTarget,
} from '../lib/activity'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../lib/sql-helpers'

/**
 * Create subjects routes with database injection
 * @param database - Database instance (required)
 */
export function createSubjectsRoutes(database: Database): Hono {
  const dbInstance = database
  const subjects = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)

// List all subjects (for counting)
subjects.get('/', authMiddleware, async (c) => {
  try {
    const page = validatePage(c.req.query('page'))
    const limit = await validateLimit(dbInstance, c.req.query('limit'))
    const offset = (page - 1) * limit
    const whereClause = and(
      ...dateRangeConditions(
        studySubject.created,
        timestampFilter('created_from', c.req.query('created_from')),
        timestampFilter('created_to', c.req.query('created_to')),
      ),
    )

    const [subjectsList, countResult] = await Promise.all([
      dbInstance.select().from(studySubject).where(whereClause).limit(limit).offset(offset),
      dbInstance.select({ count: sql<number>`COUNT(*)`.as('count') }).from(studySubject).where(whereClause),
    ])
    
    const total = countResult[0]?.count || 0
    
    return c.json({
      subjects: subjectsList.map(stripRawAuditColumns),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get subject by ID
subjects.get('/:id', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid subject ID' }, 400)
    }

    const subject = await getSubjectWithStudy(dbInstance, id)

    return c.json({ subject })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get subject summary with enriched specimen data
subjects.get('/:id/summary', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid subject ID' }, 400)
    }

    return c.json(await getSubjectSummary(dbInstance, id))
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get qPCR result summary for this subject (wells linked via specimen)
subjects.get('/:id/qpcr-results', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) return c.json({ error: 'Invalid subject ID' }, 400)
    return c.json(await getSubjectQpcrResults(dbInstance, id))
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Create single subject
subjects.post('/', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const schema = z.object({
      studyId: z.number().int().optional(),
      studyShortCode: z.string().optional(),
      name: z.string().min(1),
    })
    
    const data = schema.parse(body)
    
    // Resolve study ID
    let studyId: number
    if (data.studyId) {
      studyId = data.studyId
    } else if (data.studyShortCode) {
      const resolved = await resolveStudyByShortCode(dbInstance, data.studyShortCode)
      if (!resolved) {
        throw new ExpectedNotFoundError(`Study with short code '${data.studyShortCode}' not found`)
      }
      studyId = resolved
    } else {
      return c.json({ error: 'Either studyId or studyShortCode is required' }, 400)
    }
    
    // Validate subject name
    const nameValidation = await validateSubjectName(dbInstance, studyId, data.name)
    if (!nameValidation.valid) {
      return c.json({ error: nameValidation.error }, 400)
    }
    
    const trimmedName = data.name.trim()
    const now = utcNow()
    const user = c.get('user')
    
    const newSubject = await withWriteTransaction(dbInstance, async (tx) => {
      const [created] = await tx
        .insert(studySubject)
        .values({
          studyId,
          name: trimmedName,
          created: now,
          lastUpdated: now,
          createdBy: user?.id,
          updatedBy: user?.id,
        })
        .returning()

      const studyRow = await tx
        .select({ shortCode: study.shortCode })
        .from(study)
        .where(eq(study.id, studyId))
        .get()

      await recordActivity(tx, {
        action: 'subject.created',
        targetType: 'subject',
        targetId: created.id,
        targetLabel: created.name,
        summary: {
          ...(studyRow?.shortCode ? { studyShortCode: studyRow.shortCode } : {}),
        },
        targets: [
          { entityType: 'subject', entityId: created.id, relation: 'created' },
          { entityType: 'study', entityId: studyId, relation: 'study' },
        ],
      })

      return created
    })
    
    return c.json({ subject: stripRawAuditColumns(newSubject) }, 201)
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Create multiple subjects (bulk)
subjects.post('/bulk', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const schema = z.object({
      fileName: z.string().min(1).optional(),
      subjects: z.array(z.object({
        studyShortCode: z.string().min(1),
        name: z.string().min(1),
      })),
    })
    
    const data = schema.parse(body)
    
    if (data.subjects.length === 0) {
      return c.json({ error: 'No subjects provided' }, 400)
    }
    
    const errors: Array<{ index: number; error: string }> = []
    const validSubjects: Array<{ studyId: number; name: string }> = []
    
    // Validate all subjects first
    for (let i = 0; i < data.subjects.length; i++) {
      const subject = data.subjects[i]
      const trimmedName = subject.name.trim()
      
      // Validate study short code
      const studyValidation = await validateStudyShortCode(dbInstance, subject.studyShortCode)
      if (!studyValidation.valid || !studyValidation.studyId) {
        errors.push({
          index: i,
          error: studyValidation.error || 'Invalid study',
        })
        continue
      }
      
      // Validate subject name
      const nameValidation = await validateSubjectName(dbInstance, studyValidation.studyId, trimmedName)
      if (!nameValidation.valid) {
        errors.push({
          index: i,
          error: nameValidation.error || 'Invalid subject name',
        })
        continue
      }
      
      validSubjects.push({
        studyId: studyValidation.studyId,
        name: trimmedName,
      })
    }
    
    // If there are validation errors, return them
    if (errors.length > 0) {
      return c.json({
        error: 'Validation failed',
        errors,
        created: 0,
      }, 400)
    }
    
    // Check for duplicates within the batch
    const seen = new Set<string>()
    const duplicateErrors: Array<{ index: number; error: string }> = []
    
    for (let i = 0; i < validSubjects.length; i++) {
      const key = subjectNameKey(validSubjects[i].studyId, validSubjects[i].name)
      if (seen.has(key)) {
        duplicateErrors.push({
          index: i,
          error: `Duplicate subject name '${validSubjects[i].name}' in study`,
        })
      }
      seen.add(key)
    }
    
    if (duplicateErrors.length > 0) {
      return c.json({
        error: 'Duplicate subjects found in batch',
        errors: duplicateErrors,
        created: 0,
      }, 400)
    }
    
    // Insert all subjects in a single transaction (all-or-nothing)
    const now = utcNow()
    const user = c.get('user')
    const trimmedFileName = extractBaseFileName(data.fileName)
    const insertedSubjects = await withWriteTransaction(dbInstance, async (tx) => {
      const out: typeof studySubject.$inferSelect[] = []
      for (const subject of validSubjects) {
        const result = tx
          .insert(studySubject)
          .values({
            studyId: subject.studyId,
            name: subject.name,
            created: now,
            lastUpdated: now,
            createdBy: user?.id,
            updatedBy: user?.id,
          })
          .returning()
          .get()
        const newSubject = Array.isArray(result) ? result[0] : result
        out.push(newSubject as typeof studySubject.$inferSelect)
      }

      const studyIds = [...new Set(out.map((s) => s.studyId))]
      const studyRows: Array<{ id: number; shortCode: string }> = []
      for (const idChunk of chunkArray(studyIds, SQL_IN_CHUNK_SIZE)) {
        studyRows.push(
          ...tx
            .select({ id: study.id, shortCode: study.shortCode })
            .from(study)
            .where(inArray(study.id, idChunk))
            .all(),
        )
      }
      const sortedStudyShortCodes = studyRows
        .map((s) => s.shortCode)
        .sort((a, b) => a.localeCompare(b))
      const cappedStudyCodes = capStringList(sortedStudyShortCodes)

      const targets: ActivityTarget[] = [
        ...studyRows.map((s): ActivityTarget => ({
          entityType: 'study',
          entityId: s.id,
          relation: 'study',
        })),
        ...out.map((s): ActivityTarget => ({
          entityType: 'subject',
          entityId: s.id,
          relation: 'created',
        })),
      ]

      await recordActivity(tx, {
        action: 'import.subjects_bulk',
        targetType: studyRows.length === 1 ? 'study' : null,
        targetId: studyRows.length === 1 ? studyRows[0]!.id : null,
        targetLabel:
          studyRows.length === 1
            ? studyRows[0]!.shortCode
            : (trimmedFileName ??
              (cappedStudyCodes.truncated
                ? `${cappedStudyCodes.items.slice(0, 3).join(', ')} (+${cappedStudyCodes.totalCount - Math.min(3, cappedStudyCodes.items.length)} more)`
                : cappedStudyCodes.items.length > 0
                  ? cappedStudyCodes.items.join(', ')
                  : null)),
        summary: {
          ...(cappedStudyCodes.totalCount === 1 ? { studyShortCode: cappedStudyCodes.items[0] } : {}),
          ...(cappedStudyCodes.items.length > 0 ? { studyShortCodes: cappedStudyCodes.items } : {}),
          ...(cappedStudyCodes.truncated
            ? {
                studyShortCodesTotal: cappedStudyCodes.totalCount,
                studyShortCodesTruncated: true,
              }
            : {}),
          subjectsCreated: out.length,
          ...(trimmedFileName !== undefined ? { fileName: trimmedFileName } : {}),
        },
        targets,
      })

      return out
    })

    return c.json({
      subjects: insertedSubjects.map(stripRawAuditColumns),
      created: insertedSubjects.length,
    }, 201)
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Validate bulk subjects without creating (same body as POST /subjects/bulk)
subjects.post('/bulk/validate', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const schema = z.object({
      fileName: z.string().min(1).optional(),
      subjects: z.array(z.object({
        studyShortCode: z.string().min(1),
        name: z.string().min(1),
      })),
    })
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      const rowErrors = mapIndexedZodRowIssues(parsed.error, 'subjects')
      if (rowErrors) {
        return c.json({ valid: false, errors: rowErrors })
      }
      throw parsed.error
    }
    const data = parsed.data
    if (data.subjects.length === 0) {
      return c.json({ error: 'No subjects provided' }, 400)
    }
    const errors: Array<{ index: number; message: string }> = []
    const validSubjects: Array<{ studyId: number; name: string }> = []
    for (let i = 0; i < data.subjects.length; i++) {
      const subject = data.subjects[i]
      const trimmedName = subject.name.trim()
      const studyValidation = await validateStudyShortCode(dbInstance, subject.studyShortCode)
      if (!studyValidation.valid || !studyValidation.studyId) {
        errors.push({ index: i, message: studyValidation.error || 'Invalid study' })
        continue
      }
      const nameValidation = await validateSubjectName(dbInstance, studyValidation.studyId, trimmedName)
      if (!nameValidation.valid) {
        errors.push({ index: i, message: nameValidation.error || 'Invalid subject name' })
        continue
      }
      validSubjects.push({ studyId: studyValidation.studyId, name: trimmedName })
    }
    const seen = new Set<string>()
    for (let i = 0; i < validSubjects.length; i++) {
      const key = subjectNameKey(validSubjects[i].studyId, validSubjects[i].name)
      if (seen.has(key)) {
        errors.push({ index: i, message: `Duplicate subject name '${validSubjects[i].name}' in study` })
      }
      seen.add(key)
    }
    return c.json({ valid: errors.length === 0, errors })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Create subject with specimens atomically (delegates to bulk-combined-import)
subjects.post('/with-specimens', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const data = withSpecimensRequestSchema.parse(body)
    const user = c.get('user')
    const result = await runOneSubjectWithSpecimens(dbInstance, data, user?.id)
    return c.json(formatOneSubjectWithSpecimensResponse(result), 201)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    if (error instanceof ValidationError) {
      const payload: { error: string; specimenIndex?: number } = { error: error.message }
      if (error.details?.specimenIndex !== undefined) {
        payload.specimenIndex = error.details.specimenIndex
      }
      return c.json(payload, 400)
    }
    return handleRouteError(error, c)
  }
})

// Merge subjects endpoint
subjects.post('/:targetId/merge', memberMiddleware, async (c) => {
  try {
    const targetId = parseInt(requireParam(c, 'targetId'))
    if (isNaN(targetId)) {
      return c.json({ error: 'Invalid target subject ID' }, 400)
    }

    const body = await c.req.json()
    const data = z.object({ sourceId: z.number().int().positive() }).parse(body)
    const user = c.get('user')
    const result = await mergeSubjects(dbInstance, targetId, data.sourceId, user?.id)

    return c.json({
      success: true,
      specimensTransferred: result.specimensTransferred,
      specimensMerged: result.specimensMerged,
      containersMerged: result.containersMerged,
      totalContainersTransferred: result.totalContainersTransferred,
      targetSubject: stripRawAuditColumns(result.targetSubject),
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// Update subject
subjects.put('/:id', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid subject ID' }, 400)
    }

    // Check if subject exists
    const existingSubject = await dbInstance
      .select()
      .from(studySubject)
      .where(eq(studySubject.id, id))
      .get()

    if (!existingSubject) {
      throw new NotFoundError('Subject', id)
    }

    const body = await c.req.json()
    const schema = z.object({
      name: z.string().min(1),
    })
    
    const data = schema.parse(body)
    const trimmedName = data.name.trim()
    
    if (trimmedName !== existingSubject.name) {
      const nameValidation = await validateSubjectName(dbInstance, existingSubject.studyId, trimmedName, { excludeSubjectId: id })
      if (!nameValidation.valid) {
        throw new ValidationError(nameValidation.error ?? 'Invalid subject name')
      }
    }
    
    // Update subject
    const user = c.get('user')
    const updatedSubject = await withWriteTransaction(dbInstance, async (tx) => {
      const [row] = await tx
        .update(studySubject)
        .set({
          name: trimmedName,
          lastUpdated: utcNow(),
          updatedBy: user?.id,
        })
        .where(eq(studySubject.id, id))
        .returning()

      const changes = buildFieldChanges(
        existingSubject as Record<string, unknown>,
        row as Record<string, unknown>,
        ['name'],
      )
      if (Object.keys(changes).length > 0) {
        const studyRow = await tx
          .select({ shortCode: study.shortCode })
          .from(study)
          .where(eq(study.id, existingSubject.studyId))
          .get()

        await recordActivity(tx, {
          action: 'subject.updated',
          targetType: 'subject',
          targetId: id,
          targetLabel: row.name,
          summary: {
            ...(studyRow?.shortCode ? { studyShortCode: studyRow.shortCode } : {}),
            changes,
          },
          targets: [
            { entityType: 'subject', entityId: id, relation: 'updated' },
            { entityType: 'study', entityId: existingSubject.studyId, relation: 'study' },
          ],
        })
      } else {
        exemptCurrentRequestFromActivityGuard('No subject fields changed')
      }

      return row
    })
    
    return c.json({ subject: stripRawAuditColumns(updatedSubject) })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

  return subjects
}
