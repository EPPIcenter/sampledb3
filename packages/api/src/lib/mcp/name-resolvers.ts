import type { CallToolResult } from '@modelcontextprotocol/server'
import type { Database } from '../../db/client'
import { location, specimenType, storageType, study, tag } from '../../db/schema'
import { normalizeLocationPath } from '../locations/location-path'
import { findClosestMatches } from '../closest-matches'

export type ResolvableEntityKind =
  | 'study'
  | 'specimen_type'
  | 'storage_type'
  | 'tag'
  | 'location'
  | 'export_configuration'
  | 'export_column'

const ENTITY_LABELS: Record<ResolvableEntityKind, string> = {
  study: 'Study short code',
  specimen_type: 'specimen type',
  storage_type: 'storage type',
  tag: 'Tag',
  location: 'Location path',
  export_configuration: 'Export configuration',
  export_column: 'Export column',
}

export interface UnknownNameErrorPayload {
  error: 'UNKNOWN_NAME'
  entity: ResolvableEntityKind
  input: string
  message: string
  closestMatches: string[]
}

/**
 * Thrown by MCP name resolvers when a caller passes an unknown Study short code,
 * specimen type name, Tag name, or Location path. Carries the closest matches so
 * the client can correct a typo.
 */
export class UnknownNameError extends Error {
  readonly entity: ResolvableEntityKind
  readonly input: string
  readonly closestMatches: string[]

  constructor(entity: ResolvableEntityKind, input: string, closestMatches: readonly string[]) {
    const label = ENTITY_LABELS[entity]
    const suggestionText =
      closestMatches.length > 0
        ? ` Closest matches: ${closestMatches.join(', ')}.`
        : ''
    super(`Unknown ${label} "${input}".${suggestionText}`)
    this.name = 'UnknownNameError'
    this.entity = entity
    this.input = input
    this.closestMatches = [...closestMatches]
  }

  toPayload(): UnknownNameErrorPayload {
    return {
      error: 'UNKNOWN_NAME',
      entity: this.entity,
      input: this.input,
      message: this.message,
      closestMatches: this.closestMatches,
    }
  }

  toToolResult(): CallToolResult {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify(this.toPayload(), null, 2),
        },
      ],
    }
  }
}

export interface ResolvedStudy {
  id: number
  shortCode: string
  title: string
}

export interface ResolvedSpecimenType {
  id: number
  name: string
}

export interface ResolvedStorageType {
  id: number
  name: string
}

export interface ResolvedTag {
  id: number
  name: string
}

export interface ResolvedLocation {
  id: number
  name: string
  path: string
  parentId: number | null
  canContainCollections: boolean
}

function findByExactOrCaseInsensitive<T>(
  rows: readonly T[],
  getKey: (row: T) => string,
  target: string,
): T | undefined {
  const exact = rows.find((row) => getKey(row) === target)
  if (exact) return exact
  const lowered = target.toLowerCase()
  return rows.find((row) => getKey(row).toLowerCase() === lowered)
}

/**
 * Resolve a Study by short code (case-insensitive, trimmed).
 * Throws UnknownNameError with closest Study short codes when not found.
 */
export async function resolveStudyByShortCode(
  db: Database,
  shortCode: string,
): Promise<ResolvedStudy> {
  const trimmed = shortCode.trim()
  const rows = await db
    .select({ id: study.id, shortCode: study.shortCode, title: study.title })
    .from(study)

  if (trimmed.length > 0) {
    const match = findByExactOrCaseInsensitive(rows, (row) => row.shortCode, trimmed)
    if (match) return match
  }

  const closest = findClosestMatches(
    trimmed,
    rows.map((row) => row.shortCode),
  )
  throw new UnknownNameError('study', shortCode, closest)
}

/**
 * Resolve a single specimen type by name (case-insensitive, trimmed).
 * Throws UnknownNameError with closest specimen type names when not found.
 */
