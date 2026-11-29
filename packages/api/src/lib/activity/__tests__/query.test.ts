import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database } from '../../../db/client'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import { getRecordHistory, listActivityEvents, listRecentActivityEvents } from '../query'
import { recordActivity } from '../recorder'

function explainPlanLines(
  sqlite: SQLiteDatabase,
  querySql: string,
  params: unknown[],
): string[] {
  const rows = sqlite
    .query(`EXPLAIN QUERY PLAN ${querySql}`)
    .all(...(params as Parameters<ReturnType<SQLiteDatabase['query']>['all']>)) as Array<{
    detail: string
  }>
  return rows.map((r) => r.detail)
}

function captureExecutedQueries<T>(
  sqlite: SQLiteDatabase,
  fn: () => Promise<T>,
): Promise<{ result: T; queries: Array<{ sql: string; params: unknown[] }> }> {
  const captured: Array<{ sql: string; params: unknown[] }> = []
  const origPrepare = sqlite.prepare.bind(sqlite)
  const origQuery = sqlite.query.bind(sqlite)

  const wrapStatement = (sqlText: string, stmt: ReturnType<SQLiteDatabase['prepare']>) => {
    for (const method of ['all', 'get', 'values'] as const) {
      const orig = stmt[method]
      if (typeof orig === 'function') {
        stmt[method] = ((...args: unknown[]) => {
          captured.push({ sql: sqlText, params: args })
          return (orig as (...a: unknown[]) => unknown).apply(stmt, args)
        }) as typeof stmt[typeof method]
      }
    }
    return stmt
  }

  sqlite.prepare = ((sqlText: string, ...rest: unknown[]) => {
    const stmt = (origPrepare as (s: string, ...r: unknown[]) => ReturnType<SQLiteDatabase['prepare']>)(
      sqlText,
      ...rest,
    )
    return wrapStatement(sqlText, stmt)
  }) as typeof sqlite.prepare

  sqlite.query = ((sqlText: string) => {
    const stmt = origQuery(sqlText)
    return wrapStatement(sqlText, stmt)
  }) as typeof sqlite.query

  return fn()
    .then((result) => ({ result, queries: captured }))
    .finally(() => {
      sqlite.prepare = origPrepare
      sqlite.query = origQuery
    })
}

