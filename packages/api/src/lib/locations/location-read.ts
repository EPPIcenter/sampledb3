import { and, inArray, or, sql } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { location, storageType, type Location } from '../../db/schema'
import { likeContains } from '../sql-like'
import { LOCATION_PATH_SEPARATOR } from './location-path'

export { LOCATION_PATH_SEPARATOR }

export interface EnrichedLocation {
  id: number
  parentId: number | null
  name: string
  storageTypeId: string | null
  storageTypeName: string | null
  effectiveStorageTypeId: string | null
  effectiveStorageTypeName: string | null
  description: string | null
  canContainCollections: boolean
  /** Set only on a root Location (#185). */
  isExternal: boolean
  /** True when the Location's root is an External Location, so the Location is off-site. */
  effectiveIsExternal: boolean
  path: string | null
  created: string
  lastUpdated: string
}

export interface ListLocationsParams {
  search?: string
  page?: number
  limit?: number
}

export interface ListLocationsResult {
  locations: EnrichedLocation[]
  pagination: {
    page: number
    limit: number
    total: number
    totalPages: number
  }
}

export interface LocationTreeNode {
  id: number
  name: string
  path: string
  canContainCollections: boolean
  storageType?: string
  description?: string
  hasMoreChildren?: boolean
  children: LocationTreeNode[]
}

export interface ListLocationTreeOptions {
  /** Restrict tree to this Location and its descendants. */
  rootLocationId?: number
  /** Multi-word case-insensitive substring search across name, path, storage type, and description. */
  search?: string
  /** Include only Locations where canContainCollections is true. */
  canContainCollectionsOnly?: boolean
  /** Maximum number of Location nodes to return (defaults to 100, capped at 200). */
  limit?: number
}

export interface ListLocationTreeResult {
  locations: LocationTreeNode[]
  total: number
  returned: number
  truncated: boolean
}

const DEFAULT_TREE_LIMIT = 100
const MAX_TREE_LIMIT = 200

/**
 * Return a Set containing `rootLocationId` and every descendant Location id.
 */
export function collectDescendantLocationIds(
  rows: readonly Pick<Location, 'id' | 'parentId'>[],
  rootLocationId: number,
): Set<number> {
  const childrenByParent = new Map<number | null, number[]>()
  for (const row of rows) {
    const key = row.parentId ?? null
    const list = childrenByParent.get(key) ?? []
    list.push(row.id)
    childrenByParent.set(key, list)
  }

  const ids = new Set<number>()
  const queue: number[] = [rootLocationId]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (ids.has(current)) continue
    ids.add(current)
    const children = childrenByParent.get(current)
    if (children) {
      queue.push(...children)
    }
  }
  return ids
}

function buildEffectiveStorageTypeIdMap(
  rows: readonly Pick<Location, 'id' | 'parentId' | 'storageTypeId'>[],
): Map<number, string | null> {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const memo = new Map<number, string | null>()

  const resolve = (id: number, visiting: Set<number>): string | null => {
    if (memo.has(id)) return memo.get(id)!
    const row = byId.get(id)
    if (!row) return null
    if (row.storageTypeId) {
      memo.set(id, row.storageTypeId)
      return row.storageTypeId
    }
    if (row.parentId == null || !byId.has(row.parentId) || visiting.has(row.parentId)) {
      memo.set(id, null)
      return null
    }
    visiting.add(id)
    const inherited = resolve(row.parentId, visiting)
    visiting.delete(id)
    memo.set(id, inherited)
    return inherited
  }

  for (const row of rows) {
    resolve(row.id, new Set())
  }
  return memo
}

/**
 * Map each Location id to whether its root Location is an External Location.
 * Only the root's flag counts: a child Location holding the flag (possible only through direct SQL,
 * and flagged by the Data Integrity Report) inherits its root's value like every other descendant.
 */
export function buildEffectiveIsExternalMap(
  rows: readonly Pick<Location, 'id' | 'parentId' | 'isExternal'>[],
): Map<number, boolean> {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const memo = new Map<number, boolean>()

  const resolve = (id: number, visiting: Set<number>): boolean => {
    const known = memo.get(id)
    if (known !== undefined) return known
    const row = byId.get(id)
    if (!row) return false
    if (row.parentId == null) {
      memo.set(id, row.isExternal)
      return row.isExternal
    }
    if (!byId.has(row.parentId) || visiting.has(row.parentId)) {
      memo.set(id, false)
      return false
    }
    visiting.add(id)
    const inherited = resolve(row.parentId, visiting)
    visiting.delete(id)
    memo.set(id, inherited)
    return inherited
  }

  for (const row of rows) {
    resolve(row.id, new Set())
  }
  return memo
}

