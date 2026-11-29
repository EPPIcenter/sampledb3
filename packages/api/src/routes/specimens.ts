import { Hono } from 'hono'
import type { Database } from '../db/client'
import { withWriteTransaction } from '../db/write-transaction'
import { controlBatch, specimen, specimenType, study } from '../db/schema'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { listSpecimens } from '../lib/specimens/specimen-read'
import { validateSpecimenData } from '../lib/validation'
import { createContainerForSpecimen, pickContainerQuantity } from '../lib/container-creation'
import { resolveContainerByContainerId } from '../lib/container-move'
import type { RegistrationContainer } from '../lib/specimen-registration'
import { withActivityScope } from '../lib/activity'
import { ConflictError, handleRouteError, NotFoundError, ValidationError } from '../lib/error-handler'
import { containerSchema, containerSchemaWithLocation } from '../lib/schemas'
import { createAuthMiddleware, createMemberMiddleware } from '../middleware/auth'
import { utcNow } from '../lib/datetime'
import { requireParam } from '../lib/common-validators'
import { validateBulkSpecimenRows, createBulkSpecimenRows } from '../lib/registration-orchestrator'
import { mapIndexedZodRowIssues } from '../lib/bulk-validate-zod'
import { insertedRow } from '../lib/inserted-row'
import {
  collectAuditUserIds,
  loadUserAttributions,
  stripRawAuditColumns,
  withUserAttribution,
} from '../lib/user-attribution'

/**
 * Create specimens routes with database injection
 * @param database - Database instance (required)
 */
export function createSpecimensRoutes(database: Database): Hono {
  const dbInstance = database
  const specimens = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)

