import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  parseActivityListWire,
  parseActivityRedactionWire,
  parseRecentActivityWire,
  parseRecordHistoryWire,
} from '@sampledb/contract/wire'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../../__tests__/helpers/authenticated-route-test'
import { activityEvents, activityEventTargets, users } from '../../../db/schema'
import { createActivityRoutes } from '../../../routes/activity'
import { ACTIVITY_ACTION_REGISTRY } from '../actions'
import { buildFieldChanges, capDeleteCascadeTargets } from '../helpers'
import { REDACTED_PLACEHOLDER, isActivityEventRedactable } from '../redaction'
import { recordActivity } from '../recorder'
import { MAX_DELETE_CASCADE_TARGETS, MAX_FREE_TEXT_PREVIEW_LENGTH } from '../types'

describe('activity helpers and redaction (#172)', () => {
  describe('buildFieldChanges', () => {
    it('stores exact numeric diffs and truncates long free-text fields to 200 chars', () => {
      const oldComment = 'OLD_SECRET_'.repeat(30)
      const newComment = 'NEW_SECRET_'.repeat(30)

      const changes = buildFieldChanges(
        { remainingQuantity: 100.5, comment: oldComment, unitId: 1 },
        { remainingQuantity: 42.25, comment: newComment, unitId: 1 },
        ['remainingQuantity', 'comment', 'unitId'],
        { freeTextFields: new Set(['comment']) },
      )

      expect(changes.unitId).toBeUndefined()
      expect(changes.remainingQuantity).toEqual({ from: 100.5, to: 42.25 })
      expect(changes.comment).toBeDefined()
      expect(typeof changes.comment.from).toBe('string')
      expect(typeof changes.comment.to).toBe('string')
      expect((changes.comment.from as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect((changes.comment.to as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect((changes.comment.from as string).endsWith('...')).toBe(true)
      expect((changes.comment.to as string).endsWith('...')).toBe(true)
    })
  })

  describe('capDeleteCascadeTargets', () => {
    it('caps descendants at MAX_DELETE_CASCADE_TARGETS (500) and sets targetsTruncated', () => {
      const descendants = Array.from({ length: 525 }, (_, i) => ({
        entityType: 'container' as const,
        entityId: i + 1,
        relation: 'deleted' as const,
      }))

      const capped = capDeleteCascadeTargets(descendants)
      expect(capped.targetsTruncated).toBe(true)
      expect(capped.targets).toHaveLength(MAX_DELETE_CASCADE_TARGETS)
      expect(capped.targets[0].entityId).toBe(1)
      expect(capped.targets[499].entityId).toBe(500)

      const small = capDeleteCascadeTargets(descendants.slice(0, 10))
      expect(small.targetsTruncated).toBe(false)
      expect(small.targets).toHaveLength(10)
    })
  })

  describe('POST /api/activity/:id/redact', () => {
    let ctx: AuthenticatedRouteTestContext

    beforeEach(async () => {
      ctx = await setupAuthenticatedRouteTest({
        user: { email: 'admin@test.com', name: 'Admin User', role: 'admin' },
        additionalUsers: [
          { key: 'member', email: 'member@test.com', name: 'Lab Member', role: 'member' },
          { key: 'viewer', email: 'viewer@test.com', name: 'Lab Viewer', role: 'viewer' },
        ],
        mount: (app, { db }) => {
          app.route('/api/activity', createActivityRoutes(db))
        },
      })
    })

    afterEach(() => {
      ctx.cleanup()
    })

    it('replaces free-text values in summary with [redacted], sets redactedAt/redactedBy, removes original text from DB, and records admin-only activity.redacted', async () => {
      const sensitiveOld = 'Patient John Doe DOB 1980-01-01'
      const sensitiveNew = 'SSN 123-45-6789 accidental paste'
      const recorded = await recordActivity(ctx.db, {
        action: 'container.updated',
        targetType: 'container',
        targetId: 77,
        targetLabel: 'MT-0077',
        summary: {
          containerType: 'micronix_tube',
          changes: {
            comment: { from: sensitiveOld, to: sensitiveNew },
            remainingQuantity: { from: 100, to: 80 },
          },
        },
      })

      const adminRow = await ctx.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, 'admin@test.com'))
        .get()
      const adminUserId = adminRow!.id

      const res = await ctx.request(`/api/activity/${recorded.eventId}/redact`, {
        method: 'POST',
      })
      expect(res.status).toBe(200)
      const rawBody = (await res.json()) as Record<string, unknown>
      expect('redactedBy' in (rawBody.event as Record<string, unknown>)).toBe(false)
      const body = parseActivityRedactionWire(rawBody)
      expect(body.redactedFields).toEqual(['changes.comment'])
      expect(body.event.redactedAt).toBeTruthy()
      expect(body.event.redactedByUser).toEqual({ id: adminUserId, name: 'Admin User' })
      expect(body.event.summary).toEqual({
        containerType: 'micronix_tube',
        changes: {
          comment: { from: REDACTED_PLACEHOLDER, to: REDACTED_PLACEHOLDER },
          remainingQuantity: { from: 100, to: 80 },
        },
      })

      // Verify original text is completely absent from both activity tables
      const allEvents = await ctx.db.select().from(activityEvents).all()
      const allTargets = await ctx.db.select().from(activityEventTargets).all()
      const serializedDb = JSON.stringify({ allEvents, allTargets })
      expect(serializedDb).not.toContain(sensitiveOld)
      expect(serializedDb).not.toContain(sensitiveNew)
      expect(serializedDb).not.toContain('John Doe')
      expect(serializedDb).not.toContain('123-45-6789')

      // Verify original row updated in DB
      const updatedEvent = await ctx.db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.id, recorded.eventId!))
        .get()
      expect(updatedEvent?.redactedAt).toBeTruthy()
      expect(updatedEvent?.redactedBy).toBe(adminUserId)
      expect(updatedEvent?.summary).toEqual({
        containerType: 'micronix_tube',
        changes: {
          comment: { from: REDACTED_PLACEHOLDER, to: REDACTED_PLACEHOLDER },
          remainingQuantity: { from: 100, to: 80 },
        },
      })

      // Verify activity.redacted security event was recorded without repeating text
      const redactionEvent = allEvents.find((e) => e.action === 'activity.redacted')
      expect(redactionEvent).toBeDefined()
      expect(redactionEvent?.category).toBe('security')
      expect(redactionEvent?.actorUserId).toBe(adminUserId)
      expect(redactionEvent?.targetType).toBe('activity_event')
      expect(redactionEvent?.targetId).toBe(String(recorded.eventId))
      expect(redactionEvent?.summary).toEqual({
        redactedEventId: recorded.eventId,
        redactedAction: 'container.updated',
        redactedFields: ['changes.comment'],
      })
    })

    it('redacts top-level free-text fields such as study.created description and derivation.created notes/protocol', async () => {
      const recorded = await recordActivity(ctx.db, {
        action: 'derivation.created',
        targetType: 'derivation',
        targetId: 9,
        targetLabel: 'DNA extraction',
        summary: {
          derivationType: 'dna_extraction',
          protocol: 'Confidential SOP text',
          notes: 'Sensitive subject note',
        },
      })

      const res = await ctx.request(`/api/activity/${recorded.eventId}/redact`, {
        method: 'POST',
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.redactedFields).toEqual(['notes', 'protocol'])
      expect(body.event.summary).toEqual({
        derivationType: 'dna_extraction',
        protocol: REDACTED_PLACEHOLDER,
        notes: REDACTED_PLACEHOLDER,
      })

      const allEvents = await ctx.db.select().from(activityEvents).all()
      expect(JSON.stringify(allEvents)).not.toContain('Confidential SOP')
      expect(JSON.stringify(allEvents)).not.toContain('Sensitive subject note')
    })

    it('preserves null values in free-text field diffs when redacting', async () => {
      const recorded = await recordActivity(ctx.db, {
        action: 'study.updated',
        targetType: 'study',
        targetId: 3,
        targetLabel: 'ST-01',
        summary: {
          shortCode: 'ST-01',
          changes: {
            description: { from: null, to: 'Sensitive description' },
          },
        },
      })

      const res = await ctx.request(`/api/activity/${recorded.eventId}/redact`, {
        method: 'POST',
      })
      expect(res.status).toBe(200)
      const body = await res.json()
      // On the wire, omitOnWireMiddleware removes null keys; DB row preserves null `from`.
      expect(body.event.summary).toEqual({
        shortCode: 'ST-01',
        changes: {
          description: { to: REDACTED_PLACEHOLDER },
        },
      })
      const row = await ctx.db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.id, recorded.eventId!))
        .get()
      expect(row?.summary).toEqual({
        shortCode: 'ST-01',
        changes: {
          description: { from: null, to: REDACTED_PLACEHOLDER },
        },
      })
    })

    it('refuses non-admins (member, viewer) with 403 and unauthenticated with 401', async () => {
      const recorded = await recordActivity(ctx.db, {
        action: 'container.updated',
        targetType: 'container',
        targetId: 10,
        summary: {
          changes: { comment: { from: null, to: 'Private text' } },
        },
      })

      const memberRes = await ctx.request(`/api/activity/${recorded.eventId}/redact`, {
        method: 'POST',
        cookie: ctx.cookies.member,
      })
      expect(memberRes.status).toBe(403)

      const viewerRes = await ctx.request(`/api/activity/${recorded.eventId}/redact`, {
        method: 'POST',
        cookie: ctx.cookies.viewer,
      })
      expect(viewerRes.status).toBe(403)

      const unauthRes = await ctx.request(`/api/activity/${recorded.eventId}/redact`, {
        method: 'POST',
        cookie: null,
      })
      expect(unauthRes.status).toBe(401)

      // Event remains untouched
      const row = await ctx.db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.id, recorded.eventId!))
        .get()
      expect(row?.redactedAt).toBeNull()
      expect(row?.summary).toEqual({
        changes: { comment: { from: null, to: 'Private text' } },
      })
    })

    it('returns 404 for unknown event ID and 400 for invalid event ID', async () => {
      const notFoundRes = await ctx.request('/api/activity/999999/redact', { method: 'POST' })
      expect(notFoundRes.status).toBe(404)

      const badIdRes = await ctx.request('/api/activity/not-a-number/redact', { method: 'POST' })
      expect(badIdRes.status).toBe(400)
    })

    it('redacts nested changes.properties on derivation.updated, control_batch.updated, and reagent.updated (S3)', async () => {
      const cases = [
        {
          action: 'derivation.updated',
          targetType: 'derivation' as const,
          targetId: 101,
          summary: {
            changes: {
              protocol: { from: 'Old SOP secret', to: 'New SOP secret' },
              notes: { from: 'Old note', to: 'New note' },
              properties: {
                from: '{"patientName":"Jane Doe"}',
                to: '{"patientName":"John Smith"}',
              },
              derivationDate: { from: '2026-01-01', to: '2026-01-02' },
            },
          },
          expectedRedactedFields: ['changes.notes', 'changes.properties', 'changes.protocol'],
          secretSubstrings: ['Jane Doe', 'John Smith', 'Old SOP secret', 'Old note'],
        },
        {
          action: 'control_batch.updated',
          targetType: 'control_batch' as const,
          targetId: 202,
          summary: {
            controlDefinitionName: 'DBS High',
            changes: {
              name: { from: 'Batch-1', to: 'Batch-2' },
              properties: {
                from: '{"note":"Confidential donor info"}',
                to: '{"note":"Updated donor info"}',
              },
            },
          },
          expectedRedactedFields: ['changes.properties'],
          secretSubstrings: ['Confidential donor info', 'Updated donor info'],
        },
        {
          action: 'reagent.updated',
          targetType: 'reagent' as const,
          targetId: 303,
          summary: {
            changes: {
              vendor: { from: 'VendorA', to: 'VendorB' },
              properties: {
                from: '{"internalMemo":"Private phone 555-0199"}',
                to: '{"internalMemo":"Private email a@b.com"}',
              },
            },
          },
          expectedRedactedFields: ['changes.properties'],
          secretSubstrings: ['555-0199', 'a@b.com'],
        },
      ]

      for (const tc of cases) {
        const recorded = await recordActivity(ctx.db, {
          action: tc.action,
          targetType: tc.targetType,
          targetId: tc.targetId,
          summary: tc.summary,
        })

        const res = await ctx.request(`/api/activity/${recorded.eventId}/redact`, {
          method: 'POST',
        })
        expect(res.status).toBe(200)
        const body = parseActivityRedactionWire(await res.json())
        expect(body.redactedFields).toEqual(tc.expectedRedactedFields)

        const changes = body.event.summary?.changes as Record<string, { from?: unknown; to?: unknown }>
        expect(changes.properties).toEqual({
          from: REDACTED_PLACEHOLDER,
          to: REDACTED_PLACEHOLDER,
        })

        // Verify original text is completely absent from DB
        const row = await ctx.db
          .select()
          .from(activityEvents)
          .where(eq(activityEvents.id, recorded.eventId!))
          .get()
        const serialized = JSON.stringify(row)
        for (const secret of tc.secretSubstrings) {
          expect(serialized).not.toContain(secret)
        }
      }
    })

    it('declares freeTextFields explicitly on every registered action (S3)', () => {
      for (const [action, def] of Object.entries(ACTIVITY_ACTION_REGISTRY)) {
        expect(Array.isArray(def.freeTextFields), `${action} must declare freeTextFields`).toBe(true)
      }
    })

    it('computes redactable from registry freeTextFields for admins and omits it for non-admins (Finding 1)', async () => {
      const freeTextEvent = await recordActivity(ctx.db, {
        action: 'derivation.updated',
        targetType: 'derivation',
        targetId: 404,
        summary: {
          changes: {
            properties: {
              from: '{"memo":"sensitive donor note"}',
              to: '{"memo":"cleaned"}',
            },
          },
        },
      })
      const nonFreeTextEvent = await recordActivity(ctx.db, {
        action: 'container.updated',
        targetType: 'container',
        targetId: 405,
        summary: {
          changes: {
            remainingQuantity: { from: 100, to: 50 },
          },
        },
      })

      // Admin sees redactable: true for free-text event and false for numeric-only event
      const adminListRes = await ctx.request('/api/activity')
      expect(adminListRes.status).toBe(200)
      const adminList = parseActivityListWire(await adminListRes.json())
      expect(adminList.events.find((e) => e.id === freeTextEvent.eventId)?.redactable).toBe(true)
      expect(adminList.events.find((e) => e.id === nonFreeTextEvent.eventId)?.redactable).toBe(false)

      // Admin sees redactable on Record history and Recent endpoints too
      const adminHistoryRes = await ctx.request('/api/activity/records/derivation/404')
      expect(adminHistoryRes.status).toBe(200)
      const adminHistory = parseRecordHistoryWire(await adminHistoryRes.json())
      expect(adminHistory.events[0]?.redactable).toBe(true)

      const adminRecentRes = await ctx.request('/api/activity/recent')
      expect(adminRecentRes.status).toBe(200)
      const adminRecent = parseRecentActivityWire(await adminRecentRes.json())
      expect(adminRecent.events.find((e) => e.id === freeTextEvent.eventId)?.redactable).toBe(true)
      expect(adminRecent.events.find((e) => e.id === nonFreeTextEvent.eventId)?.redactable).toBe(false)

      // Non-admins never receive the redactable key on the wire (ADR 0005)
      for (const cookie of [ctx.cookies.member, ctx.cookies.viewer]) {
        const listRes = await ctx.request('/api/activity', { cookie })
        expect(listRes.status).toBe(200)
        const list = parseActivityListWire(await listRes.json())
        for (const ev of list.events) {
          expect('redactable' in ev).toBe(false)
        }

        const histRes = await ctx.request('/api/activity/records/derivation/404', { cookie })
        expect(histRes.status).toBe(200)
        const hist = parseRecordHistoryWire(await histRes.json())
        for (const ev of hist.events) {
          expect('redactable' in ev).toBe(false)
        }

        const recentRes = await ctx.request('/api/activity/recent', { cookie })
        expect(recentRes.status).toBe(200)
        const recent = parseRecentActivityWire(await recentRes.json())
        for (const ev of recent.events) {
          expect('redactable' in ev).toBe(false)
        }
      }

      // After redaction, redactable flips to false for admins
      const redactRes = await ctx.request(`/api/activity/${freeTextEvent.eventId}/redact`, {
        method: 'POST',
      })
      expect(redactRes.status).toBe(200)

      const afterRes = await ctx.request('/api/activity')
      expect(afterRes.status).toBe(200)
      const afterList = parseActivityListWire(await afterRes.json())
      expect(afterList.events.find((e) => e.id === freeTextEvent.eventId)?.redactable).toBe(false)
    })
  })

  describe('isActivityEventRedactable (Finding 1)', () => {
    it('detects unredacted text along declared freeTextFields paths and ignores redacted or empty values', () => {
      expect(
        isActivityEventRedactable('derivation.created', {
          derivationType: 'dna_extraction',
          notes: 'Sensitive note',
        }),
      ).toBe(true)
      expect(
        isActivityEventRedactable('derivation.created', {
          derivationType: 'dna_extraction',
          notes: REDACTED_PLACEHOLDER,
          protocol: '',
        }),
      ).toBe(false)
      expect(
        isActivityEventRedactable('derivation.updated', {
          changes: {
            properties: { from: { nested: ['secret'] }, to: null },
          },
        }),
      ).toBe(true)
      expect(
        isActivityEventRedactable('derivation.updated', {
          changes: {
            properties: { from: { nested: [REDACTED_PLACEHOLDER] }, to: null },
          },
        }),
      ).toBe(false)
      expect(
        isActivityEventRedactable('container.updated', {
          changes: { remainingQuantity: { from: 100, to: 50 } },
        }),
      ).toBe(false)
      expect(
        isActivityEventRedactable('import.bulk_combined', {
          fileName: 'batch.csv',
          comment: 'undeclared key',
        }),
      ).toBe(false)
      expect(isActivityEventRedactable('container.updated', null)).toBe(false)
      expect(isActivityEventRedactable('unknown.action', { notes: 'hi' })).toBe(false)
    })
  })
})
