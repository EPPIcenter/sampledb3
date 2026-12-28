import { Hono, type Context } from 'hono'
import { z } from 'zod'
import type { Database } from '../db/client'
import { executeMoves, type BatchMoveRequest, type ContainerInfo } from '../lib/container-move'
import { AmbiguousBarcodeError, type BarcodeMatch } from '../lib/identifier-resolution'
import { executeCollectionMoves, type CollectionMoveRequest } from '../lib/collection-move'
import { createAdminMiddleware, createAuthMiddleware, createMemberMiddleware } from '../middleware/auth'
import { handleRouteError, RouteError } from '../lib/error-handler'
import { deleteCollectionWithContents, preflightCollectionDelete } from '../lib/collection-delete-cascade'
import { deleteEmptyCollection } from '../lib/collections/collection-delete-empty'
import { validatePlateScan, inferPlateOrGetReport } from '../lib/plate-scan-validation'
import { requireParam } from '../lib/common-validators'
import {
  getMicronixPlateDetail,
  getCryovialBoxDetail,
  getGenericBoxDetail,
  getBagDetail,
  getSheetDetail,
} from '../lib/collections/collection-detail'
import {
  createMicronixPlate,
  createCryovialBox,
  createGenericBox,
  createBag,
  CollectionLocationNotFoundError,
  CollectionLocationNotAllowedError,
  CollectionNameExistsError,
} from '../lib/collections/collection-create'
import { updateCollection, updateCollectionBodySchema } from '../lib/collections/collection-update'
import { listAllCollections, listCollectionsByType } from '../lib/collections/collection-list'
import {
  checkCollectionsExist,
  resolveNamedCollection,
  checkCollectionsBodySchema,
  resolveCollectionBodySchema,
  validatePlateScanBodySchema,
  createMicronixPlateBodySchema,
  createCryovialBoxBodySchema,
  createBoxBodySchema,
  createBagBodySchema,
  resolveContainersBodySchema,
  moveContainersBodySchema,
  moveSheetsBodySchema,
  moveCollectionsBodySchema,
  deleteWithContentsBodySchema,
} from '../lib/collections/collection-resolve'
import { collectionDeletePreflightSchema } from '@sampledb/contract'
import {
  moveSheetsToCollection,
  SheetMoveTargetNotFoundError,
  SheetNotFoundError,
} from '../lib/collections/sheet-move'
import type { CollectionType } from '../lib/collections/types'

function mapCreateCollectionError(error: unknown, c: { json: (body: unknown, status?: number) => Response }) {
  if (error instanceof CollectionLocationNotFoundError) return c.json({ error: error.message }, 404)
  if (error instanceof CollectionLocationNotAllowedError) return c.json({ error: error.message }, 400)
  if (error instanceof CollectionNameExistsError) return c.json({ error: error.message }, 400)
  return null
}

/**
 * Respond with a move's result. A move that moved anything returns 200, because those moves
 * are committed: `success` is false and `errors` lists the rows a best-effort move skipped.
 * A move that moved nothing throws a `RouteError` for the caller's `handleRouteError`: a 400
 * whose body (`error`, `moved`, `errors`) the web's move workflows read.
 */
function moveResultResponse(
  c: Context,
  result: { success: boolean; moved: number; errors?: Array<{ row: number; error: string }> },
) {
  if (result.moved === 0 && !result.success) {
    throw new RouteError(400, { error: 'Move operation failed', moved: 0, errors: result.errors })
  }
  return c.json({ success: result.success, moved: result.moved, errors: result.errors })
}

const deleteEmptyCollectionParamsSchema = z.object({
  collectionType: z.enum(['micronix_plate', 'cryovial_box', 'box', 'bag']),
  id: z.string().regex(/^\d+$/, 'Invalid collection ID').transform(Number).pipe(z.number().int().positive()),
})

const updateCollectionParamsSchema = deleteEmptyCollectionParamsSchema.extend({
  collectionType: z.enum(['micronix_plate', 'cryovial_box', 'box', 'bag', 'sheet']),
})

/**
 * Create collections routes with database injection
 * @param database - Database instance (required)
 */
