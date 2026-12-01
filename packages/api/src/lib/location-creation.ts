import { and, eq, isNull, sql } from 'drizzle-orm'
import type { Database } from '../db/client'
import { location, storageType, type Location } from '../db/schema'
import { withWriteTransaction } from '../db/write-transaction'
import {
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
  withActivityScope,
  type ActivityTarget,
} from './activity'
import { utcNow } from './datetime'
import { ValidationError } from './error-handler'
import { insertedRow } from './inserted-row'
import { computeLocationPath, MAX_LOCATION_PATH_DEPTH } from './locations/location-path'

function lookupStorageTypeName(database: Database, storageTypeId: string | null): string | undefined {
  if (!storageTypeId) return undefined
  const numericId = Number.parseInt(storageTypeId, 10)
  if (Number.isNaN(numericId)) return undefined
  return database
    .select({ name: storageType.name })
    .from(storageType)
    .where(eq(storageType.id, numericId))
    .get()?.name
}

/** Refusal for `isExternal: true` on a child Location: only a root Location holds the flag (#185). */
export const EXTERNAL_LOCATION_ROOT_ONLY_MESSAGE =
  'Only a root Location can be marked external; child Locations inherit it from their root'

export interface CreateLocationInput {
  parentId?: number | null
  name: string
  storageTypeId?: string | null
  description?: string | null
  canContainCollections?: boolean
  /** Mark a root Location as an External Location. Refused on a child Location. */
  isExternal?: boolean
  createdBy?: number | null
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

  if (parentId !== null && input.isExternal === true) {
    throw new ValidationError(EXTERNAL_LOCATION_ROOT_ONLY_MESSAGE)
  }

  return withWriteTransaction(database, async (tx) => {
    let parentPath: string | undefined
    if (parentId !== null) {
      let currentParentId: number | null = parentId
      let ancestorDepth = 0
      while (currentParentId !== null) {
        const parent = await tx
          .select({ id: location.id, parentId: location.parentId, name: location.name, path: location.path })
          .from(location)
          .where(eq(location.id, currentParentId))
          .get()
        if (!parent) {
          if (ancestorDepth === 0) {
            throw new ValidationError('Parent location not found')
          }
          break
        }
        if (ancestorDepth === 0) {
          parentPath = parent.path ?? parent.name
        }
        ancestorDepth += 1
        if (ancestorDepth >= MAX_LOCATION_PATH_DEPTH) {
          throw new ValidationError(
            `Location path cannot exceed ${MAX_LOCATION_PATH_DEPTH} levels`,
          )
        }
        currentParentId = parent.parentId
      }
    }

    const existing = await tx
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

    const path = await computeLocationPath(tx, parentId, input.name)
    const now = utcNow()
    const result = await tx
      .insert(location)
      .values({
        parentId,
        name: input.name,
        storageTypeId: parentId === null ? normalizedStorageTypeId : null,
        description: input.description ?? null,
        canContainCollections: input.canContainCollections ?? false,
        isExternal: parentId === null && input.isExternal === true,
        path,
        created: now,
        lastUpdated: now,
        createdBy: input.createdBy ?? null,
        updatedBy: input.createdBy ?? null,
      })
      .returning()

    const created = insertedRow(result, 'location')
    const storageTypeName =
      parentId === null ? lookupStorageTypeName(tx, normalizedStorageTypeId) : undefined
    const targets: ActivityTarget[] = [
      { entityType: 'location', entityId: created.id, relation: 'created' },
      ...(parentId !== null
        ? [{ entityType: 'location' as const, entityId: parentId, relation: 'parent' as const }]
        : []),
    ]

    await recordActivity(tx, {
      action: 'location.created',
      targetType: 'location',
      targetId: created.id,
      targetLabel: created.path ?? created.name,
      summary: {
        path: created.path ?? created.name,
        ...(storageTypeName !== undefined ? { storageType: storageTypeName } : {}),
        canContainCollections: created.canContainCollections,
        ...(created.isExternal ? { isExternal: true } : {}),
        ...(parentPath !== undefined ? { parentPath } : {}),
        createdCount: 1,
      },
      targets,
    })

    return created
  })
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
  if (input.segments.length > MAX_LOCATION_PATH_DEPTH) {
    throw new ValidationError(
      `Location path cannot exceed ${MAX_LOCATION_PATH_DEPTH} levels`,
    )
  }
  for (const segment of input.segments) {
    if (!segment || segment.trim().length === 0) {
      throw new ValidationError('Location path contains an empty level name')
    }
  }

  return withWriteTransaction(database, (txDb) =>
    withActivityScope(txDb, { action: 'location.created' }, async (scope) => {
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

      if (created.length === 0) {
        scope.skip()
        exemptCurrentRequestFromActivityGuard(
          'Idempotent create_location: all Location levels already existed',
        )
      } else {
        const lastExisting = existing.at(-1)
        const parentPath = lastExisting ? (lastExisting.path ?? lastExisting.name) : undefined
        const rootStorageTypeName = created[0]?.storageTypeId
          ? lookupStorageTypeName(txDb, created[0].storageTypeId)
          : undefined

        scope.setTarget({
          targetType: 'location',
          targetId: lastLocation.id,
          targetLabel: lastLocation.path ?? lastLocation.name,
        })
        scope.setSummary({
          path: lastLocation.path ?? lastLocation.name,
          ...(rootStorageTypeName !== undefined ? { storageType: rootStorageTypeName } : {}),
          canContainCollections: lastLocation.canContainCollections,
          ...(parentPath !== undefined ? { parentPath } : {}),
          createdCount: created.length,
        })
      }

      return {
        location: lastLocation,
        created,
        existing,
      }
    }),
  )
}