/**
 * Whether each of `locationIds` sits under an External root Location, walking up to the root in SQL.
 * Ids that do not exist are left out of the map.
 */
export async function loadEffectiveIsExternal(
  database: Database,
  locationIds: readonly number[],
): Promise<Map<number, boolean>> {
  const ids = [...new Set(locationIds)]
  const result = new Map<number, boolean>()
  if (ids.length === 0) return result

  // The walk starts with each Location itself, so every existing id gets a group; only the row
  // with no parent (its root) contributes the flag.
  const rows = await database.all<{ startId: number; isExternal: number }>(sql`
    WITH RECURSIVE walk(start_id, parent_id, is_external, depth) AS (
      SELECT id, parent_id, is_external, 0 FROM location WHERE ${inArray(location.id, ids)}
      UNION ALL
      SELECT walk.start_id, l.parent_id, l.is_external, walk.depth + 1
      FROM location l JOIN walk ON l.id = walk.parent_id
      WHERE walk.depth < 64
    )
    SELECT start_id AS startId,
           MAX(CASE WHEN parent_id IS NULL THEN is_external ELSE 0 END) AS isExternal
    FROM walk GROUP BY start_id
  `)
  for (const row of rows) result.set(row.startId, row.isExternal === 1)
  return result
}

/**
 * List Locations with optional multi-word search and pagination, enriched with storage type names.
 * Shared domain function called by `GET /api/locations` and MCP Location tools.
 */
export async function listLocations(
  database: Database,
  params: ListLocationsParams = {},
): Promise<ListLocationsResult> {
  const hasPagination = params.page !== undefined || params.limit !== undefined
  const page = hasPagination ? (params.page ?? 1) : 1
  const limit = hasPagination ? params.limit : undefined
  const offset = hasPagination && limit !== undefined ? (page - 1) * limit : undefined

  let searchCondition = undefined
  if (params.search && params.search.trim()) {
    const searchWords = params.search
      .trim()
      .split(/\s+/)
      .filter((word) => word.length > 0)

    if (searchWords.length > 0) {
      const wordConditions = searchWords.map(
        (word) =>
          or(
            likeContains(location.name, word),
            likeContains(location.path, word),
            likeContains(location.storageTypeId, word),
            likeContains(location.description, word),
          )!,
      )
      searchCondition = and(...wordConditions)
    }
  }

  const baseQuery = database
    .select({
      id: location.id,
      parentId: location.parentId,
      name: location.name,
      storageTypeId: location.storageTypeId,
      description: location.description,
      canContainCollections: location.canContainCollections,
      isExternal: location.isExternal,
      path: location.path,
      created: location.created,
      lastUpdated: location.lastUpdated,
    })
    .from(location)
    .where(searchCondition)
  const listQuery =
    hasPagination && limit !== undefined && offset !== undefined
      ? baseQuery.limit(limit).offset(offset)
      : baseQuery

  const [locationsList, countResult, allLocations, allStorageTypes] = await Promise.all([
    listQuery,
    database.select({ count: sql<number>`COUNT(*)`.as('count') }).from(location).where(searchCondition),
    database
      .select({
        id: location.id,
        parentId: location.parentId,
        storageTypeId: location.storageTypeId,
        isExternal: location.isExternal,
      })
      .from(location),
    database.select({ id: storageType.id, name: storageType.name }).from(storageType),
  ])

  const total = countResult[0]?.count || 0
  const storageTypeMap = new Map(allStorageTypes.map((st) => [String(st.id), st.name]))
  const effectiveStorageTypeIds = buildEffectiveStorageTypeIdMap(allLocations)
  const effectiveIsExternal = buildEffectiveIsExternalMap(allLocations)

  const enrichedLocations: EnrichedLocation[] = locationsList.map((loc) => {
    const effectiveStorageTypeId = effectiveStorageTypeIds.get(loc.id) ?? loc.storageTypeId ?? null
    const effectiveStorageTypeName = effectiveStorageTypeId
      ? (storageTypeMap.get(effectiveStorageTypeId) ?? null)
      : null

    return {
      id: loc.id,
      parentId: loc.parentId,
      name: loc.name,
      storageTypeId: loc.storageTypeId,
      storageTypeName: loc.storageTypeId ? (storageTypeMap.get(loc.storageTypeId) ?? null) : null,
      effectiveStorageTypeId,
      effectiveStorageTypeName,
      description: loc.description,
      canContainCollections: loc.canContainCollections,
      isExternal: loc.isExternal,
      effectiveIsExternal: effectiveIsExternal.get(loc.id) ?? false,
      path: loc.path,
      created: loc.created,
      lastUpdated: loc.lastUpdated,
    }
  })

  return {
    locations: enrichedLocations,
    pagination: {
      page,
      limit: limit ?? total,
      total,
      totalPages: hasPagination && limit !== undefined ? Math.ceil(total / limit) : 1,
    },
  }
}

