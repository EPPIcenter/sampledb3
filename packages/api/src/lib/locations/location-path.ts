import { eq } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { location } from '../../db/schema'
import { ValidationError } from '../error-handler'

export const LOCATION_PATH_SEPARATOR = ' → '

const LOCATION_PATH_SPLIT_RE = /\s*(?:→|->|>|\/)\s*/
const LEADING_SEPARATORS_RE = /^(?:→|->|>|\/)+\s*/
const TRAILING_SEPARATORS_RE = /\s*(?:→|->|>|\/)+$/
export const MAX_LOCATION_PATH_DEPTH = 20

/**
 * Split a Location path string into non-empty level names from root to leaf.
 * Accepts "→", "->", ">", and "/" separators everywhere.
 */
export function splitLocationPath(rawPath: string): string[] {
  const trimmed = rawPath.trim()
  if (trimmed.length === 0) {
    throw new ValidationError('Location path must not be empty.')
  }
  const segments = trimmed.split(LOCATION_PATH_SPLIT_RE).map((part) => part.trim())
  if (segments.some((part) => part.length === 0)) {
    throw new ValidationError(
      `Location path "${rawPath}" contains an empty level name. Provide non-empty names separated by "${LOCATION_PATH_SEPARATOR}".`,
    )
  }
  return segments
}

/**
 * Normalize separators ("→", "->", ">", "/") and whitespace in a Location path string
 * into the canonical "Root → Child → Leaf" form for lookup comparisons.
 */
export function normalizeLocationPath(rawPath: string): string {
  const stripped = rawPath
    .trim()
    .replace(LEADING_SEPARATORS_RE, '')
    .replace(TRAILING_SEPARATORS_RE, '')
  if (stripped.length === 0) return ''
  return stripped
    .split(LOCATION_PATH_SPLIT_RE)
    .map((segment) => segment.replace(/\s+/g, ' ').trim())
    .filter((segment) => segment.length > 0)
    .join(LOCATION_PATH_SEPARATOR)
}

/**
 * Compute the materialized `Root → ... → name` path for a Location under `parentId`.
 * Shared by production Location creation and `createTestLocation`.
 */
export async function computeLocationPath(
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

  return segments.join(LOCATION_PATH_SEPARATOR)
}

/**
 * Read a Location's full materialized path from `location.path` (falling back to `location.name`
 * if `path` is null). Works synchronously inside Drizzle transactions.
 */
export function getLocationPath(database: Database, locationId: number): string | null {
  const row = database
    .select({ name: location.name, path: location.path })
    .from(location)
    .where(eq(location.id, locationId))
    .get()
  if (!row) return null
  return row.path ?? row.name
}
