import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { authenticatedRequest } from '../../__tests__/helpers/test-client'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import { createCollectionsRoutes } from '../collections'
import { utcNow } from '../../lib/datetime'
import {
  createTestArchivedContainer,
  createTestLocation,
  createTestStorageType,
  createTestMicronixPlate,
  createTestSpecimenType,
  createTestSpecimen,
  createTestUnit,
  createTestStudy,
  createTestStudySubject,
  createTestBox,
  createTestBag,
  createTestSheet,
  createTestStorageContainer,
  createTestMicronixTube,
  createTestStaticWell,
  createTestCryovialBox,
  createTestCryovialTube,
} from '../../__tests__/helpers/factories'
import { setScannerConfigurations } from '../../lib/settings'
import { eq } from 'drizzle-orm'
import {
  storageContainer,
  micronixTube,
  box,
  bag,
  sheet,
  paper,
  cryovialBox,
  cryovialTube,
  micronixPlate,
  specimen,
  qpcrExperiment,
  qpcrExperimentWell,
  containerDerivation,
  studySubject,
  users,
  errorLogs,
  activityEvents,
  activityEventTargets,
} from '../../db/schema'

describe('Collections API', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: {
        email: 'admin@test.com',
        name: 'Admin',
        password: 'password123',
        role: 'admin',
      },
      additionalUsers: [
        { key: 'member', email: 'member@test.com', password: 'password123', role: 'member' },
        { key: 'viewer', email: 'viewer@test.com', password: 'password123', role: 'viewer' },
      ],
      mount: (app, { db }) => {
        app.route('/api/collections', createCollectionsRoutes(db))
      },
    })
  })

  afterEach(() => {
    ctx.cleanup()
  })

  describe('GET /api/collections/plates/micronix/:id', () => {
    it('returns 404 for non-existent plate', async () => {
      const res = await ctx.request('/api/collections/plates/micronix/99999', {
        method: 'GET',
      })
      expect(res.status).toBe(404)
      const data = (await res.json()) as { error: string }
      expect(data.error).toBe('Plate not found')
    })

    it('returns 400 for invalid plate ID', async () => {
      const res = await ctx.request('/api/collections/plates/micronix/notanid', {
        method: 'GET',
      })
      expect(res.status).toBe(400)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/collections/plates/micronix/1', {
        method: 'GET',
      })
      expect(res.status).toBe(401)
    })

    it('returns 200 and plate detail when plate exists', async () => {
      const storageType = await createTestStorageType(ctx.db, {
        name: 'Shelf',
        description: 'Test',
      })
      const loc = await createTestLocation(ctx.db, {
        name: 'Loc1',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, {
        name: 'Plate1',
        locationId: loc.id,
      })

      const res = await ctx.request(
        `/api/collections/plates/micronix/${plate.id}`,
        { method: 'GET' }
      )
      expect(res.status).toBe(200)
      const data = (await res.json()) as { plate: { id: number; name: string }; wells: unknown }
      expect(data.plate).toBeDefined()
      expect(data.plate.id).toBe(plate.id)
      expect(data.plate.name).toBe('Plate1')
      expect(data.wells).toBeDefined()
    })
  })

  describe('GET collection detail with unplaced Containers', () => {
    async function setupCollectionFixtures() {
      const storageType = await createTestStorageType(ctx.db, { name: 'Unplaced freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'Unplaced freezer',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const testSpecimen = await createTestSpecimen(ctx.db, specimenType.id)
      const newContainer = () =>
        createTestStorageContainer(ctx.db, { specimenId: testSpecimen.id, unitId: unit.id })
      return { locationId: loc.id, newContainer }
    }

    it('returns every plate tube, listing those without a grid cell under unplaced', async () => {
      const { locationId, newContainer } = await setupCollectionFixtures()
      const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate-unplaced', locationId })
      const tubes: Array<[string, string | null]> = [
        ['MX-A01', 'A01'],
        ['MX-NULL-1', null],
        ['MX-NULL-2', null],
        ['MX-BAD', 'A1145868849'],
      ]
      for (const [barcode, position] of tubes) {
        const c = await newContainer()
        await createTestMicronixTube(ctx.db, { containerId: c.id, collectionId: plate.id, barcode, position })
      }

      const res = await ctx.request(`/api/collections/plates/micronix/${plate.id}`, { method: 'GET' })

      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        wells: Record<string, { barcode: string }>
        unplaced: Array<{ barcode: string; position?: string; container?: unknown }>
      }
      expect(Object.keys(data.wells)).toEqual(['A01'])
      expect(data.unplaced.map((e) => [e.barcode, e.position ?? null])).toEqual([
        ['MX-BAD', 'A1145868849'],
        ['MX-NULL-1', null],
        ['MX-NULL-2', null],
      ])
      expect(data.unplaced.every((e) => e.container != null)).toBe(true)
    })

    it('returns every cryovial tube, listing those without a grid cell under unplaced', async () => {
      const { locationId, newContainer } = await setupCollectionFixtures()
      const boxRecord = await createTestCryovialBox(ctx.db, { name: 'Box-unplaced', locationId })
      const tubes: Array<[string, string | null]> = [
        ['CV-J10', 'J10'],
        ['CV-NULL', null],
        ['CV-DASH', '--A01'],
        ['CV-NA', 'NA01'],
      ]
      for (const [barcode, position] of tubes) {
        const c = await newContainer()
        await createTestCryovialTube(ctx.db, { containerId: c.id, collectionId: boxRecord.id, barcode, position })
      }

      const res = await ctx.request(`/api/collections/boxes/cryovial/${boxRecord.id}`, { method: 'GET' })

      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        positions: Record<string, Array<{ barcode: string }>>
        unplaced: Array<{ barcode: string; position?: string }>
      }
      expect(Object.keys(data.positions)).toEqual(['J10'])
      expect(data.unplaced.map((e) => [e.barcode, e.position ?? null])).toEqual([
        ['CV-DASH', '--A01'],
        ['CV-NA', 'NA01'],
        ['CV-NULL', null],
      ])
    })

    it('returns 404 for a missing cryovial box', async () => {
      const res = await ctx.request('/api/collections/boxes/cryovial/99999', { method: 'GET' })
      expect(res.status).toBe(404)
    })
  })

  describe('effectiveIsExternal on Collection detail (#200)', () => {
    async function locations() {
      const shipment = await createTestStorageType(ctx.db, { name: 'Shipment' })
      const freezerType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const shipped = await createTestLocation(ctx.db, { name: 'Shipped', storageTypeId: String(shipment.id), isExternal: true })
      const collaborator = await createTestLocation(ctx.db, { name: 'Collaborator X', parentId: shipped.id, canContainCollections: true })
      const freezer = await createTestLocation(ctx.db, { name: 'Freezer 1', storageTypeId: String(freezerType.id), canContainCollections: true })
      return { offSite: collaborator.id, onSite: freezer.id }
    }

    const cases: Array<[string, (locationId: number) => Promise<string>, string]> = [
      ['micronix plate', async (locationId) => `plates/micronix/${(await createTestMicronixPlate(ctx.db, { name: `P-${locationId}`, locationId })).id}`, 'plate'],
      ['cryovial box', async (locationId) => `boxes/cryovial/${(await createTestCryovialBox(ctx.db, { name: `CB-${locationId}`, locationId })).id}`, 'box'],
      ['box', async (locationId) => `boxes/${(await createTestBox(ctx.db, { name: `B-${locationId}`, locationId })).id}`, 'box'],
      ['bag', async (locationId) => `bags/${(await createTestBag(ctx.db, { name: `G-${locationId}`, locationId })).id}`, 'bag'],
      [
        'sheet',
        async (locationId) => {
          const parent = await createTestBox(ctx.db, { name: `SB-${locationId}`, locationId })
          return `sheets/${(await createTestSheet(ctx.db, { name: 'S1', boxId: parent.id })).id}`
        },
        'sheet',
      ],
    ]

    it.each(cases)('marks a %s under an External root off-site, and one on-site not', async (_kind, create, key) => {
      const { offSite, onSite } = await locations()

      for (const [locationId, expected] of [[offSite, true], [onSite, false]] as const) {
        const res = await ctx.request(`/api/collections/${await create(locationId)}`)
        expect(res.status).toBe(200)
        const body = (await res.json()) as Record<string, { location: Record<string, unknown> }>
        expect(body[key]?.location).toMatchObject({ id: locationId, effectiveIsExternal: expected })
      }
    })
  })

  describe('POST /api/collections/check', () => {
    it('returns 200 and results for check request', async () => {
      const res = await ctx.request('/api/collections/check', {
        method: 'POST',
        json: {
          collections: [
            { identifier: 'nonexistent', type: 'micronix_plate' as const },
          ],
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { results: Array<{ identifier: string; exists: boolean }> }
      expect(data.results).toHaveLength(1)
      expect(data.results[0].identifier).toBe('nonexistent')
      expect(data.results[0].exists).toBe(false)
    })

    it('rejects sheets, whose names only identify a record within a box or bag', async () => {
      const res = await ctx.request('/api/collections/check', {
        method: 'POST',
        json: { collections: [{ identifier: 'Sheet-1', type: 'sheet' }] },
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 for invalid body', async () => {
      const res = await ctx.request('/api/collections/check', {
        method: 'POST',
        json: { collections: 'not-an-array' },
      })
      expect(res.status).toBe(400)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/collections/check', {
        method: 'POST',
        json: { collections: [] },
      })
      expect(res.status).toBe(401)
    })
  })

  describe('POST /api/collections/containers/move', () => {
    it('returns 400 for invalid move payload', async () => {
      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: { moves: 'not-an-array' },
      })
      expect(res.status).toBe(400)
    })

    it.each(['Z99', 'hello world'])('returns 400 naming the row for a move to %s and writes nothing', async (target) => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, { name: 'Loc', storageTypeId: String(storageType.id) })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'P96', locationId: loc.id })
      const container = await createTestStorageContainer(ctx.db)
      await createTestMicronixTube(ctx.db, { containerId: container.id, collectionId: plate.id, barcode: 'MT-1', position: 'A01' })

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'P96', toCollectionName: 'P96' }],
          moves: [{ identifier: { type: 'barcode', barcode: 'MT-1' }, targetPosition: target }],
        },
      })

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.errors).toEqual([{ row: 1, error: expect.stringContaining(`Position "${target}"`) }])
      const tube = ctx.db.select().from(micronixTube).where(eq(micronixTube.id, container.id)).get()
      expect(tube?.position).toBe('A01')
    })

    it('stores a1 as A01', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, { name: 'Loc', storageTypeId: String(storageType.id) })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'P96', locationId: loc.id })
      const container = await createTestStorageContainer(ctx.db)
      await createTestMicronixTube(ctx.db, { containerId: container.id, collectionId: plate.id, barcode: 'MT-1', position: 'B05' })

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'P96', toCollectionName: 'P96' }],
          moves: [{ identifier: { type: 'barcode', barcode: 'MT-1' }, targetPosition: 'a1' }],
        },
      })

      expect(res.status).toBe(200)
      const tube = ctx.db.select().from(micronixTube).where(eq(micronixTube.id, container.id)).get()
      expect(tube?.position).toBe('A01')
    })

    /** Plate P96 with tube B1 at B01 and tube X at B02. */
    async function seedTubeAndNeighbour() {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, { name: 'Loc', storageTypeId: String(storageType.id) })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'P96', locationId: loc.id })
      const b1 = await createTestStorageContainer(ctx.db)
      await createTestMicronixTube(ctx.db, { containerId: b1.id, collectionId: plate.id, barcode: 'B1', position: 'B01' })
      const x = await createTestStorageContainer(ctx.db, { specimenId: b1.specimenId, unitId: b1.unitId })
      await createTestMicronixTube(ctx.db, { containerId: x.id, collectionId: plate.id, barcode: 'X', position: 'B02' })
      return { b1, x }
    }

    function positionOf(containerId: number): string | null | undefined {
      return ctx.db.select().from(micronixTube).where(eq(micronixTube.id, containerId)).get()?.position
    }

    it('returns 400 naming the row when a Container is listed twice, and writes nothing', async () => {
      const { b1 } = await seedTubeAndNeighbour()

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'P96', toCollectionName: 'P96' }],
          moves: [
            { identifier: { type: 'barcode', barcode: 'B1' }, targetPosition: 'A02' },
            { identifier: { type: 'barcode', barcode: 'B1' }, targetPosition: 'C02' },
          ],
        },
      })

      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: 'Move operation failed',
        moved: 0,
        errors: [{ row: 2, error: 'Container "B1" appears more than once in this move' }],
      })
      expect(positionOf(b1.id)).toBe('B01')
    })

    it('returns 200, not a conflict, when a best-effort move lists a Container twice and its second target is occupied', async () => {
      const { b1, x } = await seedTubeAndNeighbour()

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          atomicMode: 'best_effort',
          mappings: [{ fromCollectionName: 'P96', toCollectionName: 'P96' }],
          moves: [
            { identifier: { type: 'barcode', barcode: 'B1' }, targetPosition: 'A02' },
            { identifier: { type: 'barcode', barcode: 'B1' }, targetPosition: 'B02' },
          ],
        },
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        success: false,
        moved: 1,
        errors: [{ row: 2, error: 'Container "B1" appears more than once in this move' }],
      })
      expect(positionOf(b1.id)).toBe('A02')
      expect(positionOf(x.id)).toBe('B02')
    })

    it('returns 200 with moved and errors when a best-effort move moves some Containers', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, { name: 'Loc', storageTypeId: String(storageType.id) })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'P96', locationId: loc.id })
      const container = await createTestStorageContainer(ctx.db)
      await createTestMicronixTube(ctx.db, { containerId: container.id, collectionId: plate.id, barcode: 'MT-1', position: 'A01' })

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          atomicMode: 'best_effort',
          mappings: [{ fromCollectionName: 'P96', toCollectionName: 'P96' }],
          moves: [
            { identifier: { type: 'barcode', barcode: 'MT-1' }, targetPosition: 'C03' },
            { identifier: { type: 'barcode', barcode: 'MISSING' }, targetPosition: 'D04' },
          ],
        },
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ success: false, moved: 1, errors: [{ row: 2, error: 'Container not found' }] })
      const tube = ctx.db.select().from(micronixTube).where(eq(micronixTube.id, container.id)).get()
      expect(tube?.position).toBe('C03')
    })

    it('records the logged-in user and time on a moved Container', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, { name: 'Loc', storageTypeId: String(storageType.id) })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'P96', locationId: loc.id })
      const container = await createTestStorageContainer(ctx.db)
      await createTestMicronixTube(ctx.db, { containerId: container.id, collectionId: plate.id, barcode: 'MT-1', position: 'A01' })
      const old = '2020-01-01T00:00:00.000Z'
      await ctx.db.update(storageContainer).set({ lastUpdated: old }).where(eq(storageContainer.id, container.id))

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'P96', toCollectionName: 'P96' }],
          moves: [{ identifier: { type: 'barcode', barcode: 'MT-1' }, targetPosition: 'B02' }],
        },
      })

      expect(res.status).toBe(200)
      const admin = ctx.db.select().from(users).where(eq(users.email, 'admin@test.com')).get()
      const after = ctx.db.select().from(storageContainer).where(eq(storageContainer.id, container.id)).get()
      expect(after?.updatedBy).toBe(admin?.id)
      expect(after?.lastUpdated).not.toBe(old)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/collections/containers/move', {
        method: 'POST',
        json: { mappings: [], moves: [] },
      })
      expect(res.status).toBe(401)
    })
  })

  describe('POST /api/collections/move', () => {
    async function setupPlateAndBox() {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const src = await createTestLocation(ctx.db, { name: 'Src', storageTypeId: String(storageType.id), canContainCollections: true })
      const dst = await createTestLocation(ctx.db, { name: 'Dst', storageTypeId: String(storageType.id), canContainCollections: true })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate1', locationId: src.id })
      const cryoBox = await createTestCryovialBox(ctx.db, { name: 'CryoBox1', locationId: src.id })
      return { src, dst, plate, cryoBox }
    }

    it('commits nothing across plates and boxes when an all-or-nothing move has a failing box', async () => {
      const { src, dst, plate } = await setupPlateAndBox()

      const res = await ctx.request('/api/collections/move', {
        method: 'POST',
        json: {
          atomicMode: 'all_or_nothing',
          moves: [
            { collectionType: 'micronix_plate', identifier: { type: 'id', id: plate.id }, targetLocationId: dst.id },
            { collectionType: 'cryovial_box', identifier: { type: 'id', id: 999_999 }, targetLocationId: dst.id },
          ],
        },
      })

      expect(res.status).toBe(400)
      const body = await res.json()
      expect(body.moved).toBe(0)
      expect(body.errors).toEqual([{ row: 2, error: expect.stringContaining('ID 999999') }])
      const after = ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()
      expect(after?.locationId).toBe(src.id)
    })

    it('answers a move that moved nothing with the same 400 body and logs it at warning, not error', async () => {
      const { dst } = await setupPlateAndBox()
      const requestMove = () =>
        ctx.request('/api/collections/move', {
          method: 'POST',
          json: {
            moves: [{ collectionType: 'cryovial_box', identifier: { type: 'id', id: 999_999 }, targetLocationId: dst.id }],
          },
        })

      const res = await requestMove()

      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({
        error: 'Move operation failed',
        moved: 0,
        errors: [{ row: 1, error: expect.stringContaining('ID 999999') }],
      })
      // The handler writes the log without awaiting it. At the default ERROR_LOG_LEVEL ('error'),
      // a rejected move is not persisted as an error row.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(await ctx.db.select().from(errorLogs).where(eq(errorLogs.message, 'Move operation failed'))).toHaveLength(0)

      const previous = process.env.ERROR_LOG_LEVEL
      process.env.ERROR_LOG_LEVEL = 'warning'
      try {
        await requestMove()
        await new Promise((resolve) => setTimeout(resolve, 50))
        const logged = await ctx.db.select().from(errorLogs).where(eq(errorLogs.message, 'Move operation failed'))
        expect(logged).toHaveLength(1)
        expect(logged[0].level).toBe('warning')
        expect(logged[0].errorCode).toBe('RouteError')
      } finally {
        if (previous !== undefined) process.env.ERROR_LOG_LEVEL = previous
        else delete process.env.ERROR_LOG_LEVEL
      }
    })

    it('returns 200 with moved and errors when a best-effort move moves some Collections', async () => {
      const { src, dst, plate, cryoBox } = await setupPlateAndBox()

      const res = await ctx.request('/api/collections/move', {
        method: 'POST',
        json: {
          atomicMode: 'best_effort',
          moves: [
            { collectionType: 'micronix_plate', identifier: { type: 'id', id: plate.id }, targetLocationId: dst.id },
            { collectionType: 'cryovial_box', identifier: { type: 'id', id: cryoBox.id }, targetLocationId: src.id },
          ],
        },
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({
        success: false,
        moved: 1,
        errors: [{ row: 2, error: expect.stringContaining('already at location') }],
      })
      expect(ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()?.locationId).toBe(dst.id)
    })

    it('records the logged-in user and time on each moved Collection', async () => {
      const { dst, plate, cryoBox } = await setupPlateAndBox()
      const old = '2020-01-01T00:00:00.000Z'
      await ctx.db.update(micronixPlate).set({ lastUpdated: old }).where(eq(micronixPlate.id, plate.id))
      await ctx.db.update(cryovialBox).set({ lastUpdated: old }).where(eq(cryovialBox.id, cryoBox.id))

      const res = await ctx.request('/api/collections/move', {
        method: 'POST',
        json: {
          moves: [
            { collectionType: 'micronix_plate', identifier: { type: 'id', id: plate.id }, targetLocationId: dst.id },
            { collectionType: 'cryovial_box', identifier: { type: 'id', id: cryoBox.id }, targetLocationId: dst.id },
          ],
        },
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ success: true, moved: 2 })
      const admin = ctx.db.select().from(users).where(eq(users.email, 'admin@test.com')).get()
      const afterPlate = ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()
      const afterBox = ctx.db.select().from(cryovialBox).where(eq(cryovialBox.id, cryoBox.id)).get()
      expect(afterPlate?.updatedBy).toBe(admin?.id)
      expect(afterPlate?.lastUpdated).not.toBe(old)
      expect(afterBox?.updatedBy).toBe(admin?.id)
      expect(afterBox?.lastUpdated).not.toBe(old)
    })

    it('returns 400 for a move with no Collection type', async () => {
      const { dst, plate } = await setupPlateAndBox()

      const res = await ctx.request('/api/collections/move', {
        method: 'POST',
        json: { moves: [{ identifier: { type: 'id', id: plate.id }, targetLocationId: dst.id }] },
      })

      expect(res.status).toBe(400)
      expect((await res.json()).errors).toEqual([{ row: 1, error: 'collectionType is required' }])
    })
  })

  describe('ambiguous barcodes', () => {
    /** A micronix tube on PLATE-A A01 and a cryovial tube in BOX-A A01, both barcoded SHARED. */
    async function seedSharedBarcode() {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, { name: 'Loc', storageTypeId: String(storageType.id), canContainCollections: true })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'PLATE-A', locationId: loc.id })
      const cryoBox = await createTestCryovialBox(ctx.db, { name: 'BOX-A', locationId: loc.id })
      const micronix = await createTestStorageContainer(ctx.db, {})
      const cryovial = await createTestStorageContainer(ctx.db, { unitId: micronix.unitId, specimenId: micronix.specimenId })
      await createTestMicronixTube(ctx.db, { containerId: micronix.id, collectionId: plate.id, barcode: 'SHARED', position: 'A01' })
      await createTestCryovialTube(ctx.db, { containerId: cryovial.id, collectionId: cryoBox.id, barcode: 'SHARED', position: 'A01' })
      return { micronix: micronix.id, cryovial: cryovial.id }
    }

    it('resolve returns no container and lists the candidates for a barcode on several Containers', async () => {
      const { micronix, cryovial } = await seedSharedBarcode()

      const res = await ctx.request('/api/collections/containers/resolve', {
        method: 'POST',
        json: { identifiers: [{ type: 'barcode', barcode: 'SHARED' }] },
      })

      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        containers: Array<{ container?: unknown; error: string; candidates: Array<{ containerId: number }> }>
      }
      expect(body.containers).toHaveLength(1)
      expect(body.containers[0].container ?? null).toBeNull()
      expect(body.containers[0].error).toMatch(/^Ambiguous barcode 'SHARED': it matches 2 containers/)
      expect(body.containers[0].candidates.map((c) => c.containerId)).toEqual([micronix, cryovial])
    })

    it('move refuses the row instead of moving one of the tubes', async () => {
      const { micronix } = await seedSharedBarcode()

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          collectionType: 'micronix_plate',
          mappings: [{ fromCollectionName: 'PLATE-A', toCollectionName: 'PLATE-A' }],
          moves: [{ identifier: { type: 'barcode', barcode: 'SHARED' }, targetPosition: 'B01' }],
        },
      })

      expect(res.status).toBe(400)
      const body = (await res.json()) as { errors: Array<{ row: number; error: string }> }
      expect(body.errors).toEqual([{ row: 1, error: expect.stringMatching(/^Ambiguous barcode 'SHARED'/) }])
      const tube = await ctx.db.select().from(micronixTube).where(eq(micronixTube.id, micronix)).get()
      expect(tube?.position).toBe('A01')
    })
  })

  describe('Archived containers in a Scan move', () => {
    it('resolve returns no container and says the Container is archived', async () => {
      await createTestArchivedContainer(ctx.db, { containerType: 'micronix_tube', barcode: 'MX-ARCH' })

      const res = await ctx.request('/api/collections/containers/resolve', {
        method: 'POST',
        json: { identifiers: [{ type: 'barcode', barcode: 'MX-ARCH' }] },
      })

      expect(res.status).toBe(200)
      const body = (await res.json()) as { containers: Array<Record<string, unknown>> }
      expect(body.containers).toHaveLength(1)
      expect(body.containers[0].container ?? null).toBeNull()
      expect(body.containers[0].error).toBe('Container "MX-ARCH" is archived. Return it to storage before moving it.')
      expect(body.containers[0]).not.toHaveProperty('candidates')
    })

    it('move refuses the row with the archived message', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, { name: 'Loc', storageTypeId: String(storageType.id), canContainCollections: true })
      await createTestMicronixPlate(ctx.db, { name: 'PLATE-A', locationId: loc.id })
      await createTestArchivedContainer(ctx.db, { containerType: 'micronix_tube', barcode: 'MX-ARCH' })

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          collectionType: 'micronix_plate',
          mappings: [{ fromCollectionName: 'PLATE-A', toCollectionName: 'PLATE-A' }],
          moves: [{ identifier: { type: 'barcode', barcode: 'MX-ARCH' }, targetPosition: 'B01' }],
        },
      })

      expect(res.status).toBe(400)
      const body = (await res.json()) as { errors: Array<{ row: number; error: string }> }
      expect(body.errors).toEqual([
        { row: 1, error: 'Container "MX-ARCH" is archived. Return it to storage before moving it.' },
      ])
    })
  })

  describe('POST /api/collections/sheets/move', () => {
    it('moves a Sheet listed twice once and reports moved: 1', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'Loc',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const boxA = await createTestBox(ctx.db, { name: 'BoxA', locationId: loc.id })
      const boxB = await createTestBox(ctx.db, { name: 'BoxB', locationId: loc.id })
      const moving = await createTestSheet(ctx.db, { name: 'Sheet-1', boxId: boxA.id })

      const res = await ctx.request('/api/collections/sheets/move', {
        method: 'POST',
        json: { sheetIds: [moving.id, moving.id], targetCollectionId: boxB.id, targetCollectionType: 'box' },
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ success: true, moved: 1 })
      const moved = await ctx.db.select().from(sheet).where(eq(sheet.id, moving.id)).get()
      expect(moved?.boxId).toBe(boxB.id)
    })

    it('returns a typed 409 when the target box already has a sheet with that name', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'Loc',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const boxA = await createTestBox(ctx.db, { name: 'BoxA', locationId: loc.id })
      const boxB = await createTestBox(ctx.db, { name: 'BoxB', locationId: loc.id })
      const moving = await createTestSheet(ctx.db, { name: 'Sheet-1', boxId: boxA.id })
      await createTestSheet(ctx.db, { name: 'Sheet-1', boxId: boxB.id })

      const res = await ctx.request('/api/collections/sheets/move', {
        method: 'POST',
        json: { sheetIds: [moving.id], targetCollectionId: boxB.id, targetCollectionType: 'box' },
      })

      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({
        error: "The target box already has a sheet named 'Sheet-1'. Rename one of them first.",
        errorCode: 'CONFLICT',
      })
    })
  })

  describe('POST /api/collections/plates/micronix/validate-scan', () => {
    it('returns 200 with inferenceReport when infer would fail (multiple plates)', async () => {
      await setScannerConfigurations(ctx.db, {
        configurations: [
          {
            id: 'scan-config',
            name: 'Test',
            barcodeColumn: 'Barcode',
            positionType: 'single',
            positionColumn: 'Well',
            skipRows: 0,
          },
        ],
      }, null)

      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const location = await createTestLocation(ctx.db, {
        name: 'Loc',
        storageTypeId: String(storageType.id),
      })
      const plate1 = await createTestMicronixPlate(ctx.db, { name: 'Plate1', locationId: location.id })
      const plate2 = await createTestMicronixPlate(ctx.db, { name: 'Plate2', locationId: location.id })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const specimen = await createTestSpecimen(ctx.db, specimenType.id)
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      const now = utcNow()

      const [c1] = await ctx.db.insert(storageContainer).values({
        specimenId: specimen.id,
        unitId: unit.id,
        totalQuantity: 1.0,
        remainingQuantity: 1.0,
        created: now,
        lastUpdated: now,
      }).returning()
      await ctx.db.insert(micronixTube).values({
        id: c1!.id,
        collectionId: plate1.id,
        barcode: 'MT001',
        position: 'A01',
      })

      const [c2] = await ctx.db.insert(storageContainer).values({
        specimenId: specimen.id,
        unitId: unit.id,
        totalQuantity: 1.0,
        remainingQuantity: 1.0,
        created: now,
        lastUpdated: now,
      }).returning()
      await ctx.db.insert(micronixTube).values({
        id: c2!.id,
        collectionId: plate2.id,
        barcode: 'MT002',
        position: 'A02',
      })

      const res = await ctx.request('/api/collections/plates/micronix/validate-scan', {
        method: 'POST',
        json: {
          csvText: 'Well,Barcode\nA01,MT001\nA02,MT002',
          scannerConfigurationId: 'scan-config',
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        inferenceReport?: { unknownBarcodes: string[]; archivedBarcodes: string[]; plateBreakdown: unknown[] }
      }
      expect(data.inferenceReport).toBeDefined()
      expect(data.inferenceReport!.unknownBarcodes).toEqual([])
      expect(data.inferenceReport!.archivedBarcodes).toEqual([])
      expect(data.inferenceReport!.plateBreakdown).toHaveLength(2)
    })

    it('returns archived_in_scan with archive metadata and archivedInScan count when validating against a plate', async () => {
      await setScannerConfigurations(ctx.db, {
        configurations: [
          {
            id: 'scan-config',
            name: 'Test',
            barcodeColumn: 'Barcode',
            positionType: 'single',
            positionColumn: 'Well',
            skipRows: 0,
          },
        ],
      }, null)

      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const location = await createTestLocation(ctx.db, {
        name: 'Loc',
        storageTypeId: String(storageType.id),
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate1', locationId: location.id })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const specimen = await createTestSpecimen(ctx.db, specimenType.id)
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })

      const active = await createTestStorageContainer(ctx.db, { specimenId: specimen.id, unitId: unit.id })
      await createTestMicronixTube(ctx.db, { id: active.id, collectionId: plate.id, barcode: 'MT001', position: 'A01' })

      const archived = await createTestArchivedContainer(ctx.db, {
        containerType: 'micronix_tube',
        barcode: 'MT-ARCH-ROUTE',
        specimenId: specimen.id,
        unitId: unit.id,
        archivedAt: '2026-03-01 08:15:00',
        archiveReason: 'discarded',
        lastPlacement: {
          collectionType: 'micronix_plate',
          collectionId: plate.id,
          collectionName: 'Plate1',
          position: 'A02',
        },
      })

      const res = await ctx.request('/api/collections/plates/micronix/validate-scan', {
        method: 'POST',
        json: {
          csvText: 'Well,Barcode\nA01,MT001\nA02,MT-ARCH-ROUTE',
          plateId: plate.id,
          scannerConfigurationId: 'scan-config',
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        summary: { totalExpected: number; matched: number; archivedInScan: number; extraInScan: number; missingInScan: number }
        wells: Array<{
          position: string
          status: string
          scanBarcode?: string
          scanBarcodeArchive?: {
            containerId: number
            archivedAt: string
            archiveReason?: string
            archivedFromCollectionName?: string
            archivedFromPosition?: string
          }
        }>
      }
      expect(data.summary).toMatchObject({
        totalExpected: 1,
        matched: 1,
        archivedInScan: 1,
        extraInScan: 0,
        missingInScan: 0,
      })
      const a02 = data.wells.find((w) => w.position === 'A02')
      expect(a02).toMatchObject({
        position: 'A02',
        status: 'archived_in_scan',
        scanBarcode: 'MT-ARCH-ROUTE',
        scanBarcodeArchive: {
          containerId: archived.id,
          archivedAt: '2026-03-01 08:15:00',
          archiveReason: 'discarded',
          archivedFromCollectionName: 'Plate1',
          archivedFromPosition: 'A02',
        },
      })
    })

    it('returns inferenceReport with archivedBarcodes when inferring a scan containing an Archived container', async () => {
      await setScannerConfigurations(ctx.db, {
        configurations: [
          {
            id: 'scan-config',
            name: 'Test',
            barcodeColumn: 'Barcode',
            positionType: 'single',
            positionColumn: 'Well',
            skipRows: 0,
          },
        ],
      }, null)

      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const location = await createTestLocation(ctx.db, {
        name: 'Loc',
        storageTypeId: String(storageType.id),
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate1', locationId: location.id })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const specimen = await createTestSpecimen(ctx.db, specimenType.id)
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })

      const active = await createTestStorageContainer(ctx.db, { specimenId: specimen.id, unitId: unit.id })
      await createTestMicronixTube(ctx.db, { id: active.id, collectionId: plate.id, barcode: 'MT001', position: 'A01' })

      await createTestArchivedContainer(ctx.db, {
        containerType: 'micronix_tube',
        barcode: 'MT-ARCH-INFER',
        specimenId: specimen.id,
        unitId: unit.id,
        archivedAt: '2026-03-01 08:15:00',
        archiveReason: 'consumed',
      })

      const res = await ctx.request('/api/collections/plates/micronix/validate-scan', {
        method: 'POST',
        json: {
          csvText: 'Well,Barcode\nA01,MT001\nA02,MT-ARCH-INFER',
          scannerConfigurationId: 'scan-config',
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        inferenceReport?: {
          unknownBarcodes: string[]
          archivedBarcodes: string[]
          plateBreakdown: Array<{ plateId: number; plateName: string; tubeCount: number; inExpectedPositionCount: number }>
        }
      }
      expect(data.inferenceReport).toEqual({
        unknownBarcodes: [],
        archivedBarcodes: ['MT-ARCH-INFER'],
        plateBreakdown: [
          {
            plateId: plate.id,
            plateName: 'Plate1',
            tubeCount: 1,
            inExpectedPositionCount: 1,
          },
        ],
      })
    })
  })

  describe('GET /api/collections/list-all', () => {
    it('returns 200 and list when authenticated', async () => {
      const res = await ctx.request('/api/collections/list-all', {
        method: 'GET',
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { plates?: unknown[]; boxes?: unknown[]; bags?: unknown[] }
      expect(data).toBeDefined()
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/collections/list-all', { method: 'GET' })
      expect(res.status).toBe(401)
    })
  })

  describe('POST /api/collections/resolve', () => {
    it('returns found: true with id and location when collection exists', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Shelf', description: 'Test' })
      const loc = await createTestLocation(ctx.db, {
        name: 'Freezer A',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
        path: '/Freezer A',
      })
      const now = utcNow()
      const [boxRecord] = await ctx.db.insert(box).values({
        name: 'ResolveTestBox',
        locationId: loc.id,
        created: now,
        lastUpdated: now,
      }).returning()

      const res = await ctx.request('/api/collections/resolve', {
        method: 'POST',
        json: { name: 'ResolveTestBox', type: 'box' },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { found: boolean; id?: number; name?: string; type?: string; locationId?: number; locationName?: string }
      expect(data.found).toBe(true)
      expect(data.id).toBe(boxRecord!.id)
      expect(data.name).toBe('ResolveTestBox')
      expect(data.type).toBe('box')
      expect(data.locationId).toBe(loc.id)
      expect(data.locationName).toBeDefined()
    })

    it('returns found: false when collection does not exist', async () => {
      const res = await ctx.request('/api/collections/resolve', {
        method: 'POST',
        json: { name: 'NonexistentBox', type: 'box' },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { found: boolean }
      expect(data.found).toBe(false)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/collections/resolve', {
        method: 'POST',
        json: { name: 'X', type: 'box' },
      })
      expect(res.status).toBe(401)
    })
  })

  describe('POST /api/collections/delete-with-contents/preflight', () => {
    it('returns preflight summary matching contract schema for an empty plate', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'StPre' })
      const loc = await createTestLocation(ctx.db, {
        name: 'LocPre',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'PlatePre1', locationId: loc.id })

      const res = await ctx.request('/api/collections/delete-with-contents/preflight', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: plate.id },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        canDelete: boolean
        blockers: Array<{ code: string; message: string }>
        summary: { containerCount: number; specimenCount: number; emptySubjectCount: number }
      }
      expect(data.canDelete).toBe(true)
      expect(data.blockers).toEqual([])
      expect(data.summary).toEqual({ containerCount: 0, specimenCount: 0, emptySubjectCount: 0 })
    })

    it('counts the Containers, Specimens and Subjects the delete would remove', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'StPreCount' })
      const loc = await createTestLocation(ctx.db, {
        name: 'LocPreCount',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'PlatePreCount', locationId: loc.id })
      const otherPlate = await createTestMicronixPlate(ctx.db, { name: 'PlatePreOther', locationId: loc.id })
      const st = await createTestSpecimenType(ctx.db, { name: 'STPreCount' })
      const study = await createTestStudy(ctx.db, { title: 'Pre', shortCode: `PRE${Date.now()}` })
      const emptied = await createTestStudySubject(ctx.db, { studyId: study.id, name: 'Emptied' })
      const kept = await createTestStudySubject(ctx.db, { studyId: study.id, name: 'Kept' })
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'm', category: 'volume' })
      const t = utcNow()
      const addTube = async (specimenId: number, collectionId: number, position: string) => {
        const [c] = await ctx.db
          .insert(storageContainer)
          .values({ specimenId, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: t, lastUpdated: t })
          .returning()
        await ctx.db
          .insert(micronixTube)
          .values({ id: c!.id, collectionId, barcode: `BPRE${c!.id}`, position })
      }
      // Emptied: two Specimens, both only on this plate.
      const e1 = await createTestSpecimen(ctx.db, st.id, { studySubjectId: emptied.id })
      const e2 = await createTestSpecimen(ctx.db, st.id, { studySubjectId: emptied.id })
      await addTube(e1.id, plate.id, 'A01')
      await addTube(e1.id, plate.id, 'A02')
      await addTube(e2.id, plate.id, 'A03')
      // Kept: one Specimen removed with the plate, one with an aliquot on another plate.
      const k1 = await createTestSpecimen(ctx.db, st.id, { studySubjectId: kept.id })
      const k2 = await createTestSpecimen(ctx.db, st.id, { studySubjectId: kept.id })
      await addTube(k1.id, plate.id, 'A04')
      await addTube(k2.id, plate.id, 'A05')
      await addTube(k2.id, otherPlate.id, 'A01')

      const res = await ctx.request('/api/collections/delete-with-contents/preflight', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: plate.id },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { summary: unknown }
      expect(data.summary).toEqual({ containerCount: 5, specimenCount: 3, emptySubjectCount: 1 })
    })

    it('returns 404 when the collection does not exist', async () => {
      const res = await ctx.request('/api/collections/delete-with-contents/preflight', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: 999_999 },
      })
      expect(res.status).toBe(404)
    })
  })

  describe('POST /api/collections/delete-with-contents', () => {
    it('returns 404 when collection does not exist', async () => {
      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: 999_999, removeEmptySubjects: false },
      })
      expect(res.status).toBe(404)
    })

    it.each(['micronix_plate', 'cryovial_box', 'box', 'bag'] as const)(
      'returns 404 when the %s does not exist',
      async (collectionType) => {
        const res = await ctx.request('/api/collections/delete-with-contents', {
          method: 'POST',
          json: { collectionType, id: 999_999, removeEmptySubjects: false },
        })
        expect(res.status).toBe(404)
      },
    )

    it.each(['cryovial_box', 'box', 'bag'] as const)(
      'deletes a %s with its container, specimen and sheets',
      async (collectionType) => {
        const storageType = await createTestStorageType(ctx.db, { name: `St-${collectionType}` })
        const loc = await createTestLocation(ctx.db, {
          name: `Loc-${collectionType}`,
          storageTypeId: String(storageType.id),
          canContainCollections: true,
        })
        const st = await createTestSpecimenType(ctx.db, { name: `ST-${collectionType}` })
        const sp = await createTestSpecimen(ctx.db, st.id)
        const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
        const now = utcNow()
        const [c] = await ctx.db
          .insert(storageContainer)
          .values({ specimenId: sp.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: now, lastUpdated: now })
          .returning()
        if (!c) throw new Error('no container')
        const collection = { name: `Coll-${collectionType}`, locationId: loc.id, created: now, lastUpdated: now }

        let id: number
        if (collectionType === 'cryovial_box') {
          const [row] = await ctx.db.insert(cryovialBox).values(collection).returning()
          id = row!.id
          await ctx.db.insert(cryovialTube).values({ id: c.id, collectionId: id, barcode: 'CRYO1', position: 'A1' })
        } else {
          const table = collectionType === 'box' ? box : bag
          const [row] = await ctx.db.insert(table).values(collection).returning()
          id = row!.id
          const [sh] = await ctx.db
            .insert(sheet)
            .values({ name: 'S1', boxId: collectionType === 'box' ? id : null, bagId: collectionType === 'bag' ? id : null, created: now, lastUpdated: now })
            .returning()
          await ctx.db.insert(paper).values({ id: c.id, sheetId: sh!.id })
        }

        const res = await ctx.request('/api/collections/delete-with-contents', {
          method: 'POST',
          json: { collectionType, id, removeEmptySubjects: false },
        })
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({
          containersDeleted: 1,
          specimensDeleted: 1,
          sheetsDeleted: collectionType === 'cryovial_box' ? 0 : 1,
          collectionDeleted: true,
        })
        expect(await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, c.id)).get()).toBeUndefined()
        expect(await ctx.db.select().from(sheet).all()).toEqual([])
      },
    )

    it('deletes a micronix plate, its tubes, and fully-contained specimens', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'StDel' })
      const loc = await createTestLocation(ctx.db, {
        name: 'LocDel',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'PlateDel1', locationId: loc.id })
      const st = await createTestSpecimenType(ctx.db, { name: 'STDel' })
      const sp = await createTestSpecimen(ctx.db, st.id)
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      const now = utcNow()
      const [c] = await ctx.db
        .insert(storageContainer)
        .values({
          specimenId: sp.id,
          unitId: unit.id,
          totalQuantity: 1,
          remainingQuantity: 1,
          created: now,
          lastUpdated: now,
        })
        .returning()
      if (!c) throw new Error('no container')
      const barcode = `BCDEL${Date.now()}`
      await ctx.db.insert(micronixTube).values({
        id: c.id,
        collectionId: plate.id,
        barcode,
        position: 'A01',
      })

      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: plate.id, removeEmptySubjects: false },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        containersDeleted: number
        specimensDeleted: number
        collectionDeleted: boolean
        subjectsDeleted: number
      }
      expect(data.containersDeleted).toBe(1)
      expect(data.specimensDeleted).toBe(1)
      expect(data.collectionDeleted).toBe(true)
      expect(data.subjectsDeleted).toBe(0)

      const leftPlate = await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).all()
      expect(leftPlate.length).toBe(0)
      const leftSc = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, c.id)).all()
      expect(leftSc.length).toBe(0)
      const leftSp = await ctx.db.select().from(specimen).where(eq(specimen.id, sp.id)).all()
      expect(leftSp.length).toBe(0)
    })

    it('returns 409 with blockers when qPCR links a container in the collection', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'StQ' })
      const loc = await createTestLocation(ctx.db, {
        name: 'LocQ',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'PlateQ1', locationId: loc.id })
      const st = await createTestSpecimenType(ctx.db, { name: 'STQ' })
      const sp = await createTestSpecimen(ctx.db, st.id)
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      const now = utcNow()
      const [c] = await ctx.db
        .insert(storageContainer)
        .values({
          specimenId: sp.id,
          unitId: unit.id,
          totalQuantity: 1,
          remainingQuantity: 1,
          created: now,
          lastUpdated: now,
        })
        .returning()
      if (!c) throw new Error('no container')
      await ctx.db.insert(micronixTube).values({
        id: c.id,
        collectionId: plate.id,
        barcode: `BCQ${Date.now()}`,
        position: 'A01',
      })

      const [exp] = await ctx.db
        .insert(qpcrExperiment)
        .values({
          name: 'Q block',
          templateFormat: 'biorad',
          status: 'setup',
          created: now,
          lastUpdated: now,
        })
        .returning()
      if (!exp) throw new Error('no exp')
      await ctx.db.insert(qpcrExperimentWell).values({
        qpcrExperimentId: exp.id,
        wellPosition: 'A01',
        storageContainerId: c.id,
        contentType: 'unknown',
        standardDensity: null,
      })

      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: plate.id, removeEmptySubjects: false },
      })
      expect(res.status).toBe(409)
      const data = (await res.json()) as {
        error: string
        blockers: Array<{ code: string; message: string }>
      }
      expect(data.error).toBeDefined()
      expect(data.blockers.length).toBeGreaterThan(0)
      const b = data.blockers[0]!
      expect(b.code).toBe('qpcr_wells_link_storage_containers')
      expect(b.message).toMatch(/qPCR/i)
    })

    it('returns 409 when a container derivation links inside and outside the collection', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'StDer' })
      const loc1 = await createTestLocation(ctx.db, {
        name: 'L1',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const loc2 = await createTestLocation(ctx.db, {
        name: 'L2',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const p1 = await createTestMicronixPlate(ctx.db, { name: 'P1der', locationId: loc1.id })
      const p2 = await createTestMicronixPlate(ctx.db, { name: 'P2der', locationId: loc2.id })
      const st = await createTestSpecimenType(ctx.db, { name: 'STder' })
      const sp = await createTestSpecimen(ctx.db, st.id)
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'm', category: 'volume' })
      const t = utcNow()
      const [parent] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: t, lastUpdated: t })
        .returning()
      const [child] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: t, lastUpdated: t })
        .returning()
      if (!parent || !child) throw new Error('sc')
      await ctx.db.insert(micronixTube).values({ id: parent.id, collectionId: p1.id, barcode: `BPD${Date.now()}`, position: 'A01' })
      await ctx.db.insert(micronixTube).values({ id: child.id, collectionId: p2.id, barcode: `BCH${Date.now()}b`, position: 'A01' })
      await ctx.db
        .insert(containerDerivation)
        .values({ parentContainerId: parent.id, childContainerId: child.id, derivationType: 'aliquot', created: t })

      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: p1.id, removeEmptySubjects: false },
      })
      expect(res.status).toBe(409)
      const data = (await res.json()) as { error: string; blockers: Array<{ code: string; message: string }> }
      const der = data.blockers.find((x) => x.code === 'container_derivation_spans_outside_collection')
      expect(der).toBeDefined()
      expect(der!.message).toMatch(/derivation|parent|child|container/i)
    })

    it('deletes a plate that only has the child side of a cross-plate derivation (parent in other plate)', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'StChOnly' })
      const loc1 = await createTestLocation(ctx.db, {
        name: 'Lch1',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const loc2 = await createTestLocation(ctx.db, {
        name: 'Lch2',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const pParent = await createTestMicronixPlate(ctx.db, { name: 'PparCh', locationId: loc1.id })
      const pChild = await createTestMicronixPlate(ctx.db, { name: 'PchOnly', locationId: loc2.id })
      const st = await createTestSpecimenType(ctx.db, { name: 'STch' })
      const sp = await createTestSpecimen(ctx.db, st.id)
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'm', category: 'volume' })
      const t = utcNow()
      const [parent] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: t, lastUpdated: t })
        .returning()
      const [child] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: t, lastUpdated: t })
        .returning()
      if (!parent || !child) throw new Error('sc')
      await ctx.db.insert(micronixTube).values({ id: parent.id, collectionId: pParent.id, barcode: `Bpar${Date.now()}`, position: 'A01' })
      await ctx.db.insert(micronixTube).values({ id: child.id, collectionId: pChild.id, barcode: `Bch${Date.now()}`, position: 'A01' })
      const [der] = await ctx.db
        .insert(containerDerivation)
        .values({ parentContainerId: parent.id, childContainerId: child.id, derivationType: 'aliquot', created: t })
        .returning()
      if (!der) throw new Error('der')

      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: pChild.id, removeEmptySubjects: false },
      })
      expect(res.status).toBe(200)

      const pChildLeft = await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, pChild.id)).all()
      expect(pChildLeft.length).toBe(0)
      const pParentLeft = await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, pParent.id)).all()
      expect(pParentLeft.length).toBe(1)
      const parentSc = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, parent.id)).all()
      expect(parentSc.length).toBe(1)
      const ders = await ctx.db.select().from(containerDerivation).where(eq(containerDerivation.id, der.id)).all()
      expect(ders.length).toBe(0)
    })

    it('does not remove a specimen that still has a container in another plate', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'StSplit' })
      const loc = await createTestLocation(ctx.db, {
        name: 'Lsp',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const p1 = await createTestMicronixPlate(ctx.db, { name: 'Psplit1', locationId: loc.id })
      const p2 = await createTestMicronixPlate(ctx.db, { name: 'Psplit2', locationId: loc.id })
      const st = await createTestSpecimenType(ctx.db, { name: 'STsplit' })
      const sp = await createTestSpecimen(ctx.db, st.id)
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'm', category: 'volume' })
      const t = utcNow()
      const [c1] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: t, lastUpdated: t })
        .returning()
      const [c2] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: t, lastUpdated: t })
        .returning()
      if (!c1 || !c2) throw new Error('sc')
      await ctx.db
        .insert(micronixTube)
        .values({ id: c1.id, collectionId: p1.id, barcode: `C1${Date.now()}`, position: 'A01' })
      await ctx.db
        .insert(micronixTube)
        .values({ id: c2.id, collectionId: p2.id, barcode: `C2${Date.now()}`, position: 'A01' })

      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: p1.id, removeEmptySubjects: false },
      })
      expect(res.status).toBe(200)
      const left = await ctx.db.select().from(specimen).where(eq(specimen.id, sp.id)).all()
      expect(left.length).toBe(1)
    })

    it('deletes a study subject with no remaining specimens when removeEmptySubjects is true', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'StSub' })
      const loc = await createTestLocation(ctx.db, {
        name: 'Lsub',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'PlSub', locationId: loc.id })
      const st = await createTestSpecimenType(ctx.db, { name: 'STsub' })
      const study = await createTestStudy(ctx.db, { title: 'S', shortCode: `SUBJ${Date.now()}` })
      const subject = await createTestStudySubject(ctx.db, { studyId: study.id, name: 'Sub1' })
      const sp = await createTestSpecimen(ctx.db, st.id, { studySubjectId: subject.id })
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'm', category: 'volume' })
      const t = utcNow()
      const [c] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: unit.id, totalQuantity: 1, remainingQuantity: 1, created: t, lastUpdated: t })
        .returning()
      if (!c) throw new Error('sc')
      await ctx.db.insert(micronixTube).values({ id: c.id, collectionId: plate.id, barcode: `Bsub${Date.now()}`, position: 'A01' })

      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: plate.id, removeEmptySubjects: true },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { subjectsDeleted: number }
      expect(data.subjectsDeleted).toBe(1)
      const leftSubj = await ctx.db.select().from(studySubject).where(eq(studySubject.id, subject.id)).all()
      expect(leftSubj.length).toBe(0)
    })
  })
  describe('delete-with-contents role policy (admin-only)', () => {
    async function createEmptyPlate(name: string) {
      const storageType = await createTestStorageType(ctx.db, { name: `St-${name}` })
      const loc = await createTestLocation(ctx.db, {
        name: `Loc-${name}`,
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      return createTestMicronixPlate(ctx.db, { name, locationId: loc.id })
    }

    it('returns 403 to a member for the preflight', async () => {
      const plate = await createEmptyPlate('PlateRolePre')
      const res = await ctx.request('/api/collections/delete-with-contents/preflight', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: plate.id },
        cookie: ctx.cookies.member,
      })
      expect(res.status).toBe(403)
    })

    it('returns 403 to a member and keeps the Collection', async () => {
      const plate = await createEmptyPlate('PlateRoleDel')
      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: plate.id, removeEmptySubjects: false },
        cookie: ctx.cookies.member,
      })
      expect(res.status).toBe(403)
      const still = await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()
      expect(still).toBeDefined()
    })

    it('lets an admin delete the Collection', async () => {
      const plate = await createEmptyPlate('PlateRoleAdmin')
      const res = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'micronix_plate', id: plate.id, removeEmptySubjects: false },
      })
      expect(res.status).toBe(200)
      const gone = await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()
      expect(gone).toBeUndefined()
    })
  })

  describe('PATCH /api/collections/:collectionType/:id', () => {
    const tables = { micronix_plate: micronixPlate, cryovial_box: cryovialBox, box, bag, sheet }
    type Kind = keyof typeof tables

    async function seedLocation() {
      const storageType = await createTestStorageType(ctx.db, { name: 'EditStorage' })
      return createTestLocation(ctx.db, {
        name: 'EditLoc',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
    }

    async function seedOneOfEach(suffix = '1', locationId?: number) {
      const locId = locationId ?? (await seedLocation()).id
      const boxRec = await createTestBox(ctx.db, { name: `Box-${suffix}`, locationId: locId })
      return {
        locationId: locId,
        ids: {
          micronix_plate: (await createTestMicronixPlate(ctx.db, { name: `Plate-${suffix}`, locationId: locId })).id,
          cryovial_box: (await createTestCryovialBox(ctx.db, { name: `Cryo-${suffix}`, locationId: locId })).id,
          box: boxRec.id,
          bag: (await createTestBag(ctx.db, { name: `Bag-${suffix}`, locationId: locId })).id,
          sheet: (await createTestSheet(ctx.db, { name: `Sheet-${suffix}`, boxId: boxRec.id })).id,
        } satisfies Record<Kind, number>,
      }
    }

    const patch = (type: string, id: number | string, json: unknown, cookie: string | null | undefined = ctx.cookies.member) =>
      ctx.request(`/api/collections/${type}/${id}`, { method: 'PATCH', json, cookie })

    const row = (type: Kind, id: number) =>
      ctx.db.select().from(tables[type]).where(eq(tables[type].id, id)).get()

    const updateEvents = () =>
      ctx.db.select().from(activityEvents).where(eq(activityEvents.action, 'collection.updated')).all()

    for (const type of Object.keys(tables) as Kind[]) {
      it(`lets a member rename a ${type}, recording who changed it and the old and new name`, async () => {
        const { ids } = await seedOneOfEach()
        const before = (await row(type, ids[type]))!

        const res = await patch(type, ids[type], { name: '  Renamed  ' })
        expect(res.status).toBe(200)
        const body = (await res.json()) as { collection: Record<string, unknown> }
        expect(body.collection).toMatchObject({ id: ids[type], collectionType: type, name: 'Renamed' })

        const member = await ctx.db.select().from(users).where(eq(users.email, 'member@test.com')).get()
        expect(await row(type, ids[type])).toMatchObject({ name: 'Renamed', updatedBy: member!.id })

        const events = await updateEvents()
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
          category: 'data',
          targetType: type,
          targetId: String(ids[type]),
          targetLabel: 'Renamed',
          summary: { collectionType: type, changes: { name: { from: before.name, to: 'Renamed' } } },
        })
        const targets = await ctx.db
          .select()
          .from(activityEventTargets)
          .where(eq(activityEventTargets.eventId, events[0]!.id))
          .all()
        expect(targets).toEqual([
          expect.objectContaining({ entityType: type, entityId: String(ids[type]), relation: 'updated' }),
        ])
      })

      it(`refuses a ${type} name another one has, exactly or differing only by case or spaces, with 409`, async () => {
        const first = await seedOneOfEach('1')
        const taken = (await row(type, first.ids[type]))!.name
        const secondId =
          type === 'sheet'
            ? (await createTestSheet(ctx.db, { name: 'Sheet-2', boxId: first.ids.box })).id
            : (await seedOneOfEach('2', first.locationId)).ids[type]
        const original = (await row(type, secondId))!

        const exact = await patch(type, secondId, { name: taken })
        expect(exact.status).toBe(409)
        expect(((await exact.json()) as { error: string }).error).toContain(`named "${taken}" already exists`)

        const variant = await patch(type, secondId, { name: ` ${taken.toUpperCase()} ` })
        expect(variant.status).toBe(409)
        expect(((await variant.json()) as { error: string }).error).toContain('differs only by case or spaces')

        expect(await row(type, secondId)).toEqual(original)
        expect(await updateEvents()).toHaveLength(0)
      })
    }

    it('keeps the Containers and Location of a renamed plate', async () => {
      const { ids, locationId } = await seedOneOfEach()
      const specType = await createTestSpecimenType(ctx.db, { name: 'Blood-edit' })
      const unit = await createTestUnit(ctx.db, { symbol: 'uL-edit', name: 'uL edit', category: 'volume' })
      const study = await createTestStudy(ctx.db, { title: 'Edit', shortCode: 'EDIT', leadPerson: 'Lead' })
      const subject = await createTestStudySubject(ctx.db, { studyId: study.id, name: 'Sub-edit' })
      const spec = await createTestSpecimen(ctx.db, specType.id, { studySubjectId: subject.id })
      const container = await createTestStorageContainer(ctx.db, { specimenId: spec.id, unitId: unit.id })
      await createTestMicronixTube(ctx.db, {
        containerId: container.id,
        collectionId: ids.micronix_plate,
        barcode: 'MT-EDIT',
        position: 'A01',
      })

      expect((await patch('micronix_plate', ids.micronix_plate, { name: 'Renamed' })).status).toBe(200)

      const detail = (await (await ctx.request(`/api/collections/plates/micronix/${ids.micronix_plate}`)).json()) as {
        plate: { name: string; locationId: number }
        wells: Record<string, { barcode: string }>
      }
      expect(detail.plate).toMatchObject({ name: 'Renamed', locationId })
      expect(detail.wells.A01?.barcode).toBe('MT-EDIT')
    })

    it('changes only the case of a name', async () => {
      const { ids } = await seedOneOfEach()
      expect((await patch('micronix_plate', ids.micronix_plate, { name: 'PLATE-1' })).status).toBe(200)
      expect((await row('micronix_plate', ids.micronix_plate))!.name).toBe('PLATE-1')
    })

    it('allows the same name on another type, and the same Sheet name in another box', async () => {
      const { ids, locationId } = await seedOneOfEach()
      const otherBox = await createTestBox(ctx.db, { name: 'Box-other', locationId })
      const otherSheet = await createTestSheet(ctx.db, { name: 'Sheet-other', boxId: otherBox.id })

      expect((await patch('bag', ids.bag, { name: 'Box-1' })).status).toBe(200)
      expect((await patch('sheet', otherSheet.id, { name: 'Sheet-1' })).status).toBe(200)
    })

    it('refuses a Sheet name already used in the same bag', async () => {
      const { ids } = await seedOneOfEach()
      await createTestSheet(ctx.db, { name: 'In-bag', bagId: ids.bag })
      const second = await createTestSheet(ctx.db, { name: 'In-bag-2', bagId: ids.bag })
      expect((await patch('sheet', second.id, { name: 'In-bag' })).status).toBe(409)
    })

    for (const type of ['micronix_plate', 'cryovial_box'] as const) {
      it(`sets, changes and clears a ${type} barcode, and refuses one in use`, async () => {
        const first = await seedOneOfEach('1')
        const second = await seedOneOfEach('2', first.locationId)

        expect((await patch(type, first.ids[type], { barcode: ' BC-1 ' })).status).toBe(200)
        expect(await row(type, first.ids[type])).toMatchObject({ barcode: 'BC-1' })

        const taken = await patch(type, second.ids[type], { barcode: 'BC-1' })
        expect(taken.status).toBe(409)
        expect(((await taken.json()) as { error: string }).error).toMatch(/Barcode "BC-1" is already used by/)

        expect((await patch(type, first.ids[type], { barcode: '' })).status).toBe(200)
        expect(await row(type, first.ids[type])).toMatchObject({ barcode: null })
        expect((await updateEvents()).map((e) => (e.summary as { changes: unknown }).changes)).toEqual([
          { barcode: { from: null, to: 'BC-1' } },
          { barcode: { from: 'BC-1', to: null } },
        ])
      })
    }

    it('edits the barcode of a plate whose legacy name clashes with another', async () => {
      const { ids, locationId } = await seedOneOfEach()
      await createTestMicronixPlate(ctx.db, { name: 'plate-1', locationId })
      const res = await patch('micronix_plate', ids.micronix_plate, { name: 'Plate-1', barcode: 'BC-9' })
      expect(res.status).toBe(200)
      expect(await row('micronix_plate', ids.micronix_plate)).toMatchObject({ name: 'Plate-1', barcode: 'BC-9' })
    })

    it('writes and records nothing when no field changes', async () => {
      const { ids } = await seedOneOfEach()
      const before = await row('micronix_plate', ids.micronix_plate)
      expect((await patch('micronix_plate', ids.micronix_plate, { name: 'Plate-1' })).status).toBe(200)
      expect((await patch('micronix_plate', ids.micronix_plate, {})).status).toBe(200)
      expect(await row('micronix_plate', ids.micronix_plate)).toEqual(before)
      expect(await updateEvents()).toHaveLength(0)
    })

    it('returns 400 for a blank name, an unknown field, a barcode on a box, an invalid type or an invalid id', async () => {
      const { ids } = await seedOneOfEach()
      expect((await patch('micronix_plate', ids.micronix_plate, { name: '   ' })).status).toBe(400)
      expect((await patch('micronix_plate', ids.micronix_plate, { name: 'x'.repeat(256) })).status).toBe(400)
      expect((await patch('micronix_plate', ids.micronix_plate, { locationId: 1 })).status).toBe(400)
      expect((await patch('box', ids.box, { barcode: 'BC-1' })).status).toBe(400)
      expect((await patch('rack', 1, { name: 'X' })).status).toBe(400)
      expect((await patch('box', 'abc', { name: 'X' })).status).toBe(400)
    })

    it('returns 404 for a Collection that does not exist', async () => {
      for (const type of Object.keys(tables)) {
        expect((await patch(type, 99999, { name: 'X' })).status).toBe(404)
      }
    })

    it('refuses a viewer with 403 and an anonymous request with 401', async () => {
      const { ids } = await seedOneOfEach()
      expect((await patch('micronix_plate', ids.micronix_plate, { name: 'X' }, ctx.cookies.viewer)).status).toBe(403)
      expect((await patch('micronix_plate', ids.micronix_plate, { name: 'X' }, null)).status).toBe(401)
      expect((await row('micronix_plate', ids.micronix_plate))!.name).toBe('Plate-1')
    })
  })

  describe('DELETE /api/collections/:collectionType/:id (empty collection delete)', () => {
    async function createCollectionLocation(name: string) {
      const storageType = await createTestStorageType(ctx.db, { name: `St-${name}` })
      return createTestLocation(ctx.db, {
        name: `Loc-${name}`,
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
    }

    async function createSpecimenForContainer(suffix: string) {
      const specType = await createTestSpecimenType(ctx.db, { name: `Blood-${suffix}` })
      const unit = await createTestUnit(ctx.db, { symbol: `uL-${suffix}`, name: `uL ${suffix}`, category: 'volume' })
      const studyRec = await createTestStudy(ctx.db, {
        title: `Study ${suffix}`,
        shortCode: `ST${suffix}`,
        leadPerson: 'Lead',
      })
      const subject = await createTestStudySubject(ctx.db, { studyId: studyRec.id, name: `Sub-${suffix}` })
      const spec = await createTestSpecimen(ctx.db, specType.id, { studySubjectId: subject.id })
      const container = await createTestStorageContainer(ctx.db, { specimenId: spec.id, unitId: unit.id })
      return { spec, container }
    }

    it('lets a member delete an empty micronix plate, cryovial box, box, and bag and records activity', async () => {
      const loc = await createCollectionLocation('EmptyMemberAll')
      const plate = await createTestMicronixPlate(ctx.db, { name: 'EmptyPlateM', locationId: loc.id })
      const cryo = await createTestCryovialBox(ctx.db, { name: 'EmptyCryoM', locationId: loc.id })
      const boxRec = await createTestBox(ctx.db, { name: 'EmptyBoxM', locationId: loc.id })
      const bagRec = await createTestBag(ctx.db, { name: 'EmptyBagM', locationId: loc.id })

      const plateRes = await ctx.request(`/api/collections/micronix_plate/${plate.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(plateRes.status).toBe(200)
      expect(await plateRes.json()).toEqual({ deleted: true, collectionType: 'micronix_plate', id: plate.id })
      expect(await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()).toBeUndefined()

      const cryoRes = await ctx.request(`/api/collections/cryovial_box/${cryo.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(cryoRes.status).toBe(200)
      expect(await ctx.db.select().from(cryovialBox).where(eq(cryovialBox.id, cryo.id)).get()).toBeUndefined()

      const boxRes = await ctx.request(`/api/collections/box/${boxRec.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(boxRes.status).toBe(200)
      expect(await ctx.db.select().from(box).where(eq(box.id, boxRec.id)).get()).toBeUndefined()

      const bagRes = await ctx.request(`/api/collections/bag/${bagRec.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(bagRes.status).toBe(200)
      expect(await ctx.db.select().from(bag).where(eq(bag.id, bagRec.id)).get()).toBeUndefined()

      const events = await ctx.db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'collection.deleted_empty'))
        .all()
      expect(events).toHaveLength(4)
      expect(events[0]).toMatchObject({
        action: 'collection.deleted_empty',
        category: 'delete',
        targetType: 'micronix_plate',
        targetId: String(plate.id),
        targetLabel: 'EmptyPlateM',
        summary: {
          collectionType: 'micronix_plate',
          emptyCollectionsDeleted: 1,
          collectionNames: ['EmptyPlateM'],
        },
      })
      expect((events[0]!.summary as Record<string, unknown>).destructive).toBeUndefined()

      const targets = await ctx.db
        .select()
        .from(activityEventTargets)
        .where(eq(activityEventTargets.eventId, events[0]!.id))
        .all()
      expect(targets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ entityType: 'micronix_plate', entityId: String(plate.id), relation: 'deleted' }),
          expect.objectContaining({ entityType: 'location', entityId: String(loc.id), relation: 'source_location' }),
        ]),
      )
    })

    it('lets an admin delete an empty collection', async () => {
      const loc = await createCollectionLocation('EmptyAdmin')
      const plate = await createTestMicronixPlate(ctx.db, { name: 'EmptyPlateAdmin', locationId: loc.id })

      const res = await ctx.request(`/api/collections/micronix_plate/${plate.id}`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()).toBeUndefined()
    })

    it('returns 403 to a viewer and keeps the empty collection', async () => {
      const loc = await createCollectionLocation('EmptyViewer')
      const plate = await createTestMicronixPlate(ctx.db, { name: 'EmptyPlateViewer', locationId: loc.id })

      const res = await ctx.request(`/api/collections/micronix_plate/${plate.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.viewer,
      })
      expect(res.status).toBe(403)
      expect(await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()).toBeDefined()
    })

    it('returns 401 when unauthenticated and keeps the empty collection', async () => {
      const loc = await createCollectionLocation('EmptyAnon')
      const plate = await createTestMicronixPlate(ctx.db, { name: 'EmptyPlateAnon', locationId: loc.id })

      const res = await authenticatedRequest(ctx.createRequestApp(), `/api/collections/micronix_plate/${plate.id}`, {
        method: 'DELETE',
      })
      expect(res.status).toBe(401)
      expect(await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plate.id)).get()).toBeDefined()
    })

    it('refuses to delete a non-empty micronix plate (placed tube, unplaced tube, or static well) with 400', async () => {
      const loc = await createCollectionLocation('NonEmptyPlate')
      const plateTube = await createTestMicronixPlate(ctx.db, { name: 'PlateWithTube', locationId: loc.id })
      const plateUnplaced = await createTestMicronixPlate(ctx.db, { name: 'PlateWithUnplaced', locationId: loc.id })
      const plateWell = await createTestMicronixPlate(ctx.db, { name: 'PlateWithWell', locationId: loc.id })

      const c1 = await createSpecimenForContainer('P1')
      await createTestMicronixTube(ctx.db, {
        containerId: c1.container.id,
        collectionId: plateTube.id,
        barcode: 'MT-1',
        position: 'A01',
      })

      const c2 = await createSpecimenForContainer('P2')
      await createTestMicronixTube(ctx.db, {
        containerId: c2.container.id,
        collectionId: plateUnplaced.id,
        barcode: 'MT-2',
        position: null,
      })

      const c3 = await createSpecimenForContainer('P3')
      await createTestStaticWell(ctx.db, {
        containerId: c3.container.id,
        collectionId: plateWell.id,
        position: 'B02',
      })

      for (const p of [plateTube, plateUnplaced, plateWell]) {
        const res = await ctx.request(`/api/collections/micronix_plate/${p.id}`, {
          method: 'DELETE',
          cookie: ctx.cookies.member,
        })
        expect(res.status).toBe(400)
        const body = (await res.json()) as { error: string }
        expect(body.error).toMatch(/still contains containers/i)
        expect(await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, p.id)).get()).toBeDefined()
      }
    })

    it('refuses to delete a non-empty cryovial box, or a box/bag holding even an empty sheet, with 400', async () => {
      const loc = await createCollectionLocation('NonEmptyOthers')
      const cryo = await createTestCryovialBox(ctx.db, { name: 'CryoWithTube', locationId: loc.id })
      const boxRec = await createTestBox(ctx.db, { name: 'BoxWithSheet', locationId: loc.id })
      const bagRec = await createTestBag(ctx.db, { name: 'BagWithSheet', locationId: loc.id })

      const c1 = await createSpecimenForContainer('C1')
      await createTestCryovialTube(ctx.db, {
        containerId: c1.container.id,
        collectionId: cryo.id,
        barcode: 'CV-1',
        position: 'A01',
      })
      await createTestSheet(ctx.db, { name: 'SheetBox1', boxId: boxRec.id })
      await createTestSheet(ctx.db, { name: 'SheetBag1', bagId: bagRec.id })

      const cryoRes = await ctx.request(`/api/collections/cryovial_box/${cryo.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(cryoRes.status).toBe(400)
      expect(await ctx.db.select().from(cryovialBox).where(eq(cryovialBox.id, cryo.id)).get()).toBeDefined()

      const boxRes = await ctx.request(`/api/collections/box/${boxRec.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(boxRes.status).toBe(400)
      expect(((await boxRes.json()) as { error: string }).error).toMatch(/still contains sheets/i)
      expect(await ctx.db.select().from(box).where(eq(box.id, boxRec.id)).get()).toBeDefined()

      const bagRes = await ctx.request(`/api/collections/bag/${bagRec.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(bagRes.status).toBe(400)
      expect(((await bagRes.json()) as { error: string }).error).toMatch(/still contains sheets/i)
      expect(await ctx.db.select().from(bag).where(eq(bag.id, bagRec.id)).get()).toBeDefined()
    })

    it('returns 404 when the collection does not exist and 400 for invalid type or id', async () => {
      const missingRes = await ctx.request('/api/collections/micronix_plate/999999', {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(missingRes.status).toBe(404)

      const badTypeRes = await ctx.request('/api/collections/sheet/1', {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(badTypeRes.status).toBe(400)

      const badIdRes = await ctx.request('/api/collections/box/not-a-number', {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(badIdRes.status).toBe(400)

      const zeroIdRes = await ctx.request('/api/collections/box/0', {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(zeroIdRes.status).toBe(400)
    })
  })
})
