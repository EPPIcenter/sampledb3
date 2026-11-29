import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Database } from '../db/client'
import { location, type Location } from '../db/schema'
import { withWriteTransaction } from '../db/write-transaction'
import { utcNow } from './datetime'
import { ValidationError } from './error-handler'
import { insertedRow } from './inserted-row'

const MAX_LOCATION_PATH_DEPTH = 20

export interface CreateLocationInput {
  parentId?: number | null
  name: string
  storageTypeId?: string | null
  description?: string | null
  canContainCollections?: boolean
  createdBy?: number | null
}

/**
 * Walk up the parent chain from `parentId` to build the materialized path (`root → ... → name`).
 * Matches `buildLocationPath` in `location-helpers.ts` without requiring a separate sqlite handle.
 */
async function computePathForNewLocation(
  database: Database,
  parentId: number | null,
  name: string,
): Promise<string | null> {
  const segments = [name]
  let currentId = parentId
  let depth = 0

  while (currentId !== null) {
    if (depth >= MAX_LOCATION_PATH_DEPTH) {
      return null
    }
    const parent = await database
      .select({ id: location.id, parentId: location.parentId, name: location.name })
      .from(location)
      .where(eq(location.id, currentId))
      .get()
    if (!parent) {
      return null
    }
    segments.unshift(parent.name)
    currentId = parent.parentId
    depth += 1
  }

  return segments.join(' → ')
}

/**
 * Create a single Location row, enforcing root/child storageTypeId rules, parent existence,
 * sibling name uniqueness, and materialized path computation.
 * Shared by `POST /api/locations` and the `create_location` MCP tool.
 */
export async function createLocation(
  database: Database,
  input: CreateLocationInput,
): Promise<Location> {
  if (!input.name || input.name.length === 0) {
    throw new ValidationError('Name is required')
  }

  const parentId = input.parentId ?? null
  const normalizedStorageTypeId =
    input.storageTypeId !== undefined && input.storageTypeId !== null && input.storageTypeId !== ''
      ? input.storageTypeId
      : null

  if (parentId === null && normalizedStorageTypeId === null) {
    throw new ValidationError(
      'Storage type ID is required for root locations and must be null for child locations',
    )
  }

  if (parentId !== null && normalizedStorageTypeId !== null) {
    throw new ValidationError(
      'Storage type ID is required for root locations and must be null for child locations',
    )
  }

  if (parentId !== null) {
    const parent = await database
      .select({ id: location.id })
      .from(location)
      .where(eq(location.id, parentId))
      .get()
    if (!parent) {
      throw new ValidationError('Parent location not found')
    }
  }

  const existing = await database
    .select({ id: location.id })
    .from(location)
    .where(
      and(
        eq(location.name, input.name),
        parentId === null ? isNull(location.parentId) : eq(location.parentId, parentId),
      ),
    )
    .get()

  if (existing) {
    throw new ValidationError('Location with this name already exists under the same parent')
  }

  const path = await computePathForNewLocation(database, parentId, input.name)
  const now = utcNow()
  const result = await database
    .insert(location)
    .values({
      parentId,
      name: input.name,
      storageTypeId: parentId === null ? normalizedStorageTypeId : null,
      description: input.description ?? null,
      canContainCollections: input.canContainCollections ?? false,
      path,
      created: now,
      lastUpdated: now,
      createdBy: input.createdBy ?? null,
      updatedBy: input.createdBy ?? null,
    })
    .returning()

  return insertedRow(result, 'location')
}

export interface CreateLocationPathInput {
  segments: readonly string[]
  canContainCollections?: boolean
  /**
   * Storage type ID for a new root Location, or a resolver invoked inside the transaction
   * only when the root does not already exist.
   */
  storageTypeId?: string | null | ((txDb: Database, rootName: string) => Promise<string>)
  description?: string | null
  createdBy?: number | null
}

export interface CreateLocationPathResult {
  location: Location
  created: Location[]
  existing: Location[]
}

async function findChildLocationByName(
  database: Database,
  parentId: number | null,
  name: string,
): Promise<Location | undefined> {
  const parentCondition =
    parentId === null ? isNull(location.parentId) : eq(location.parentId, parentId)

  const exact = await database
    .select()
    .from(location)
    .where(and(eq(location.name, name), parentCondition))
    .get()
  if (exact) {
    return exact
  }

  const caseInsensitive = await database
    .select()
    .from(location)
    .where(and(sql`lower(${location.name}) = lower(${name})`, parentCondition))
    .all()

  if (caseInsensitive.length === 1) {
    return caseInsensitive[0]
  }
  if (caseInsensitive.length > 1) {
    throw new ValidationError(
      `Multiple Locations match "${name}" under the same parent: ${caseInsensitive.map((r) => r.name).join(', ')}. Use the exact casing.`,
    )
  }
  return undefined
}

/**
 * Walk a full Location path from root to leaf inside a single write transaction, leaving
 * existing levels untouched and creating every missing level via `createLocation`.
 */
export async function createLocationPath(
  database: Database,
  input: CreateLocationPathInput,
): Promise<CreateLocationPathResult> {
  if (input.segments.length === 0) {
    throw new ValidationError('Location path must not be empty')
  }
  for (const segment of input.segments) {
    if (!segment || segment.trim().length === 0) {
      throw new ValidationError('Location path contains an empty level name')
    }
  }

  return withWriteTransaction(database, async (txDb) => {
    const existing: Location[] = []
    const created: Location[] = []
    let parentId: number | null = null
    let lastLocation!: Location

    for (let i = 0; i < input.segments.length; i++) {
      const name = input.segments[i]!
      const isRoot = i === 0
      const isLast = i === input.segments.length - 1

      const found = await findChildLocationByName(txDb, parentId, name)
      if (found) {
        existing.push(found)
        parentId = found.id
        lastLocation = found
        continue
      }

      let rootStorageTypeId: string | null = null
      if (isRoot) {
        if (typeof input.storageTypeId === 'function') {
          rootStorageTypeId = await input.storageTypeId(txDb, name)
        } else {
          rootStorageTypeId = input.storageTypeId ?? null
        }
        if (!rootStorageTypeId) {
          throw new ValidationError(
            `Storage type is required when creating a new root Location ("${name}").`,
          )
        }
      }

      const inserted = await createLocation(txDb, {
        parentId,
        name,
        storageTypeId: isRoot ? rootStorageTypeId : null,
        canContainCollections: isLast ? (input.canContainCollections ?? false) : false,
        description: isLast ? (input.description ?? null) : null,
        createdBy: input.createdBy ?? null,
      })

      created.push(inserted)
      parentId = inserted.id
      lastLocation = inserted
    }

    return {
      location: lastLocation,
      created,
      existing,
    }
  })
}
