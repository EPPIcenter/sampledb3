import { Hono } from 'hono'
import type { Database } from '../db/client'
import { storageContainer, micronixTube, cryovialTube, paper, staticWell, tag, storageContainerTag, unit } from '../db/schema'
import { eq, and, sql, inArray } from 'drizzle-orm'
import { z } from 'zod'
import {
  archiveContainerRequestSchema,
  bulkArchivePreviewRequestSchema,
  bulkArchiveRequestSchema,
  containerQuantityBoundsError,
  restoreContainerRequestSchema,
} from '@sampledb/contract'
import { validatePage, validateLimit } from '../lib/constants'
import { createAuthMiddleware, createMemberMiddleware } from '../middleware/auth'
import { utcNow } from '../lib/datetime'
import { requireParam } from '../lib/common-validators'
import { describeArchivedHolders, findContainersByBarcode, findTubesUsingBarcode } from '../lib/identifier-resolution'
import { enrichContainerForApi, enrichContainersForApi, toEnrichedContainerApi } from '../lib/container-api-enrichment'
import { loadContainerReadViews } from '../lib/container-read-view'
import { mapEnrichedContainerToWire, mapEnrichedContainersToWire } from '../lib/container-wire-mapper'
import {
  handleRouteError,
  RouteError,
  containersFetchFailedBody,
  NotFoundError,
  ValidationError,
} from '../lib/error-handler'
import { withWriteTransaction } from '../db/write-transaction'
import { archiveContainer, executeBulkArchive, previewBulkArchive, restoreContainer } from '../lib/container-custody'
import { validateUnitForContainerType } from '../lib/validation'
import { containerAtLocation, containerHasAllTags, containerHasCustody, parseCustodyQueryParam } from '../lib/container-selection'
import { idListQueryParam, idQueryParam } from '../lib/query-params'
import {
  buildFieldChanges,
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
} from '../lib/activity'

/** The request body as JSON; a body that is not JSON is a ValidationError. */
async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return (await request.json()) as unknown
  } catch {
    throw new ValidationError('Request body must be JSON')
  }
}

/**
 * Create containers routes with database injection
 * @param database - Database instance (required)
 */
export function createContainersRoutes(database: Database): Hono {
  const containers = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)

// List containers with filters
containers.get('/', authMiddleware, async (c) => {
  try {
    const specimenId = idQueryParam('specimen_id', c.req.query('specimen_id'))
    const locationId = idQueryParam('location_id', c.req.query('location_id'))
    const tagIds = idListQueryParam('tag_ids', c.req.queries('tag_ids'))
    const custody = parseCustodyQueryParam([
      ...(c.req.queries('custody') ?? []),
      ...(c.req.queries('custody[]') ?? []),
    ])
    const page = validatePage(c.req.query('page'))
    const limit = await validateLimit(database, c.req.query('limit'))
    const offset = (page - 1) * limit
    
    let query = database.select().from(storageContainer)
    let countQuery = database.select({ count: sql<number>`COUNT(*)`.as('count') }).from(storageContainer)
    
    const conditions = []
    
    if (specimenId !== undefined) {
      conditions.push(eq(storageContainer.specimenId, specimenId))
    }
    
    const tags = containerHasAllTags(tagIds ?? [])
    if (tags) conditions.push(tags)

    if (locationId !== undefined) {
      conditions.push(containerAtLocation(locationId))
    }

    const custodyCondition = containerHasCustody(custody)
    if (custodyCondition) conditions.push(custodyCondition)

    if (conditions.length > 0) {
      const whereClause = and(...conditions) as any
      query = query.where(whereClause) as any
      countQuery = countQuery.where(whereClause) as any
    }
    
    const [containersList, countResult] = await Promise.all([
      query.limit(limit).offset(offset),
      countQuery,
    ])
    
    const total = countResult[0]?.count || 0
    
    // Enrich containers with location and tags info
    const enrichedContainers = await enrichContainersForApi(database, containersList)
    
    return c.json({
      containers: mapEnrichedContainersToWire(enrichedContainers),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    })
  } catch (error: unknown) {
    if (error instanceof ValidationError) return handleRouteError(error, c)
    return handleRouteError(
      new RouteError(500, containersFetchFailedBody('Failed to fetch containers', error), error),
      c,
    )
  }
})