/**
 * Return the Location hierarchy as a bounded tree (breadth-first cap so top levels remain visible).
 */
export async function listLocationTree(
  database: Database,
  options: ListLocationTreeOptions = {},
): Promise<ListLocationTreeResult> {
  const limit = Math.min(Math.max(1, options.limit ?? DEFAULT_TREE_LIMIT), MAX_TREE_LIMIT)

  const { locations: allLocations } = await listLocations(database)

  let filtered = allLocations

  if (options.rootLocationId !== undefined) {
    const allowedIds = collectDescendantLocationIds(allLocations, options.rootLocationId)
    filtered = filtered.filter((loc) => allowedIds.has(loc.id))
  }

  if (options.search && options.search.trim()) {
    const words = options.search
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0)
    if (words.length > 0) {
      filtered = filtered.filter((loc) => {
        const haystack = [
          loc.name,
          loc.path ?? loc.name,
          loc.effectiveStorageTypeName ?? '',
          loc.description ?? '',
        ]
          .join(' ')
          .toLowerCase()
        return words.every((word) => haystack.includes(word))
      })
    }
  }

  if (options.canContainCollectionsOnly) {
    filtered = filtered.filter((loc) => loc.canContainCollections)
  }

  const total = filtered.length
  if (total === 0) {
    return { locations: [], total: 0, returned: 0, truncated: false }
  }

  const includedSet = new Set(filtered.map((loc) => loc.id))
  const childrenByParent = new Map<number | null, EnrichedLocation[]>()

  for (const loc of filtered) {
    // If parent is not in the filtered subset, promote this node to a tree root.
    const effectiveParentId =
      loc.parentId != null && includedSet.has(loc.parentId) ? loc.parentId : null
    const list = childrenByParent.get(effectiveParentId) ?? []
    list.push(loc)
    childrenByParent.set(effectiveParentId, list)
  }

  for (const siblings of childrenByParent.values()) {
    siblings.sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
  }

  // Breadth-first selection up to `limit` nodes so top-level freezers/shelves are kept first.
  const selectedIds = new Set<number>()
  const queue: EnrichedLocation[] = [...(childrenByParent.get(null) ?? [])]

  while (queue.length > 0 && selectedIds.size < limit) {
    const current = queue.shift()!
    if (selectedIds.has(current.id)) continue
    selectedIds.add(current.id)
    const children = childrenByParent.get(current.id)
    if (children) {
      queue.push(...children)
    }
  }

  const buildNode = (loc: EnrichedLocation): LocationTreeNode => {
    const allChildren = childrenByParent.get(loc.id) ?? []
    const includedChildren = allChildren.filter((child) => selectedIds.has(child.id))
    const hasMoreChildren = includedChildren.length < allChildren.length

    return {
      id: loc.id,
      name: loc.name,
      path: loc.path ?? loc.name,
      canContainCollections: loc.canContainCollections,
      ...(loc.effectiveStorageTypeName ? { storageType: loc.effectiveStorageTypeName } : {}),
      ...(loc.description ? { description: loc.description } : {}),
      ...(hasMoreChildren ? { hasMoreChildren: true } : {}),
      children: includedChildren.map(buildNode),
    }
  }

  const roots = (childrenByParent.get(null) ?? [])
    .filter((loc) => selectedIds.has(loc.id))
    .map(buildNode)

  return {
    locations: roots,
    total,
    returned: selectedIds.size,
    truncated: selectedIds.size < total,
  }
}
