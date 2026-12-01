import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { bulkArchivePreviewSchema, bulkArchiveResultSchema } from '@sampledb/contract'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import {
  createTestArchivedContainer,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestUnit,
} from '../../__tests__/helpers/factories'
import { ACTIVITY_GUARD_EXCEPTIONS } from '../../lib/activity'
import { activityEvents, micronixTube, storageContainer } from '../../db/schema'
import { createContainersRoutes } from '../containers'

describe('bulk archive routes', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: { email: 'member@test.com', name: 'Member', role: 'member' },
      additionalUsers: [
        { key: 'admin', email: 'admin@test.com', name: 'Admin', role: 'admin' },
        { key: 'viewer', email: 'viewer@test.com', name: 'Viewer', role: 'viewer' },
      ],
      clearSetupActivityEvents: true,
      mount: (app, { db }) => {
        app.route('/api/containers', createContainersRoutes(db))
      },
    })
  })

  afterEach(() => {
    ctx.cleanup()
  })

  /** A plate holding two tubes, one of them Unplaced. */
  async function plateWithTubes() {
    const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
    const location = await createTestLocation(ctx.db, {
      name: 'Shelf',
      storageTypeId: String(storageType.id),
      path: 'Freezer A → Shelf',
    })
    const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const specimenType = await createTestSpecimenType(ctx.db, { name: 'Whole blood' })
    const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate 1', locationId: location.id })
    const tubes = []
    for (const [barcode, position] of [
      ['MT-1', 'A01'],
      ['MT-2', null],
    ] as const) {
      const specimen = await createTestSpecimen(ctx.db, specimenType.id)
      const container = await createTestStorageContainer(ctx.db, { specimenId: specimen.id, unitId: unit.id })
      await createTestMicronixTube(ctx.db, { containerId: container.id, collectionId: plate.id, barcode, position })
      tubes.push(container)
    }
    return { plate, tubes, unitId: unit.id }
  }

  function post(path: string, json: unknown, cookie?: string) {
    return ctx.request(`/api/containers/${path}`, { method: 'POST', json, ...(cookie ? { cookie } : {}) })
  }

  describe('POST /api/containers/archive/preview', () => {
    it('previews a whole plate for a Member without changing data or recording Activity', async () => {
      const { plate, tubes } = await plateWithTubes()

      const res = await post('archive/preview', {
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'all' } },
      })

      expect(res.status).toBe(200)
      const preview = bulkArchivePreviewSchema.parse(await res.json())
      expect(preview.archivableCount).toBe(2)
      expect(preview.sourceCollections).toEqual([{ type: 'micronix_plate', id: plate.id, name: 'Plate 1', count: 2 }])
      expect(preview.containers.map((c) => c.identifier).sort()).toEqual(['MT-1', 'MT-2'])
      for (const tube of tubes) {
        const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, tube.id)).get()
        expect(row?.archivedAt).toBeNull()
      }
      expect(await ctx.db.select().from(activityEvents).all()).toEqual([])
    })

    it('reports problems for an id selection', async () => {
      const { tubes } = await plateWithTubes()

      const res = await post('archive/preview', { selection: { kind: 'containers', containerIds: [tubes[0].id, 4242] } })

      expect(res.status).toBe(200)
      const preview = bulkArchivePreviewSchema.parse(await res.json())
      expect(preview.archivableCount).toBe(1)
      expect(preview.problems).toEqual([{ code: 'not_found', containerId: 4242, message: 'Container 4242 not found' }])
    })

    it('is a named Activity guard exception', () => {
      const exception = ACTIVITY_GUARD_EXCEPTIONS.find(
        (entry) => entry.method === 'POST' && entry.path === '/api/containers/archive/preview',
      )
      expect(exception?.reason).toMatch(/non-mutating/i)
      expect(
        ACTIVITY_GUARD_EXCEPTIONS.some((entry) => entry.method === 'POST' && entry.path === '/api/containers/archive'),
      ).toBe(false)
    })

    it('refuses a Viewer, an anonymous request, and a bad body', async () => {
      const { plate } = await plateWithTubes()
      const selection = { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'all' } }

      expect((await post('archive/preview', { selection }, ctx.cookies.viewer)).status).toBe(403)
      expect((await ctx.request('/api/containers/archive/preview', { method: 'POST', json: { selection }, cookie: null })).status).toBe(401)
      expect((await post('archive/preview', {})).status).toBe(400)
      expect((await post('archive/preview', { selection, reason: 'lost' })).status).toBe(400)
      expect(
        (await post('archive/preview', { selection: { kind: 'collection', collection: { type: 'sheet', id: 1, scope: 'unplaced' } } }))
          .status,
      ).toBe(400)
    })

    it('returns 404 for a Collection that does not exist', async () => {
      const res = await post('archive/preview', {
        selection: { kind: 'collection', collection: { type: 'cryovial_box', id: 999, scope: 'all' } },
      })
      expect(res.status).toBe(404)
    })

    it('previews a barcode selection with matched tubes and problem codes', async () => {
      const { plate } = await plateWithTubes()

      const res = await post('archive/preview', {
        selection: { kind: 'barcodes', barcodes: [' mt-1 ', 'MISSING-99'] },
      })

      expect(res.status).toBe(200)
      const preview = bulkArchivePreviewSchema.parse(await res.json())
      expect(preview.selectedCount).toBe(2)
      expect(preview.archivableCount).toBe(1)
      expect(preview.sourceCollections).toEqual([{ type: 'micronix_plate', id: plate.id, name: 'Plate 1', count: 1 }])
      expect(preview.problems).toEqual([
        { code: 'unknown_barcode', identifier: 'MISSING-99', message: expect.stringMatching(/MISSING-99/) },
      ])
      expect(await ctx.db.select().from(activityEvents).all()).toEqual([])
    })
  })

  describe('POST /api/containers/archive', () => {
    it('lets a Member archive the Unplaced containers of a plate and records one event', async () => {
      const { plate, tubes } = await plateWithTubes()

      const res = await post('archive', {
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'unplaced' } },
        reason: 'discarded',
        zeroRemainingQuantity: true,
      })

      expect(res.status).toBe(200)
      expect(bulkArchiveResultSchema.parse(await res.json())).toEqual({
        archivedCount: 1,
        zeroedCount: 1,
        sourceCollections: [{ type: 'micronix_plate', id: plate.id, name: 'Plate 1', count: 1 }],
        skipped: [],
      })
      const placed = await ctx.db.select().from(micronixTube).where(eq(micronixTube.id, tubes[0].id)).get()
      expect(placed?.collectionId).toBe(plate.id)
      const unplaced = await ctx.db.select().from(micronixTube).where(eq(micronixTube.id, tubes[1].id)).get()
      expect(unplaced?.collectionId).toBeNull()
      const events = await ctx.db.select().from(activityEvents).all()
      expect(events.map((e) => [e.action, e.actorName])).toEqual([['container.archived', 'Member']])
    })

    it('lets an Admin archive selected Containers', async () => {
      const { tubes } = await plateWithTubes()

      const res = await post('archive', { selection: { kind: 'containers', containerIds: tubes.map((t) => t.id) } }, ctx.cookies.admin)

      expect(res.status).toBe(200)
      expect(((await res.json()) as { archivedCount: number }).archivedCount).toBe(2)
      const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, tubes[0].id)).get()
      expect(row?.archivedAt).not.toBeNull()
    })

    it('refuses a Viewer with 403 and archives nothing', async () => {
      const { plate, tubes } = await plateWithTubes()

      const res = await post(
        'archive',
        { selection: { kind: 'collection', collection: { type: 'micronix_plate', id: plate.id, scope: 'all' } } },
        ctx.cookies.viewer,
      )

      expect(res.status).toBe(403)
      const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, tubes[0].id)).get()
      expect(row?.archivedAt).toBeNull()
    })

    it('returns 409 when nothing in the selection can be archived, and 400 for a bad body', async () => {
      const { unitId } = await plateWithTubes()
      const archived = await createTestArchivedContainer(ctx.db, {
        containerType: 'micronix_tube',
        archivedAt: '2025-01-01 00:00:00',
        unitId,
      })

      const conflict = await post('archive', { selection: { kind: 'containers', containerIds: [archived.id] } })
      expect(conflict.status).toBe(409)
      expect(((await conflict.json()) as { error: string }).error).toMatch(/no Containers to archive/i)

      expect((await post('archive', { selection: { kind: 'containers', containerIds: [] } })).status).toBe(400)
      expect((await post('archive', { selection: { kind: 'containers', containerIds: [archived.id] }, reason: 'gone' })).status).toBe(400)
      expect(await ctx.db.select().from(activityEvents).all()).toEqual([])
    })

    it('archives matched tubes by barcode and writes one privacy-safe Activity event', async () => {
      const { plate, tubes } = await plateWithTubes()

      const res = await post('archive', {
        selection: { kind: 'barcodes', barcodes: ['MT-1', 'NO-SUCH'] },
        reason: 'consumed',
        zeroRemainingQuantity: true,
      })

      expect(res.status).toBe(200)
      expect(bulkArchiveResultSchema.parse(await res.json())).toEqual({
        archivedCount: 1,
        zeroedCount: 1,
        sourceCollections: [{ type: 'micronix_plate', id: plate.id, name: 'Plate 1', count: 1 }],
        skipped: [{ code: 'unknown_barcode', identifier: 'NO-SUCH', message: expect.stringMatching(/NO-SUCH/) }],
      })

      const archivedRow = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, tubes[0].id)).get()
      expect(archivedRow?.archivedAt).not.toBeNull()
      const untouchedRow = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, tubes[1].id)).get()
      expect(untouchedRow?.archivedAt).toBeNull()

      const events = await ctx.db.select().from(activityEvents).all()
      expect(events).toHaveLength(1)
      expect(events[0].summary).toMatchObject({ archivedCount: 1, selection: 'barcodes', skippedCount: 1 })
      expect(JSON.stringify(events[0])).not.toContain('MT-1')
      expect(JSON.stringify(events[0])).not.toContain('NO-SUCH')

      expect((await post('archive', { selection: { kind: 'barcodes', barcodes: ['  '] } })).status).toBe(400)
      expect((await post('archive', { selection: { kind: 'barcodes', barcodes: ['NO-SUCH'] } })).status).toBe(409)
    })

    it('still routes a single archive by id', async () => {
      const { tubes } = await plateWithTubes()
      const res = await post(`${tubes[0].id}/archive`, {})
      expect(res.status).toBe(200)
    })
  })
})
