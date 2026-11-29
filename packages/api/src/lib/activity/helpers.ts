/**
 * Shared Activity event helpers for computing field-level diffs and capping
 * large delete cascade target lists (#166, #172).
 */
import type { CollectionRef, FieldChange } from './actions'
import {
  MAX_DELETE_CASCADE_TARGETS,
  MAX_FREE_TEXT_PREVIEW_LENGTH,
  truncateFreeText,
  type ActivityTarget,
} from './types'

type ScalarChangeValue = string | number | boolean | null

function normalizeDiffValue(value: unknown): ScalarChangeValue {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value
  }
  return truncateFreeText(JSON.stringify(value), MAX_FREE_TEXT_PREVIEW_LENGTH) ?? null
}

function areRawValuesEqual(a: unknown, b: unknown): boolean {
  const normA = a === undefined ? null : a
  const normB = b === undefined ? null : b
  if (normA === normB) return true
  if (
    normA !== null &&
    normB !== null &&
    typeof normA === 'object' &&
    typeof normB === 'object'
  ) {
    return JSON.stringify(normA) === JSON.stringify(normB)
  }
  return false
}

export interface BuildFieldChangesOptions {
  /** Field names whose string values are free text and must be truncated to ~200 chars. */
  freeTextFields?: ReadonlySet<string>
}

/**
 * Compute per-field `{ from, to }` changes between `before` and `after` for the
 * given `fields`. Unchanged fields are omitted. Free-text fields are cut with
 * `truncateFreeText`; numeric and other scalar values are stored verbatim.
 */
export function buildFieldChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields: readonly string[],
  options?: BuildFieldChangesOptions,
): Record<string, FieldChange> {
  const freeTextFields = options?.freeTextFields
  const changes: Record<string, FieldChange> = {}

  for (const field of fields) {
    const prevRaw = before[field]
    const nextRaw = after[field]
    if (areRawValuesEqual(prevRaw, nextRaw)) continue

    const isFreeText = freeTextFields?.has(field) ?? false
    const fromVal = normalizeDiffValue(prevRaw)
    const toVal = normalizeDiffValue(nextRaw)

    changes[field] = {
      from: isFreeText && typeof fromVal === 'string' ? (truncateFreeText(fromVal) ?? null) : fromVal,
      to: isFreeText && typeof toVal === 'string' ? (truncateFreeText(toVal) ?? null) : toVal,
    }
  }

  return changes
}

/**
 * Cap descendant target links for a destructive delete cascade to at most
 * `maxTargets` (default `MAX_DELETE_CASCADE_TARGETS` = 500) while reporting
 * whether truncation occurred. Exact counts stay in the event summary.
 */
export function capDeleteCascadeTargets(
  descendants: readonly ActivityTarget[],
  maxTargets: number = MAX_DELETE_CASCADE_TARGETS,
): { targets: ActivityTarget[]; targetsTruncated: boolean } {
  if (descendants.length <= maxTargets) {
    return { targets: [...descendants], targetsTruncated: false }
  }
  return {
    targets: descendants.slice(0, maxTargets),
    targetsTruncated: true,
  }
}

export const DEFAULT_MAX_SUMMARY_COLLECTION_REFS = 15
export const DEFAULT_MAX_SUMMARY_COLLECTION_BYTES = 1200
export const DEFAULT_MAX_SUMMARY_STRINGS = 25
export const DEFAULT_MAX_SUMMARY_STRING_BYTES = 800

export interface CapListOptions {
  maxItems?: number
  maxBytes?: number
}

/**
 * Deduplicate and cap a list of `CollectionRef` items for an Activity summary so both
 * item count and serialized UTF-8 byte size stay well within the 4 KB summary budget (S5).
 */
export function capCollectionRefs(
  collections: readonly CollectionRef[],
  options?: CapListOptions,
): { items: CollectionRef[]; totalCount: number; truncated: boolean } {
  const maxItems = options?.maxItems ?? DEFAULT_MAX_SUMMARY_COLLECTION_REFS
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_SUMMARY_COLLECTION_BYTES

  const seen = new Set<string>()
  const unique: CollectionRef[] = []
  for (const col of collections) {
    const key = `${col.type}:${col.id ?? col.name}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push({
      type: col.type,
      ...(col.id !== undefined ? { id: col.id } : {}),
      name: col.name,
    })
  }

  const items: CollectionRef[] = []
  let bytes = 2 // "[]"
  for (const ref of unique) {
    if (items.length >= maxItems) break
    const refBytes = Buffer.byteLength(JSON.stringify(ref), 'utf8') + (items.length > 0 ? 1 : 0)
    if (items.length > 0 && bytes + refBytes > maxBytes) break
    if (items.length === 0 && bytes + refBytes > maxBytes) break
    items.push(ref)
    bytes += refBytes
  }

  return {
    items,
    totalCount: unique.length,
    truncated: items.length < unique.length,
  }
}

/**
 * Deduplicate and cap a list of short strings (such as Study short codes or Collection names)
 * for an Activity summary so it never pushes the summary over the 4 KB cap (S5).
 */
export function capStringList(
  values: readonly string[],
  options?: CapListOptions,
): { items: string[]; totalCount: number; truncated: boolean } {
  const maxItems = options?.maxItems ?? DEFAULT_MAX_SUMMARY_STRINGS
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_SUMMARY_STRING_BYTES

  const unique: string[] = []
  const seen = new Set<string>()
  for (const val of values) {
    if (seen.has(val)) continue
    seen.add(val)
    unique.push(val)
  }

  const items: string[] = []
  let bytes = 2 // "[]"
  for (const val of unique) {
    if (items.length >= maxItems) break
    const valBytes = Buffer.byteLength(JSON.stringify(val), 'utf8') + (items.length > 0 ? 1 : 0)
    if (bytes + valBytes > maxBytes) break
    items.push(val)
    bytes += valBytes
  }

  return {
    items,
    totalCount: unique.length,
    truncated: items.length < unique.length,
  }
}

/**
 * Return only the base file name (stripping any Unix or Windows directory prefix)
 * so uploaded file paths never leak into Activity event summaries (Spec 2).
 */
export function extractBaseFileName(raw?: string | null): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const base = trimmed.split(/[/\\]/).pop()?.trim()
  return base || undefined
}