describe('Activity query plans (S1)', () => {
  let db: Database
  let sqlite: SQLiteDatabase

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite

    // Seed enough rows that a table scan vs index search is unambiguous, including after ANALYZE.
    sqlite.exec('BEGIN')
    const insertEvent = sqlite.prepare(
      `INSERT INTO activity_events
        (occurred_at, category, action, outcome, actor_type, channel, target_type, target_id, target_label, count)
       VALUES (?, 'data', 'container.updated', 'succeeded', 'user', 'web', 'container', ?, ?, 1)`,
    )
    const insertTarget = sqlite.prepare(
      `INSERT INTO activity_event_targets (event_id, entity_type, entity_id, relation)
       VALUES (?, 'container', ?, ?)`,
    )
    for (let i = 1; i <= 1000; i++) {
      const containerId = String(i % 200)
      const res = insertEvent.run(
        `2026-11-01 00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
        containerId,
        `BAR-${containerId}`,
      )
      insertTarget.run(res.lastInsertRowid, containerId, 'updated')
    }
    sqlite.exec('COMMIT')
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  function assertUsesTargetsIndexWithoutScanningEvents(
    queries: Array<{ sql: string; params: unknown[] }>,
  ) {
    const eventQueries = queries.filter((q) => q.sql.includes('activity_events'))
    expect(eventQueries.length).toBeGreaterThanOrEqual(2) // count + paged select

    for (const q of eventQueries) {
      const plan = explainPlanLines(sqlite, q.sql, q.params)
      const planText = plan.join('\n')

      // Must search activity_event_targets via its covering primary-key index.
      expect(planText).toMatch(/SEARCH activity_event_targets USING (COVERING )?INDEX/i)
      // Must look up activity_events by INTEGER PRIMARY KEY, never scan activity_events or its secondary indexes.
      expect(planText).toMatch(/SEARCH activity_events USING INTEGER PRIMARY KEY/i)
      expect(planText).not.toMatch(/SCAN activity_events/i)
      expect(planText).not.toMatch(/idx_activity_events_category_occurred/i)
      expect(planText).not.toMatch(/idx_activity_events_occurred_at_id/i)
    }
  }

  it('uses the activity_event_targets index for getRecordHistory before and after ANALYZE', async () => {
    const before = await captureExecutedQueries(sqlite, () =>
      getRecordHistory(db, {
        entityType: 'container',
        entityId: '42',
        allowAdminCategories: false,
        page: 1,
        limit: 20,
      }),
    )
    expect(before.result.events.length).toBe(5)
    expect(before.result.pagination.total).toBe(5)
    assertUsesTargetsIndexWithoutScanningEvents(before.queries)

    sqlite.exec('ANALYZE')

    const after = await captureExecutedQueries(sqlite, () =>
      getRecordHistory(db, {
        entityType: 'container',
        entityId: '42',
        allowAdminCategories: false,
        page: 1,
        limit: 20,
      }),
    )
    expect(after.result.events.length).toBe(5)
    assertUsesTargetsIndexWithoutScanningEvents(after.queries)
  })

  it('uses the activity_event_targets index for target-filtered listActivityEvents before and after ANALYZE', async () => {
    const before = await captureExecutedQueries(sqlite, () =>
      listActivityEvents(db, {
        allowAdminCategories: false,
        targets: [{ entityType: 'container', entityId: '42' }],
        page: 1,
        limit: 20,
      }),
    )
    expect(before.result.events.length).toBe(5)
    assertUsesTargetsIndexWithoutScanningEvents(before.queries)

    sqlite.exec('ANALYZE')

    const after = await captureExecutedQueries(sqlite, () =>
      listActivityEvents(db, {
        allowAdminCategories: false,
        targetGroups: [
          [
            { entityType: 'container', entityId: '42' },
            { entityType: 'container', entityId: '43' },
          ],
        ],
        page: 1,
        limit: 20,
      }),
    )
    expect(after.result.events.length).toBe(10)
    assertUsesTargetsIndexWithoutScanningEvents(after.queries)
  })

  it('links primary targets at write time so recordActivity events appear via activity_event_targets alone', async () => {
    const recorded = await recordActivity(db, {
      action: 'study.created',
      targetType: 'study',
      targetId: 999,
      targetLabel: 'MAL-99',
      summary: { shortCode: 'MAL-99', title: 'Malaria 99' },
    })
    expect(recorded.eventId).not.toBeNull()

    const history = await getRecordHistory(db, {
      entityType: 'study',
      entityId: '999',
      allowAdminCategories: false,
    })
    expect(history.events.map((e) => e.id)).toEqual([recorded.eventId])
    expect(history.events[0]?.relations).toEqual(['primary'])
  })

  it('preserves target.label on the wire when targetType is null (Spec 1)', async () => {
    const unknownLogin = await recordActivity(db, {
      action: 'auth.login_failed',
      outcome: 'failed',
      targetType: null,
      targetId: null,
      targetLabel: 'Unknown account',
      summary: { reason: 'unknown_account', unknownAccount: true },
      actor: { actorType: 'anonymous', userId: null, actorName: null, actorRole: null },
    })

    const multiStudyImport = await recordActivity(db, {
      action: 'import.bulk_combined',
      targetType: null,
      targetId: null,
      targetLabel: 'batch.csv',
      summary: {
        atomicMode: 'full_file',
        studyShortCodes: ['MAL-01', 'MAL-02'],
        subjectsCreated: 4,
        specimensCreated: 8,
        containersCreated: 16,
        fileName: 'batch.csv',
      },
    })

    const adminList = await listActivityEvents(db, {
      allowAdminCategories: true,
      actions: ['auth.login_failed', 'import.bulk_combined'],
    })

    const loginEvent = adminList.events.find((e) => e.id === unknownLogin.eventId)
    expect(loginEvent?.target).toEqual({ label: 'Unknown account' })

    const importEvent = adminList.events.find((e) => e.id === multiStudyImport.eventId)
    expect(importEvent?.target).toEqual({ label: 'batch.csv' })
  })

  it('skips COUNT(*) when fetching recent activity events for the dashboard (Finding 5)', async () => {
    await recordActivity(db, {
      action: 'auth.login_succeeded',
      summary: { method: 'password' },
      occurredAt: '2026-11-30 12:00:00',
    })
    const latestPublic = await recordActivity(db, {
      action: 'container.updated',
      targetType: 'container',
      targetId: 777,
      targetLabel: 'MT-777',
      summary: { changes: { comment: { from: 'a', to: 'b' } } },
      occurredAt: '2026-11-30 11:00:00',
    })

    const { result, queries } = await captureExecutedQueries(sqlite, () =>
      listRecentActivityEvents(db, { limit: 5, maxLimit: 50, includeRedactable: true }),
    )

    expect(result.events).toHaveLength(5)
    expect(result.events[0]?.id).toBe(latestPublic.eventId)
    expect(result.events[0]?.redactable).toBe(true)
    expect(result.events.some((e) => e.category === 'security')).toBe(false)

    const countQueries = queries.filter((q) => /COUNT\s*\(/i.test(q.sql))
    expect(countQueries).toEqual([])
  })
})
