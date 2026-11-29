import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  parseActivityListWire,
  parseRecentActivityWire,
  parseRecordHistoryWire,
  ADMIN_ONLY_ACTIVITY_CATEGORIES,
} from '@sampledb/contract/wire'
import { authenticatedRequest } from '../../__tests__/helpers/test-client'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import { createTestUser } from '../../__tests__/helpers/auth-helpers'
import {
  createTestSpecimenType,
  createTestSpecimen,
  createTestStudy,
  createTestStudySubject,
  createTestStorageContainer,
} from '../../__tests__/helpers/factories'
import { activityEventTargets, activityEvents, storageContainer, users } from '../../db/schema'
import { recordActivity } from '../../lib/activity/recorder'
import { setSetting } from '../../lib/settings'
import { createActivityRoutes } from '../activity'

describe('Activity API', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: {
        email: 'member@test.com',
        name: 'Maya Chen',
        password: 'password123',
        role: 'member',
      },
      additionalUsers: [
        { key: 'viewer', email: 'viewer@test.com', name: 'Vera View', role: 'viewer' },
        { key: 'admin', email: 'admin@test.com', name: 'Ada Admin', role: 'admin' },
      ],
      mount: (app, { db }) => {
        app.route('/api/activity', createActivityRoutes(db))
      },
    })
    // Signing the test users in records real security events. Clear them so each
    // test sees only the events it seeds.
    await ctx.db.delete(activityEventTargets)
    await ctx.db.delete(activityEvents)
  })

  afterEach(() => {
    ctx.cleanup()
  })

  describe('GET /api/activity/recent', () => {
    it('returns 200 with empty events list when no events exist', async () => {
      const res = await ctx.request('/api/activity/recent', { method: 'GET' })
      expect(res.status).toBe(200)
      const data = parseRecentActivityWire(await res.json())
      expect(data.events).toEqual([])
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/activity/recent', {
        method: 'GET',
      })
      expect(res.status).toBe(401)
    })

    it('returns grouped Activity events newest-first with Connected app badge and excludes admin-only categories', async () => {
      const allUsers = await ctx.db.select().from(users)
      const maya = allUsers.find((u) => u.email === 'member@test.com')!
      const ada = allUsers.find((u) => u.email === 'admin@test.com')!

      await recordActivity(ctx.db, {
        action: 'scan_move.executed',
        targetType: 'micronix_plate',
        targetId: 2,
        targetLabel: 'Plate-B',
        summary: {
          collectionType: 'micronix_plate',
          movedCount: 96,
          sourceCollections: [{ type: 'micronix_plate', name: 'Plate-A' }],
          targetCollections: [{ type: 'micronix_plate', name: 'Plate-B' }],
        },
        occurredAt: '2026-11-10 09:00:00',
        actor: { actorType: 'user', userId: maya.id, actorName: maya.name, actorRole: 'member', channel: 'web' },
      })

      await recordActivity(ctx.db, {
        action: 'import.bulk_combined',
        targetType: 'study',
        targetId: 1,
        targetLabel: 'MAL-01',
        summary: {
          atomicMode: 'full_file',
          studyShortCodes: ['MAL-01'],
          subjectsCreated: 12,
          specimensCreated: 24,
          containersCreated: 96,
        },
        occurredAt: '2026-11-10 10:00:00',
        actor: {
          actorType: 'user',
          userId: maya.id,
          actorName: maya.name,
          actorRole: 'member',
          channel: 'mcp',
          connectedAppId: 'conn-cc',
          connectedAppName: 'Claude Code',
        },
      })

      // Admin-only events must stay off the dashboard Recent Activity feed (even for admins)
      await recordActivity(ctx.db, {
        action: 'auth.login_succeeded',
        summary: { method: 'password' },
        occurredAt: '2026-11-10 11:00:00',
        actor: { actorType: 'user', userId: ada.id, actorName: ada.name, actorRole: 'admin', channel: 'web' },
      })
      await recordActivity(ctx.db, {
        action: 'setting.updated',
        targetType: 'setting',
        targetId: 'connected_apps',
        targetLabel: 'connected_apps',
        summary: { key: 'connected_apps', scope: 'system' },
        occurredAt: '2026-11-10 11:01:00',
        actor: { actorType: 'user', userId: ada.id, actorName: ada.name, actorRole: 'admin', channel: 'web' },
      })
      await recordActivity(ctx.db, {
        action: 'connected_app.authorized',
        targetType: 'connected_app',
        targetId: 'conn-cc',
        targetLabel: 'Claude Code',
        summary: { clientId: 'client-1', clientName: 'Claude Code' },
        occurredAt: '2026-11-10 11:02:00',
        actor: { actorType: 'user', userId: maya.id, actorName: maya.name, actorRole: 'member', channel: 'web' },
      })

      for (const cookie of [ctx.cookies.viewer, undefined, ctx.cookies.admin]) {
        const res = await ctx.request('/api/activity/recent', { method: 'GET', cookie })
        expect(res.status).toBe(200)
        const raw = await res.text()
        expect(raw).not.toContain('member@test.com')
        expect(raw).not.toContain('admin@test.com')
        const data = parseRecentActivityWire(JSON.parse(raw))
        expect(data.events).toHaveLength(2)
        expect(data.events.map((e) => e.action)).toEqual(['import.bulk_combined', 'scan_move.executed'])
        expect(data.events[0].connectedApp).toEqual({ id: 'conn-cc', name: 'Claude Code' })
        for (const adminCat of ADMIN_ONLY_ACTIVITY_CATEGORIES) {
          expect(data.events.some((e) => e.category === adminCat)).toBe(false)
        }
      }

      // Respects limit parameter
      const limitedRes = await ctx.request('/api/activity/recent?limit=1', { method: 'GET' })
      expect(limitedRes.status).toBe(200)
      const limited = parseRecentActivityWire(await limitedRes.json())
      expect(limited.events).toHaveLength(1)
      expect(limited.events[0].action).toBe('import.bulk_combined')
    })
  })

  describe('GET /api/activity', () => {
    it('returns 401 when not authenticated', async () => {
      const res = await ctx.request('/api/activity', { cookie: null })
      expect(res.status).toBe(401)
    })

    it('enforces role scoping: viewers and members never see security, settings, or connected_app events', async () => {
      const allUsers = await ctx.db.select().from(users)
      const maya = allUsers.find((u) => u.email === 'member@test.com')!
      const ada = allUsers.find((u) => u.email === 'admin@test.com')!

      // Seed one event in each of the 8 categories
      await recordActivity(ctx.db, {
        action: 'container.updated',
        targetType: 'container',
        targetId: 10,
        targetLabel: 'MT-001',
        summary: { changes: { comment: { from: 'a', to: 'b' } } },
        occurredAt: '2026-11-10 10:00:00',
        actor: { actorType: 'user', userId: maya.id, actorName: maya.name, actorRole: 'member', channel: 'web' },
      })
      await recordActivity(ctx.db, {
        action: 'import.bulk_combined',
        targetType: 'study',
        targetId: 1,
        targetLabel: 'MAL-01',
        summary: { atomicMode: 'full_file', subjectsCreated: 1, specimensCreated: 1, containersCreated: 1 },
        occurredAt: '2026-11-10 10:01:00',
        actor: {
          actorType: 'user',
          userId: maya.id,
          actorName: maya.name,
          actorRole: 'member',
          channel: 'mcp',
          connectedAppId: 'app-1',
          connectedAppName: 'Claude Code',
        },
      })
      await recordActivity(ctx.db, {
        action: 'scan_move.executed',
        targetType: 'micronix_plate',
        targetId: 2,
        targetLabel: 'Plate-B',
        summary: { collectionType: 'micronix_plate', movedCount: 12 },
        occurredAt: '2026-11-10 10:02:00',
        actor: { actorType: 'user', userId: maya.id, actorName: maya.name, actorRole: 'member', channel: 'web' },
      })
      await recordActivity(ctx.db, {
        action: 'location.deleted',
        targetType: 'location',
        targetId: 5,
        targetLabel: 'Shelf 3',
        summary: { path: 'Freezer 1 → Shelf 3' },
        occurredAt: '2026-11-10 10:03:00',
        actor: { actorType: 'user', userId: ada.id, actorName: ada.name, actorRole: 'admin', channel: 'web' },
      })
      await recordActivity(ctx.db, {
        action: 'reference_data.created',
        targetType: 'tag',
        targetId: 3,
        targetLabel: 'QC',
        summary: { entityType: 'tag', name: 'QC' },
        occurredAt: '2026-11-10 10:04:00',
        actor: { actorType: 'user', userId: ada.id, actorName: ada.name, actorRole: 'admin', channel: 'web' },
      })
      // Admin-only categories: security, settings, connected_app
      await recordActivity(ctx.db, {
        action: 'auth.login_failed',
        outcome: 'denied',
        summary: { reason: 'invalid_password' },
        occurredAt: '2026-11-10 10:05:00',
        actor: { actorType: 'user', userId: ada.id, actorName: ada.name, actorRole: 'admin', channel: 'web' },
      })
      await recordActivity(ctx.db, {
        action: 'setting.updated',
        targetType: 'setting',
        targetId: 'connected_apps',
        targetLabel: 'connected_apps',
        summary: { key: 'connected_apps', scope: 'system' },
        occurredAt: '2026-11-10 10:06:00',
        actor: { actorType: 'user', userId: ada.id, actorName: ada.name, actorRole: 'admin', channel: 'web' },
      })
      await recordActivity(ctx.db, {
        action: 'connected_app.authorized',
        targetType: 'connected_app',
        targetId: 'app-1',
        targetLabel: 'Claude Code',
        summary: { clientId: 'client-1', clientName: 'Claude Code' },
        occurredAt: '2026-11-10 10:07:00',
        actor: { actorType: 'user', userId: maya.id, actorName: maya.name, actorRole: 'member', channel: 'web' },
      })

      // Viewer sees only the 5 public categories
      const viewerRes = await ctx.request('/api/activity', { cookie: ctx.cookies.viewer })
      expect(viewerRes.status).toBe(200)
      const viewerRaw = await viewerRes.text()
      expect(viewerRaw).not.toContain('member@test.com')
      expect(viewerRaw).not.toContain('admin@test.com')
      expect(viewerRaw).not.toContain('viewer@test.com')
      const viewerBody = parseActivityListWire(JSON.parse(viewerRaw))
      expect(viewerBody.events).toHaveLength(5)
      expect(viewerBody.events.map((e) => e.category)).toEqual([
        'reference',
        'delete',
        'move',
        'import',
        'data',
      ])
      for (const adminCat of ADMIN_ONLY_ACTIVITY_CATEGORIES) {
        expect(viewerBody.events.some((e) => e.category === adminCat)).toBe(false)
      }

      // Member sees only the 5 public categories
      const memberRes = await ctx.request('/api/activity')
      expect(memberRes.status).toBe(200)
      const memberBody = parseActivityListWire(await memberRes.json())
      expect(memberBody.events).toHaveLength(5)
      for (const adminCat of ADMIN_ONLY_ACTIVITY_CATEGORIES) {
        expect(memberBody.events.some((e) => e.category === adminCat)).toBe(false)
      }

      // Explicit requests by viewer or member for admin-only categories return empty, never admin events
      for (const cat of ADMIN_ONLY_ACTIVITY_CATEGORIES) {
        const viewerCatRes = await ctx.request(`/api/activity?category=${cat}`, { cookie: ctx.cookies.viewer })
        expect(viewerCatRes.status).toBe(200)
        const viewerCatBody = parseActivityListWire(await viewerCatRes.json())
        expect(viewerCatBody.events).toEqual([])
        expect(viewerCatBody.pagination.total).toBe(0)

        const memberCatRes = await ctx.request(`/api/activity?category=${cat}`)
        expect(memberCatRes.status).toBe(200)
        const memberCatBody = parseActivityListWire(await memberCatRes.json())
        expect(memberCatBody.events).toEqual([])
      }

      // Mixed category filter (data,security) for member only returns data
      const mixedRes = await ctx.request('/api/activity?category=data,security')
      expect(mixedRes.status).toBe(200)
      const mixedBody = parseActivityListWire(await mixedRes.json())
      expect(mixedBody.events).toHaveLength(1)
      expect(mixedBody.events[0].category).toBe('data')

      // Admin sees all 8 categories, newest first, and still no emails on the wire
      const adminRes = await ctx.request('/api/activity', { cookie: ctx.cookies.admin })
      expect(adminRes.status).toBe(200)
      const adminRaw = await adminRes.text()
      expect(adminRaw).not.toContain('member@test.com')
      expect(adminRaw).not.toContain('admin@test.com')
      const adminBody = parseActivityListWire(JSON.parse(adminRaw))
      expect(adminBody.events).toHaveLength(8)
      expect(adminBody.events.map((e) => e.category)).toEqual([
        'connected_app',
        'settings',
        'security',
        'reference',
        'delete',
        'move',
        'import',
        'data',
      ])

      // Admin can filter to security
      const adminSecRes = await ctx.request('/api/activity?category=security', { cookie: ctx.cookies.admin })
      expect(adminSecRes.status).toBe(200)
      const adminSecBody = parseActivityListWire(await adminSecRes.json())
      expect(adminSecBody.events).toHaveLength(1)
      expect(adminSecBody.events[0].action).toBe('auth.login_failed')
    })

    it('supports paging and filters (person, channel, action, outcome, Study, record, date range, label search)', async () => {
      const studyA = await createTestStudy(ctx.db, { title: 'Malaria Alpha', shortCode: 'MAL01' })
      const studyB = await createTestStudy(ctx.db, { title: 'Dengue Beta', shortCode: 'DEN02' })
      const deactivated = await createTestUser(ctx.db, {
        email: 'former@test.com',
        name: 'Former Staff',
        role: 'member',
      })
      await ctx.db
        .update(users)
        .set({ deletedAt: '2026-11-01 00:00:00' })
        .where(eq(users.id, deactivated.id))

      const allUsers = await ctx.db.select().from(users)
      const maya = allUsers.find((u) => u.email === 'member@test.com')!

      await recordActivity(ctx.db, {
        action: 'import.bulk_combined',
        outcome: 'succeeded',
        targetType: 'study',
        targetId: studyA.id,
        targetLabel: 'MAL01_plate_100%',
        summary: { atomicMode: 'full_file', subjectsCreated: 2, specimensCreated: 2, containersCreated: 4 },
        targets: [
          { entityType: 'study', entityId: studyA.id, relation: 'study' },
          { entityType: 'micronix_plate', entityId: 55, relation: 'target_collection' },
        ],
        occurredAt: '2026-11-01 09:00:00',
        actor: {
          actorType: 'user',
          userId: maya.id,
          actorName: maya.name,
          actorRole: 'member',
          channel: 'mcp',
          connectedAppId: 'conn-1',
          connectedAppName: 'Claude Code',
          requestId: 'req-alpha',
        },
      })

      await recordActivity(ctx.db, {
        action: 'import.bulk_combined',
        outcome: 'partial',
        targetType: 'study',
        targetId: studyB.id,
        targetLabel: 'DEN02_batch',
        summary: { atomicMode: 'per_subject', subjectsCreated: 1, specimensCreated: 1, containersCreated: 1, failedSubjectsCount: 1 },
        targets: [{ entityType: 'study', entityId: studyB.id, relation: 'study' }],
        occurredAt: '2026-11-05 15:30:00',
        actor: {
          actorType: 'user',
          userId: deactivated.id,
          actorName: deactivated.name,
          actorRole: 'member',
          channel: 'web',
          requestId: 'req-beta',
        },
      })

      await recordActivity(ctx.db, {
        action: 'container.updated',
        outcome: 'succeeded',
        targetType: 'container',
        targetId: 777,
        targetLabel: 'MT-777',
        summary: { changes: { remainingQuantity: { from: 100, to: 50 } } },
        occurredAt: '2026-11-10 12:00:00',
        actor: {
          actorType: 'user',
          userId: maya.id,
          actorName: maya.name,
          actorRole: 'member',
          channel: 'web',
          requestId: 'req-gamma',
        },
      })

      // Pagination (newest first, limit=2)
      const p1 = parseActivityListWire(await (await ctx.request('/api/activity?page=1&limit=2')).json())
      expect(p1.events.map((e) => e.target?.label)).toEqual(['MT-777', 'DEN02_batch'])
      expect(p1.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2, hasMore: true })
      // Deactivated user flag resolved without leaking email
      expect(p1.events[1].actor).toMatchObject({
        type: 'user',
        id: deactivated.id,
        name: 'Former Staff',
        deactivated: true,
      })

      const p2 = parseActivityListWire(await (await ctx.request('/api/activity?page=2&limit=2')).json())
      expect(p2.events.map((e) => e.target?.label)).toEqual(['MAL01_plate_100%'])
      expect(p2.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2, hasMore: false })
      expect(p2.events[0].connectedApp).toEqual({ id: 'conn-1', name: 'Claude Code' })

      // Filter by actorUserId and actor name
      const byUserId = parseActivityListWire(
        await (await ctx.request(`/api/activity?actorUserId=${deactivated.id}`)).json(),
      )
      expect(byUserId.events).toHaveLength(1)
      expect(byUserId.events[0].actor.name).toBe('Former Staff')

      const byActorName = parseActivityListWire(
        await (await ctx.request('/api/activity?actor=maya')).json(),
      )
      expect(byActorName.events).toHaveLength(2)

      // Filter by channel
      const byChannel = parseActivityListWire(
        await (await ctx.request('/api/activity?channel=mcp')).json(),
      )
      expect(byChannel.events).toHaveLength(1)
      expect(byChannel.events[0].channel).toBe('mcp')

      // Filter by action and outcome
      const byOutcome = parseActivityListWire(
        await (await ctx.request('/api/activity?action=import.bulk_combined&outcome=partial')).json(),
      )
      expect(byOutcome.events).toHaveLength(1)
      expect(byOutcome.events[0].target?.label).toBe('DEN02_batch')

      // Filter by Study (id and shortCode)
      const byStudyId = parseActivityListWire(
        await (await ctx.request(`/api/activity?studyId=${studyA.id}`)).json(),
      )
      expect(byStudyId.events).toHaveLength(1)
      expect(byStudyId.events[0].target?.label).toBe('MAL01_plate_100%')

      const byStudyCode = parseActivityListWire(
        await (await ctx.request('/api/activity?studyShortCode=den02')).json(),
      )
      expect(byStudyCode.events).toHaveLength(1)
      expect(byStudyCode.events[0].target?.label).toBe('DEN02_batch')

      // Filter by record (targetType + targetId)
      const byRecord = parseActivityListWire(
        await (await ctx.request('/api/activity?targetType=micronix_plate&targetId=55')).json(),
      )
      expect(byRecord.events).toHaveLength(1)
      expect(byRecord.events[0].action).toBe('import.bulk_combined')

      // Filter by date range (YYYY-MM-DD inclusive)
      const byDate = parseActivityListWire(
        await (await ctx.request('/api/activity?from=2026-11-02&to=2026-11-05')).json(),
      )
      expect(byDate.events).toHaveLength(1)
      expect(byDate.events[0].target?.label).toBe('DEN02_batch')

      // Text search on target_label (with SQL wildcard `%` escaped properly)
      const bySearch = parseActivityListWire(
        await (await ctx.request('/api/activity?search=100%25')).json(),
      )
      expect(bySearch.events).toHaveLength(1)
      expect(bySearch.events[0].target?.label).toBe('MAL01_plate_100%')

      // Request ID filter
      const byReq = parseActivityListWire(
        await (await ctx.request('/api/activity?requestId=req-gamma')).json(),
      )
      expect(byReq.events).toHaveLength(1)
      expect(byReq.events[0].target?.label).toBe('MT-777')
    })

    it('returns 400 on invalid query parameters', async () => {
      expect((await ctx.request('/api/activity?category=bogus')).status).toBe(400)
      expect((await ctx.request('/api/activity?channel=email')).status).toBe(400)
      expect((await ctx.request('/api/activity?outcome=maybe')).status).toBe(400)
      expect((await ctx.request('/api/activity?actorUserId=abc')).status).toBe(400)
      expect((await ctx.request('/api/activity?from=not-a-date')).status).toBe(400)
      expect((await ctx.request('/api/activity?page=0')).status).toBe(400)
    })
  })

  describe('GET /api/activity/records/:type/:id', () => {
    it('returns 401 when not authenticated', async () => {
      const res = await ctx.request('/api/activity/records/container/1', { cookie: null })
      expect(res.status).toBe(401)
    })

    it('returns events linked to one record newest first, deduplicated across multiple relations', async () => {
      const studyRecord = await createTestStudy(ctx.db, { title: 'History Study', shortCode: 'HST' })
      const subject = await createTestStudySubject(ctx.db, { studyId: studyRecord.id, name: 'S-1' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const spec = await createTestSpecimen(ctx.db, specType.id, { studySubjectId: subject.id })
      const container = await createTestStorageContainer(ctx.db, { specimenId: spec.id })

      const allUsers = await ctx.db.select().from(users)
      const maya = allUsers.find((u) => u.email === 'member@test.com')!

      // Older event: imported
      await recordActivity(ctx.db, {
        action: 'import.bulk_combined',
        targetType: 'study',
        targetId: studyRecord.id,
        targetLabel: 'HST',
        summary: { atomicMode: 'full_file', subjectsCreated: 1, specimensCreated: 1, containersCreated: 1 },
        targets: [
          { entityType: 'study', entityId: studyRecord.id, relation: 'study' },
          { entityType: 'container', entityId: container.id, relation: 'created' },
        ],
        occurredAt: '2026-11-12 08:00:00',
        actor: {
          actorType: 'user',
          userId: maya.id,
          actorName: maya.name,
          actorRole: 'member',
          channel: 'mcp',
          connectedAppId: 'conn-cc',
          connectedAppName: 'Claude Code',
        },
      })

      // Newer event with TWO relations for the same container (should appear ONCE with both relations)
      await recordActivity(ctx.db, {
        action: 'container.updated',
        targetType: 'container',
        targetId: container.id,
        targetLabel: 'MT-500',
        summary: { changes: { remainingQuantity: { from: 100, to: 80 } } },
        targets: [
          { entityType: 'container', entityId: container.id, relation: 'primary' },
          { entityType: 'container', entityId: container.id, relation: 'updated' },
        ],
        occurredAt: '2026-11-12 09:00:00',
        actor: {
          actorType: 'user',
          userId: maya.id,
          actorName: maya.name,
          actorRole: 'member',
          channel: 'web',
        },
      })

      // Unrelated container event (should NOT appear)
      await recordActivity(ctx.db, {
        action: 'container.updated',
        targetType: 'container',
        targetId: container.id + 999,
        targetLabel: 'MT-OTHER',
        summary: { changes: { comment: { from: null, to: 'hi' } } },
        occurredAt: '2026-11-12 10:00:00',
        actor: { actorType: 'user', userId: maya.id, actorName: maya.name, actorRole: 'member', channel: 'web' },
      })

      const res = await ctx.request(`/api/activity/records/container/${container.id}`)
      expect(res.status).toBe(200)
      const body = parseRecordHistoryWire(await res.json())
      expect(body.record).toMatchObject({ type: 'container', id: String(container.id) })
      expect(body.events).toHaveLength(2)
      expect(body.events.map((e) => e.action)).toEqual(['container.updated', 'import.bulk_combined'])
      expect(body.events[0].relations?.sort()).toEqual(['primary', 'updated'])
      expect(body.events[1].relations).toEqual(['created'])
      expect(body.events[1].connectedApp?.name).toBe('Claude Code')
    })

    it('reports createdBeforeTracking using activity_tracking_started_at', async () => {
      await setSetting(ctx.db, 'activity_tracking_started_at', '2026-11-15 00:00:00', null)

      const studyRecord = await createTestStudy(ctx.db, { title: 'Legacy Study', shortCode: 'LEG' })
      const subject = await createTestStudySubject(ctx.db, { studyId: studyRecord.id, name: 'L-1' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const spec = await createTestSpecimen(ctx.db, specType.id, { studySubjectId: subject.id })
      const legacyContainer = await createTestStorageContainer(ctx.db, { specimenId: spec.id })
      const newContainer = await createTestStorageContainer(ctx.db, {
        specimenId: spec.id,
        unitId: legacyContainer.unitId,
      })

      await ctx.db
        .update(storageContainer)
        .set({ created: '2026-10-01 12:00:00' })
        .where(eq(storageContainer.id, legacyContainer.id))
      await ctx.db
        .update(storageContainer)
        .set({ created: '2026-11-20 12:00:00' })
        .where(eq(storageContainer.id, newContainer.id))

      const legacyRes = parseRecordHistoryWire(
        await (await ctx.request(`/api/activity/records/container/${legacyContainer.id}`)).json(),
      )
      expect(legacyRes.trackingStartedAt).toBe('2026-11-15 00:00:00')
      expect(legacyRes.createdBeforeTracking).toBe(true)
      expect(legacyRes.record.createdAt).toBe('2026-10-01 12:00:00')

      const newRes = parseRecordHistoryWire(
        await (await ctx.request(`/api/activity/records/container/${newContainer.id}`)).json(),
      )
      expect(newRes.trackingStartedAt).toBe('2026-11-15 00:00:00')
      expect(newRes.createdBeforeTracking).toBe(false)
    })

    it('enforces role scoping on record history for admin-only entity types', async () => {
      const allUsers = await ctx.db.select().from(users)
      const ada = allUsers.find((u) => u.email === 'admin@test.com')!

      await recordActivity(ctx.db, {
        action: 'user.updated',
        targetType: 'user',
        targetId: ada.id,
        targetLabel: ada.name,
        summary: { changes: { role: { from: 'member', to: 'admin' } } },
        occurredAt: '2026-11-12 09:00:00',
        actor: { actorType: 'user', userId: ada.id, actorName: ada.name, actorRole: 'admin', channel: 'web' },
      })

      const viewerRes = parseRecordHistoryWire(
        await (await ctx.request(`/api/activity/records/user/${ada.id}`, { cookie: ctx.cookies.viewer })).json(),
      )
      expect(viewerRes.events).toEqual([])

      const memberRes = parseRecordHistoryWire(
        await (await ctx.request(`/api/activity/records/user/${ada.id}`)).json(),
      )
      expect(memberRes.events).toEqual([])

      const adminRes = parseRecordHistoryWire(
        await (await ctx.request(`/api/activity/records/user/${ada.id}`, { cookie: ctx.cookies.admin })).json(),
      )
      expect(adminRes.events).toHaveLength(1)
      expect(adminRes.events[0].action).toBe('user.updated')
    })

    it('rejects unknown record types with 400', async () => {
      const res = await ctx.request('/api/activity/records/not_a_type/1')
      expect(res.status).toBe(400)
    })

    it('finds deleted Study events via GET /api/activity?studyShortCode= (Spec low)', async () => {
      const allUsers = await ctx.db.select().from(users)
      const maya = allUsers.find((u) => u.email === 'member@test.com')!
      const actor = {
        actorType: 'user' as const,
        userId: maya.id,
        actorName: maya.name,
        actorRole: 'member',
        channel: 'web' as const,
      }

      await recordActivity(ctx.db, {
        action: 'study.created',
        targetType: 'study',
        targetId: 901,
        targetLabel: 'GONE-01',
        summary: { shortCode: 'GONE-01', title: 'Deleted Study' },
        occurredAt: '2026-11-12 09:00:00',
        actor,
      })
      await recordActivity(ctx.db, {
        action: 'study.deleted',
        targetType: 'study',
        targetId: 901,
        targetLabel: 'GONE-01',
        summary: {
          shortCode: 'GONE-01',
          subjectsDeleted: 0,
          specimensDeleted: 0,
          containersDeleted: 0,
          destructive: true,
        },
        occurredAt: '2026-11-12 09:05:00',
        actor,
      })

      const res = await ctx.request('/api/activity?studyShortCode=gone-01')
      expect(res.status).toBe(200)
      const data = parseActivityListWire(await res.json())
      expect(data.events.map((e) => e.action)).toEqual(['study.deleted', 'study.created'])
    })
  })
})
