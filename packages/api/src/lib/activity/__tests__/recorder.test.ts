import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database } from '../../../db/client'
import { activityEvents, activityEventTargets } from '../../../db/schema'
import { withRolledBackTransaction, withWriteTransaction } from '../../../db/write-transaction'
import {
  cleanupTestDatabase,
  setupTestDatabase,
} from '../../../__tests__/helpers/db-setup'
import { createTestUser } from '../../../__tests__/helpers/auth-helpers'
import {
  getActorContext,
  runAsSystem,
  runWithActorContext,
} from '../context'
import {
  ACTIVITY_ACTION_REGISTRY,
  getActivityActionDefinition,
  isRegisteredActivityAction,
} from '../actions'
import {
  ActivitySummaryTooLargeError,
  UnregisteredActivityActionError,
  recordActivity,
  withActivityScope,
} from '../recorder'
import { MAX_SUMMARY_BYTES, truncateFreeText } from '../types'

describe('activity recorder and action registry', () => {
  let db: Database
  let sqlite: SQLiteDatabase
  let userId: number

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    const user = await createTestUser(db, {
      email: 'maya@test.com',
      name: 'Maya Chen',
      role: 'member',
    })
    userId = user.id as number
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  describe('recordActivity', () => {
    it('writes activity_events and auto-links primary target using ActorContext', async () => {
      const result = await runWithActorContext(
        {
          actorType: 'user',
          userId,
          actorName: 'Maya Chen',
          actorRole: 'member',
          channel: 'mcp',
          connectedAppId: 'conn_pruned_or_active',
          connectedAppName: 'Claude Code',
          requestId: 'req_test_123',
        },
        async () => {
          expect(getActorContext()?.recordedActivity).toBe(false)
          const recorded = await withWriteTransaction(db, (tx) =>
            recordActivity(tx, {
              action: 'container.updated',
              targetType: 'container',
              targetId: 42,
              targetLabel: 'MT-004129',
              summary: {
                containerType: 'micronix_tube',
                changes: {
                  remainingQuantity: { from: 100, to: 50 },
                },
              },
            }),
          )
          expect(getActorContext()?.recordedActivity).toBe(true)
          return recorded
        },
      )

      expect(result.foldedIntoScope).toBe(false)
      expect(result.eventId).toBeGreaterThan(0)

      const events = await db.select().from(activityEvents).all()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        id: result.eventId,
        category: 'data',
        action: 'container.updated',
        outcome: 'succeeded',
        actorType: 'user',
        actorUserId: userId,
        actorName: 'Maya Chen',
        actorRole: 'member',
        channel: 'mcp',
        connectedAppId: 'conn_pruned_or_active',
        connectedAppName: 'Claude Code',
        targetType: 'container',
        targetId: '42',
        targetLabel: 'MT-004129',
        requestId: 'req_test_123',
        summary: {
          containerType: 'micronix_tube',
          changes: { remainingQuantity: { from: 100, to: 50 } },
        },
        redactedAt: null,
        redactedBy: null,
        count: 1,
      })
      expect(events[0].occurredAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

      const targets = await db.select().from(activityEventTargets).all()
      expect(targets).toEqual([
        {
          eventId: result.eventId,
          entityType: 'container',
          entityId: '42',
          relation: 'primary',
        },
      ])
    })

    it('deduplicates targets and inserts >1,200 target links in chunks', async () => {
      const manyTargets = Array.from({ length: 1250 }, (_, idx) => ({
        entityType: 'container' as const,
        entityId: idx + 1,
        relation: 'created' as const,
      }))
      // Add duplicate entries to verify deduplication
      manyTargets.push(
        { entityType: 'container', entityId: 1, relation: 'created' },
        { entityType: 'container', entityId: 2, relation: 'created' },
      )

      const recorded = await runAsSystem(() =>
        withWriteTransaction(db, (tx) =>
          recordActivity(tx, {
            action: 'import.bulk_combined',
            targetType: 'study',
            targetId: 5,
            targetLabel: 'MAL-01',
            summary: {
              atomicMode: 'full_file',
              containerType: 'micronix_tube',
              studyShortCodes: ['MAL-01'],
              subjectsCreated: 10,
              specimensCreated: 10,
              containersCreated: 1250,
            },
            targets: [
              { entityType: 'study', entityId: 5, relation: 'study' },
              ...manyTargets,
            ],
          }),
        ),
      )

      expect(recorded.eventId).toBeGreaterThan(0)
      const targets = await db.select().from(activityEventTargets).all()
      // 1250 unique containers + 1 study target (no redundant 'primary' since study 5 already linked)
      expect(targets).toHaveLength(1251)
    })

    it('defaults to system actor when called outside ActorContext and supports actor overrides', async () => {
      await recordActivity(db, {
        action: 'system.initialized',
        summary: { adminName: 'Admin', locationsCount: 2 },
      })

      await runWithActorContext(
        { actorType: 'anonymous', channel: 'web', requestId: 'req_login' },
        () =>
          recordActivity(db, {
            action: 'auth.login_succeeded',
            actor: {
              actorType: 'user',
              userId,
              actorName: 'Maya Chen',
              actorRole: 'member',
            },
            summary: { method: 'password' },
          }),
      )

      const events = await db.select().from(activityEvents).all()
      expect(events).toHaveLength(2)
      expect(events[0]).toMatchObject({
        actorType: 'system',
        channel: 'system',
        actorUserId: null,
      })
      expect(events[1]).toMatchObject({
        actorType: 'user',
        actorUserId: userId,
        actorName: 'Maya Chen',
        actorRole: 'member',
        channel: 'web',
        requestId: 'req_login',
      })
    })
  })

  describe('transaction atomicity', () => {
    it('leaves no rows when withWriteTransaction rolls back on error', async () => {
      await expect(
        runAsSystem(() =>
          withWriteTransaction(db, async (tx) => {
            await recordActivity(tx, {
              action: 'study.created',
              targetType: 'study',
              targetId: 99,
              targetLabel: 'RB-01',
              summary: { shortCode: 'RB-01', title: 'Rollback Study' },
              targets: [{ entityType: 'study', entityId: 99, relation: 'created' }],
            })
            throw new Error('simulated failure after recordActivity')
          }),
        ),
      ).rejects.toThrow('simulated failure after recordActivity')

      expect(await db.select().from(activityEvents).all()).toEqual([])
      expect(await db.select().from(activityEventTargets).all()).toEqual([])
    })

    it('leaves no rows inside withRolledBackTransaction (validate paths)', async () => {
      const val = await runAsSystem(() =>
        withRolledBackTransaction(db, async (tx) => {
          const recorded = await recordActivity(tx, {
            action: 'specimen.registered',
            targetType: 'specimen',
            targetId: 12,
            summary: { containersCreated: 3 },
            targets: [
              { entityType: 'specimen', entityId: 12, relation: 'created' },
              { entityType: 'container', entityId: 101, relation: 'created' },
            ],
          })
          expect(recorded.eventId).toBeGreaterThan(0)
          return 'validated'
        }),
      )

      expect(val).toBe('validated')
      expect(await db.select().from(activityEvents).all()).toEqual([])
      expect(await db.select().from(activityEventTargets).all()).toEqual([])
    })
  })

  describe('withActivityScope', () => {
    it('folds nested recordActivity calls into one outer event with combined deduplicated targets', async () => {
      const scopeResult = await runWithActorContext(
        {
          actorType: 'user',
          userId,
          actorName: 'Maya Chen',
          actorRole: 'member',
          channel: 'web',
          requestId: 'req_import_1',
        },
        () =>
          withWriteTransaction(db, (tx) =>
            withActivityScope(
              tx,
              {
                action: 'import.bulk_combined',
                targetType: 'study',
                targetId: 5,
                targetLabel: 'MAL-01',
                targets: [{ entityType: 'study', entityId: 5, relation: 'study' }],
              },
              async (scope) => {
                // Nested helper #1 (e.g. createCollection)
                const innerCol = await recordActivity(tx, {
                  action: 'collection.created',
                  targetType: 'micronix_plate',
                  targetId: 91,
                  targetLabel: 'P-2026-14',
                  summary: { collectionType: 'micronix_plate' },
                  targets: [{ entityType: 'micronix_plate', entityId: 91, relation: 'target_collection' }],
                })
                expect(innerCol).toEqual({ eventId: null, foldedIntoScope: true })

                // Nested helper #2 (e.g. registerSpecimens called twice)
                const innerSpec1 = await recordActivity(tx, {
                  action: 'specimen.registered',
                  targetType: 'specimen',
                  targetId: 201,
                  summary: { containersCreated: 2 },
                  targets: [
                    { entityType: 'specimen', entityId: 201, relation: 'created' },
                    { entityType: 'container', entityId: 301, relation: 'created' },
                    { entityType: 'container', entityId: 302, relation: 'created' },
                    // Duplicate plate target to test deduplication
                    { entityType: 'micronix_plate', entityId: 91, relation: 'target_collection' },
                  ],
                })
                expect(innerSpec1).toEqual({ eventId: null, foldedIntoScope: true })

                scope.addTarget({ entityType: 'subject', entityId: 50, relation: 'created' })
                scope.setSummary({
                  atomicMode: 'full_file',
                  containerType: 'micronix_tube',
                  studyShortCodes: ['MAL-01'],
                  subjectsCreated: 1,
                  specimensCreated: 1,
                  containersCreated: 2,
                  collectionsCreated: [{ type: 'micronix_plate', id: 91, name: 'P-2026-14' }],
                  fileName: 'nov_plate.csv',
                })

                return { created: 2 }
              },
            ),
          ),
      )

      expect(scopeResult).toEqual({ created: 2 })

      const events = await db.select().from(activityEvents).all()
      expect(events).toHaveLength(1)
      expect(events[0].action).toBe('import.bulk_combined')
      expect(events[0].category).toBe('import')
      expect(events[0].summary).toMatchObject({
        atomicMode: 'full_file',
        containersCreated: 2,
        fileName: 'nov_plate.csv',
      })

      const targets = await db.select().from(activityEventTargets).all()
      expect(targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`).sort()).toEqual([
        'container:301:created',
        'container:302:created',
        'micronix_plate:91:target_collection',
        'specimen:201:created',
        'study:5:study',
        'subject:50:created',
      ])
    })

    it('supports runAtomicStep for per_subject partial imports (discarding rolled-back step targets)', async () => {
      await runAsSystem(() =>
        withActivityScope(
          db,
          {
            action: 'import.bulk_combined',
            targetType: 'study',
            targetId: 7,
            targetLabel: 'PARTIAL',
          },
          async (scope) => {
            // Subject 1 succeeds
            await scope.runAtomicStep(() =>
              withWriteTransaction(db, async (tx) => {
                await recordActivity(tx, {
                  action: 'specimen.registered',
                  summary: { containersCreated: 1 },
                  targets: [
                    { entityType: 'subject', entityId: 10, relation: 'created' },
                    { entityType: 'container', entityId: 100, relation: 'created' },
                  ],
                })
              }),
            )

            // Subject 2 fails partway through
            try {
              await scope.runAtomicStep(() =>
                withWriteTransaction(db, async (tx) => {
                  await recordActivity(tx, {
                    action: 'specimen.registered',
                    summary: { containersCreated: 1 },
                    targets: [
                      { entityType: 'subject', entityId: 11, relation: 'created' },
                      { entityType: 'container', entityId: 101, relation: 'created' },
                    ],
                  })
                  throw new Error('duplicate barcode')
                }),
              )
            } catch {
              // Expected partial failure
            }

            scope.setOutcome('partial')
            scope.setSummary({
              atomicMode: 'per_subject',
              studyShortCodes: ['PARTIAL'],
              subjectsCreated: 1,
              specimensCreated: 1,
              containersCreated: 1,
              failedSubjectsCount: 1,
            })
          },
        ),
      )

      const events = await db.select().from(activityEvents).all()
      expect(events).toHaveLength(1)
      expect(events[0].outcome).toBe('partial')

      const targets = await db.select().from(activityEventTargets).all()
      expect(targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`).sort()).toEqual([
        'container:100:created',
        'study:7:primary',
        'subject:10:created',
      ])
    })

    it('emits no event when scope.skip() is called or when fn throws', async () => {
      await runAsSystem(() =>
        withActivityScope(
          db,
          { action: 'scan_move.executed', summary: { collectionType: 'micronix_plate', movedCount: 0 } },
          async (scope) => {
            scope.skip()
          },
        ),
      )
      expect(await db.select().from(activityEvents).all()).toEqual([])

      await expect(
        runAsSystem(() =>
          withActivityScope(
            db,
            { action: 'scan_move.executed', summary: { collectionType: 'micronix_plate', movedCount: 1 } },
            async () => {
              throw new Error('boom')
            },
          ),
        ),
      ).rejects.toThrow('boom')
      expect(await db.select().from(activityEvents).all()).toEqual([])
    })

    it('allows suppressInsideScope: false to emit an independent event inside a scope', async () => {
      await runAsSystem(() =>
        withWriteTransaction(db, (tx) =>
          withActivityScope(
            tx,
            {
              action: 'import.bulk_combined',
              summary: {
                atomicMode: 'full_file',
                subjectsCreated: 0,
                specimensCreated: 0,
                containersCreated: 0,
              },
            },
            async () => {
              const independent = await recordActivity(tx, {
                action: 'location.created',
                targetType: 'location',
                targetId: 3,
                targetLabel: 'Freezer A',
                summary: { path: 'Freezer A' },
                suppressInsideScope: false,
              })
              expect(independent.foldedIntoScope).toBe(false)
              expect(independent.eventId).toBeGreaterThan(0)
            },
          ),
        ),
      )

      const events = await db.select().from(activityEvents).all()
      expect(events.map((e) => e.action)).toEqual(['location.created', 'import.bulk_combined'])
    })
  })

  describe('action registry, schema validation, and 4 KB summary cap', () => {
    it('throws UnregisteredActivityActionError for an unregistered action', async () => {
      expect(isRegisteredActivityAction('totally.unknown')).toBe(false)
      expect(getActivityActionDefinition('totally.unknown')).toBeUndefined()

      await expect(
        recordActivity(db, {
          action: 'totally.unknown',
          summary: {},
        }),
      ).rejects.toThrow(UnregisteredActivityActionError)
    })

    it('rejects summaries that fail their Zod schema or include unexpected fields', async () => {
      // Missing required field
      await expect(
        recordActivity(db, {
          action: 'study.created',
          summary: { title: 'No shortCode' },
        }),
      ).rejects.toThrow()

      // Unexpected / privacy-banned field rejected by .strict()
      await expect(
        recordActivity(db, {
          action: 'import.bulk_combined',
          summary: {
            atomicMode: 'full_file',
            subjectsCreated: 1,
            specimensCreated: 1,
            containersCreated: 1,
            barcodes: ['MT-1', 'MT-2'],
          },
        }),
      ).rejects.toThrow()
    })

    it('files container.archived under move and rejects barcode lists and unknown reasons in its summary', async () => {
      expect(ACTIVITY_ACTION_REGISTRY['container.archived'].category).toBe('move')
      const valid = {
        containerType: 'micronix_tube',
        reason: 'consumed',
        remainingQuantity: { from: 0.5, to: 0 },
        sourceCollection: { type: 'micronix_plate', id: 4, name: 'Plate 4' },
        sourcePosition: 'B03',
      }
      await expect(
        recordActivity(db, { action: 'container.archived', targetType: 'container', targetId: 1, summary: valid }),
      ).resolves.toMatchObject({ foldedIntoScope: false })

      for (const summary of [
        { ...valid, barcodes: ['MT-1', 'MT-2'] },
        { ...valid, reason: 'gone' },
        { ...valid, containerType: 'unknown' },
      ]) {
        await expect(
          recordActivity(db, { action: 'container.archived', targetType: 'container', targetId: 1, summary }),
        ).rejects.toThrow()
      }
    })

    it('files container.restored under move and rejects barcode lists and invalid summaries', async () => {
      expect(ACTIVITY_ACTION_REGISTRY['container.restored'].category).toBe('move')
      const valid = {
        containerType: 'micronix_tube',
        targetCollection: { type: 'micronix_plate', id: 4, name: 'Plate 4' },
        targetPosition: 'B03',
        remainingQuantity: { from: 0, to: 0.5 },
      }
      await expect(
        recordActivity(db, { action: 'container.restored', targetType: 'container', targetId: 1, summary: valid }),
      ).resolves.toMatchObject({ foldedIntoScope: false })

      for (const summary of [
        { ...valid, barcodes: ['MT-1', 'MT-2'] },
        { ...valid, containerType: 'unknown' },
        { containerType: 'micronix_tube' }, // missing targetCollection
      ]) {
        await expect(
          recordActivity(db, { action: 'container.restored', targetType: 'container', targetId: 1, summary }),
        ).rejects.toThrow()
      }
    })

    it('accepts a bulk container.archived summary of counts and capped Collections, never identifiers', async () => {
      const bulk = {
        archivedCount: 12,
        selection: 'collection',
        scope: 'unplaced',
        containerTypes: ['micronix_tube', 'static_well'],
        reason: 'discarded',
        zeroedCount: 3,
        skippedCount: 1,
        sourceCollections: [{ type: 'micronix_plate', id: 4, name: 'Plate 4' }],
        sourceCollectionsTotal: 20,
        sourceCollectionsTruncated: true,
      }
      await expect(
        recordActivity(db, { action: 'container.archived', targetType: 'micronix_plate', targetId: 4, summary: bulk }),
      ).resolves.toMatchObject({ foldedIntoScope: false })

      await expect(
        recordActivity(db, {
          action: 'container.archived',
          targetType: null,
          targetId: null,
          summary: {
            archivedCount: 5,
            selection: 'barcodes',
            containerTypes: ['micronix_tube', 'cryovial_tube'],
            reason: 'consumed',
            zeroedCount: 5,
            skippedCount: 2,
            sourceCollections: [{ type: 'micronix_plate', id: 4, name: 'Plate 4' }],
          },
        }),
      ).resolves.toMatchObject({ foldedIntoScope: false })

      for (const summary of [
        { ...bulk, barcodes: ['MT-1', 'MT-2'] },
        { archivedCount: 2, selection: 'barcodes', containerTypes: ['micronix_tube'], barcodes: ['MT-1', 'MT-2'] },
        { ...bulk, containerIds: [1, 2] },
        { ...bulk, archivedCount: 0 },
        { ...bulk, selection: 'everything' },
        // A bulk summary cannot borrow the single-Container fields.
        { ...bulk, containerType: 'micronix_tube' },
      ]) {
        await expect(
          recordActivity(db, { action: 'container.archived', targetType: 'micronix_plate', targetId: 4, summary }),
        ).rejects.toThrow()
      }
    })

    it('registers actions needed by #170, #172, and #173', () => {
      const expectedActions = [
        // #170
        'import.bulk_combined',
        'import.specimens_bulk',
        'import.subjects_bulk',
        'import.derivations_csv',
        'control_batch.created_with_specimens',
        'scan_move.executed',
        'paper.moved',
        'collection.moved',
        'sheet.moved',
        // #187, #188 (ADR 0015)
        'container.archived',
        'container.restored',
        'location.created',
        'location.updated',
        'location.deleted',
        // #172
        'study.created',
        'study.updated',
        'study.deleted',
        'subject.created',
        'subject.updated',
        'subject.merged',
        'specimen.registered',
        'container.updated',
        'container.tag_added',
        'container.tag_removed',
        'collection.created',
        'collection.updated',
        'collection.deleted_with_contents',
        'collection.deleted_empty',
        'derivation.created',
        'derivation.updated',
        'derivation.deleted',
        'control_definition.created',
        'control_definition.updated',
        'control_batch.created',
        'control_batch.updated',
        'control_batch.deleted',
        'control_batch.specimen_deleted',
        'qpcr_experiment.created',
        'qpcr_experiment.updated',
        'qpcr_experiment.deleted',
        'qpcr_experiment.plate_saved',
        'qpcr_experiment.wells_updated',
        'qpcr_experiment.results_uploaded',
        'reagent.created',
        'reagent.updated',
        'reference_data.created',
        'reference_data.updated',
        'reference_data.deleted',
        'specimen_type.container_type_added',
        'specimen_type.container_type_removed',
        'activity.redacted',
        // #173
        'auth.login_succeeded',
        'auth.login_failed',
        'auth.logout',
        'auth.user_switched',
        'auth.self_registered',
        'user.created',
        'user.approved',
        'user.updated',
        'user.password_changed',
        'user.password_reset',
        'user.deleted',
        'user.restored',
        'session.revoked',
        'setting.updated',
        'container_type_unit.added',
        'container_type_unit.removed',
        'connected_app.authorized',
        'connected_app.authorization_denied',
        'connected_app.revoked',
        'connected_app.revoked_all',
        'connected_app.refresh_reused',
        'transfer.refused',
        'system.initialized',
      ]

      for (const action of expectedActions) {
        expect(action in ACTIVITY_ACTION_REGISTRY).toBe(true)
      }
    })

    it('throws ActivitySummaryTooLargeError in test mode when summary exceeds 4 KB', async () => {
      const hugeText = 'x'.repeat(MAX_SUMMARY_BYTES + 200)
      await expect(
        recordActivity(db, {
          action: 'container.updated',
          targetType: 'container',
          targetId: 1,
          summary: {
            changes: {
              comment: { from: null, to: hugeText },
            },
          },
        }),
      ).rejects.toThrow(ActivitySummaryTooLargeError)

      expect(await db.select().from(activityEvents).all()).toEqual([])
    })

    it('truncates summary to <= 4 KB and logs a warning outside test mode', async () => {
      const originalNodeEnv = process.env.NODE_ENV
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        process.env.NODE_ENV = 'production'
        const hugeMultiByte = 'µ'.repeat(3000) // 6000 UTF-8 bytes
        const recorded = await recordActivity(db, {
          action: 'import.bulk_combined',
          targetType: 'study',
          targetId: 1,
          summary: {
            atomicMode: 'full_file',
            studyShortCodes: Array.from({ length: 100 }, (_, i) => `STUDY-${i}-${'A'.repeat(40)}`),
            subjectsCreated: 12,
            specimensCreated: 34,
            containersCreated: 56,
            fileName: hugeMultiByte,
          },
        })

        expect(recorded.eventId).toBeGreaterThan(0)
        expect(warnSpy).toHaveBeenCalled()

        const events = await db.select().from(activityEvents).all()
        expect(events).toHaveLength(1)
        const storedSummary = events[0].summary
        expect(storedSummary).not.toBeNull()
        expect(storedSummary?._truncated).toBe(true)
        const serializedBytes = Buffer.byteLength(JSON.stringify(storedSummary), 'utf8')
        expect(serializedBytes).toBeLessThanOrEqual(MAX_SUMMARY_BYTES)
        // Useful scalar counts preserved when possible
        expect(storedSummary?.containersCreated).toBe(56)
      } finally {
        process.env.NODE_ENV = originalNodeEnv
        warnSpy.mockRestore()
      }
    })

    it('truncateFreeText helper cuts long strings to 200 characters by default', () => {
      expect(truncateFreeText(null)).toBeNull()
      expect(truncateFreeText(undefined)).toBeUndefined()
      expect(truncateFreeText('short')).toBe('short')
      const long = 'a'.repeat(250)
      const cut = truncateFreeText(long)!
      expect(cut.length).toBe(200)
      expect(cut.endsWith('...')).toBe(true)
    })
  })
})
