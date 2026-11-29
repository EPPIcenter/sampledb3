/**
 * Shared Activity event helpers for computing field-level diffs and capping
 * large delete cascade target lists (#166, #172).
 */
import type { FieldChange } from './actions'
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