// Search specimens
specimens.get('/', authMiddleware, async (c) => {
  try {
    return c.json(await listSpecimens(dbInstance, {
      sourceType: c.req.query('source_type'),
      study: c.req.query('study'),
      subjectId: c.req.query('subject_id'),
      controlBatchId: c.req.query('control_batch_id'),
      specimenTypeId: c.req.query('specimen_type_id'),
      collectionDateFrom: c.req.query('collection_date_from'),
      collectionDateTo: c.req.query('collection_date_to'),
      createdFrom: c.req.query('created_from'),
      createdTo: c.req.query('created_to'),
      barcode: c.req.query('barcode'),
      search: c.req.query('search'),
      page: c.req.query('page'),
      limit: c.req.query('limit'),
      sort: c.req.query('sort'),
      order: c.req.query('order'),
    }))
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get specimen by ID
specimens.get('/:id', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid specimen ID' }, 400)
    }

    const specimenRecord = await dbInstance
      .select({
        id: specimen.id,
        studySubjectId: specimen.studySubjectId,
        controlBatchId: specimen.controlBatchId,
        specimenTypeId: specimen.specimenTypeId,
        collectionDate: specimen.collectionDate,
        created: specimen.created,
        lastUpdated: specimen.lastUpdated,
        createdBy: specimen.createdBy,
        updatedBy: specimen.updatedBy,
        specimenType: {
          id: specimenType.id,
          name: specimenType.name,
        },
      })
      .from(specimen)
      .leftJoin(specimenType, eq(specimen.specimenTypeId, specimenType.id))
      .where(eq(specimen.id, id))
      .get()

    if (!specimenRecord) {
      throw new NotFoundError('Specimen', id)
    }

    const userMap = await loadUserAttributions(dbInstance, collectAuditUserIds([specimenRecord]))
    return c.json({ specimen: withUserAttribution(specimenRecord, userMap) })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Add container to existing specimen
specimens.post('/:id/containers', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      return c.json({ error: 'Invalid specimen ID' }, 400)
    }

    const specimenRecord = await dbInstance
      .select({ id: specimen.id })
      .from(specimen)
      .where(eq(specimen.id, id))
      .get()

    if (!specimenRecord) {
      throw new NotFoundError('Specimen', id)
    }

    const body = await c.req.json()
    // Same shape as POST /specimens: write input plus optional unitId/quantity overrides.
    const parsed = containerSchema.parse(body)
    if (parsed == null) {
      throw new ValidationError('Container is required')
    }
    const container = parsed as RegistrationContainer

    const user = c.get('user')
    const result = await createContainerForSpecimen(id, container, dbInstance, {
      userId: user?.id,
      quantity: pickContainerQuantity(container),
    })

    if (!result.success) {
      const message = result.error || 'Failed to create container'
      throw result.conflict ? new ConflictError(message) : new ValidationError(message)
    }

    return c.json({ containerId: result.containerId }, 201)
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Create specimen
specimens.post('/', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()

    const schema = z.object({
      sourceType: z.enum(['subject', 'control']),
      sourceId: z.number().int().optional(),
      studyShortCode: z.string().optional(),
      subjectName: z.string().optional(),
      specimenTypeId: z.number().int().optional(),
      specimenTypeName: z.string().optional(),
      collectionDate: z.string().optional(),
      container: containerSchema,
    })
    
    const data = schema.parse(body)
    
    const validation = await validateSpecimenData({
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      studyShortCode: data.studyShortCode,
      subjectName: data.subjectName,
      specimenTypeId: data.specimenTypeId,
      specimenTypeName: data.specimenTypeName,
      collectionDate: data.collectionDate,
    }, dbInstance)
    
    if (!validation.valid || !validation.resolved) {
      throw new ValidationError(validation.error || 'Invalid specimen data')
    }
    
    const now = utcNow()
    const user = c.get('user')
    const resolved = validation.resolved
    const insertData: {
      studySubjectId: number | null
      controlBatchId: number | null
      specimenTypeId: number
      collectionDate?: string
      created: string
      lastUpdated: string
      createdBy?: number
      updatedBy?: number
    } = {
      studySubjectId: resolved.studySubjectId ?? null,
      controlBatchId: resolved.controlBatchId ?? null,
      specimenTypeId: resolved.specimenTypeId,
      created: now,
      lastUpdated: now,
      createdBy: user?.id,
      updatedBy: user?.id,
    }

    if (resolved.collectionDate) {
      insertData.collectionDate = resolved.collectionDate
    }

    const { newSpecimen, containerResult } = await withWriteTransaction(dbInstance, (tx) =>
      withActivityScope(tx, { action: 'specimen.registered' }, async (scope) => {
        const createdSpecimen = insertedRow(
          await tx.insert(specimen).values(insertData).returning(),
          'specimen',
        )
        let createdContainer: { success: boolean; containerId?: number; error?: string } | null =
          null
        let collectionName: string | undefined

        if (data.container) {
          const container = data.container as RegistrationContainer
          const result = await createContainerForSpecimen(createdSpecimen.id, container, tx, {
            userId: user?.id,
            quantity: pickContainerQuantity(container),
            newlyCreatedSpecimen: true,
          })
          if (!result.success) {
            const message = result.error || 'Failed to create container'
            throw result.conflict ? new ConflictError(message) : new ValidationError(message)
          }
          createdContainer = result
          if (result.containerId !== undefined) {
            const containerInfo = await resolveContainerByContainerId(tx, result.containerId)
            collectionName = containerInfo?.currentCollectionName ?? undefined
          }
        } else {
          scope.addTarget({
            entityType: 'specimen',
            entityId: createdSpecimen.id,
            relation: 'created',
          })
          if (resolved.studySubjectId != null) {
            scope.addTarget({
              entityType: 'subject',
              entityId: resolved.studySubjectId,
              relation: 'subject',
            })
          }
          if (resolved.studyId != null) {
            scope.addTarget({
              entityType: 'study',
              entityId: resolved.studyId,
              relation: 'study',
            })
          }
          if (resolved.controlBatchId != null) {
            scope.addTarget({
              entityType: 'control_batch',
              entityId: resolved.controlBatchId,
              relation: 'affected',
            })
          }
        }

        const specimenTypeName = tx
          .select({ name: specimenType.name })
          .from(specimenType)
          .where(eq(specimenType.id, resolved.specimenTypeId))
          .get()?.name
        const studyShortCode =
          resolved.studyId != null
            ? tx
                .select({ shortCode: study.shortCode })
                .from(study)
                .where(eq(study.id, resolved.studyId))
                .get()?.shortCode
            : undefined
        const controlBatchName =
          resolved.controlBatchId != null
            ? tx
                .select({ name: controlBatch.name })
                .from(controlBatch)
                .where(eq(controlBatch.id, resolved.controlBatchId))
                .get()?.name
            : undefined

        scope.setTarget({
          targetType: 'specimen',
          targetId: createdSpecimen.id,
          targetLabel: specimenTypeName ?? `Specimen #${createdSpecimen.id}`,
        })
        scope.setSummary({
          ...(specimenTypeName !== undefined ? { specimenType: specimenTypeName } : {}),
          ...(data.container ? { containerType: data.container.containerType } : {}),
          containersCreated: createdContainer ? 1 : 0,
          specimenReused: false,
          ...(studyShortCode !== undefined ? { studyShortCode } : {}),
          ...(controlBatchName !== undefined ? { controlBatchName } : {}),
          ...(collectionName !== undefined ? { collectionName } : {}),
        })

        return { newSpecimen: createdSpecimen, containerResult: createdContainer }
      }),
    )

    return c.json({
      specimen: {
        ...stripRawAuditColumns(newSpecimen),
        ...(resolved.studyId != null ? { studyId: resolved.studyId } : {}),
      },
      container: containerResult ? { containerId: containerResult.containerId } : null,
    }, 201)
  } catch (error) {
    return handleRouteError(error, c)
  }
  })

// Create multiple specimens (bulk)
specimens.post('/bulk', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const schema = z.object({
      fileName: z.string().min(1).optional(),
      specimens: z.array(z.object({
        sourceType: z.enum(['subject', 'control']),
        sourceId: z.number().int().optional(),
        studyShortCode: z.string().optional(),
        subjectName: z.string().optional(),
        specimenTypeName: z.string().min(1),
        collectionDate: z.string().optional(),
        container: containerSchemaWithLocation,
      })),
    })
    
    const data = schema.parse(body)

    if (data.specimens.length === 0) {
      return c.json({ error: 'No specimens provided' }, 400)
    }

    const user = c.get('user')
    const createResult = await createBulkSpecimenRows(dbInstance, data.specimens, user?.id, {
      fileName: data.fileName,
    })

    if (!createResult.success) {
      return c.json({
        error: 'Validation failed',
        errors: createResult.errors.map(({ index, message }) => ({ index, error: message })),
        created: 0,
      }, 400)
    }

    return c.json({
      specimens: createResult.result.specimens.map(stripRawAuditColumns),
      created: createResult.result.created,
      containersCreated: createResult.result.containersCreated,
    }, 201)
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Validate bulk specimens without creating (same body as POST /specimens/bulk)
specimens.post('/bulk/validate', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const schema = z.object({
      specimens: z.array(z.object({
        sourceType: z.enum(['subject', 'control']),
        sourceId: z.number().int().optional(),
        studyShortCode: z.string().optional(),
        subjectName: z.string().optional(),
        specimenTypeName: z.string().min(1),
        collectionDate: z.string().optional(),
        container: containerSchemaWithLocation,
      })),
    })
    const parsed = schema.safeParse(body)
    if (!parsed.success) {
      const rowErrors = mapIndexedZodRowIssues(parsed.error, 'specimens')
      if (rowErrors) {
        return c.json({ valid: false, errors: rowErrors })
      }
      throw parsed.error
    }
    const data = parsed.data
    if (data.specimens.length === 0) {
      return c.json({ error: 'No specimens provided' }, 400)
    }
    const result = await validateBulkSpecimenRows(dbInstance, data.specimens)
    return c.json(result)
  } catch (error) {
    return handleRouteError(error, c)
  }
})

  return specimens
}
