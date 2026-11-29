import { and, or, sql } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { location, storageType, type Location } from '../../db/schema'
import { likeContains } from '../sql-like'

export const LOCATION_PATH_SEPARATOR = ' → '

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
 * Compute canonical `Root → Child → Leaf` paths for every Location from parentId links.
 * Works accurately even if a row's materialized `path` column is null or stale.
 */
export function buildCanonicalLocationPathMap(
  rows: readonly Pick<Location, 'id' | 'parentId' | 'name'>[],
): Map<number, string> {
  const byId = new Map(rows.map((row) => [row.id, row]))
  const memo = new Map<number, string>()

  const resolvePath = (id: number, visiting: Set<number>): string => {
    const cached = memo.get(id)
    if (cached !== undefined) return cached

    const row = byId.get(id)
    if (!row) return ''

    if (row.parentId == null || !byId.has(row.parentId) || visiting.has(row.parentId)) {
      memo.set(id, row.name)
      return row.name
    }

    visiting.add(id)
    const parentPath = resolvePath(row.parentId, visiting)
    visiting.delete(id)
    const fullPath = parentPath ? `${parentPath}${LOCATION_PATH_SEPARATOR}${row.name}` : row.name
    memo.set(id, fullPath)
    return fullPath
  }

  for (const row of rows) {
    resolvePath(row.id, new Set())
  }
  return memo
}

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
      })
      .from(location),
    database.select({ id: storageType.id, name: storageType.name }).from(storageType),
  ])

  const total = countResult[0]?.count || 0
  const storageTypeMap = new Map(allStorageTypes.map((st) => [String(st.id), st.name]))
  const effectiveStorageTypeIds = buildEffectiveStorageTypeIdMap(allLocations)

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
  const pathMap = buildCanonicalLocationPathMap(allLocations)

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
          pathMap.get(loc.id) ?? loc.path ?? '',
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
      path: pathMap.get(loc.id) ?? loc.path ?? loc.name,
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