// Get container by ID with full details
containers.get('/:id', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid container ID' }, 400)
    }

    // Get base container
    const container = await database
      .select()
      .from(storageContainer)
      .where(eq(storageContainer.id, id))
      .get()

    if (!container) {
      return c.json({ error: 'Container not found' }, 404)
    }

    const view = (await loadContainerReadViews(database, [container])).at(0)
    if (!view) {
      return c.json({ error: 'Container not found' }, 404)
    }

    return c.json({
      container: mapEnrichedContainerToWire(toEnrichedContainerApi(view)),
      specimen: view.specimen,
      source: view.source,
    })
  } catch (error: unknown) {
    return handleRouteError(
      new RouteError(500, containersFetchFailedBody('Failed to fetch container', error), error),
      c,
    )
  }
})

// Update container. Every change is saved, or none: the checks and writes share one transaction.
const containerPatchSchema = z.object({
  comment: z.string().optional(),
  remainingQuantity: z.number().optional(),
  unitId: z.number().int().optional(),
  tagIds: z.array(z.number().int()).optional(), // Replaces the Container's Tags
  barcode: z.union([z.string(), z.null()]).optional(),
  sublabel: z.union([z.string(), z.null()]).optional(),
})

type ContainerSubtype = 'micronix_tube' | 'cryovial_tube' | 'paper' | 'static_well'

async function containerSubtypeOf(database: Database, id: number): Promise<ContainerSubtype | null> {
  const [micronixInfo, cryovialInfo, paperInfo, staticWellInfo] = await Promise.all([
    database.select({ id: micronixTube.id }).from(micronixTube).where(eq(micronixTube.id, id)).get(),
    database.select({ id: cryovialTube.id }).from(cryovialTube).where(eq(cryovialTube.id, id)).get(),
    database.select({ id: paper.id }).from(paper).where(eq(paper.id, id)).get(),
    database.select({ id: staticWell.id }).from(staticWell).where(eq(staticWell.id, id)).get(),
  ])
  if (micronixInfo) return 'micronix_tube'
  if (cryovialInfo) return 'cryovial_tube'
  if (paperInfo) return 'paper'
  if (staticWellInfo) return 'static_well'
  return null
}

/** The barcode to store (null clears it). Throws when this subtype can't take one. */
function nextBarcode(containerType: ContainerSubtype | null, rawBarcode: string | null): string | null {
  if (containerType === 'paper') {
    throw new ValidationError('Paper containers use sublabel for spot identifiers, not barcode')
  }
  if (containerType === 'static_well' || !containerType) {
    throw new ValidationError('Barcode cannot be set for this container type')
  }
  const trimmed = rawBarcode?.trim() ?? ''
  if (containerType === 'micronix_tube') {
    if (rawBarcode === null) throw new ValidationError('Micronix tube barcode cannot be cleared')
    if (trimmed.length === 0) throw new ValidationError('Micronix tube barcode cannot be empty')
  }
  return trimmed.length === 0 ? null : trimmed
}

function nextSublabel(containerType: ContainerSubtype | null, rawSublabel: string | null): string | null {
  if (containerType !== 'paper') {
    throw new ValidationError('Sublabel can only be set for paper containers')
  }
  const trimmed = rawSublabel?.trim() ?? ''
  return trimmed.length === 0 ? null : trimmed
}

/** The tube barcode or Paper sublabel the Container has now. */
async function currentIdentifier(database: Database, id: number, containerType: ContainerSubtype | null): Promise<string | null> {
  switch (containerType) {
    case 'micronix_tube':
      return (await database.select({ value: micronixTube.barcode }).from(micronixTube).where(eq(micronixTube.id, id)).get())?.value ?? null
    case 'cryovial_tube':
      return (await database.select({ value: cryovialTube.barcode }).from(cryovialTube).where(eq(cryovialTube.id, id)).get())?.value ?? null
    case 'paper':
      return (await database.select({ value: paper.sublabel }).from(paper).where(eq(paper.id, id)).get())?.value ?? null
    default:
      return null
  }
}

