import { Hono } from 'hono'
import type { Database } from '../db/client'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import { location, micronixPlate, cryovialBox, box, bag, storageType } from '../db/schema'
import { eq, and, sql, desc, isNull } from 'drizzle-orm'
import { validatePage, validateLimit } from '../lib/constants'
import { z } from 'zod'
import {
  buildLocationPath,
  getLocationAncestors,
  getLocationChildren,
  validateLocationHierarchy,
  updateLocationPath,
  getLocationStorageTypeId,
  getLocationHierarchyStats,
  countCollectionsAtLocation,
} from '../lib/location-helpers'
import { createLocation, EXTERNAL_LOCATION_ROOT_ONLY_MESSAGE } from '../lib/location-creation'
import { ConflictError, handleRouteError, NotFoundError, RouteError, ValidationError } from '../lib/error-handler'
import { createAdminMiddleware, createAuthMiddleware, createMemberMiddleware } from '../middleware/auth'
import { utcNow } from '../lib/datetime'
import { requireParam } from '../lib/common-validators'
import { listLocations, loadEffectiveIsExternal } from '../lib/locations/location-read'
import { stripRawAuditColumns } from '../lib/user-attribution'
import { withWriteTransaction } from '../db/write-transaction'
import {
  buildFieldChanges,
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
  type ActivityTarget,
} from '../lib/activity'

/**
 * Create locations routes with database injection
 * @param database - Database instance (required)
 * @param sqliteDatabase - Raw SQLite database instance (required for raw queries)
 */
export function createLocationsRoutes(database: Database, sqliteDatabase: SQLiteDatabase): Hono {
  const locations = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const adminMiddleware = createAdminMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)

