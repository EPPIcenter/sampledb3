import { eq } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../db/client'
import { location, micronixPlate, cryovialBox, box, bag, sheet } from '../../db/schema'
import type { CollectionType } from './types'

export type { CollectionType } from './types'

/**
 * Collection types whose names identify one record. Sheet names repeat across boxes and bags,
 * so sheets resolve by name and parent through resolveSheetsByName instead.
 */
export type NamedCollectionType = Exclude<CollectionType, 'sheet'>

/** Resolve collection by name. */
export async function resolveCollectionByName(
  name: string,
  type: NamedCollectionType,
  database: Database,
): Promise<number | null> {
  switch (type) {
    case 'micronix_plate': {
      const plate = await database
        .select({ id: micronixPlate.id })
        .from(micronixPlate)
        .where(eq(micronixPlate.name, name))
        .get()
      return plate?.id ?? null
    }
    case 'cryovial_box': {
      const boxRecord = await database
        .select({ id: cryovialBox.id })
        .from(cryovialBox)
        .where(eq(cryovialBox.name, name))
        .get()
      return boxRecord?.id ?? null
    }
    case 'box': {
      const boxRecord = await database
        .select({ id: box.id })
        .from(box)
        .where(eq(box.name, name))
        .get()
      return boxRecord?.id ?? null
    }
    case 'bag': {
      const bagRecord = await database
        .select({ id: bag.id })
        .from(bag)
        .where(eq(bag.name, name))
        .get()
      return bagRecord?.id ?? null
    }
    default:
      return null
  }
}

/**
 * Sheets with this name, optionally only those in the box or bag named parentName.
 * Sheet names are not unique (default names like "Sheet-1" repeat in every box, and legacy
 * bags hold many same-named sheets), so callers must handle several matches.
 */
export async function resolveSheetsByName(
  database: Database,
  name: string,
  parentName?: string,
): Promise<number[]> {
  const rows = await database
    .select({ id: sheet.id, boxName: box.name, bagName: bag.name })
    .from(sheet)
    .leftJoin(box, eq(sheet.boxId, box.id))
    .leftJoin(bag, eq(sheet.bagId, bag.id))
    .where(eq(sheet.name, name))
  return rows
    .filter((row) => parentName === undefined || row.boxName === parentName || row.bagName === parentName)
    .map((row) => row.id)
}

/** Resolve collection by barcode (micronix plates and cryovial boxes only). */
export async function resolveCollectionByBarcode(
  barcode: string,
  type: CollectionType,
  database: Database,
): Promise<number | null> {
  switch (type) {
    case 'micronix_plate': {
      const plate = await database
        .select({ id: micronixPlate.id })
        .from(micronixPlate)
        .where(eq(micronixPlate.barcode, barcode))
        .get()
      return plate?.id ?? null
    }
    case 'cryovial_box': {
      const boxRecord = await database
        .select({ id: cryovialBox.id })
        .from(cryovialBox)
        .where(eq(cryovialBox.barcode, barcode))
        .get()
      return boxRecord?.id ?? null
    }
    default:
      return null
  }
}

/** Resolve collection by name, then barcode when applicable. */
export async function resolveCollection(
  identifier: string,
  type: NamedCollectionType,
  database: Database,
): Promise<number | null> {
  const byName = await resolveCollectionByName(identifier, type, database)
  if (byName) return byName

  if (type === 'micronix_plate' || type === 'cryovial_box') {
    const byBarcode = await resolveCollectionByBarcode(identifier, type, database)
    if (byBarcode) return byBarcode
  }

  return null
}

/** Get collection location ID (sheets resolve via parent box or bag). */
export async function getCollectionLocation(
  database: Database,
  collectionId: number,
  type: CollectionType,
): Promise<number | null> {
  switch (type) {
    case 'micronix_plate': {
      const plate = await database
        .select({ locationId: micronixPlate.locationId })
        .from(micronixPlate)
        .where(eq(micronixPlate.id, collectionId))
        .get()
      return plate?.locationId ?? null
    }
    case 'cryovial_box': {
      const boxRecord = await database
        .select({ locationId: cryovialBox.locationId })
        .from(cryovialBox)
        .where(eq(cryovialBox.id, collectionId))
        .get()
      return boxRecord?.locationId ?? null
    }
    case 'box': {
      const boxRecord = await database
        .select({ locationId: box.locationId })
        .from(box)
        .where(eq(box.id, collectionId))
        .get()
      return boxRecord?.locationId ?? null
    }
    case 'bag': {
      const bagRecord = await database
        .select({ locationId: bag.locationId })
        .from(bag)
        .where(eq(bag.id, collectionId))
        .get()
      return bagRecord?.locationId ?? null
    }
    case 'sheet': {
      const sheetRecord = await database
        .select({ boxId: sheet.boxId, bagId: sheet.bagId })
        .from(sheet)
        .where(eq(sheet.id, collectionId))
        .get()

      if (sheetRecord?.boxId) {
        return getCollectionLocation(database, sheetRecord.boxId, 'box')
      }
      if (sheetRecord?.bagId) {
        return getCollectionLocation(database, sheetRecord.bagId, 'bag')
      }
      return null
    }
    default:
      return null
  }
}

export const checkCollectionsBodySchema = z.object({
  collections: z.array(
    z.object({
      identifier: z.string(),
      type: z.enum(['micronix_plate', 'cryovial_box', 'box', 'bag']),
    }),
  ),
})

export const resolveCollectionBodySchema = z.object({
  name: z.string().min(1),
  type: z.enum(['box', 'bag', 'micronix_plate', 'cryovial_box']),
})

