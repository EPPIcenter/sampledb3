/**
 * Admin-only redaction of free-text values stored in an Activity event's summary (#166, #172).
 *
 * Aside from incrementing `count` on grouped failed sign-ins, redaction is the only path
 * that ever updates an existing `activity_events` row:
 * - replaces free-text values in `summary` with `"[redacted]"`
 * - sets `redacted_at` and `redacted_by`
 * - records an admin-only `activity.redacted` event (category `security`) that never
 *   repeats the removed text
 */
import { eq } from 'drizzle-orm'
import type { ActivityRedactionWire } from '@sampledb/contract/wire'
import type { Database } from '../../db/client'
import { activityEvents } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { utcNow } from '../datetime'
import { NotFoundError } from '../error-handler'
import { loadUserAttributions } from '../user-attribution'
import { getActivityActionDefinition } from './actions'
import { recordActivity } from './recorder'

export const REDACTED_PLACEHOLDER = '[redacted]'

export type RedactActivityEventResult = ActivityRedactionWire

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasUnredactedString(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.length > 0 && value !== REDACTED_PLACEHOLDER
  }
  if (Array.isArray(value)) {
    return value.some(hasUnredactedString)
  }
  if (isPlainRecord(value)) {
    return Object.values(value).some(hasUnredactedString)
  }
  return false
}

function hasUnredactedAtPath(
  node: Record<string, unknown>,
  segments: readonly string[],
): boolean {
  if (segments.length === 0) {
    return false
  }
  const [head, ...tail] = segments
  if (!(head in node)) {
    return false
  }
  const current = node[head]
  if (tail.length === 0) {
    return hasUnredactedString(current)
  }
  if (!isPlainRecord(current)) {
    return false
  }
  return hasUnredactedAtPath(current, tail)
}

/**
 * Return true when any path declared in the action's `freeTextFields` currently holds
 * non-empty, unredacted text inside `summary`. Used to compute the admin-only `redactable`
 * wire flag from the same registry source of truth that `redactActivityEvent` uses.
 */
export function isActivityEventRedactable(
  action: string,
  summary: Record<string, unknown> | null | undefined,
): boolean {
  if (!summary) {
    return false
  }
  const def = getActivityActionDefinition(action)
  const declaredPaths = def?.freeTextFields ?? []
  for (const path of declaredPaths) {
    const segments = path.split('.').filter((s) => s.length > 0)
    if (hasUnredactedAtPath(summary, segments)) {
      return true
    }
  }
  return false
}

/**
 * Recursively replace every string value inside `value` with `REDACTED_PLACEHOLDER`,
 * preserving non-string scalars (`null`, numbers, booleans).
 */
function redactValueStrings(value: unknown): { next: unknown; changed: boolean } {
  if (typeof value === 'string') {
    return { next: REDACTED_PLACEHOLDER, changed: true }
  }
  if (Array.isArray(value)) {
    let changed = false
    const next: unknown[] = []
    for (const item of value) {
      const res = redactValueStrings(item)
      if (res.changed) changed = true
      next.push(res.next)
    }
    return { next: changed ? next : value, changed }
  }
  if (isPlainRecord(value)) {
    let changed = false
    const next: Record<string, unknown> = { ...value }
    for (const [k, v] of Object.entries(value)) {
      const res = redactValueStrings(v)
      if (res.changed) {
        next[k] = res.next
        changed = true
      }
    }
    return { next: changed ? next : value, changed }
  }
  return { next: value, changed: false }
}

/**
 * Walk a dot-separated path (e.g. `notes`, `changes.comment`, `changes.properties`, or deeper
 * nested paths) inside `node`, replacing string values (and any strings nested inside an object
 * or array at the target path) with `REDACTED_PLACEHOLDER`.
 */
function redactAtPath(
  node: Record<string, unknown>,
  segments: readonly string[],
): { next: Record<string, unknown>; changed: boolean } {
  if (segments.length === 0) {
    return { next: node, changed: false }
  }
  const [head, ...tail] = segments
  if (!(head in node)) {
    return { next: node, changed: false }
  }
  const current = node[head]
  if (tail.length === 0) {
    const res = redactValueStrings(current)
    if (!res.changed) {
      return { next: node, changed: false }
    }
    return {
      next: { ...node, [head]: res.next },
      changed: true,
    }
  }
  if (!isPlainRecord(current)) {
    return { next: node, changed: false }
  }
  const child = redactAtPath(current, tail)
  if (!child.changed) {
    return { next: node, changed: false }
  }
  return {
    next: { ...node, [head]: child.next },
    changed: true,
  }
}

function redactSummaryFreeText(
  action: string,
  summary: Record<string, unknown> | null,
): { nextSummary: Record<string, unknown> | null; redactedFields: string[] } {
  if (!summary) {
    return { nextSummary: null, redactedFields: [] }
  }

  const def = getActivityActionDefinition(action)
  const declaredPaths = def?.freeTextFields ?? []
  let nextSummary: Record<string, unknown> = { ...summary }
  const redactedFields = new Set<string>()

  for (const path of declaredPaths) {
    const segments = path.split('.').filter((s) => s.length > 0)
    const res = redactAtPath(nextSummary, segments)
    if (res.changed) {
      nextSummary = res.next
      redactedFields.add(path)
    }
  }

  return {
    nextSummary,
    redactedFields: [...redactedFields].sort(),
  }
}

/**
 * Redact free-text fields in one existing Activity event and record an admin-only
 * `activity.redacted` event in the same transaction.
 */
export async function redactActivityEvent(
  database: Database,
  eventId: number,
  adminUserId: number,
): Promise<RedactActivityEventResult> {
  return withWriteTransaction(database, async (tx) => {
    const existing = await tx
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.id, eventId))
      .get()

    if (!existing) {
      throw new NotFoundError('Activity event', eventId)
    }

    const { nextSummary, redactedFields } = redactSummaryFreeText(
      existing.action,
      existing.summary ?? null,
    )
    const now = utcNow()

    const [updated] = await tx
      .update(activityEvents)
      .set({
        summary: nextSummary,
        redactedAt: now,
        redactedBy: adminUserId,
      })
      .where(eq(activityEvents.id, eventId))
      .returning()

    const recorded = await recordActivity(tx, {
      action: 'activity.redacted',
      targetType: 'activity_event',
      targetId: existing.id,
      targetLabel: `${existing.action} (#${existing.id})`,
      summary: {
        redactedEventId: existing.id,
        redactedAction: existing.action,
        ...(redactedFields.length > 0 ? { redactedFields } : {}),
      },
      targets: [{ entityType: 'activity_event', entityId: existing.id, relation: 'updated' }],
    })

    const redactedById = updated.redactedBy ?? adminUserId
    const userMap = await loadUserAttributions(tx, [redactedById])
    const redactedByUser = userMap.get(redactedById)

    return {
      event: {
        id: updated.id,
        action: updated.action,
        category: updated.category,
        redactedAt: updated.redactedAt ?? now,
        ...(redactedByUser ? { redactedByUser } : {}),
        ...(updated.summary != null ? { summary: updated.summary } : {}),
      },
      redactedFields,
      redactionEventId: recorded.eventId ?? 0,
    }
  })
}
