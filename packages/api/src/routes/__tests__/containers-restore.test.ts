import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { enrichedContainerWireSchema } from '@sampledb/contract/wire'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import {
  createTestArchivedContainer,
  createTestBox,
  createTestCryovialBox,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestPaper,
  createTestSheet,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestUnit,
} from '../../__tests__/helpers/factories'
import { activityEvents, micronixTube, paper, storageContainer } from '../../db/schema'
import { createContainersRoutes } from '../containers'

describe('POST /api/containers/:id/restore', () => {
  let ctx: AuthenticatedRouteTestContext
  let locationId: number
  let unitId: number
  let specimenId: number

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
    const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
    const location = await createTestLocation(ctx.db, {
      name: 'Shelf',
      storageTypeId: String(storageType.id),
      path: 'Freezer A → Shelf',
    })
    locationId = location.id
    const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
    unitId = u.id
    const specType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
    const spec = await createTestSpecimen(ctx.db, specType.id)
    specimenId = spec.id
  })

  afterEach(() => {
    ctx.cleanup()
  })

  async function restore(id: number | string, json: unknown, cookie?: string) {
    return ctx.request(`/api/containers/${id}/restore`, { method: 'POST', json, ...(cookie ? { cookie } : {}) })
  }

  it('lets a Member return an Archived micronix tube to a plate and returns the restored wire Container', async () => {
    const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate 2', locationId })
    const archived = await createTestArchivedContainer(ctx.db, {
      containerType: 'micronix_tube',
      specimenId,
      unitId,
      barcode: 'MT-RESTORE-1',
      archiveReason: 'consumed',
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: 99,
        collectionName: 'Old Plate',
        position: 'A01',
        locationPath: 'Freezer A → Shelf',
      },
    })
    await ctx.db
      .update(storageContainer)
      .set({ totalQuantity: 1, remainingQuantity: 0 })
      .where(eq(storageContainer.id, archived.id))

    const res = await restore(archived.id, {
      collection: { type: 'micronix_plate', id: plate.id },
      position: 'c4',
      remainingQuantity: 0.5,
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { container: Record<string, unknown> }
    expect(enrichedContainerWireSchema.safeParse(body.container).success).toBe(true)
    expect(body.container).toMatchObject({
      id: archived.id,
      containerType: 'micronix_tube',
      barcode: 'MT-RESTORE-1',
      remainingQuantity: 0.5,
      collection: {
        type: 'micronix_plate',
        id: plate.id,
        name: 'Plate 2',
        position: 'C04',
      },
      locationPath: 'Freezer A → Shelf',
    })
    expect(body.container).not.toHaveProperty('archivedAt')
    expect(body.container).not.toHaveProperty('archiveReason')
    expect(body.container).not.toHaveProperty('archivedByUser')
    expect(body.container).not.toHaveProperty('lastPlacement')

    const tube = await ctx.db.select().from(micronixTube).where(eq(micronixTube.id, archived.id)).get()
    expect(tube).toMatchObject({ collectionId: plate.id, position: 'C04' })
    const events = await ctx.db.select().from(activityEvents).all()
    expect(events.map((e) => [e.action, e.actorName])).toEqual([['container.restored', 'Member']])
  })

  it('lets an Admin return an Archived paper container to an existing Sheet', async () => {
    const paperBox = await createTestBox(ctx.db, { name: 'Paper Box', locationId })
    const sheetRow = await createTestSheet(ctx.db, { name: 'Sheet 4', boxId: paperBox.id })
    const archived = await createTestArchivedContainer(ctx.db, {
      containerType: 'paper',
      specimenId,
      unitId,
      sublabel: 'Spot-7',
    })

    const res = await restore(archived.id, { collection: { type: 'sheet', id: sheetRow.id } }, ctx.cookies.admin)

    expect(res.status).toBe(200)
    const body = (await res.json()) as { container: Record<string, unknown> }
    expect(enrichedContainerWireSchema.safeParse(body.container).success).toBe(true)
    expect(body.container).toMatchObject({
      id: archived.id,
      containerType: 'paper',
      sublabel: 'Spot-7',
      collection: { type: 'sheet', id: sheetRow.id, name: 'Sheet 4' },
    })
    const spot = await ctx.db.select().from(paper).where(eq(paper.id, archived.id)).get()
    expect(spot?.sheetId).toBe(sheetRow.id)
  })

  it('refuses a Viewer with 403 and returns 401 without a session', async () => {
    const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate 1', locationId })
    const archived = await createTestArchivedContainer(ctx.db, {
      containerType: 'micronix_tube',
      specimenId,
      unitId,
      barcode: 'MT-VIEW',
      archivedAt: '2025-01-01 00:00:00',
    })

    const viewerRes = await restore(archived.id, { collection: { type: 'micronix_plate', id: plate.id } }, ctx.cookies.viewer)
    expect(viewerRes.status).toBe(403)

    const anonRes = await ctx.request(`/api/containers/${archived.id}/restore`, {
      method: 'POST',
      json: { collection: { type: 'micronix_plate', id: plate.id } },
      cookie: null,
    })
    expect(anonRes.status).toBe(401)

    const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, archived.id)).get()
    expect(row?.archivedAt).toBe('2025-01-01 00:00:00')
  })

  it('returns 409 when not archived, incompatible Collection type, occupied cell, or duplicate Paper sublabel', async () => {
    const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate 1', locationId })
    const cryoBox = await createTestCryovialBox(ctx.db, { name: 'Box 1', locationId })
    const paperBox = await createTestBox(ctx.db, { name: 'Paper Box', locationId })
    const sheetRow = await createTestSheet(ctx.db, { name: 'Sheet 1', boxId: paperBox.id })

    // Already stored
    const stored = await createTestStorageContainer(ctx.db, { specimenId, unitId })
    await createTestMicronixTube(ctx.db, { containerId: stored.id, collectionId: plate.id, barcode: 'MT-ST', position: 'A01' })
    expect((await restore(stored.id, { collection: { type: 'micronix_plate', id: plate.id }, position: 'A02' })).status).toBe(409)

    // Wrong Collection type
    const archivedTube = await createTestArchivedContainer(ctx.db, {
      containerType: 'micronix_tube',
      specimenId,
      unitId,
      barcode: 'MT-AR',
    })
    expect((await restore(archivedTube.id, { collection: { type: 'cryovial_box', id: cryoBox.id } })).status).toBe(409)

    // Occupied grid cell
    expect(
      (await restore(archivedTube.id, { collection: { type: 'micronix_plate', id: plate.id }, position: 'A01' })).status,
    ).toBe(409)

    // Duplicate Paper Sheet+sublabel
    const existingPaper = await createTestStorageContainer(ctx.db, { specimenId, unitId })
    await createTestPaper(ctx.db, { containerId: existingPaper.id, sheetId: sheetRow.id, sublabel: 'DUP-1' })
    const archivedPaper = await createTestArchivedContainer(ctx.db, {
      containerType: 'paper',
      specimenId,
      unitId,
      sublabel: 'DUP-1',
    })
    expect((await restore(archivedPaper.id, { collection: { type: 'sheet', id: sheetRow.id } })).status).toBe(409)

    expect(await ctx.db.select().from(activityEvents).all()).toEqual([])
  })

  it('returns 404 for a missing Container or missing Collection, and 400 for invalid id, position, quantity, or body', async () => {
    const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate 1', locationId })
    const archived = await createTestArchivedContainer(ctx.db, {
      containerType: 'micronix_tube',
      specimenId,
      unitId,
      barcode: 'MT-VAL',
    })

    expect((await restore(99999, { collection: { type: 'micronix_plate', id: plate.id } })).status).toBe(404)
    expect((await restore(archived.id, { collection: { type: 'micronix_plate', id: 99999 } })).status).toBe(404)
    expect((await restore('abc', { collection: { type: 'micronix_plate', id: plate.id } })).status).toBe(400)
    expect((await restore(archived.id, {})).status).toBe(400)
    expect(
      (await restore(archived.id, { collection: { type: 'micronix_plate', id: plate.id }, position: 'Z99' })).status,
    ).toBe(400)
    expect(
      (await restore(archived.id, { collection: { type: 'micronix_plate', id: plate.id }, remainingQuantity: -1 })).status,
    ).toBe(400)
    expect(
      (await restore(archived.id, { collection: { type: 'sheet', id: 1 }, position: 'A01' })).status,
    ).toBe(400)
    for (const body of ['', '{not json']) {
      const res = await ctx.createRequestApp().request(`/api/containers/${archived.id}/restore`, {
        method: 'POST',
        headers: { Cookie: ctx.cookie, 'Content-Type': 'application/json' },
        body,
      })
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe('Request body must be JSON')
    }
  })
})