export async function resolveSpecimenTypeByName(
  db: Database,
  name: string,
): Promise<ResolvedSpecimenType> {
  const [resolved] = await resolveSpecimenTypesByName(db, [name])
  return resolved
}

/**
 * Resolve one or more specimen types by name in a single query.
 * Throws UnknownNameError on the first unknown name with closest matches.
 */
export async function resolveSpecimenTypesByName(
  db: Database,
  names: readonly string[],
): Promise<ResolvedSpecimenType[]> {
  if (names.length === 0) return []

  const rows = await db
    .select({ id: specimenType.id, name: specimenType.name })
    .from(specimenType)
  const candidates = rows.map((row) => row.name)

  return names.map((raw) => {
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      const match = findByExactOrCaseInsensitive(rows, (row) => row.name, trimmed)
      if (match) return match
    }
    throw new UnknownNameError('specimen_type', raw, findClosestMatches(trimmed, candidates))
  })
}

/**
 * Resolve a single storage type by name (case-insensitive, trimmed).
 * Throws UnknownNameError with closest storage type names when not found.
 */
export async function resolveStorageTypeByName(
  db: Database,
  name: string,
): Promise<ResolvedStorageType> {
  const trimmed = name.trim()
  const rows = await db
    .select({ id: storageType.id, name: storageType.name })
    .from(storageType)

  if (trimmed.length > 0) {
    const match = findByExactOrCaseInsensitive(rows, (row) => row.name, trimmed)
    if (match) return match
  }

  const closest = findClosestMatches(
    trimmed,
    rows.map((row) => row.name),
  )
  throw new UnknownNameError('storage_type', name, closest)
}

/**
 * Resolve a single Tag by name (case-insensitive, trimmed).
 * Throws UnknownNameError with closest Tag names when not found.
 */
export async function resolveTagByName(db: Database, name: string): Promise<ResolvedTag> {
  const [resolved] = await resolveTagsByName(db, [name])
  return resolved
}

/**
 * Resolve one or more Tags by name in a single query.
 * Throws UnknownNameError on the first unknown name with closest matches.
 */
export async function resolveTagsByName(
  db: Database,
  names: readonly string[],
): Promise<ResolvedTag[]> {
  if (names.length === 0) return []

  const rows = await db.select({ id: tag.id, name: tag.name }).from(tag)
  const candidates = rows.map((row) => row.name)

  return names.map((raw) => {
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      const match = findByExactOrCaseInsensitive(rows, (row) => row.name, trimmed)
      if (match) return match
    }
    throw new UnknownNameError('tag', raw, findClosestMatches(trimmed, candidates))
  })
}

/**
 * Resolve a Location by full path (accepts `→`, `->`, `/`, or `>` separators, case-insensitive).
 * Throws UnknownNameError with canonical `→` Location paths when not found.
 */
export async function resolveLocationByPath(
  db: Database,
  locationPath: string,
): Promise<ResolvedLocation> {
  const rows = await db
    .select({
      id: location.id,
      name: location.name,
      path: location.path,
      parentId: location.parentId,
      canContainCollections: location.canContainCollections,
    })
    .from(location)

  const entries: ResolvedLocation[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    path: row.path ?? row.name,
    parentId: row.parentId ?? null,
    canContainCollections: row.canContainCollections,
  }))

  const trimmed = locationPath.trim()
  if (trimmed.length > 0) {
    // 1. Exact or case-insensitive match on canonical path
    const direct = findByExactOrCaseInsensitive(entries, (entry) => entry.path, trimmed)
    if (direct) return direct

    // 2. Separator-normalized match (`->`, `/`, `>` treated as `→`)
    const normalizedInput = normalizeLocationPath(trimmed).toLowerCase()
    const normalizedMatch = entries.find(
      (entry) => normalizeLocationPath(entry.path).toLowerCase() === normalizedInput,
    )
    if (normalizedMatch) return normalizedMatch
  }

  const closest = findClosestMatches(
    trimmed,
    entries.map((entry) => entry.path),
  )
  throw new UnknownNameError('location', locationPath, closest)
}
