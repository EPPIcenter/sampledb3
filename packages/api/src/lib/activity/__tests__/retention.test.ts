import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { asc } from 'drizzle-orm'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database } from '../../../db/client'
import { activityEvents, activityEventTargets } from '../../../db/schema'
import { cleanupTestDatabase, setupTestDatabase } from '../../../__tests__/helpers/db-setup'
import { daysBefore, toStoredTimestamp } from '../../datetime'
import { recordActivity } from '../recorder'
import {
  DEFAULT_ACTIVITY_AUTH_RETENTION_DAYS,
  ROUTINE_AUTH_ACTIVITY_ACTIONS,
  getActivityAuthRetentionDays,
  pruneRoutineAuthActivityEvents,
} from '../retention'

describe('Routine sign-in Activity event pruning (#173)', () => {
  let db: Database
  let sqlite: SQLiteDatabase
  const originalEnv = process.env.ACTIVITY_AUTH_RETENTION_DAYS

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    delete process.env.ACTIVITY_AUTH_RETENTION_DAYS
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
    if (originalEnv !== undefined) {
      process.env.ACTIVITY_AUTH_RETENTION_DAYS = originalEnv
    } else {
      delete process.env.ACTIVITY_AUTH_RETENTION_DAYS
    }
  })

  it('defaults ACTIVITY_AUTH_RETENTION_DAYS to 365 and parses valid overrides while falling back on invalid values', () => {
    expect(DEFAULT_ACTIVITY_AUTH_RETENTION_DAYS).toBe(365)
    expect(getActivityAuthRetentionDays()).toBe(365)

    process.env.ACTIVITY_AUTH_RETENTION_DAYS = '90'
    expect(getActivityAuthRetentionDays()).toBe(90)

    process.env.ACTIVITY_AUTH_RETENTION_DAYS = '0'
    expect(getActivityAuthRetentionDays()).toBe(0)

    for (const invalid of ['', '   ', '-10', 'abc', '30.5']) {
      process.env.ACTIVITY_AUTH_RETENTION_DAYS = invalid
      expect(getActivityAuthRetentionDays()).toBe(365)
    }
  })

  it('deletes only routine sign-in events older than the retention window and cascades target rows', async () => {
    const now = new Date('2026-11-29T12:00:00.000Z')
    const oldStamp = toStoredTimestamp(daysBefore(now, 366))
    const veryOldStamp = toStoredTimestamp(daysBefore(now, 1500))
    const exactBoundaryStamp = toStoredTimestamp(daysBefore(now, 365))
    const recentStamp = toStoredTimestamp(daysBefore(now, 10))

    // Seed old routine sign-in events (all 4 should be pruned)
    await recordActivity(db, {
      action: 'auth.login_succeeded',
      targetType: 'user',
      targetId: 1,
      targetLabel: 'Old Login',
      summary: { method: 'password' },
      occurredAt: oldStamp,
    })
    await recordActivity(db, {
      action: 'auth.login_failed',
      outcome: 'failed',
      targetType: 'user',
      targetId: 1,
      targetLabel: 'Old Failed',
      summary: { reason: 'invalid_credentials', unknownAccount: false },
      occurredAt: oldStamp,
    })
    await recordActivity(db, {
      action: 'auth.logout',
      targetType: 'user',
      targetId: 1,
      targetLabel: 'Old Logout',
      summary: {},
      occurredAt: oldStamp,
    })
    await recordActivity(db, {
      action: 'auth.user_switched',
      targetType: 'user',
      targetId: 2,
      targetLabel: 'Old Switch',
      summary: { fromUserId: 1, toUserId: 2 },
      occurredAt: oldStamp,
    })

    // Seed routine sign-in events at boundary and recent (should be kept)
    await recordActivity(db, {
      action: 'auth.login_succeeded',
      targetType: 'user',
      targetId: 1,
      targetLabel: 'Boundary Login',
      summary: { method: 'password' },
      occurredAt: exactBoundaryStamp,
    })
    await recordActivity(db, {
      action: 'auth.logout',
      targetType: 'user',
      targetId: 1,
      targetLabel: 'Recent Logout',
      summary: {},
      occurredAt: recentStamp,
    })

    // Seed very old non-routine events across every other category & security admin actions (ALL must be kept)
    const permanentEvents = [
      {
        action: 'study.created',
        targetType: 'study' as const,
        targetId: 10,
        targetLabel: 'MAL-01',
        summary: { shortCode: 'MAL-01' },
      },
      {
        action: 'setting.updated',
        targetType: 'setting' as const,
        targetId: 'session_settings',
        targetLabel: 'session_settings',
        summary: { key: 'session_settings', scope: 'system' },
      },
      {
        action: 'connected_app.authorized',
        targetType: 'connected_app' as const,
        targetId: 'client_1',
        targetLabel: 'Claude Code',
        summary: { clientId: 'client_1', clientName: 'Claude Code' },
      },
      {
        action: 'auth.self_registered',
        targetType: 'user' as const,
        targetId: 3,
        targetLabel: 'New User',
        summary: { pendingApproval: true },
      },
      {
        action: 'user.created',
        targetType: 'user' as const,
        targetId: 4,
        targetLabel: 'Created User',
        summary: { role: 'member', approved: true },
      },
      {
        action: 'user.deleted',
        targetType: 'user' as const,
        targetId: 4,
        targetLabel: 'Deleted User',
        summary: { role: 'member', destructive: true },
      },
      {
        action: 'session.revoked',
        targetType: 'session' as const,
        targetId: 'sess_1',
        targetLabel: 'User',
        summary: { revokedCount: 1 },
      },
      {
        action: 'connected_app.refresh_reused',
        outcome: 'denied' as const,
        targetType: 'connected_app' as const,
        targetId: 'conn_1',
        targetLabel: 'Claude Code',
        summary: { reason: 'refresh_token_reuse_revoked' },
      },
      {
        action: 'transfer.refused',
        outcome: 'denied' as const,
        targetType: 'transfer' as const,
        targetId: 'xfer_1',
        targetLabel: 'xfer_1',
        summary: { transferId: 'xfer_1', reason: 'expired' },
      },
    ]

    for (const spec of permanentEvents) {
      await recordActivity(db, {
        ...spec,
        occurredAt: veryOldStamp,
      })
    }

    const targetsBefore = await db.select().from(activityEventTargets).all()
    expect(targetsBefore).toHaveLength(15)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const result = await pruneRoutineAuthActivityEvents(db, { now })
      expect(result).toEqual({
        deleted: ROUTINE_AUTH_ACTIVITY_ACTIONS.length,
        retentionDays: 365,
      })
    } finally {
      logSpy.mockRestore()
    }

    const remainingEvents = await db
      .select()
      .from(activityEvents)
      .orderBy(asc(activityEvents.id))
      .all()

    expect(remainingEvents).toHaveLength(2 + permanentEvents.length)
    expect(remainingEvents.map((e) => e.targetLabel)).toEqual([
      'Boundary Login',
      'Recent Logout',
      ...permanentEvents.map((e) => e.targetLabel),
    ])

    // Target rows for the 4 pruned events were cascade-deleted
    const targetsAfter = await db.select().from(activityEventTargets).all()
    expect(targetsAfter).toHaveLength(remainingEvents.length)
  })

  it('respects ACTIVITY_AUTH_RETENTION_DAYS environment variable', async () => {
    const now = new Date('2026-11-29T12:00:00.000Z')
    await recordActivity(db, {
      action: 'auth.login_succeeded',
      targetType: 'user',
      targetId: 1,
      targetLabel: '45d old',
      summary: { method: 'password' },
      occurredAt: toStoredTimestamp(daysBefore(now, 45)),
    })
    await recordActivity(db, {
      action: 'auth.login_succeeded',
      targetType: 'user',
      targetId: 1,
      targetLabel: '15d old',
      summary: { method: 'password' },
      occurredAt: toStoredTimestamp(daysBefore(now, 15)),
    })

    process.env.ACTIVITY_AUTH_RETENTION_DAYS = '30'
    const result = await pruneRoutineAuthActivityEvents(db, { now })
    expect(result).toEqual({ deleted: 1, retentionDays: 30 })

    const remaining = await db.select().from(activityEvents).all()
    expect(remaining).toHaveLength(1)
    expect(remaining[0].targetLabel).toBe('15d old')
  })
})