export function createCollectionsRoutes(database: Database): Hono {
  const collections = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const memberMiddleware = createMemberMiddleware(database)
  const adminMiddleware = createAdminMiddleware(database)

  collections.get('/plates/micronix/:id', authMiddleware, async (c) => {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) return c.json({ error: 'Invalid plate ID' }, 400)

    const detail = await getMicronixPlateDetail(database, id)
    if (!detail) return c.json({ error: 'Plate not found' }, 404)
    return c.json(detail)
  })

  collections.post('/plates/micronix/validate-scan', authMiddleware, memberMiddleware, async (c) => {
    try {
      const data = validatePlateScanBodySchema.parse(await c.req.json())

      let plateId: number
      let inferredPlate = false

      if (data.plateId != null) {
        plateId = data.plateId
      } else {
        const inferResult = await inferPlateOrGetReport(database, {
          csvText: data.csvText,
          scannerConfigurationId: data.scannerConfigurationId,
        })
        if ('inferenceReport' in inferResult) {
          return c.json({ inferenceReport: inferResult.inferenceReport })
        }
        plateId = inferResult.plate.id
        inferredPlate = true
      }

      const result = await validatePlateScan(database, {
        csvText: data.csvText,
        plateId,
        scannerConfigurationId: data.scannerConfigurationId,
      })
      return c.json({ ...result, ...(inferredPlate && { inferredPlate: true }) })
    } catch (error) {
      if (error instanceof Error) {
        if (error.message === 'Scanner configuration not found') return c.json({ error: error.message }, 400)
        if (error.message === 'Plate not found') return c.json({ error: error.message }, 404)
        if (error.message.startsWith('Cannot infer plate:')) {
          return c.json({ error: error.message }, 400)
        }
      }
      return handleRouteError(error, c)
    }
  })

  collections.get('/boxes/cryovial/:id', authMiddleware, async (c) => {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) return c.json({ error: 'Invalid box ID' }, 400)

    const detail = await getCryovialBoxDetail(database, id)
    if (!detail) return c.json({ error: 'Box not found' }, 404)
    return c.json(detail)
  })

  collections.get('/boxes/:id', authMiddleware, async (c) => {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) return c.json({ error: 'Invalid box ID' }, 400)

    const detail = await getGenericBoxDetail(database, id)
    if (!detail) return c.json({ error: 'Box not found' }, 404)
    return c.json(detail)
  })

  collections.get('/bags/:id', authMiddleware, async (c) => {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) return c.json({ error: 'Invalid bag ID' }, 400)

    const detail = await getBagDetail(database, id)
    if (!detail) return c.json({ error: 'Bag not found' }, 404)
    return c.json(detail)
  })

  collections.get('/sheets/:id', authMiddleware, async (c) => {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) return c.json({ error: 'Invalid sheet ID' }, 400)

    const detail = await getSheetDetail(database, id)
    if (!detail) return c.json({ error: 'Sheet not found' }, 404)
    return c.json(detail)
  })

  collections.post('/check', memberMiddleware, async (c) => {
    try {
      const data = checkCollectionsBodySchema.parse(await c.req.json())
      const results = await checkCollectionsExist(database, data.collections)
      return c.json({ results })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  collections.post('/resolve', authMiddleware, async (c) => {
    try {
      const data = resolveCollectionBodySchema.parse(await c.req.json())
      const result = await resolveNamedCollection(database, data.name, data.type)
      return c.json(result)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  collections.post('/plates/micronix', memberMiddleware, async (c) => {
    try {
      const data = createMicronixPlateBodySchema.parse(await c.req.json())
      const user = c.get('user')
      const result = await createMicronixPlate(database, { ...data, userId: user?.id })
      return c.json(result, 201)
    } catch (error) {
      const mapped = mapCreateCollectionError(error, c)
      if (mapped) return mapped
      return handleRouteError(error, c)
    }
  })

  collections.post('/boxes/cryovial', memberMiddleware, async (c) => {
    try {
      const data = createCryovialBoxBodySchema.parse(await c.req.json())
      const user = c.get('user')
      const result = await createCryovialBox(database, { ...data, userId: user?.id })
      return c.json(result, 201)
    } catch (error) {
      const mapped = mapCreateCollectionError(error, c)
      if (mapped) return mapped
      return handleRouteError(error, c)
    }
  })

  collections.post('/boxes', memberMiddleware, async (c) => {
    try {
      const data = createBoxBodySchema.parse(await c.req.json())
      const user = c.get('user')
      const result = await createGenericBox(database, { ...data, userId: user?.id })
      return c.json(result, 201)
    } catch (error) {
      const mapped = mapCreateCollectionError(error, c)
      if (mapped) return mapped
      return handleRouteError(error, c)
    }
  })

  collections.post('/bags', memberMiddleware, async (c) => {
    try {
      const data = createBagBodySchema.parse(await c.req.json())
      const user = c.get('user')
      const result = await createBag(database, { ...data, userId: user?.id })
      return c.json(result, 201)
    } catch (error) {
      const mapped = mapCreateCollectionError(error, c)
      if (mapped) return mapped
      return handleRouteError(error, c)
    }
  })

  collections.post('/containers/resolve', memberMiddleware, async (c) => {
    try {
      const data = resolveContainersBodySchema.parse(await c.req.json())
      const { resolveContainersByIdentifiers } = await import('../lib/container-move')
      const containers = await resolveContainersByIdentifiers(database, data.identifiers)

      // An identifier a Scan move can't use comes back with no container and the error saying why:
      // an ambiguous barcode also lists its candidates; an Archived container must be returned to storage.
      const result: Array<
        | { identifier: unknown; container: ContainerInfo }
        | { identifier: unknown; container: null; error: string; candidates?: BarcodeMatch[] }
      > = []
      for (const [key, resolved] of containers.entries()) {
        const identifier = data.identifiers.find(
          (id) =>
            (id.type === 'barcode' && id.barcode === key) ||
            (id.type === 'position' && `${id.sourceCollectionName}:${id.sourcePosition}` === key) ||
            (id.type === 'container_id' && `container_${id.containerId}` === key),
        )
        if ('container' in resolved) {
          result.push({ identifier: identifier || key, container: resolved.container })
        } else {
          result.push({
            identifier: identifier || key,
            container: null,
            error: resolved.error.message,
            ...(resolved.error instanceof AmbiguousBarcodeError ? { candidates: resolved.error.candidates } : {}),
          })
        }
      }

      return c.json({ containers: result })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  collections.get('/list-all', authMiddleware, async (c) => {
    try {
      const items = await listAllCollections(database)
      return c.json({ collections: items })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  collections.get('/list/:type', authMiddleware, async (c) => {
    try {
      const type = requireParam(c, 'type') as CollectionType
      const result = await listCollectionsByType(database, type)
      return c.json({ collections: result })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  collections.post('/containers/move', memberMiddleware, async (c) => {
    try {
      const data = moveContainersBodySchema.parse(await c.req.json())
      const result = await executeMoves(database, data as BatchMoveRequest, { userId: c.get('user')?.id ?? null })
      return moveResultResponse(c, result)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  collections.post('/sheets/move', memberMiddleware, async (c) => {
    try {
      const data = moveSheetsBodySchema.parse(await c.req.json())
      const result = await moveSheetsToCollection(
        database,
        data.sheetIds,
        data.targetCollectionId,
        data.targetCollectionType,
        c.get('user')?.id,
      )
      return c.json({ success: true, moved: result.moved })
    } catch (error) {
      if (error instanceof SheetMoveTargetNotFoundError || error instanceof SheetNotFoundError) {
        return c.json({ error: error.message }, 404)
      }
      return handleRouteError(error, c)
    }
  })

  collections.post('/move', memberMiddleware, async (c) => {
    try {
      const data = moveCollectionsBodySchema.parse(await c.req.json())
      const moveResult = await executeCollectionMoves(database, data as CollectionMoveRequest, {
        userId: c.get('user')?.id ?? null,
      })
      return moveResultResponse(c, moveResult)
    } catch (error: unknown) {
      return handleRouteError(error, c)
    }
  })

  // Member or admin: renaming a Collection is an ordinary edit (CONTEXT.md, Roles).
  collections.patch('/:collectionType/:id', memberMiddleware, async (c) => {
    try {
      const { collectionType, id } = updateCollectionParamsSchema.parse({
        collectionType: requireParam(c, 'collectionType'),
        id: requireParam(c, 'id'),
      })
      const input = updateCollectionBodySchema.parse(await c.req.json())
      const collection = await updateCollection(
        database,
        { type: collectionType, id, userId: c.get('user')?.id },
        input,
      )
      return c.json({ collection })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // Member or admin: deleting an empty Collection removes nothing else (CONTEXT.md, Roles).
  collections.delete('/:collectionType/:id', memberMiddleware, async (c) => {
    try {
      const parsed = deleteEmptyCollectionParamsSchema.parse({
        collectionType: requireParam(c, 'collectionType'),
        id: requireParam(c, 'id'),
      })
      const result = await deleteEmptyCollection(database, {
        type: parsed.collectionType,
        id: parsed.id,
      })
      return c.json(result)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // Admin-only: deleting a Collection with its contents is a destructive action (CONTEXT.md, Roles).
  collections.post('/delete-with-contents/preflight', adminMiddleware, async (c) => {
    try {
      const parsed = deleteWithContentsBodySchema
        .pick({ collectionType: true, id: true })
        .parse(await c.req.json())
      const result = await preflightCollectionDelete(database, {
        type: parsed.collectionType,
        id: parsed.id,
      })
      return c.json(collectionDeletePreflightSchema.parse(result))
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  collections.post('/delete-with-contents', adminMiddleware, async (c) => {
    try {
      const parsed = deleteWithContentsBodySchema.parse(await c.req.json())
      const result = await deleteCollectionWithContents(database, {
        type: parsed.collectionType,
        id: parsed.id,
        removeEmptySubjects: parsed.removeEmptySubjects,
      })
      return c.json(result)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  return collections
}
