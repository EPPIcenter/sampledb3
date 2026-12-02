import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { authenticatedRequest } from '../../__tests__/helpers/test-client'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import { createContainersRoutes } from '../containers'
import * as containerEnrichment from '../../lib/container-api-enrichment'
import * as containerReadView from '../../lib/container-read-view'
import * as identifierResolution from '../../lib/identifier-resolution'
import { utcNow } from '../../lib/datetime'
import {
  createTestArchivedContainer,
  createTestStudy,
  createTestStudySubject,
  createTestSpecimen,
  createTestSpecimenType,
  createTestLocation,
  createTestUnit,
  createTestStorageType,
  createTestCryovialBox,
  createTestCryovialTube,
  createTestStorageContainer,
  createTestTag,
  createTestContainerTags,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestBox,
  createTestSheet,
  createTestPaper,
  createTestArchivedContainer,
} from '../../__tests__/helpers/factories'
import { cryovialBox, cryovialTube, specimen, storageContainer, micronixPlate, micronixTube, box, sheet, paper, staticWell, storageContainerTag, errorLogs } from '../../db/schema'
import { eq } from 'drizzle-orm'

describe('Containers API', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      settings: { pagination: true },
      user: {
        email: 'admin@test.com',
        name: 'Admin',
        password: 'password123',
        role: 'admin',
      },
      mount: (app, { db }) => {
        app.route('/api/containers', createContainersRoutes(db))
      },
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    ctx.cleanup()
  })

  describe('GET /api/containers', () => {
    it('returns 200 and containers with pagination when authenticated', async () => {
      const res = await ctx.request('/api/containers')
      expect(res.status).toBe(200)
      const data = (await res.json()) as { containers: unknown[]; pagination: unknown }
      expect(data).toHaveProperty('containers')
      expect(data).toHaveProperty('pagination')
      expect(Array.isArray(data.containers)).toBe(true)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/containers', { method: 'GET' })
      expect(res.status).toBe(401)
    })

    it('returns 500 with containers error shape when list fails', async () => {
      vi.spyOn(containerEnrichment, 'enrichContainersForApi').mockRejectedValueOnce(
        new Error('enrichment failed'),
      )
      const res = await ctx.request('/api/containers')
      expect(res.status).toBe(500)
      const data = (await res.json()) as { error: string; details: string }
      expect(data.error).toBe('Failed to fetch containers')
      expect(data.details).toBe('enrichment failed')
      vi.restoreAllMocks()
    })

    it('logs the cause of a failed list to error_logs', async () => {
      vi.spyOn(containerEnrichment, 'enrichContainersForApi').mockRejectedValueOnce(
        new Error('enrichment failed'),
      )

      await ctx.request('/api/containers')

      await new Promise((resolve) => setTimeout(resolve, 50))
      const rows = await ctx.db.select().from(errorLogs).where(eq(errorLogs.message, 'Failed to fetch containers'))
      expect(rows).toHaveLength(1)
      expect(rows[0].stack).toContain('enrichment failed')
      vi.restoreAllMocks()
    })

    describe('tag_ids filter', () => {
      type ListResponse = {
        containers: Array<{ id: number }>
        pagination: { page: number; limit: number; total: number; totalPages: number }
      }

      async function containerTagged(unitId: number, specimenId: number, tagIds: number[]) {
        const container = await createTestStorageContainer(ctx.db, { unitId, specimenId })
        if (tagIds.length > 0) {
          await ctx.db
            .insert(storageContainerTag)
            .values(tagIds.map((tagId) => ({ storageContainerId: container.id, tagId })))
        }
        return container.id
      }

      async function list(query: string): Promise<ListResponse> {
        const res = await ctx.request(`/api/containers?${query}`)
        expect(res.status).toBe(200)
        return (await res.json()) as ListResponse
      }

      let red: number
      let blue: number
      let unused: number
      let redAndBlue: number[]
      let redOnly: number

      beforeEach(async () => {
        red = (await createTestTag(ctx.db, { name: 'red' })).id
        blue = (await createTestTag(ctx.db, { name: 'blue' })).id
        unused = (await createTestTag(ctx.db, { name: 'unused' })).id
        const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
        const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
        const testSpecimen = await createTestSpecimen(ctx.db, specimenType.id)
        redAndBlue = [
          await containerTagged(unit.id, testSpecimen.id, [red, blue]),
          await containerTagged(unit.id, testSpecimen.id, [red, blue]),
          await containerTagged(unit.id, testSpecimen.id, [red, blue]),
        ]
        redOnly = await containerTagged(unit.id, testSpecimen.id, [red])
        await containerTagged(unit.id, testSpecimen.id, [blue])
        await containerTagged(unit.id, testSpecimen.id, [])
      })

      it('lists Containers carrying the one selected Tag', async () => {
        const data = await list(`tag_ids=${red}&limit=10`)
        expect(data.containers.map((c) => c.id).sort((a, b) => a - b)).toEqual([...redAndBlue, redOnly])
        expect(data.pagination.total).toBe(4)
      })

      it('excludes Containers with only some of the selected Tags from the page and the total', async () => {
        const first = await list(`tag_ids=${red}&tag_ids=${blue}&limit=2&page=1`)
        const second = await list(`tag_ids=${red}&tag_ids=${blue}&limit=2&page=2`)
        expect([...first.containers, ...second.containers].map((c) => c.id)).toEqual(redAndBlue)
        expect(first.containers).toHaveLength(2)
        expect(first.pagination).toEqual({ page: 1, limit: 2, total: 3, totalPages: 2 })
        expect(second.pagination).toEqual({ page: 2, limit: 2, total: 3, totalPages: 2 })
      })

      it('returns an empty page when no Container carries every selected Tag', async () => {
        const data = await list(`tag_ids=${red}&tag_ids=${unused}&limit=2`)
        expect(data.containers).toEqual([])
        expect(data.pagination).toEqual({ page: 1, limit: 2, total: 0, totalPages: 0 })
      })
    })
  })

  describe('GET /api/containers bad input (#120)', () => {
    it.each([
      ['page', '99999999999999999999'],
      ['specimen_id', 'abc'],
      ['location_id', 'abc'],
      ['tag_ids', '1x'],
    ])('returns 400 for %s=%s', async (param, value) => {
      const res = await ctx.request(`/api/containers?${param}=${value}`)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain(param)
    })

    it('returns 400 when one of several tag_ids is not a number', async () => {
      const tagId = (await createTestTag(ctx.db, { name: 'red' })).id
      const res = await ctx.request(`/api/containers?tag_ids=${tagId}&tag_ids=red`)
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain('tag_ids')
    })
  })

  describe('GET /api/containers location_id filter', () => {
    it('lists only Containers stored at the Location or a Location under it', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const freezer = await createTestLocation(ctx.db, {
        name: 'Freezer A',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const shelf = await createTestLocation(ctx.db, { name: 'Shelf 1', parentId: freezer.id, canContainCollections: true })
      const elsewhere = await createTestLocation(ctx.db, {
        name: 'Freezer B',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const specimenId = (await createTestSpecimen(ctx.db, specimenType.id)).id
      const tubeIn = async (locationId: number, name: string) => {
        const cryoBox = await createTestCryovialBox(ctx.db, { name, locationId })
        const container = await createTestStorageContainer(ctx.db, { specimenId, unitId: unit.id })
        await createTestCryovialTube(ctx.db, { containerId: container.id, collectionId: cryoBox.id, barcode: `CV-${name}`, position: 'A1' })
        return container.id
      }
      const inFreezer = await tubeIn(freezer.id, 'F')
      const onShelf = await tubeIn(shelf.id, 'S')
      await tubeIn(elsewhere.id, 'E')
      await createTestStorageContainer(ctx.db, { specimenId, unitId: unit.id })

      const res = await ctx.request(`/api/containers?location_id=${freezer.id}&limit=50`)
      expect(res.status).toBe(200)
      const data = (await res.json()) as { containers: Array<{ id: number }>; pagination: { total: number } }
      expect(data.containers.map((c) => c.id).sort((a, b) => a - b)).toEqual([inFreezer, onShelf])
      expect(data.pagination.total).toBe(2)

      const shelfOnly = (await (await ctx.request(`/api/containers?location_id=${shelf.id}`)).json()) as {
        containers: Array<{ id: number }>
      }
      expect(shelfOnly.containers.map((c) => c.id)).toEqual([onShelf])
    })
  })

  describe('GET /api/containers custody filter', () => {
    it('defaults to all custody statuses and filters by explicit custody values', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const freezer = await createTestLocation(ctx.db, {
        name: 'Freezer Custody',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate Custody', locationId: freezer.id })
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const specimenId = (await createTestSpecimen(ctx.db, specimenType.id)).id

      const onSite = await createTestStorageContainer(ctx.db, { specimenId, unitId: unit.id })
      await createTestMicronixTube(ctx.db, {
        containerId: onSite.id,
        collectionId: plate.id,
        barcode: 'CUST-ON-1',
        position: 'A01',
      })
      const archived = await createTestArchivedContainer(ctx.db, {
        containerType: 'micronix_tube',
        barcode: 'CUST-ARCH-1',
        specimenId,
        unitId: unit.id,
        archiveReason: 'discarded',
      })

      const fetchIds = async (query = '') => {
        const res = await ctx.request(`/api/containers${query}`)
        expect(res.status).toBe(200)
        const data = (await res.json()) as {
          containers: Array<{ id: number }>
          pagination: { total: number }
        }
        return { ids: data.containers.map((c) => c.id).sort((a, b) => a - b), total: data.pagination.total }
      }

      expect(await fetchIds()).toEqual({ ids: [onSite.id, archived.id], total: 2 })
      expect(await fetchIds('?custody=on_site')).toEqual({ ids: [onSite.id], total: 1 })
      expect(await fetchIds('?custody=archived')).toEqual({ ids: [archived.id], total: 1 })
      expect(await fetchIds('?custody=on_site&custody=archived')).toEqual({ ids: [onSite.id, archived.id], total: 2 })
      expect(await fetchIds('?custody=on_site,archived')).toEqual({ ids: [onSite.id, archived.id], total: 2 })
      expect(await fetchIds('?custody[]=archived')).toEqual({ ids: [archived.id], total: 1 })
      expect(await fetchIds('?custody=off_site')).toEqual({ ids: [], total: 0 })
    })

    it('filters by off_site for Containers under an External Location', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const freezer = await createTestLocation(ctx.db, {
        name: 'Freezer Home',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const shipped = await createTestLocation(ctx.db, {
        name: 'Shipped',
        storageTypeId: String(storageType.id),
        isExternal: true,
        canContainCollections: true,
      })
      const homePlate = await createTestMicronixPlate(ctx.db, { name: 'Plate Home', locationId: freezer.id })
      const awayPlate = await createTestMicronixPlate(ctx.db, { name: 'Plate Away', locationId: shipped.id })
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const specimenId = (await createTestSpecimen(ctx.db, specimenType.id)).id
      const home = await createTestStorageContainer(ctx.db, { specimenId, unitId: unit.id })
      await createTestMicronixTube(ctx.db, { containerId: home.id, collectionId: homePlate.id, barcode: 'HOME-1', position: 'A01' })
      const away = await createTestStorageContainer(ctx.db, { specimenId, unitId: unit.id })
      await createTestMicronixTube(ctx.db, { containerId: away.id, collectionId: awayPlate.id, barcode: 'AWAY-1', position: 'A01' })

      const fetchIds = async (query: string) => {
        const res = await ctx.request(`/api/containers${query}`)
        expect(res.status).toBe(200)
        const data = (await res.json()) as { containers: Array<{ id: number }>; pagination: { total: number } }
        return { ids: data.containers.map((c) => c.id).sort((a, b) => a - b), total: data.pagination.total }
      }

      expect(await fetchIds('?custody=off_site')).toEqual({ ids: [away.id], total: 1 })
      expect(await fetchIds('?custody=on_site')).toEqual({ ids: [home.id], total: 1 })
      expect(await fetchIds('?custody=on_site,off_site')).toEqual({ ids: [home.id, away.id], total: 2 })
    })

    it('returns 400 for an invalid custody value', async () => {
      const res = await ctx.request('/api/containers?custody=unknown_status')
      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toContain('custody')
    })
  })

  describe('GET /api/containers/:id', () => {
    it('returns 404 for non-existent ID', async () => {
      const res = await ctx.request('/api/containers/99999')
      expect(res.status).toBe(404)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/containers/1', { method: 'GET' })
      expect(res.status).toBe(401)
    })

    it('returns omit-on-wire paper container detail', async () => {
      const now = utcNow()
      const testStorageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const testLocation = await createTestLocation(ctx.db, {
        name: `Paper Loc ${Date.now()}`,
        parentId: null,
        storageTypeId: String(testStorageType.id),
        canContainCollections: true,
      })
      const [b] = await ctx.db
        .insert(box)
        .values({ name: `BX-GET-${Date.now()}`, locationId: testLocation.id, created: now, lastUpdated: now })
        .returning()
      const [sh] = await ctx.db
        .insert(sheet)
        .values({ name: '2058121', boxId: b!.id, bagId: null, created: now, lastUpdated: now })
        .returning()
      const sp = await createTestSpecimen(ctx.db, (await createTestSpecimenType(ctx.db, { name: 'DBS' })).id)
      const testUnit = await createTestUnit(ctx.db, { symbol: 'spots', name: 'spots', category: 'count' })
      const [container] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: testUnit.id, totalQuantity: 1, remainingQuantity: 1, created: now, lastUpdated: now })
        .returning()
      await ctx.db.insert(paper).values({ id: container!.id, sheetId: sh!.id, sublabel: 'Spot-A' })

      const res = await ctx.request(`/api/containers/${container!.id}`)
      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        container: {
          containerType: string
          sublabel?: string
          collection?: Record<string, unknown>
        }
      }
      expect(data.container.containerType).toBe('paper')
      expect(data.container.sublabel).toBe('Spot-A')
      expect(data.container.collection).toEqual({ type: 'sheet', id: sh!.id, name: '2058121' })
      expect(data.container.collection).not.toHaveProperty('position')
      expect(data.container.collection).not.toHaveProperty('barcode')
    })

    it('returns 500 with container error shape when get fails', async () => {
      vi.spyOn(containerReadView, 'loadContainerReadViews').mockRejectedValueOnce(
        new Error('enrichment failed'),
      )
      const now = utcNow()
      const testStudy = await createTestStudy(ctx.db, { title: 'Err Study', shortCode: 'ERR' + Date.now() })
      const subj = await createTestStudySubject(ctx.db, { studyId: testStudy.id, name: 'S1' })
      const st = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      const [spec] = await ctx.db
        .insert(specimen)
        .values({ studySubjectId: subj.id, specimenTypeId: st.id, created: now, lastUpdated: now })
        .returning()
      const [container] = await ctx.db
        .insert(storageContainer)
        .values({
          specimenId: spec.id,
          unitId: unit.id,
          totalQuantity: 1,
          remainingQuantity: 1,
          created: now,
          lastUpdated: now,
        })
        .returning()

      const res = await ctx.request(`/api/containers/${container.id}`)
      expect(res.status).toBe(500)
      const data = (await res.json()) as { error: string; details: string }
      expect(data.error).toBe('Failed to fetch container')
      expect(data.details).toBe('enrichment failed')
      vi.restoreAllMocks()
    })
  })

  describe('PATCH /api/containers/:id', () => {
    let testLocation: Awaited<ReturnType<typeof createTestLocation>>
    let testUnit: Awaited<ReturnType<typeof createTestUnit>>
    let testSpecimenType: Awaited<ReturnType<typeof createTestSpecimenType>>

    beforeEach(async () => {
      const testStorageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      testLocation = await createTestLocation(ctx.db, {
        name: `Patch Loc ${Date.now()}`,
        parentId: null,
        storageTypeId: String(testStorageType.id),
        canContainCollections: true,
      })
      testUnit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      testSpecimenType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
    })

    it('updates cryovial_tube barcode', async () => {
      const now = utcNow()
      const [boxRecord] = await ctx.db
        .insert(cryovialBox)
        .values({ name: `BOX-PATCH-${Date.now()}`, locationId: testLocation.id, created: now, lastUpdated: now })
        .returning()
      const testStudy = await createTestStudy(ctx.db, { title: 'P Study', shortCode: 'PST' + Date.now() })
      const subj = await createTestStudySubject(ctx.db, { studyId: testStudy.id, name: 'S1' })
      const [spec] = await ctx.db
        .insert(specimen)
        .values({ studySubjectId: subj.id, specimenTypeId: testSpecimenType.id, created: now, lastUpdated: now })
        .returning()
      const [container] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: spec.id, unitId: testUnit.id, totalQuantity: 1, remainingQuantity: 1, created: now, lastUpdated: now })
        .returning()
      await ctx.db.insert(cryovialTube).values({ id: container.id, collectionId: boxRecord.id, barcode: 'OLD-CRYO', position: 'A01' })

      const res = await ctx.request(`/api/containers/${container.id}`, {
        method: 'PATCH',
        json: { barcode: 'NEW-CRYO-1' },
      })
      expect(res.status).toBe(200)
      const row = await ctx.db.select().from(cryovialTube).where(eq(cryovialTube.id, container.id)).get()
      expect(row?.barcode).toBe('NEW-CRYO-1')
    })

    it('clears the comment when it is emptied', async () => {
      const now = utcNow()
      const boxRecord = await createTestCryovialBox(ctx.db, { name: `BOX-CMT-${Date.now()}`, locationId: testLocation.id })
      const testStudy = await createTestStudy(ctx.db, { title: 'C Study', shortCode: 'CST' + Date.now() })
      const subj = await createTestStudySubject(ctx.db, { studyId: testStudy.id, name: 'S1' })
      const [spec] = await ctx.db
        .insert(specimen)
        .values({ studySubjectId: subj.id, specimenTypeId: testSpecimenType.id, created: now, lastUpdated: now })
        .returning()
      const [container] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: spec.id, unitId: testUnit.id, totalQuantity: 1, remainingQuantity: 1, comment: 'hemolyzed', created: now, lastUpdated: now })
        .returning()
      await createTestCryovialTube(ctx.db, { containerId: container.id, collectionId: boxRecord.id, barcode: 'CMT-1', position: 'A01' })

      const res = await ctx.request(`/api/containers/${container.id}`, { method: 'PATCH', json: { comment: '' } })

      expect(res.status).toBe(200)
      const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, container.id)).get()
      expect(row?.comment).toBeNull()
    })

    it.each(['Z99', 'hello world', 'b1'])('never writes a grid position, even %s', async (position) => {
      // Container edit sets no Grid position; a move changes it under the Grid position rule.
      const boxRecord = await createTestCryovialBox(ctx.db, { name: `BOX-POS-${Date.now()}`, locationId: testLocation.id })
      const container = await createTestStorageContainer(ctx.db, { unitId: testUnit.id })
      await createTestCryovialTube(ctx.db, { containerId: container.id, collectionId: boxRecord.id, barcode: 'POS-1', position: 'A01' })

      const res = await ctx.request(`/api/containers/${container.id}`, { method: 'PATCH', json: { comment: 'moved?', position } })

      expect(res.status).toBe(200)
      const row = await ctx.db.select().from(cryovialTube).where(eq(cryovialTube.id, container.id)).get()
      expect(row?.position).toBe('A01')
    })

    it('returns 400 when cryovial_tube barcode is already in use', async () => {
      const now = utcNow()
      const [boxRecord] = await ctx.db
        .insert(cryovialBox)
        .values({ name: `BOX-PATCH2-${Date.now()}`, locationId: testLocation.id, created: now, lastUpdated: now })
        .returning()
      const testStudy = await createTestStudy(ctx.db, { title: 'P2', shortCode: 'PS2' + Date.now() })
      const subj = await createTestStudySubject(ctx.db, { studyId: testStudy.id, name: 'S2' })

      const makeCryo = async (barcode: string, position: string) => {
        const [specimenRow] = await ctx.db
          .insert(specimen)
          .values({ studySubjectId: subj.id, specimenTypeId: testSpecimenType.id, created: now, lastUpdated: now })
          .returning()
        const [c] = await ctx.db
          .insert(storageContainer)
          .values({ specimenId: specimenRow.id, unitId: testUnit.id, totalQuantity: 1, remainingQuantity: 1, created: now, lastUpdated: now })
          .returning()
        await ctx.db.insert(cryovialTube).values({ id: c.id, collectionId: boxRecord.id, barcode, position })
        return c.id
      }

      await makeCryo('TAKEN-BC', 'A01')
      const id2 = await makeCryo('OTHER-BC', 'A02')

      const res = await ctx.request(`/api/containers/${id2}`, {
        method: 'PATCH',
        json: { barcode: 'TAKEN-BC' },
      })
      expect(res.status).toBe(400)
      const j = (await res.json()) as { error: string }
      expect(j.error).toContain('already in use')
    })

    it('returns 400 when setting micronix_tube barcode to null', async () => {
      const now = utcNow()
      const [plate] = await ctx.db
        .insert(micronixPlate)
        .values({ name: `PL-${Date.now()}`, locationId: testLocation.id, created: now, lastUpdated: now, barcode: null })
        .returning()
      const sp = await createTestSpecimen(ctx.db, testSpecimenType.id)
      const [container] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: testUnit.id, totalQuantity: 1, remainingQuantity: 1, created: now, lastUpdated: now })
        .returning()
      await ctx.db.insert(micronixTube).values({ id: container.id, collectionId: plate.id, barcode: 'MX-1', position: 'A01' })

      const res = await ctx.request(`/api/containers/${container.id}`, {
        method: 'PATCH',
        json: { barcode: null },
      })
      expect(res.status).toBe(400)
      const j = (await res.json()) as { error: string }
      expect(j.error).toMatch(/cleared|Micronix/i)
    })

    it('returns 400 when static_well has barcode in body', async () => {
      const now = utcNow()
      const [plate] = await ctx.db
        .insert(micronixPlate)
        .values({ name: `PL2-${Date.now()}`, locationId: testLocation.id, created: now, lastUpdated: now, barcode: null })
        .returning()
      const sp = await createTestSpecimen(ctx.db, testSpecimenType.id)
      const [container] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: testUnit.id, totalQuantity: 1, remainingQuantity: 1, created: now, lastUpdated: now })
        .returning()
      await ctx.db.insert(staticWell).values({ id: container.id, collectionId: plate.id, position: 'A01' })

      const res = await ctx.request(`/api/containers/${container.id}`, {
        method: 'PATCH',
        json: { barcode: 'Nope' },
      })
      expect(res.status).toBe(400)
    })

    it('updates paper sublabel', async () => {
      const now = utcNow()
      const [b] = await ctx.db
        .insert(box)
        .values({ name: `BX-${Date.now()}`, locationId: testLocation.id, created: now, lastUpdated: now })
        .returning()
      const [sh] = await ctx.db
        .insert(sheet)
        .values({ name: 'S1', boxId: b.id, bagId: null, created: now, lastUpdated: now })
        .returning()
      const sp = await createTestSpecimen(ctx.db, testSpecimenType.id)
      const [container] = await ctx.db
        .insert(storageContainer)
        .values({ specimenId: sp.id, unitId: testUnit.id, totalQuantity: 1, remainingQuantity: 1, created: now, lastUpdated: now })
        .returning()
      await ctx.db.insert(paper).values({ id: container.id, sheetId: sh.id, sublabel: 'P-OLD' })

      const res = await ctx.request(`/api/containers/${container.id}`, {
        method: 'PATCH',
        json: { sublabel: 'P-NEW' },
      })
      expect(res.status).toBe(200)
      const row = await ctx.db.select().from(paper).where(eq(paper.id, container.id)).get()
      expect(row?.sublabel).toBe('P-NEW')
    })
  })
  describe('PATCH /api/containers/:id saves every change or none', () => {
    let unitId: number
    let specimenId: number
    let locationId: number
    let keepTagId: number
    let otherTagId: number

    beforeEach(async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const location = await createTestLocation(ctx.db, {
        name: 'Atomic Loc',
        parentId: null,
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      locationId = location.id
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      unitId = unit.id
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      specimenId = (await createTestSpecimen(ctx.db, specimenType.id)).id
      keepTagId = (await createTestTag(ctx.db, { name: 'keep' })).id
      otherTagId = (await createTestTag(ctx.db, { name: 'other' })).id
    })

    /** A Container with comment 'original', quantity 1 and the 'keep' Tag. */
    async function seedContainer() {
      const container = await createTestStorageContainer(ctx.db, { specimenId, unitId })
      await ctx.db.update(storageContainer).set({ comment: 'original' }).where(eq(storageContainer.id, container.id))
      await createTestContainerTags(ctx.db, container.id, [keepTagId])
      return container.id
    }

    async function seedMicronix(barcode: string, position: string) {
      const plate = await createTestMicronixPlate(ctx.db, { name: `PL-${barcode}`, locationId })
      const id = await seedContainer()
      await createTestMicronixTube(ctx.db, { containerId: id, collectionId: plate.id, barcode, position })
      return id
    }

    async function seedCryovial(barcode: string, position: string) {
      const cryoBox = await createTestCryovialBox(ctx.db, { name: `BOX-${barcode}-${position}`, locationId })
      const id = await seedContainer()
      await createTestCryovialTube(ctx.db, { containerId: id, collectionId: cryoBox.id, barcode, position })
      return id
    }

    async function seedPaper(sublabel: string) {
      const boxRecord = await createTestBox(ctx.db, { name: `BX-${sublabel}`, locationId })
      const sheetRecord = await createTestSheet(ctx.db, { name: 'S1', boxId: boxRecord.id })
      const id = await seedContainer()
      await createTestPaper(ctx.db, { containerId: id, sheetId: sheetRecord.id, sublabel })
      return id
    }

    async function tagIdsOf(id: number) {
      const rows = await ctx.db
        .select({ tagId: storageContainerTag.tagId })
        .from(storageContainerTag)
        .where(eq(storageContainerTag.storageContainerId, id))
      return rows.map((row) => row.tagId).sort()
    }

    async function expectUnchanged(id: number) {
      const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
      expect(row?.comment).toBe('original')
      expect(row?.remainingQuantity).toBe(1)
      expect(await tagIdsOf(id)).toEqual([keepTagId])
    }

    it('saves one Tag when the same Tag is sent twice', async () => {
      const id = await seedMicronix('MX-DUP', 'A01')

      const res = await ctx.request(`/api/containers/${id}`, { method: 'PATCH', json: { tagIds: [otherTagId, otherTagId] } })

      expect(res.status).toBe(200)
      expect(await tagIdsOf(id)).toEqual([otherTagId])
      const body = (await res.json()) as { container: { tags?: Array<{ id: number }> } }
      expect(body.container.tags?.map((t) => t.id)).toEqual([otherTagId])
    })

    it('returns 400 for an unknown unit on a Container whose type is unknown and leaves it unchanged', async () => {
      const id = await seedContainer()

      const res = await ctx.request(`/api/containers/${id}`, { method: 'PATCH', json: { unitId: 999999, comment: 'changed' } })

      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe('Unknown unit id: 999999')
      await expectUnchanged(id)
      const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
      expect(row?.unitId).toBe(unitId)
    })

    it('returns 400 for an unknown Tag and leaves the Container unchanged', async () => {
      const id = await seedMicronix('MX-UNK', 'A01')

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { comment: 'changed', remainingQuantity: 0.5, tagIds: [otherTagId, 9999] },
      })

      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string; errorCode: string }
      expect(body.error).toBe('Unknown tag id: 9999')
      expect(body.errorCode).toBe('VALIDATION_ERROR')
      await expectUnchanged(id)
    })

    it('returns 400 for a barcode already in use and leaves quantity, comment and Tags unchanged', async () => {
      await seedMicronix('MX-TAKEN', 'A01')
      const id = await seedMicronix('MX-MINE', 'A01')

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { comment: 'changed', remainingQuantity: 0.5, tagIds: [otherTagId], barcode: 'MX-TAKEN' },
      })

      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe("Barcode 'MX-TAKEN' is already in use")
      await expectUnchanged(id)
      const tube = await ctx.db.select().from(micronixTube).where(eq(micronixTube.id, id)).get()
      expect(tube?.barcode).toBe('MX-MINE')
    })

    it('rolls back every change when the barcode write itself fails', async () => {
      await seedMicronix('MX-RACE', 'A01')
      const id = await seedMicronix('MX-SELF', 'A01')
      // The check misses the conflict (as when another request takes the barcode first), so the
      // UNIQUE constraint fails on the last write of the edit.
      vi.spyOn(identifierResolution, 'findTubesUsingBarcode').mockResolvedValue([])

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { comment: 'changed', remainingQuantity: 0.5, tagIds: [otherTagId], barcode: 'MX-RACE' },
      })

      expect(res.status).toBe(409)
      expect(((await res.json()) as { errorCode: string }).errorCode).toBe('CONFLICT')
      await expectUnchanged(id)
    })

    it('saves a Container whose unchanged barcode other tubes already share', async () => {
      await seedCryovial('NA', 'A01')
      const id = await seedCryovial('NA', 'A02')

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { comment: 'changed', barcode: 'NA' },
      })

      expect(res.status).toBe(200)
      const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
      expect(row?.comment).toBe('changed')
    })

    it('returns 400 for a barcode another tube type has in a different case and leaves the Container unchanged', async () => {
      const takenBy = await seedCryovial('CV-1', 'A01')
      const id = await seedMicronix('MX-OWN', 'A01')

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { comment: 'changed', remainingQuantity: 0.5, tagIds: [otherTagId], barcode: 'cv-1' },
      })

      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        error: "Barcode 'cv-1' is already in use as 'CV-1'",
        details: { containerIds: [takenBy] },
      })
      await expectUnchanged(id)
      const tube = await ctx.db.select().from(micronixTube).where(eq(micronixTube.id, id)).get()
      expect(tube?.barcode).toBe('MX-OWN')
    })

    it('returns 400 naming the Archived container that keeps a barcode', async () => {
      const archived = await createTestArchivedContainer(ctx.db, { containerType: 'micronix_tube', barcode: 'MX-ARCH', specimenId, unitId })
      const id = await seedMicronix('MX-MINE', 'A01')

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { comment: 'changed', barcode: 'MX-ARCH' },
      })

      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        error: `Barcode 'MX-ARCH' is already in use by archived Container ${archived.id}`,
        details: { containerIds: [archived.id] },
      })
      await expectUnchanged(id)
    })

    it('returns 400 naming the Archived paper that keeps a sublabel', async () => {
      const archived = await createTestArchivedContainer(ctx.db, { containerType: 'paper', sublabel: 'SPOT-ARCH', specimenId, unitId })
      const id = await seedPaper('SPOT-MINE')

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { sublabel: 'SPOT-ARCH' },
      })

      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe(
        `Sublabel 'SPOT-ARCH' is already in use by archived Container ${archived.id}`,
      )
    })

    it('returns 400 for a Paper sublabel already in use and leaves the Container unchanged', async () => {
      await seedPaper('SPOT-TAKEN')
      const id = await seedPaper('SPOT-MINE')

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { comment: 'changed', remainingQuantity: 0.5, tagIds: [otherTagId], sublabel: 'SPOT-TAKEN' },
      })

      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe("Sublabel 'SPOT-TAKEN' is already in use")
      await expectUnchanged(id)
      const row = await ctx.db.select().from(paper).where(eq(paper.id, id)).get()
      expect(row?.sublabel).toBe('SPOT-MINE')
    })

    it('returns 400 when a Paper Container is sent a barcode and leaves it unchanged', async () => {
      const id = await seedPaper('SPOT-BC')

      const res = await ctx.request(`/api/containers/${id}`, {
        method: 'PATCH',
        json: { comment: 'changed', tagIds: [otherTagId], barcode: 'SPOT-NEW' },
      })

      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe(
        'Paper containers use sublabel for spot identifiers, not barcode',
      )
      await expectUnchanged(id)
    })

    it('returns 400 for an invalid body through the standard handler', async () => {
      const id = await seedMicronix('MX-ZOD', 'A01')

      const res = await ctx.request(`/api/containers/${id}`, { method: 'PATCH', json: { tagIds: ['one'] } })

      expect(res.status).toBe(400)
      expect(((await res.json()) as { errorCode: string }).errorCode).toBe('VALIDATION_ERROR')
      await expectUnchanged(id)
    })

    it('returns 404 for a Container that does not exist', async () => {
      const res = await ctx.request('/api/containers/999999', { method: 'PATCH', json: { comment: 'x' } })

      expect(res.status).toBe(404)
      expect(((await res.json()) as { errorCode: string }).errorCode).toBe('NOT_FOUND')
    })

    it('logs a server error to error_logs through the standard handler', async () => {
      const id = await seedMicronix('MX-500', 'A01')
      vi.spyOn(containerEnrichment, 'enrichContainerForApi').mockRejectedValueOnce(new Error('enrichment failed'))
      const logsBefore = await ctx.db.select().from(errorLogs)

      const res = await ctx.request(`/api/containers/${id}`, { method: 'PATCH', json: { comment: 'changed' } })

      expect(res.status).toBe(500)
      const body = (await res.json()) as { error: string; errorCode: string }
      expect(body.error).toBe('enrichment failed')
      // The handler writes the log without awaiting it.
      await new Promise((resolve) => setTimeout(resolve, 50))
      const logsAfter = await ctx.db.select().from(errorLogs)
      expect(logsAfter.length).toBe(logsBefore.length + 1)
      expect(logsAfter.at(-1)?.message).toBe('enrichment failed')
    })
  })

  describe('PATCH /api/containers/:id keeps remaining quantity within bounds', () => {
    /** A Container with total 10 and remaining 4. */
    async function seedQuantityContainer() {
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const specimenId = (await createTestSpecimen(ctx.db, specimenType.id)).id
      const container = await createTestStorageContainer(ctx.db, { specimenId })
      await ctx.db
        .update(storageContainer)
        .set({ totalQuantity: 10, remainingQuantity: 4, comment: 'original' })
        .where(eq(storageContainer.id, container.id))
      return container.id
    }

    async function remainingOf(id: number) {
      return (await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, id)).get())?.remainingQuantity
    }

    it('returns 400 for a negative remaining quantity and leaves the Container unchanged', async () => {
      const id = await seedQuantityContainer()

      const res = await ctx.request(`/api/containers/${id}`, { method: 'PATCH', json: { comment: 'changed', remainingQuantity: -5 } })

      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string; errorCode: string }
      expect(body.errorCode).toBe('VALIDATION_ERROR')
      expect(body.error).toBe('Remaining quantity must be 0 or more (got -5).')
      expect(await remainingOf(id)).toBe(4)
      const row = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, id)).get()
      expect(row?.comment).toBe('original')
    })

    it('returns 400 for a remaining quantity greater than total', async () => {
      const id = await seedQuantityContainer()

      const res = await ctx.request(`/api/containers/${id}`, { method: 'PATCH', json: { remainingQuantity: 1e9 } })

      expect(res.status).toBe(400)
      expect(((await res.json()) as { error: string }).error).toBe(
        'Remaining quantity (1000000000) cannot exceed total quantity (10).',
      )
      expect(await remainingOf(id)).toBe(4)
    })

    it('saves a remaining quantity of 0 and one equal to total', async () => {
      const id = await seedQuantityContainer()

      const zero = await ctx.request(`/api/containers/${id}`, { method: 'PATCH', json: { remainingQuantity: 0 } })
      expect(zero.status).toBe(200)
      expect(await remainingOf(id)).toBe(0)

      const full = await ctx.request(`/api/containers/${id}`, { method: 'PATCH', json: { remainingQuantity: 10 } })
      expect(full.status).toBe(200)
      expect(await remainingOf(id)).toBe(10)
    })
  })

  describe('POST /api/containers/:id/tags error logging', () => {
    it('routes unexpected 500 errors through handleRouteError and logs them to error_logs', async () => {
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const spec = await createTestSpecimen(ctx.db, specimenType.id)
      const container = await createTestStorageContainer(ctx.db, { specimenId: spec.id })
      const tagRow = await createTestTag(ctx.db, { name: 'Hold' })
      // Trigger a database error on insert so the outer catch runs.
      ctx.sqlite.exec('DROP TABLE storage_container_tag')

      const res = await ctx.request(`/api/containers/${container.id}/tags`, {
        method: 'POST',
        json: { tagId: tagRow.id },
      })

      expect(res.status).toBe(500)
      await new Promise((resolve) => setTimeout(resolve, 50))
      const rows = await ctx.db.select().from(errorLogs)
      expect(rows.some((row) => row.level === 'error' && row.message.includes('storage_container_tag'))).toBe(true)
    })
  })
})