/**
 * Rejects a barcode or sublabel another Container already has. A tube barcode is compared
 * with every tube's barcode ignoring case and surrounding whitespace. An unchanged value is
 * not checked, so a Container whose barcode was duplicated before this check existed still saves.
 */
async function assertIdentifierFree(
  database: Database,
  id: number,
  containerType: ContainerSubtype | null,
  identifier: string | null,
  label: 'Barcode' | 'Sublabel',
): Promise<void> {
  if (identifier === null) return
  if (identifier === (await currentIdentifier(database, id, containerType))?.trim()) return
  const takenBy =
    label === 'Barcode'
      ? await findTubesUsingBarcode(database, identifier, id)
      : (await findContainersByBarcode(database, identifier)).filter((match) => match.containerId !== id)
  if (takenBy.length === 0) return
  // Name the stored spelling when only a case or whitespace variant collides.
  const asVariant = takenBy.some((match) => match.barcode === identifier) ? '' : ` as '${takenBy[0].barcode}'`
  const archived = describeArchivedHolders(takenBy)
  throw new ValidationError(`${label} '${identifier}' is already in use${asVariant}${archived ? ` by ${archived}` : ''}`, {
    containerIds: takenBy.map((match) => match.containerId),
  })
}

/** De-duplicated Tag ids, after checking that each one exists. */
async function knownTagIds(database: Database, tagIds: number[]): Promise<number[]> {
  const unique = [...new Set(tagIds)]
  if (unique.length === 0) return unique
  const found = await database.select({ id: tag.id }).from(tag).where(inArray(tag.id, unique))
  const foundIds = new Set(found.map((row) => row.id))
  const unknown = unique.filter((tagId) => !foundIds.has(tagId))
  if (unknown.length > 0) {
    throw new ValidationError(`Unknown tag id${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`, {
      unknownTagIds: unknown,
    })
  }
  return unique
}

async function resolveContainerLabel(
  tx: Database,
  id: number,
  containerType: ContainerSubtype | null,
): Promise<string> {
  const identifier = await currentIdentifier(tx, id, containerType)
  if (identifier) return identifier
  if (containerType === 'static_well') {
    const well = await tx.select({ position: staticWell.position }).from(staticWell).where(eq(staticWell.id, id)).get()
    if (well?.position) return `Static well ${well.position}`
    return 'Static well'
  }
  if (containerType === 'cryovial_tube') {
    const cryo = await tx.select({ position: cryovialTube.position }).from(cryovialTube).where(eq(cryovialTube.id, id)).get()
    if (cryo?.position) return `Cryovial tube ${cryo.position}`
    return 'Cryovial tube'
  }
  if (containerType === 'paper') return 'Paper'
  if (containerType === 'micronix_tube') return 'Micronix tube'
  return 'Container'
}

