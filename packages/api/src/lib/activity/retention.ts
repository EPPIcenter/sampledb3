/**
 * Retention pruning for routine sign-in Activity events (#166, #173, ADR 0013).
 *
 * Routine sign-in events (`auth.login_succeeded`, `auth.login_failed`, `auth.logout`,
 * `auth.user_switched`) are deleted after `ACTIVITY_AUTH_RETENTION_DAYS` (default 365).
 * Data, import, move, delete, reference, settings, user-admin, and Connected app events
 * are kept indefinitely. Matching `activity_event_targets` rows cascade-delete via FK.
 */
import { and, inArray } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { activityEvents } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { daysBefore } from '../datetime'
import { logInfo } from '../observability'
import { timestampBefore } from '../sql-helpers'
import { runAsSystem } from './context'

/** Default retention window in days for routine sign-in Activity events. */
export const DEFAULT_ACTIVITY_AUTH_RETENTION_DAYS = 365

/** Periodic sweep interval for routine sign-in Activity event pruning (hourly, matching OAuth cleanup). */
export const ACTIVITY_AUTH_PRUNE_INTERVAL_MS = 60 * 60 * 1000

/** Routine sign-in actions eligible for age-based pruning. All other actions are kept forever. */
export const ROUTINE_AUTH_ACTIVITY_ACTIONS = [
  'auth.login_succeeded',
  'auth.login_failed',
  'auth.logout',
  'auth.user_switched',
] as const

/**
 * Resolve the retention period in days for routine sign-in Activity events from
 * `ACTIVITY_AUTH_RETENTION_DAYS`, defaulting to 365 when unset or invalid.
 */
export function getActivityAuthRetentionDays(): number {
  const raw = process.env.ACTIVITY_AUTH_RETENTION_DAYS?.trim()
  if (!raw || !/^\d+$/.test(raw)) {
    return DEFAULT_ACTIVITY_AUTH_RETENTION_DAYS
  }
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return DEFAULT_ACTIVITY_AUTH_RETENTION_DAYS
  }
  return parsed
}

/**
 * Delete routine sign-in Activity events older than `retentionDays` (default from
 * `ACTIVITY_AUTH_RETENTION_DAYS` or 365 days). Runs under `runAsSystem`.
 */
export async function pruneRoutineAuthActivityEvents(
  database: Database,
  options?: { retentionDays?: number; now?: Date },
): Promise<{ deleted: number; retentionDays: number }> {
  return runAsSystem(async () => {
    const retentionDays = options?.retentionDays ?? getActivityAuthRetentionDays()
    const now = options?.now ?? new Date()
    const cutoff = daysBefore(now, retentionDays)

    const deletedRows = await withWriteTransaction(database, async (tx) => {
      return tx
        .delete(activityEvents)
        .where(
          and(
            inArray(activityEvents.action, [...ROUTINE_AUTH_ACTIVITY_ACTIONS]),
            timestampBefore(activityEvents.occurredAt, cutoff),
          ),
        )
        .returning({ id: activityEvents.id })
    })

    if (deletedRows.length > 0) {
      logInfo('Routine auth activity events pruned', {
        deleted: deletedRows.length,
        retentionDays,
      })
    }

    return {
      deleted: deletedRows.length,
      retentionDays,
    }
  })
}