// List all locations
locations.get('/', authMiddleware, async (c) => {
  try {
    const search = c.req.query('search')
    // Make pagination optional: if neither page nor limit is provided, return all locations
    const hasPagination = c.req.query('page') !== undefined || c.req.query('limit') !== undefined
    const page = hasPagination ? validatePage(c.req.query('page')) : undefined
    const limit = hasPagination ? await validateLimit(database, c.req.query('limit')) : undefined

    return c.json(await listLocations(database, { search, page, limit }))
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get location by ID
locations.get('/:id', authMiddleware, async (c) => {
  const id = parseInt(requireParam(c, 'id'))
  
  if (isNaN(id)) {
    throw new ValidationError('Invalid location ID')
  }

  const locationRecord = await database
    .select()
    .from(location)
    .where(eq(location.id, id))
    .get()

    if (!locationRecord) {
      throw new NotFoundError('Location', id)
    }

  // Get children, ancestors, path, and effective storage type
  const [children, ancestors, computedPath, effectiveStorageTypeId] = await Promise.all([
    getLocationChildren(database, id),
    getLocationAncestors(sqliteDatabase, id),
    buildLocationPath(sqliteDatabase, id),
    getLocationStorageTypeId(database, id),
  ])
  // A Location and its children share a root, so they are off-site together.
  const effectiveIsExternal = (await loadEffectiveIsExternal(database, [id])).get(id) ?? false

  // Get storage type name if we have a storage type ID
  let storageTypeName: string | null = null
  if (effectiveStorageTypeId) {
    const st = await database
      .select()
      .from(storageType)
      .where(eq(storageType.id, parseInt(effectiveStorageTypeId)))
      .get()
    storageTypeName = st?.name || null
  }

  // Get contents of this location with pagination support for all collection types
  const defaultLimit = 25
  
  // Pagination parameters for each collection type
  const platesPage = validatePage(c.req.query('plates_page'), 'plates_page')
  const platesLimit = await validateLimit(database, c.req.query('plates_limit') || String(defaultLimit))
  const platesOffset = (platesPage - 1) * platesLimit

  const cryovialBoxesPage = validatePage(c.req.query('cryovial_boxes_page'), 'cryovial_boxes_page')
  const cryovialBoxesLimit = await validateLimit(database, c.req.query('cryovial_boxes_limit') || String(defaultLimit))
  const cryovialBoxesOffset = (cryovialBoxesPage - 1) * cryovialBoxesLimit

  const boxesPage = validatePage(c.req.query('boxes_page'), 'boxes_page')
  const boxesLimit = await validateLimit(database, c.req.query('boxes_limit') || String(defaultLimit))
  const boxesOffset = (boxesPage - 1) * boxesLimit

  const bagsPage = validatePage(c.req.query('bags_page'), 'bags_page')
  const bagsLimit = await validateLimit(database, c.req.query('bags_limit') || String(defaultLimit))
  const bagsOffset = (bagsPage - 1) * bagsLimit

  // Get total counts for pagination
  const [platesCountResult, cryovialBoxesCountResult, boxesCountResult, bagsCountResult] = await Promise.all([
    database.select({ count: sql<number>`COUNT(*)`.as('count') }).from(micronixPlate).where(eq(micronixPlate.locationId, id)),
    database.select({ count: sql<number>`COUNT(*)`.as('count') }).from(cryovialBox).where(eq(cryovialBox.locationId, id)),
    database.select({ count: sql<number>`COUNT(*)`.as('count') }).from(box).where(eq(box.locationId, id)),
    database.select({ count: sql<number>`COUNT(*)`.as('count') }).from(bag).where(eq(bag.locationId, id)),
  ])

  const platesTotal = platesCountResult[0]?.count || 0
  const cryovialBoxesTotal = cryovialBoxesCountResult[0]?.count || 0
  const boxesTotal = boxesCountResult[0]?.count || 0
  const bagsTotal = bagsCountResult[0]?.count || 0

  // Fetch paginated results
  const plates = await database
    .select()
    .from(micronixPlate)
    .where(eq(micronixPlate.locationId, id))
    .limit(platesLimit)
    .offset(platesOffset)

  const cryovialBoxes = await database
    .select()
    .from(cryovialBox)
    .where(eq(cryovialBox.locationId, id))
    .limit(cryovialBoxesLimit)
    .offset(cryovialBoxesOffset)

  const regularBoxes = await database
    .select()
    .from(box)
    .where(eq(box.locationId, id))
    .orderBy(desc(box.id))
    .limit(boxesLimit)
    .offset(boxesOffset)

  const bags = await database
    .select()
    .from(bag)
    .where(eq(bag.locationId, id))
    .limit(bagsLimit)
    .offset(bagsOffset)

  // Get hierarchy statistics
  const hierarchyStats = await getLocationHierarchyStats(database, sqliteDatabase, id)

  return c.json({
    location: {
      ...stripRawAuditColumns(locationRecord),
      path: locationRecord.path || computedPath,
      effectiveStorageTypeId: effectiveStorageTypeId || locationRecord.storageTypeId, // Include effective storage type
      effectiveStorageTypeName: storageTypeName, // Include storage type name
      effectiveIsExternal,
    },
    children: children.map((child) => ({
      id: child.id,
      parentId: child.parentId,
      name: child.name,
      storageTypeId: child.storageTypeId,
      description: child.description,
      canContainCollections: child.canContainCollections,
      isExternal: child.isExternal,
      effectiveIsExternal,
      path: child.path,
      created: child.created,
      lastUpdated: child.lastUpdated,
    })),
    ancestors: ancestors.map((a) => stripRawAuditColumns(a as unknown as Record<string, unknown>)),
    contents: {
      micronixPlates: plates.map(stripRawAuditColumns),
      cryovialBoxes: cryovialBoxes.map(stripRawAuditColumns),
      boxes: regularBoxes.map(stripRawAuditColumns),
      bags: bags.map(stripRawAuditColumns),
    },
    pagination: {
      micronixPlates: {
        page: platesPage,
        limit: platesLimit,
        total: platesTotal,
        totalPages: Math.ceil(platesTotal / platesLimit),
      },
      cryovialBoxes: {
        page: cryovialBoxesPage,
        limit: cryovialBoxesLimit,
        total: cryovialBoxesTotal,
        totalPages: Math.ceil(cryovialBoxesTotal / cryovialBoxesLimit),
      },
      boxes: {
        page: boxesPage,
        limit: boxesLimit,
        total: boxesTotal,
        totalPages: Math.ceil(boxesTotal / boxesLimit),
      },
      bags: {
        page: bagsPage,
        limit: bagsLimit,
        total: bagsTotal,
        totalPages: Math.ceil(bagsTotal / bagsLimit),
      },
    },
    hierarchyStats,
  })
})

// Create new location (member or admin)
locations.post('/', memberMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    // Only root locations (parentId is null) require storageTypeId
    const schema = z.object({
      parentId: z.number().nullable().optional(),
      name: z.string().min(1, 'Name is required'),
      storageTypeId: z.coerce.string().optional().nullable(),
      description: z.string().optional().nullable(),
      canContainCollections: z.boolean().optional().default(false),
      isExternal: z.boolean().optional(),
    }).refine(
      (data) => {
        // If parentId is null (root location), storageTypeId is required
        // If parentId is not null (child location), storageTypeId must be null
        if (data.parentId === null || data.parentId === undefined) {
          return data.storageTypeId !== null && data.storageTypeId !== undefined && data.storageTypeId !== ''
        } else {
          return data.storageTypeId === null || data.storageTypeId === undefined || data.storageTypeId === ''
        }
      },
      {
        message: 'Storage type ID is required for root locations and must be null for child locations',
      }
    )

    const data = schema.parse(body)
    const user = c.get('user')
    // Members create Locations; only an Admin marks a root Location as an External Location
    // (#185). A child Location asking for it gets createLocation's root-only 400 instead.
    if (data.parentId == null && data.isExternal === true && user?.role !== 'admin') {
      throw new RouteError(403, { error: 'Only an admin can mark a Location as external' })
    }
    const created = await createLocation(database, {
      parentId: data.parentId ?? null,
      name: data.name,
      storageTypeId: data.parentId == null ? (data.storageTypeId ?? null) : null,
      description: data.description ?? null,
      canContainCollections: data.canContainCollections,
      isExternal: data.isExternal,
      createdBy: user?.id ?? null,
    })

    return c.json({ location: stripRawAuditColumns(created) }, 201)
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Update location (admin only: renaming, moving, and canContainCollections reshape the hierarchy)
locations.put('/:id', adminMiddleware, async (c) => {
  const id = parseInt(requireParam(c, 'id'))

  try {
    if (isNaN(id)) {
      throw new ValidationError('Invalid location ID')
    }

    const body = await c.req.json()
    // Only root locations (parentId is null) require storageTypeId
    const schema = z.object({
      parentId: z.number().nullable().optional(),
      name: z.string().min(1, 'Name is required').optional(),
      storageTypeId: z.coerce.string().optional().nullable(),
      description: z.string().optional().nullable(),
      canContainCollections: z.boolean().optional(),
      isExternal: z.boolean().optional(),
    }).refine(
      (data) => {
        // If parentId is being set to null (becoming root), storageTypeId is required
        // If parentId is being set to non-null (becoming child), storageTypeId must be null
        // If parentId is not being changed, validate based on current state
        if (data.parentId !== undefined) {
          if (data.parentId === null) {
            return data.storageTypeId !== null && data.storageTypeId !== undefined && data.storageTypeId !== ''
          } else {
            return data.storageTypeId === null || data.storageTypeId === undefined || data.storageTypeId === ''
          }
        } else {
          // parentId not being changed - validate based on existing location
          // This will be checked after we fetch the existing location
          return true
        }
      },
      {
        message: 'Storage type ID is required for root locations and must be null for child locations',
      }
    )

    const data = schema.parse(body)

    // Check if location exists
    const existing = await database
      .select()
      .from(location)
      .where(eq(location.id, id))
      .get()

    if (!existing) {
      // No id, so the message stays "Location not found", as the form shows it.
      throw new NotFoundError('Location')
    }

    // A Location that holds Collections must keep holding them (#133).
    if (data.canContainCollections === false && existing.canContainCollections) {
      const held = await countCollectionsAtLocation(database, id)
      if (held > 0) {
        throw new ConflictError(
          `Cannot turn off "can contain collections": this location holds ${held} ${held === 1 ? 'collection' : 'collections'}. Move them to another location first.`,
        )
      }
    }

    // Validate parent if being changed
    if (data.parentId !== undefined) {
      const validationError = await validateLocationHierarchy(database, sqliteDatabase, data.parentId ?? null, id)
      if (validationError) {
        throw new ValidationError(validationError)
      }
    }

    // Determine final parentId and storageTypeId
    const finalParentId = data.parentId !== undefined ? (data.parentId ?? null) : existing.parentId
    const isRoot = finalParentId === null
    
    // Validate storageTypeId based on whether location is root or child
    if (data.storageTypeId !== undefined) {
      if (isRoot && (data.storageTypeId === null || data.storageTypeId === '')) {
        throw new ValidationError('Storage type ID is required for root locations')
      }
      if (!isRoot && data.storageTypeId !== null && data.storageTypeId !== '') {
        throw new ValidationError('Storage type ID must be null for child locations')
      }
    }
    // A child moved to the root needs a storage type (the table CHECK requires it).
    if (isRoot && existing.parentId !== null && !data.storageTypeId) {
      throw new ValidationError('Storage type ID is required when moving a location to the root')
    }
    if (!isRoot && data.isExternal === true) {
      throw new ValidationError(EXTERNAL_LOCATION_ROOT_ONLY_MESSAGE)
    }

    // Check for duplicate name if name or parent is being changed
    if (data.name !== undefined || data.parentId !== undefined) {
      const newName = data.name ?? existing.name
      const newParentId = finalParentId
      
      const duplicate = await database
        .select()
        .from(location)
        .where(
          and(
            eq(location.name, newName),
            newParentId === null ? isNull(location.parentId) : eq(location.parentId, newParentId),
            sql`${location.id} != ${id}`
          )
        )
        .get()

      if (duplicate) {
        throw new ValidationError('Location with this name already exists under the same parent')
      }
    }

    // Build update object
    const updateData: any = {
      lastUpdated: utcNow(),
    }
    if (data.parentId !== undefined) updateData.parentId = data.parentId ?? null
    if (data.name !== undefined) updateData.name = data.name
    // Only root locations have a storage type; moving a root under a parent clears it.
    if (data.storageTypeId !== undefined || !isRoot) {
      updateData.storageTypeId = isRoot ? data.storageTypeId : null
    }
    if (data.description !== undefined) updateData.description = data.description ?? null
    if (data.canContainCollections !== undefined) updateData.canContainCollections = data.canContainCollections
    // Only root Locations are External Locations; moving a root under a parent clears the flag.
    if (!isRoot) {
      updateData.isExternal = false
    } else if (data.isExternal !== undefined) {
      updateData.isExternal = data.isExternal
    }

    const user = c.get('user')
    if (user) {
      updateData.updatedBy = user.id
    }

    const updated = await withWriteTransaction(database, async (tx) => {
      await tx
        .update(location)
        .set(updateData)
        .where(eq(location.id, id))
        .returning()

      // Update paths if parent or name changed
      if (data.parentId !== undefined || data.name !== undefined) {
        await updateLocationPath(tx, sqliteDatabase, id)
      }

      // Fetch updated location
      const row = await tx
        .select()
        .from(location)
        .where(eq(location.id, id))
        .get()

      if (row) {
        const changes = buildFieldChanges(
          existing as Record<string, unknown>,
          row as Record<string, unknown>,
          ['name', 'parentId', 'storageTypeId', 'description', 'canContainCollections', 'isExternal', 'path'],
          { freeTextFields: new Set(['description']) },
        )
        if (Object.keys(changes).length > 0) {
          const targets: ActivityTarget[] = [
            { entityType: 'location', entityId: id, relation: 'updated' },
          ]
          if (existing.parentId !== row.parentId) {
            if (existing.parentId != null) {
              targets.push({ entityType: 'location', entityId: existing.parentId, relation: 'source_location' })
            }
            if (row.parentId != null) {
              targets.push({ entityType: 'location', entityId: row.parentId, relation: 'target_location' })
            }
          }
          await recordActivity(tx, {
            action: 'location.updated',
            targetType: 'location',
            targetId: id,
            targetLabel: row.path || row.name,
            summary: {
              path: row.path || row.name,
              changes,
            },
            targets,
          })
        } else {
          exemptCurrentRequestFromActivityGuard('No location fields changed')
        }
      }

      return row
    })

    return c.json({ location: updated ? stripRawAuditColumns(updated) : updated })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Delete location (member or admin). Only an empty Location can be deleted, whatever the role.
locations.delete('/:id', memberMiddleware, async (c) => {
  const id = parseInt(requireParam(c, 'id'))

  try {
    if (isNaN(id)) {
      throw new ValidationError('Invalid location ID')
    }

    const children = await getLocationChildren(database, id)
    if (children.length > 0) {
      throw new ValidationError('Cannot delete location: it has child locations. Delete them first.')
    }

    if ((await countCollectionsAtLocation(database, id)) > 0) {
      throw new ValidationError('Cannot delete location: it holds collections. Move them to another location first.')
    }

    await withWriteTransaction(database, async (tx) => {
      const deleted = await tx
        .delete(location)
        .where(eq(location.id, id))
        .returning()

      if (deleted.length === 0) {
        throw new NotFoundError('Location', id)
      }

      const deletedRow = deleted[0]
      let storageTypeLabel: string | null = deletedRow.storageTypeId ?? null
      if (deletedRow.storageTypeId) {
        const numericId = Number(deletedRow.storageTypeId)
        if (Number.isInteger(numericId)) {
          const st = await tx
            .select({ name: storageType.name })
            .from(storageType)
            .where(eq(storageType.id, numericId))
            .get()
          if (st?.name) {
            storageTypeLabel = st.name
          }
        }
      }

      const targets: ActivityTarget[] = [
        { entityType: 'location', entityId: id, relation: 'deleted' },
      ]
      if (deletedRow.parentId != null) {
        targets.push({ entityType: 'location', entityId: deletedRow.parentId, relation: 'source_location' })
      }

      await recordActivity(tx, {
        action: 'location.deleted',
        targetType: 'location',
        targetId: id,
        targetLabel: deletedRow.path || deletedRow.name,
        summary: {
          path: deletedRow.path || deletedRow.name,
          storageType: storageTypeLabel,
        },
        targets,
      })
    })

    return c.json({ message: 'Location deleted successfully' })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

  return locations
}

// Default export removed - routes must be created with database injection via createLocationsRoutes()
// This will be handled in index.ts