containers.patch('/:id', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      throw new ValidationError('Invalid container ID')
    }

    const data = containerPatchSchema.parse(await c.req.json())
    const { tagIds, unitId, barcode: rawBarcode, sublabel: rawSublabel, comment, remainingQuantity } = data
    const userId = c.get('user')?.id

    const updated = await withWriteTransaction(database, async (tx) => {
      const container = await tx
        .select({
          id: storageContainer.id,
          specimenId: storageContainer.specimenId,
          totalQuantity: storageContainer.totalQuantity,
          remainingQuantity: storageContainer.remainingQuantity,
          unitId: storageContainer.unitId,
          comment: storageContainer.comment,
        })
        .from(storageContainer)
        .where(eq(storageContainer.id, id))
        .get()
      if (!container) {
        throw new NotFoundError('Container', id)
      }
      const containerType = await containerSubtypeOf(tx, id)
      const prevIdentifier = await currentIdentifier(tx, id, containerType)

      // Check everything before the first write.
      if (remainingQuantity !== undefined) {
        const quantityError = containerQuantityBoundsError({ totalQuantity: container.totalQuantity, remainingQuantity })
        if (quantityError) throw new ValidationError(quantityError)
      }
      if (unitId !== undefined) {
        const known = await tx.select({ id: unit.id }).from(unit).where(eq(unit.id, unitId)).get()
        if (!known) throw new ValidationError(`Unknown unit id: ${unitId}`)
      }
      if (unitId !== undefined && containerType) {
        const validation = await validateUnitForContainerType(tx, containerType, unitId)
        if (!validation.valid) {
          throw new ValidationError(validation.error ?? 'Invalid unit for this container type')
        }
      }
      const newBarcode = rawBarcode === undefined ? undefined : nextBarcode(containerType, rawBarcode)
      if (newBarcode !== undefined) await assertIdentifierFree(tx, id, containerType, newBarcode, 'Barcode')
      const newSublabel = rawSublabel === undefined ? undefined : nextSublabel(containerType, rawSublabel)
      if (newSublabel !== undefined) await assertIdentifierFree(tx, id, containerType, newSublabel, 'Sublabel')
      const newTagIds = tagIds === undefined ? undefined : await knownTagIds(tx, tagIds)

      let prevTagNames: string | null = null
      let nextTagNames: string | null = null
      if (newTagIds !== undefined) {
        const existingTags = await tx
          .select({ name: tag.name })
          .from(tag)
          .innerJoin(storageContainerTag, eq(tag.id, storageContainerTag.tagId))
          .where(eq(storageContainerTag.storageContainerId, id))
        prevTagNames = existingTags.map((t) => t.name).sort().join(', ') || null
        if (newTagIds.length > 0) {
          const nextTags = await tx.select({ name: tag.name }).from(tag).where(inArray(tag.id, newTagIds))
          nextTagNames = nextTags.map((t) => t.name).sort().join(', ') || null
        }
      }

      const [row] = await tx
        .update(storageContainer)
        .set({
          ...(comment !== undefined && { comment: comment.trim() === '' ? null : comment }),
          ...(remainingQuantity !== undefined && { remainingQuantity }),
          ...(unitId !== undefined && { unitId }),
          lastUpdated: utcNow(),
          updatedBy: userId,
        })
        .where(eq(storageContainer.id, id))
        .returning()

      if (newTagIds !== undefined) {
        await tx.delete(storageContainerTag).where(eq(storageContainerTag.storageContainerId, id))
        if (newTagIds.length > 0) {
          await tx.insert(storageContainerTag).values(newTagIds.map((tagId) => ({ storageContainerId: id, tagId })))
        }
      }

      if (newBarcode !== undefined) {
        if (containerType === 'micronix_tube' && newBarcode !== null) {
          await tx.update(micronixTube).set({ barcode: newBarcode }).where(eq(micronixTube.id, id))
        } else if (containerType === 'cryovial_tube') {
          await tx.update(cryovialTube).set({ barcode: newBarcode }).where(eq(cryovialTube.id, id))
        }
      }
      if (newSublabel !== undefined) {
        await tx.update(paper).set({ sublabel: newSublabel }).where(eq(paper.id, id))
      }

      const beforeFields: Record<string, unknown> = {
        comment: container.comment,
        remainingQuantity: container.remainingQuantity,
        unitId: container.unitId,
        ...(newBarcode !== undefined ? { barcode: prevIdentifier } : {}),
        ...(newSublabel !== undefined ? { sublabel: prevIdentifier } : {}),
        ...(newTagIds !== undefined ? { tags: prevTagNames } : {}),
      }
      const afterFields: Record<string, unknown> = {
        comment: row.comment,
        remainingQuantity: row.remainingQuantity,
        unitId: row.unitId,
        ...(newBarcode !== undefined ? { barcode: newBarcode } : {}),
        ...(newSublabel !== undefined ? { sublabel: newSublabel } : {}),
        ...(newTagIds !== undefined ? { tags: nextTagNames } : {}),
      }
      const trackedFields = [
        'comment',
        'remainingQuantity',
        'unitId',
        ...(newBarcode !== undefined ? ['barcode'] : []),
        ...(newSublabel !== undefined ? ['sublabel'] : []),
        ...(newTagIds !== undefined ? ['tags'] : []),
      ]
      const changes = buildFieldChanges(beforeFields, afterFields, trackedFields, {
        freeTextFields: new Set(['comment']),
      })

      if (Object.keys(changes).length > 0) {
        const targetLabel = await resolveContainerLabel(tx, id, containerType)
        await recordActivity(tx, {
          action: 'container.updated',
          targetType: 'container',
          targetId: id,
          targetLabel,
          summary: {
            ...(containerType ? { containerType } : {}),
            changes,
          },
          targets: [
            { entityType: 'container', entityId: id, relation: 'updated' },
            { entityType: 'specimen', entityId: container.specimenId, relation: 'specimen' },
          ],
        })
      } else {
        exemptCurrentRequestFromActivityGuard('No container fields changed')
      }

      return row
    })

    const enriched = await enrichContainerForApi(database, updated)
    return c.json({ container: mapEnrichedContainerToWire(enriched) })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

