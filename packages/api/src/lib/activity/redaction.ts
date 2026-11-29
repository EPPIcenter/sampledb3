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
import type { Database } from '../../db/client'
import { activityEvents } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { utcNow } from '../datetime'
import { NotFoundError } from '../error-handler'
import { getActivityActionDefinition } from './actions'
import { recordActivity } from './recorder'

export const REDACTED_PLACEHOLDER = '[redacted]'

const DEFAULT_FREE_TEXT_KEYS = ['comment', 'description', 'notes', 'protocol'] as const

export interface RedactActivityEventResult {
  event: {
    id: number
    action: string
    category: string
    redactedAt: string
    redactedBy: number
    summary: Record<string, unknown> | null
  }
  redactedFields: string[]
  redactionEventId: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function redactSummaryFreeText(
  action: string,
  summary: Record<string, unknown> | null,
): { nextSummary: Record<string, unknown> | null; redactedFields: string[] } {
  if (!summary) {
    return { nextSummary: null, redactedFields: [] }
  }

  const nextSummary: Record<string, unknown> = { ...summary }
  const redactedFields = new Set<string>()
  const def = getActivityActionDefinition(action)

  const candidatePaths = new Set<string>(def?.freeTextFields ?? [])
  for (const key of DEFAULT_FREE_TEXT_KEYS) {
    candidatePaths.add(key)
    candidatePaths.add(`changes.${key}`)
  }

  let clonedChanges: Record<string, unknown> | null = isPlainRecord(nextSummary.changes)
    ? { ...nextSummary.changes }
    : null

  for (const path of candidatePaths) {
    if (path.startsWith('changes.')) {
      if (!clonedChanges) continue
      const field = path.slice('changes.'.length)
      const changeEntry = clonedChanges[field]
      if (!isPlainRecord(changeEntry)) continue

      const nextEntry: Record<string, unknown> = { ...changeEntry }
      let changed = false
      if (typeof nextEntry.from === 'string') {
        nextEntry.from = REDACTED_PLACEHOLDER
        changed = true
      }
      if (typeof nextEntry.to === 'string') {
        nextEntry.to = REDACTED_PLACEHOLDER
        changed = true
      }
      if (changed) {
        clonedChanges[field] = nextEntry
        redactedFields.add(path)
      }
    } else {
      if (typeof nextSummary[path] === 'string') {
        nextSummary[path] = REDACTED_PLACEHOLDER
        redactedFields.add(path)
      }
    }
  }

  if (clonedChanges) {
    nextSummary.changes = clonedChanges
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

    return {
      event: {
        id: updated.id,
        action: updated.action,
        category: updated.category,
        redactedAt: updated.redactedAt ?? now,
        redactedBy: updated.redactedBy ?? adminUserId,
        summary: updated.summary ?? null,
      },
      redactedFields,
      redactionEventId: recorded.eventId ?? 0,
    }
  })
}
