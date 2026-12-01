import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { enrichedContainerWireSchema } from '@sampledb/contract/wire'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import {
  createTestArchivedContainer,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestStorageContainer,
  createTestStorageType,
} from '../../__tests__/helpers/factories'
import { activityEvents, micronixTube, storageContainer } from '../../db/schema'
import { createContainersRoutes } from '../containers'

describe('POST /api/containers/:id/archive', () => {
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

  async function storedTube() {
    const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
    const location = await createTestLocation(ctx.db, {
      name: 'Shelf',
      storageTypeId: String(storageType.id),
      path: 'Freezer A → Shelf',
    })
    const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate 1', locationId: location.id })
    const container = await createTestStorageContainer(ctx.db)
    await createTestMicronixTube(ctx.db, { containerId: container.id, collectionId: plate.id, barcode: 'MT-1', position: 'A01' })
    return { plate, container }
  }

  async function archive(id: number | string, json: unknown = {}, cookie?: string) {
    return ctx.request(`/api/containers/${id}/archive`, { method: 'POST', json, ...(cookie ? { cookie } : {}) })
  }

  it('lets a Member archive a stored Container and returns it as an Archived container', async () => {
    const { plate, container } = await storedTube()

    const res = await archive(container.id, { reason: 'consumed', zeroRemainingQuantity: true })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { container: Record<string, unknown> }
    expect(enrichedContainerWireSchema.safeParse(body.container).success).toBe(true)
    expect(body.container).toMatchObject({
      id: container.id,
      containerType: 'micronix_tube',
      barcode: 'MT-1',
      remainingQuantity: 0,
      archiveReason: 'consumed',
      archivedByUser: { name: 'Member' },
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: plate.id,
        collectionName: 'Plate 1',
        position: 'A01',
        locationPath: 'Freezer A → Shelf',
      },
    })
    expect(body.container.archivedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    expect(body.container).not.toHaveProperty('collection')
    expect(body.container).not.toHaveProperty('archivedBy')

    const tube = await ctx.db.select().from(micronixTube).where(eq(micronixTube.id, container.id)).get()
    expect(tube?.collectionId).toBeNull()
    const events = await ctx.db.select().from(activityEvents).all()
    expect(events.map((e) => [e.action, e.actorName])).toEqual([['container.archived', 'Member']])
  })

  it('lets an Admin archive, with no body', async () => {
    const { container } = await storedTube()

    const res = await ctx.request(`/api/containers/${container.id}/archive`, { method: 'POST', cookie: ctx.cookies.admin })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { container: Record<string, unknown> }
    expect(body.container.archivedByUser).toMatchObject({ name: 'Admin' })
    expect(body.container).not.toHaveProperty('archiveReason')
    expect(body.container.remainingQuantity).toBe(1)
  })

  it('refuses a body that is not JSON with 400 and leaves the Container in storage', async () => {
    const { container } = await storedTube()

    const res = await ctx.createRequestApp().request(`/api/containers/${container.id}/archive`, {
      method: 'POST',
      headers: { Cookie: ctx.cookie, 'Content-Type': 'application/json' },
      body: '{not json',
    })

    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe('Request body must be JSON')
    const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, container.id)).get()
    expect(row?.archivedAt).toBeNull()
  })

  it('refuses a Viewer with 403 and leaves the Container in storage', async () => {
    const { plate, container } = await storedTube()

    const res = await archive(container.id, { reason: 'lost' }, ctx.cookies.viewer)

    expect(res.status).toBe(403)
    const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, container.id)).get()
    expect(row?.archivedAt).toBeNull()
    const tube = await ctx.db.select().from(micronixTube).where(eq(micronixTube.id, container.id)).get()
    expect(tube?.collectionId).toBe(plate.id)
  })

  it('returns 401 without a session', async () => {
    const { container } = await storedTube()
    const anonymous = await ctx.request(`/api/containers/${container.id}/archive`, { method: 'POST', json: {}, cookie: null })
    expect(anonymous.status).toBe(401)
  })

  it('returns 409 for an Archived container and changes nothing', async () => {
    const archived = await createTestArchivedContainer(ctx.db, {
      containerType: 'micronix_tube',
      archivedAt: '2025-01-01 00:00:00',
    })

    const res = await archive(archived.id, { reason: 'consumed' })

    expect(res.status).toBe(409)
    expect(((await res.json()) as { error: string }).error).toMatch(/already archived/i)
    const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, archived.id)).get()
    expect(row?.archivedAt).toBe('2025-01-01 00:00:00')
    expect(await ctx.db.select().from(activityEvents).all()).toEqual([])
  })

  it('returns 404 for a missing Container and 400 for a bad id or body', async () => {
    expect((await archive(99999)).status).toBe(404)
    expect((await archive('abc')).status).toBe(400)

    const { container } = await storedTube()
    expect((await archive(container.id, { reason: 'gone' })).status).toBe(400)
    expect((await archive(container.id, { reason: 'lost', collectionId: 3 })).status).toBe(400)
    const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, container.id)).get()
    expect(row?.archivedAt).toBeNull()
  })
})