// Preview a bulk archive (ADR 0015): what it would archive and skip. Changes nothing.
containers.post('/archive/preview', memberMiddleware, async (c) => {
  try {
    const { selection } = bulkArchivePreviewRequestSchema.parse(await readJsonBody(c.req.raw))
    return c.json(await previewBulkArchive(database, { selection }))
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

// Archive many Containers at once, by id, Collection, or tube barcodes (ADR 0015): one transaction, one Activity event.
containers.post('/archive', memberMiddleware, async (c) => {
  try {
    const { selection, reason, zeroRemainingQuantity } = bulkArchiveRequestSchema.parse(await readJsonBody(c.req.raw))
    const result = await executeBulkArchive(database, {
      selection,
      reason,
      zeroRemainingQuantity,
      userId: c.get('user')?.id,
    })
    return c.json(result)
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

// Archive a Container: take it out of its Collection and Grid position, keep its record (ADR 0015).
containers.post('/:id/archive', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      throw new ValidationError('Invalid container ID')
    }
    // Every field is optional, so an empty body archives with no reason.
    const raw = await c.req.text()
    let json: unknown = {}
    if (raw.trim() !== '') {
      try {
        json = JSON.parse(raw)
      } catch {
        throw new ValidationError('Request body must be JSON')
      }
    }
    const { reason, zeroRemainingQuantity } = archiveContainerRequestSchema.parse(json)

    const archived = await archiveContainer(database, {
      containerId: id,
      reason,
      zeroRemainingQuantity,
      userId: c.get('user')?.id,
    })

    const enriched = await enrichContainerForApi(database, archived)
    return c.json({ container: mapEnrichedContainerToWire(enriched) })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

// Return an Archived container to an existing Collection (ADR 0015).
containers.post('/:id/restore', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      throw new ValidationError('Invalid container ID')
    }
    let json: unknown
    try {
      json = await c.req.json()
    } catch {
      throw new ValidationError('Request body must be JSON')
    }
    const { collection, position, remainingQuantity } = restoreContainerRequestSchema.parse(json)

    const restored = await restoreContainer(database, {
      containerId: id,
      collection,
      position,
      remainingQuantity,
      userId: c.get('user')?.id,
    })

    const enriched = await enrichContainerForApi(database, restored)
    return c.json({ container: mapEnrichedContainerToWire(enriched) })
  } catch (error: unknown) {
    return handleRouteError(error, c)
  }
})

// Get container tags
containers.get('/:id/tags', authMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid container ID' }, 400)
    }

    const tags = await database
      .select({ id: tag.id, name: tag.name })
      .from(tag)
      .innerJoin(storageContainerTag, eq(tag.id, storageContainerTag.tagId))
      .where(eq(storageContainerTag.storageContainerId, id))

    return c.json({ tags })
  } catch (error: unknown) {
    return handleRouteError(
      new RouteError(500, containersFetchFailedBody('Failed to fetch container tags', error), error),
      c,
    )
  }
})