export const validatePlateScanBodySchema = z.object({
  csvText: z.string(),
  plateId: z.number().int().positive().optional(),
  scannerConfigurationId: z.string().min(1),
})

export const createMicronixPlateBodySchema = z.object({
  name: z.string().min(1),
  locationId: z.number().int(),
  barcode: z.string().optional(),
})

export const createCryovialBoxBodySchema = z.object({
  name: z.string().min(1),
  locationId: z.number().int(),
  barcode: z.string().optional(),
})

export const createBoxBodySchema = z.object({
  name: z.string().min(1),
  locationId: z.number().int(),
})

export const createBagBodySchema = z.object({
  name: z.string().min(1),
  locationId: z.number().int(),
})

export const resolveContainersBodySchema = z.object({
  identifiers: z.array(
    z.union([
      z.object({ type: z.literal('barcode'), barcode: z.string().min(1) }),
      z.object({
        type: z.literal('position'),
        sourceCollectionName: z.string().min(1),
        sourcePosition: z.string().min(1),
      }),
      z.object({ type: z.literal('container_id'), containerId: z.number().int().positive() }),
    ]),
  ),
})

export const moveContainersBodySchema = z.object({
  collectionType: z.enum(['micronix_plate', 'cryovial_box', 'box', 'bag', 'sheet']).optional(),
  atomicMode: z.enum(['all_or_nothing', 'best_effort']).default('all_or_nothing'),
  mappings: z.array(
    z.object({
      fromCollectionName: z.string().min(1),
      toCollectionName: z.string().min(1),
      /** For sheets: box or bag holding the source / target sheet (sheet names repeat). */
      fromParentName: z.string().min(1).optional(),
      toParentName: z.string().min(1).optional(),
    }),
  ),
  moves: z.array(
    z.object({
      identifier: z.union([
        z.object({ type: z.literal('barcode'), barcode: z.string().min(1) }),
        z.object({
          type: z.literal('position'),
          sourceCollectionName: z.string().min(1),
          sourcePosition: z.string().min(1),
        }),
        z.object({ type: z.literal('container_id'), containerId: z.number().int().positive() }),
      ]),
      targetPosition: z.string().optional(),
    }),
  ),
})

export const moveSheetsBodySchema = z.object({
  sheetIds: z.array(z.number().int().positive()),
  targetCollectionId: z.number().int().positive(),
  targetCollectionType: z.enum(['box', 'bag']),
})

const moveableCollectionTypeSchema = z.enum(['micronix_plate', 'cryovial_box', 'box', 'bag'])

/**
 * One request moves Collections of any type in one transaction: each move names its type,
 * or inherits the top-level `collectionType`.
 */
export const moveCollectionsBodySchema = z.object({
  collectionType: moveableCollectionTypeSchema.optional(),
  atomicMode: z.enum(['all_or_nothing', 'best_effort']).default('all_or_nothing'),
  moves: z.array(
    z.object({
      collectionType: moveableCollectionTypeSchema.optional(),
      identifier: z.union([
        z.object({ type: z.literal('id'), id: z.number().int().positive() }),
        z.object({
          type: z.literal('name'),
          name: z.string().min(1),
          locationId: z.number().int().positive().optional(),
          locationPath: z.string().optional(),
        }),
        z.object({
          type: z.literal('barcode'),
          barcode: z.string().min(1),
          locationId: z.number().int().positive().optional(),
          locationPath: z.string().optional(),
        }),
      ]),
      targetLocationId: z.number().int().positive(),
    }),
  ),
})

export const deleteWithContentsBodySchema = z.object({
  collectionType: z.enum(['micronix_plate', 'cryovial_box', 'box', 'bag']),
  id: z.number().int().positive(),
  removeEmptySubjects: z.boolean().optional().default(false),
})

export async function checkCollectionsExist(
  database: Database,
  collections: Array<{ identifier: string; type: NamedCollectionType }>,
) {
  return Promise.all(
    collections.map(async (col) => {
      const exists = await resolveCollection(col.identifier, col.type, database)
      return {
        identifier: col.identifier,
        type: col.type,
        exists: !!exists,
        id: exists || null,
      }
    }),
  )
}

/**
 * Return the subset of physical Collections referenced by a bulk import template CSV
 * that do not exist yet in the database (matching name by name and barcode by barcode,
 * per ADR 0010 Collection identity rules).
 */
export async function findMissingBulkImportCollections<
  T extends { type: NamedCollectionType; name?: string; barcode?: string },
>(database: Database, refs: readonly T[]): Promise<T[]> {
  const missing: T[] = []
  for (const ref of refs) {
    const byName = ref.name ? await resolveCollectionByName(ref.name, ref.type, database) : null
    if (byName !== null) continue
    const byBarcode = ref.barcode
      ? await resolveCollectionByBarcode(ref.barcode, ref.type, database)
      : null
    if (byBarcode !== null) continue
    missing.push(ref)
  }
  return missing
}

export async function resolveNamedCollection(
  database: Database,
  name: string,
  type: 'box' | 'bag' | 'micronix_plate' | 'cryovial_box',
) {
  const id = await resolveCollectionByName(name, type, database)
  if (!id) {
    return { found: false as const }
  }

  const locationId = await getCollectionLocation(database, id, type)
  let locationName: string | undefined
  if (locationId != null) {
    const loc = await database
      .select({ name: location.name, path: location.path })
      .from(location)
      .where(eq(location.id, locationId))
      .get()
    locationName = loc?.path ?? loc?.name ?? undefined
  }

  return {
    found: true as const,
    id,
    name,
    type,
    locationId: locationId ?? undefined,
    locationName,
  }
}