// Add tag to container
containers.post('/:id/tags', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    
    if (isNaN(id)) {
      return c.json({ error: 'Invalid container ID' }, 400)
    }

    const body = await c.req.json()
    const schema = z.object({
      tagId: z.number().int(),
    })
    
    const { tagId } = schema.parse(body)

    // Check if container exists
    const container = await database.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
    if (!container) {
      return c.json({ error: 'Container not found' }, 404)
    }

    // Check if tag exists
    const tagRecord = await database.select().from(tag).where(eq(tag.id, tagId)).get()
    if (!tagRecord) {
      return c.json({ error: 'Tag not found' }, 404)
    }

    const userId = c.get('user')?.id
    // Add tag (ignore if already exists due to primary key constraint) and bump container authorship.
    await withWriteTransaction(database, async (tx) => {
      const inserted = await tx
        .insert(storageContainerTag)
        .values({
          storageContainerId: id,
          tagId,
        })
        .onConflictDoNothing()
        .returning()

      if (inserted.length > 0) {
        await tx
          .update(storageContainer)
          .set({
            lastUpdated: utcNow(),
            updatedBy: userId,
          })
          .where(eq(storageContainer.id, id))

        const containerType = await containerSubtypeOf(tx, id)
        const targetLabel = await resolveContainerLabel(tx, id, containerType)
        await recordActivity(tx, {
          action: 'container.tag_added',
          targetType: 'container',
          targetId: id,
          targetLabel,
          summary: {
            tagName: tagRecord.name,
            tagId,
          },
          targets: [
            { entityType: 'container', entityId: id, relation: 'updated' },
            { entityType: 'tag', entityId: tagId, relation: 'affected' },
          ],
        })
      } else {
        exemptCurrentRequestFromActivityGuard('Tag already present on container')
      }
    })

    return c.json({ success: true })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// Remove tag from container
containers.delete('/:id/tags/:tagId', memberMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    const tagId = parseInt(requireParam(c, 'tagId'))
    
    if (isNaN(id) || isNaN(tagId)) {
      return c.json({ error: 'Invalid container ID or tag ID' }, 400)
    }

    const userId = c.get('user')?.id
    const deleted = await withWriteTransaction(database, async (tx) => {
      const rows = await tx
        .delete(storageContainerTag)
        .where(
          and(
            eq(storageContainerTag.storageContainerId, id),
            eq(storageContainerTag.tagId, tagId)
          )
        )
        .returning()

      if (rows.length > 0) {
        await tx
          .update(storageContainer)
          .set({
            lastUpdated: utcNow(),
            updatedBy: userId,
          })
          .where(eq(storageContainer.id, id))

        const tagRecord = await tx.select({ name: tag.name }).from(tag).where(eq(tag.id, tagId)).get()
        const containerType = await containerSubtypeOf(tx, id)
        const targetLabel = await resolveContainerLabel(tx, id, containerType)
        await recordActivity(tx, {
          action: 'container.tag_removed',
          targetType: 'container',
          targetId: id,
          targetLabel,
          summary: {
            tagName: tagRecord?.name ?? String(tagId),
            tagId,
          },
          targets: [
            { entityType: 'container', entityId: id, relation: 'updated' },
            { entityType: 'tag', entityId: tagId, relation: 'affected' },
          ],
        })
      }

      return rows
    })

    if (deleted.length === 0) {
      return c.json({ error: 'Tag association not found' }, 404)
    }
    return c.json({ success: true })
  } catch (error: unknown) {
    return handleRouteError(
      new RouteError(500, containersFetchFailedBody('Failed to remove tag', error), error),
      c,
    )
  }
})

  return containers
}
