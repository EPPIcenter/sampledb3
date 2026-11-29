import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  activityEvents,
  activityEventTargets,
  bag,
  box,
  containerTypeUnit,
  cryovialBox,
  location,
  micronixPlate,
  sheet,
  specimen,
  specimenTypeContainerType,
  storageContainer,
  studySubject,
  users,
} from '../../db/schema'
import {
  DEFERRED_ACTIVITY_MCP_TOOLS,
  DEFERRED_ACTIVITY_ROUTES,
} from '../../lib/activity/guard'
import { setContainerDefaults } from '../../lib/settings'
import { checkSpecimenRegistration, registerSpecimens } from '../../lib/specimen-registration'
import { createCollectionsRoutes } from '../../routes/collections'
import { createImportsRoutes } from '../../routes/imports'
import { createLocationsRoutes } from '../../routes/locations'
import { createSpecimensRoutes } from '../../routes/specimens'
import { createSubjectsRoutes } from '../../routes/subjects'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../helpers/authenticated-route-test'
import {
  createTestBag,
  createTestBox,
  createTestCryovialBox,
  createTestLocation,
  createTestMicronixPlate,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageType,
  createTestStudy,
  createTestStudySubject,
  createTestUnit,
} from '../helpers/factories'
import { setupMcpTest, type McpTestContext } from '../helpers/mcp-test-client'
import { utcNow } from '../../lib/datetime'

const TEST_ORIGIN = 'https://sampledb.lab.org'

function parseToolJson(result: {
  content: Array<{ type: string; text?: string }>
}): Record<string, unknown> {
  const first = result.content[0]
  if (!first || first.type !== 'text' || !first.text) {
    throw new Error('Expected text content from MCP tool')
  }
  return JSON.parse(first.text) as Record<string, unknown>
}

async function uploadCsvToLink(
  app: McpTestContext['app'],
  uploadUrl: string,
  csv: string,
): Promise<Response> {
  const path = new URL(uploadUrl).pathname
  return app.request(path, {
    method: 'PUT',
    headers: { 'Content-Type': 'text/csv; charset=utf-8' },
    body: csv,
  })
}

async function getEvents(db: AuthenticatedRouteTestContext['db']) {
  return db.select().from(activityEvents).all()
}

async function getTargets(db: AuthenticatedRouteTestContext['db'], eventId?: number) {
  if (eventId === undefined) {
    return db.select().from(activityEventTargets).all()
  }
  return db
    .select()
    .from(activityEventTargets)
    .where(eq(activityEventTargets.eventId, eventId))
    .all()
}

describe('Activity events for imports, moves, single Specimen registration, and Locations (#170)', () => {
  let ctx: AuthenticatedRouteTestContext
  let actorId: number
  let storageTypeId: number
  let locationAId: number
  let locationBId: number
  let study1Id: number
  let study2Id: number
  let bloodTypeId: number
  let dbsTypeId: number
  let existingPlateId: number
  let targetPlateId: number
  let existingCryoBoxId: number
  let targetCryoBoxId: number
  let existingBoxId: number
  let targetBoxId: number
  let targetBagId: number

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: { email: 'maya@lab.org', name: 'Maya Lin', password: 'password123', role: 'member' },
      settings: { pagination: true },
      mount: (app, { db, sqlite }) => {
        app.route('/api/imports', createImportsRoutes(db))
        app.route('/api/specimens', createSpecimensRoutes(db))
        app.route('/api/subjects', createSubjectsRoutes(db))
        app.route('/api/collections', createCollectionsRoutes(db))
        app.route('/api/locations', createLocationsRoutes(db, sqlite))
      },
    })

    const userRow = await ctx.db.select().from(users).where(eq(users.email, 'maya@lab.org')).get()
    actorId = userRow!.id

    const st = await createTestStorageType(ctx.db, { name: 'Freezer' })
    storageTypeId = st.id
    const locA = await createTestLocation(ctx.db, {
      name: 'Freezer 1',
      storageTypeId: String(st.id),
      canContainCollections: true,
    })
    locationAId = locA.id
    const locB = await createTestLocation(ctx.db, {
      name: 'Freezer 2',
      storageTypeId: String(st.id),
      canContainCollections: true,
    })
    locationBId = locB.id

    const s1 = await createTestStudy(ctx.db, { title: 'Malaria Cohort', shortCode: 'MAL-01' })
    study1Id = s1.id
    const s2 = await createTestStudy(ctx.db, { title: 'Dengue Cohort', shortCode: 'DEN-02' })
    study2Id = s2.id

    const ulUnit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
    const spotsUnit = await createTestUnit(ctx.db, { symbol: 'spots', name: 'Spots', category: 'count' })

    const blood = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
    bloodTypeId = blood.id
    const dbs = await createTestSpecimenType(ctx.db, { name: 'DBS' })
    dbsTypeId = dbs.id

    await ctx.db.insert(containerTypeUnit).values([
      { containerType: 'micronix_tube', unitId: ulUnit.id },
      { containerType: 'cryovial_tube', unitId: ulUnit.id },
      { containerType: 'static_well', unitId: ulUnit.id },
      { containerType: 'paper', unitId: spotsUnit.id },
    ])

    await ctx.db.insert(specimenTypeContainerType).values([
      { specimenTypeId: blood.id, containerType: 'micronix_tube' },
      { specimenTypeId: blood.id, containerType: 'cryovial_tube' },
      { specimenTypeId: blood.id, containerType: 'static_well' },
      { specimenTypeId: dbs.id, containerType: 'paper' },
    ])

    await setContainerDefaults(ctx.db, {
      micronix_tube: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
      cryovial_tube: { totalQuantity: 500, remainingQuantity: 500, defaultUnitSymbol: 'uL' },
      static_well: { totalQuantity: 50, remainingQuantity: 50, defaultUnitSymbol: 'uL' },
      paper: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'spots' },
    })

    const plateA = await createTestMicronixPlate(ctx.db, { name: 'Plate-A', locationId: locationAId })
    existingPlateId = plateA.id
    const plateB = await createTestMicronixPlate(ctx.db, { name: 'Plate-B', locationId: locationAId })
    targetPlateId = plateB.id

    const cryoA = await createTestCryovialBox(ctx.db, { name: 'Cryo-A', locationId: locationAId })
    existingCryoBoxId = cryoA.id
    const cryoB = await createTestCryovialBox(ctx.db, { name: 'Cryo-B', locationId: locationAId })
    targetCryoBoxId = cryoB.id

    const boxA = await createTestBox(ctx.db, { name: 'Box-A', locationId: locationAId })
    existingBoxId = boxA.id
    const boxB = await createTestBox(ctx.db, { name: 'Box-B', locationId: locationAId })
    targetBoxId = boxB.id
    const bagA = await createTestBag(ctx.db, { name: 'Bag-A', locationId: locationAId })
    targetBagId = bagA.id
  })

  afterEach(() => {
    ctx.cleanup()
  })

  describe('deferred route and MCP tool lists', () => {
    it('removes all #170 HTTP routes and MCP tools from the deferred lists', () => {
      const deferredRouteKeys = new Set(DEFERRED_ACTIVITY_ROUTES.map((r) => `${r.method} ${r.path}`))
      for (const expectedRemoved of [
        'POST /api/imports/bulk-combined',
        'POST /api/specimens/bulk',
        'POST /api/subjects/bulk',
        'POST /api/subjects/with-specimens',
        'POST /api/specimens',
        'POST /api/specimens/:id/containers',
        'POST /api/collections/containers/move',
        'POST /api/collections/move',
        'POST /api/collections/sheets/move',
        'POST /api/locations',
      ]) {
        expect(deferredRouteKeys.has(expectedRemoved)).toBe(false)
      }

      // Routes belonging to #172 remain deferred
      expect(deferredRouteKeys.has('POST /api/imports/derivations-csv')).toBe(true)
      expect(deferredRouteKeys.has('PUT /api/locations/:id')).toBe(true)
      expect(deferredRouteKeys.has('DELETE /api/locations/:id')).toBe(true)

      expect(DEFERRED_ACTIVITY_MCP_TOOLS).not.toContain('import')
      expect(DEFERRED_ACTIVITY_MCP_TOOLS).not.toContain('create_location')
    })
  })

  describe('Imports (web)', () => {
    it('records one import.bulk_combined event for a full_file import with counts, fileName, and all links', async () => {
      const existingSubj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'SUBJ-EXIST' })
      const existingSpec = await createTestSpecimen(ctx.db, bloodTypeId, {
        studySubjectId: existingSubj.id,
        collectionDate: '2025-01-10',
      })

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          atomicMode: 'full_file',
          fileName: 'batch-jan.csv',
          subjects: [
            {
              subjectName: 'SUBJ-EXIST',
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-01-10',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'BC-101',
                    collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A01' },
                  },
                },
              ],
            },
            {
              subjectName: 'SUBJ-NEW',
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-01-11',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'BC-102',
                    collection: {
                      type: 'micronix_plate',
                      name: 'Plate-NEW',
                      locationId: locationAId,
                      position: 'A02',
                    },
                  },
                },
              ],
            },
          ],
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        results: Array<{
          subject: { id: number }
          specimens: Array<{ specimen: { id: number }; containerId?: number }>
        }>
      }

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('import.bulk_combined')
      expect(evt.category).toBe('import')
      expect(evt.outcome).toBe('succeeded')
      expect(evt.actorType).toBe('user')
      expect(evt.actorUserId).toBe(actorId)
      expect(evt.actorName).toBe('Maya Lin')
      expect(evt.actorRole).toBe('member')
      expect(evt.channel).toBe('web')
      expect(evt.targetType).toBe('study')
      expect(evt.targetId).toBe(String(study1Id))
      expect(evt.targetLabel).toBe('MAL-01')

      const newPlate = await ctx.db
        .select()
        .from(micronixPlate)
        .where(eq(micronixPlate.name, 'Plate-NEW'))
        .get()
      expect(newPlate).toBeDefined()

      expect(evt.summary).toEqual({
        atomicMode: 'full_file',
        containerType: 'micronix_tube',
        studyShortCodes: ['MAL-01'],
        subjectsCreated: 1,
        subjectsReused: 1,
        subjectsUpdated: 1,
        specimensCreated: 1,
        specimensReused: 1,
        containersCreated: 2,
        collectionsCreated: [{ type: 'micronix_plate', id: newPlate!.id, name: 'Plate-NEW' }],
        fileName: 'batch-jan.csv',
      })

      const newSubjId = body.results[1]!.subject.id
      const newSpecId = body.results[1]!.specimens[0]!.specimen.id
      const c1Id = body.results[0]!.specimens[0]!.containerId!
      const c2Id = body.results[1]!.specimens[0]!.containerId!

      const targets = await getTargets(ctx.db, evt.id)
      const targetPairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(targetPairs).toContain(`study:${study1Id}:study`)
      expect(targetPairs).toContain(`subject:${existingSubj.id}:subject`)
      expect(targetPairs).toContain(`subject:${newSubjId}:created`)
      expect(targetPairs).toContain(`specimen:${existingSpec.id}:specimen`)
      expect(targetPairs).toContain(`specimen:${newSpecId}:created`)
      expect(targetPairs).toContain(`container:${c1Id}:created`)
      expect(targetPairs).toContain(`container:${c2Id}:created`)
      expect(targetPairs).toContain(`micronix_plate:${existingPlateId}:target_collection`)
      expect(targetPairs).toContain(`micronix_plate:${newPlate!.id}:created`)
    })

    it('records one partial event for per_subject import with some failing subjects and links only committed records', async () => {
      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          atomicMode: 'per_subject',
          fileName: 'partial-batch.csv',
          subjects: [
            {
              subjectName: 'GOOD-1',
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-02-01',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'BC-P1',
                    collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A01' },
                  },
                },
              ],
            },
            {
              subjectName: 'BAD-2',
              specimens: [
                {
                  specimenTypeName: 'Unknown Specimen Type',
                  collectionDate: '2025-02-02',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'BC-P2-FAIL',
                    collection: {
                      type: 'micronix_plate',
                      name: 'Plate-ROLLED-BACK',
                      locationId: locationAId,
                      position: 'A02',
                    },
                  },
                },
              ],
            },
            {
              subjectName: 'GOOD-3',
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-02-03',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'BC-P3',
                    collection: {
                      type: 'micronix_plate',
                      name: 'Plate-GOOD-3',
                      locationId: locationAId,
                      position: 'A03',
                    },
                  },
                },
              ],
            },
          ],
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        results: Array<{
          subject: { id: number; name: string }
          specimens: Array<{ specimen: { id: number }; containerId?: number }>
        }>
        errors?: Array<{ index: number; error: string }>
      }
      expect(body.results).toHaveLength(2)
      expect(body.errors).toHaveLength(1)

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('import.bulk_combined')
      expect(evt.outcome).toBe('partial')

      const goodPlate = await ctx.db
        .select()
        .from(micronixPlate)
        .where(eq(micronixPlate.name, 'Plate-GOOD-3'))
        .get()
      expect(goodPlate).toBeDefined()

      const rolledBackPlate = await ctx.db
        .select()
        .from(micronixPlate)
        .where(eq(micronixPlate.name, 'Plate-ROLLED-BACK'))
        .get()
      expect(rolledBackPlate).toBeUndefined()

      expect(evt.summary).toMatchObject({
        atomicMode: 'per_subject',
        containerType: 'micronix_tube',
        studyShortCodes: ['MAL-01'],
        subjectsCreated: 2,
        specimensCreated: 2,
        containersCreated: 2,
        failedSubjectsCount: 1,
        fileName: 'partial-batch.csv',
        collectionsCreated: [{ type: 'micronix_plate', id: goodPlate!.id, name: 'Plate-GOOD-3' }],
      })

      const targets = await getTargets(ctx.db, evt.id)
      const subjectTargets = targets.filter((t) => t.entityType === 'subject')
      const specimenTargets = targets.filter((t) => t.entityType === 'specimen')
      const containerTargets = targets.filter((t) => t.entityType === 'container')
      expect(subjectTargets.map((t) => Number(t.entityId)).sort()).toEqual(
        body.results.map((r) => r.subject.id).sort(),
      )
      expect(specimenTargets.map((t) => Number(t.entityId)).sort()).toEqual(
        body.results.map((r) => r.specimens[0]!.specimen.id).sort(),
      )
      expect(containerTargets.map((t) => Number(t.entityId)).sort()).toEqual(
        body.results.map((r) => r.specimens[0]!.containerId!).sort(),
      )
    })

    it('records no event when full_file bulk combined import fails', async () => {
      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'FAIL-SUBJ',
              specimens: [{ specimenTypeName: 'Nonexistent' }],
            },
          ],
        },
      })
      expect(res.status).toBe(400)
      expect(await getEvents(ctx.db)).toHaveLength(0)
      expect(await getTargets(ctx.db)).toHaveLength(0)
    })

    it('records one import.specimens_bulk event for POST /api/specimens/bulk', async () => {
      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'SPEC-BULK-S1' })
      const res = await ctx.request('/api/specimens/bulk', {
        method: 'POST',
        json: {
          fileName: 'specimens-feb.csv',
          specimens: [
            {
              sourceType: 'subject',
              studyShortCode: 'MAL-01',
              subjectName: 'SPEC-BULK-S1',
              specimenTypeName: 'Whole Blood',
              collectionDate: '2025-02-10',
              container: {
                containerType: 'micronix_tube',
                barcode: 'SB-001',
                collection: { type: 'micronix_plate', name: 'Plate-A', position: 'B01' },
              },
            },
            {
              sourceType: 'subject',
              studyShortCode: 'MAL-01',
              subjectName: 'SPEC-BULK-S1',
              specimenTypeName: 'Whole Blood',
              collectionDate: '2025-02-11',
              container: {
                containerType: 'micronix_tube',
                barcode: 'SB-002',
                collection: {
                  type: 'micronix_plate',
                  name: 'Plate-SB-NEW',
                  locationId: locationAId,
                  position: 'B02',
                },
              },
            },
          ],
        },
      })
      expect(res.status).toBe(201)

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('import.specimens_bulk')
      expect(evt.category).toBe('import')
      expect(evt.targetType).toBe('study')
      expect(evt.targetId).toBe(String(study1Id))
      expect(evt.targetLabel).toBe('MAL-01')

      const newPlate = await ctx.db
        .select()
        .from(micronixPlate)
        .where(eq(micronixPlate.name, 'Plate-SB-NEW'))
        .get()
      expect(evt.summary).toEqual({
        studyShortCode: 'MAL-01',
        studyShortCodes: ['MAL-01'],
        containerType: 'micronix_tube',
        specimensCreated: 2,
        specimensReused: 0,
        containersCreated: 2,
        collectionsCreated: [{ type: 'micronix_plate', id: newPlate!.id, name: 'Plate-SB-NEW' }],
        fileName: 'specimens-feb.csv',
      })

      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`study:${study1Id}:study`)
      expect(pairs).toContain(`subject:${subj.id}:subject`)
      expect(pairs).toContain(`micronix_plate:${existingPlateId}:target_collection`)
      expect(pairs).toContain(`micronix_plate:${newPlate!.id}:created`)
      expect(targets.filter((t) => t.entityType === 'specimen' && t.relation === 'created')).toHaveLength(2)
      expect(targets.filter((t) => t.entityType === 'container' && t.relation === 'created')).toHaveLength(2)
    })

    it('records one import.subjects_bulk event for POST /api/subjects/bulk', async () => {
      const res = await ctx.request('/api/subjects/bulk', {
        method: 'POST',
        json: {
          fileName: 'subjects-batch.csv',
          subjects: [
            { studyShortCode: 'MAL-01', name: 'SUBJ-A' },
            { studyShortCode: 'DEN-02', name: 'SUBJ-B' },
          ],
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { subjects: Array<{ id: number }> }

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('import.subjects_bulk')
      expect(evt.category).toBe('import')
      expect(evt.summary).toEqual({
        studyShortCodes: ['DEN-02', 'MAL-01'],
        subjectsCreated: 2,
        fileName: 'subjects-batch.csv',
      })

      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`study:${study1Id}:study`)
      expect(pairs).toContain(`study:${study2Id}:study`)
      expect(pairs).toContain(`subject:${body.subjects[0]!.id}:created`)
      expect(pairs).toContain(`subject:${body.subjects[1]!.id}:created`)
    })

    it('records one import.subjects_with_specimens event for POST /api/subjects/with-specimens', async () => {
      const res = await ctx.request('/api/subjects/with-specimens', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          subjectName: 'ONE-SUBJ-1',
          newSubjectOnly: true,
          specimens: [
            {
              specimenTypeName: 'Whole Blood',
              collectionDate: '2025-03-01',
              container: {
                containerType: 'micronix_tube',
                barcode: 'WS-001',
                collection: { type: 'micronix_plate', name: 'Plate-A', position: 'C01' },
              },
            },
          ],
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        subject: { id: number }
        specimens: Array<{ id: number; containerId?: number }>
      }

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('import.subjects_with_specimens')
      expect(evt.category).toBe('import')
      expect(evt.targetType).toBe('subject')
      expect(evt.targetId).toBe(String(body.subject.id))
      expect(evt.targetLabel).toBe('ONE-SUBJ-1')
      expect(evt.summary).toEqual({
        studyShortCode: 'MAL-01',
        studyShortCodes: ['MAL-01'],
        containerType: 'micronix_tube',
        subjectsCreated: 1,
        subjectsReused: 0,
        specimensCreated: 1,
        specimensReused: 0,
        containersCreated: 1,
      })

      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`study:${study1Id}:study`)
      expect(pairs).toContain(`subject:${body.subject.id}:created`)
      expect(pairs).toContain(`specimen:${body.specimens[0]!.id}:created`)
      expect(pairs).toContain(`container:${body.specimens[0]!.containerId!}:created`)
      expect(pairs).toContain(`micronix_plate:${existingPlateId}:target_collection`)

      // Re-running with newSubjectOnly: true conflicts and writes no second event
      const conflictRes = await ctx.request('/api/subjects/with-specimens', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          subjectName: 'ONE-SUBJ-1',
          newSubjectOnly: true,
          specimens: [{ specimenTypeName: 'Whole Blood' }],
        },
      })
      expect(conflictRes.status).toBe(409)
      expect(await getEvents(ctx.db)).toHaveLength(1)
    })

    it('links parent box and created sheet when bulk combined import creates paper containers on a new sheet', async () => {
      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'DBS-SUBJ-1',
              specimens: [
                {
                  specimenTypeName: 'DBS',
                  collectionDate: '2025-03-05',
                  container: {
                    containerType: 'paper',
                    sublabel: 'SPOT-A',
                    collection: {
                      type: 'sheet',
                      name: 'New-Sheet-1',
                      parent: { type: 'box', name: 'Box-A' },
                    },
                  },
                },
              ],
            },
          ],
        },
      })
      expect(res.status).toBe(201)

      const newSheet = await ctx.db
        .select()
        .from(sheet)
        .where(eq(sheet.name, 'New-Sheet-1'))
        .get()
      expect(newSheet).toBeDefined()

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const targets = await getTargets(ctx.db, events[0]!.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`sheet:${newSheet!.id}:created`)
      expect(pairs).toContain(`box:${existingBoxId}:target_collection`)
    })
  })

  describe('Single Specimen registration outside an import', () => {
    it('records one specimen.registered event for POST /api/specimens with a container', async () => {
      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'REG-SUBJ-1' })

      const res = await ctx.request('/api/specimens', {
        method: 'POST',
        json: {
          sourceType: 'subject',
          sourceId: subj.id,
          specimenTypeId: bloodTypeId,
          collectionDate: '2025-03-10',
          container: {
            containerType: 'micronix_tube',
            barcode: 'REG-BC-1',
            collection: { type: 'micronix_plate', name: 'Plate-A', position: 'D01' },
          },
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        specimen: { id: number }
        container: { containerId: number } | null
      }

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('specimen.registered')
      expect(evt.category).toBe('data')
      expect(evt.targetType).toBe('specimen')
      expect(evt.targetId).toBe(String(body.specimen.id))
      expect(evt.summary).toEqual({
        specimenType: 'Whole Blood',
        containerType: 'micronix_tube',
        containersCreated: 1,
        specimenReused: false,
        studyShortCode: 'MAL-01',
        collectionName: 'Plate-A',
      })

      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`specimen:${body.specimen.id}:created`)
      expect(pairs).toContain(`container:${body.container!.containerId}:created`)
      expect(pairs).toContain(`micronix_plate:${existingPlateId}:target_collection`)
      expect(pairs).toContain(`subject:${subj.id}:subject`)
      expect(pairs).toContain(`study:${study1Id}:study`)
    })

    it('records one specimen.registered event for POST /api/specimens without a container', async () => {
      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'REG-SUBJ-2' })

      const res = await ctx.request('/api/specimens', {
        method: 'POST',
        json: {
          sourceType: 'subject',
          sourceId: subj.id,
          specimenTypeId: bloodTypeId,
          collectionDate: '2025-03-11',
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { specimen: { id: number } }

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('specimen.registered')
      expect(evt.summary).toEqual({
        specimenType: 'Whole Blood',
        containersCreated: 0,
        specimenReused: false,
        studyShortCode: 'MAL-01',
      })
      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`specimen:${body.specimen.id}:created`)
      expect(pairs).toContain(`subject:${subj.id}:subject`)
      expect(pairs).toContain(`study:${study1Id}:study`)
    })

    it('rolls back specimen and records no event when POST /api/specimens container creation fails', async () => {
      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'REG-SUBJ-FAIL' })

      const res = await ctx.request('/api/specimens', {
        method: 'POST',
        json: {
          sourceType: 'subject',
          sourceId: subj.id,
          specimenTypeId: bloodTypeId,
          container: {
            containerType: 'micronix_tube',
            barcode: 'REG-FAIL-BC',
            collection: { type: 'micronix_plate', name: 'Missing-Plate', position: 'A01' },
          },
        },
      })
      expect(res.status).toBe(400)
      expect(await ctx.db.select().from(specimen).all()).toHaveLength(0)
      expect(await getEvents(ctx.db)).toHaveLength(0)
    })

    it('records one specimen.registered event for POST /api/specimens/:id/containers', async () => {
      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'REG-SUBJ-3' })
      const existingSpec = await createTestSpecimen(ctx.db, bloodTypeId, {
        studySubjectId: subj.id,
        collectionDate: '2025-03-12',
      })

      const res = await ctx.request(`/api/specimens/${existingSpec.id}/containers`, {
        method: 'POST',
        json: {
          containerType: 'micronix_tube',
          barcode: 'ADD-BC-1',
          collection: { type: 'micronix_plate', name: 'Plate-A', position: 'D02' },
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { containerId: number }

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('specimen.registered')
      expect(evt.targetType).toBe('specimen')
      expect(evt.targetId).toBe(String(existingSpec.id))
      expect(evt.summary).toEqual({
        specimenType: 'Whole Blood',
        containerType: 'micronix_tube',
        containersCreated: 1,
        specimenReused: true,
        studyShortCode: 'MAL-01',
        collectionName: 'Plate-A',
      })
      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`specimen:${existingSpec.id}:specimen`)
      expect(pairs).toContain(`container:${body.containerId}:created`)
      expect(pairs).toContain(`micronix_plate:${existingPlateId}:target_collection`)
    })

    it('records specimen.registered on direct registerSpecimens and nothing on checkSpecimenRegistration', async () => {
      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'DIRECT-REG' })

      const checkErrors = await checkSpecimenRegistration(ctx.db, [
        {
          source: { subjectId: subj.id },
          specimenTypeId: bloodTypeId,
          containers: [
            {
              containerType: 'micronix_tube',
              barcode: 'DIRECT-CHECK-1',
              collection: { type: 'micronix_plate', name: 'Plate-A', position: 'E01' },
            },
          ],
        },
      ])
      expect(checkErrors).toHaveLength(0)
      expect(await getEvents(ctx.db)).toHaveLength(0)

      await registerSpecimens(ctx.db, [
        {
          source: { subjectId: subj.id },
          specimenTypeId: bloodTypeId,
          containers: [
            {
              containerType: 'micronix_tube',
              barcode: 'DIRECT-REG-1',
              collection: { type: 'micronix_plate', name: 'Plate-A', position: 'E01' },
            },
          ],
        },
      ])
      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      expect(events[0]!.action).toBe('specimen.registered')
    })
  })

  describe('Moves (Scan move, Collection move, Sheet move)', () => {
    it('records one scan_move.executed event for micronix Scan move with source/target collections and moved containers', async () => {
      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'MOVE-SUBJ' })
      const reg = await registerSpecimens(ctx.db, [
        {
          source: { subjectId: subj.id },
          specimenTypeId: bloodTypeId,
          containers: [
            {
              containerType: 'micronix_tube',
              barcode: 'MV-T1',
              collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A01' },
            },
            {
              containerType: 'micronix_tube',
              barcode: 'MV-T2',
              collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A02' },
            },
          ],
        },
      ])
      // Clear the seed registration event so we inspect only the move event
      await ctx.db.delete(activityEvents)

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'Plate-A', toCollectionName: 'Plate-B' }],
          moves: [
            { identifier: { type: 'barcode', barcode: 'MV-T1' }, targetPosition: 'B01' },
            { identifier: { type: 'barcode', barcode: 'MV-T2' }, targetPosition: 'B02' },
          ],
          atomicMode: 'all_or_nothing',
        },
      })
      expect(res.status).toBe(200)

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('scan_move.executed')
      expect(evt.category).toBe('move')
      expect(evt.outcome).toBe('succeeded')
      expect(evt.summary).toEqual({
        collectionType: 'micronix_plate',
        atomicMode: 'all_or_nothing',
        movedCount: 2,
        sourceCollections: [{ type: 'micronix_plate', id: existingPlateId, name: 'Plate-A' }],
        targetCollections: [{ type: 'micronix_plate', id: targetPlateId, name: 'Plate-B' }],
      })

      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`container:${reg.entries[0]!.containerIds[0]}:moved`)
      expect(pairs).toContain(`container:${reg.entries[0]!.containerIds[1]}:moved`)
      expect(pairs).toContain(`micronix_plate:${existingPlateId}:source_collection`)
      expect(pairs).toContain(`micronix_plate:${targetPlateId}:target_collection`)
    })

    it('records partial scan_move.executed in best_effort mode and nothing on total failure', async () => {
      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'CRYO-SUBJ' })
      const reg = await registerSpecimens(ctx.db, [
        {
          source: { subjectId: subj.id },
          specimenTypeId: bloodTypeId,
          containers: [
            {
              containerType: 'cryovial_tube',
              barcode: 'CV-1',
              collection: { type: 'cryovial_box', name: 'Cryo-A', position: 'A01' },
            },
          ],
        },
      ])
      await ctx.db.delete(activityEvents)

      // Failed move (0 moved)
      const failRes = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'Cryo-A', toCollectionName: 'Cryo-B' }],
          moves: [
            {
              identifier: { type: 'position', sourceCollectionName: 'Cryo-A', sourcePosition: 'H08' },
              targetPosition: 'A01',
            },
          ],
          atomicMode: 'all_or_nothing',
        },
      })
      expect(failRes.status).toBe(400)
      expect(await getEvents(ctx.db)).toHaveLength(0)

      // Partial best_effort move
      const partialRes = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'Cryo-A', toCollectionName: 'Cryo-B' }],
          moves: [
            {
              identifier: { type: 'position', sourceCollectionName: 'Cryo-A', sourcePosition: 'A01' },
              targetPosition: 'B05',
            },
            {
              identifier: { type: 'position', sourceCollectionName: 'Cryo-A', sourcePosition: 'J10' },
              targetPosition: 'B06',
            },
          ],
          atomicMode: 'best_effort',
        },
      })
      expect(partialRes.status).toBe(200)
      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      expect(events[0]!.outcome).toBe('partial')
      expect(events[0]!.summary).toMatchObject({
        collectionType: 'cryovial_box',
        atomicMode: 'best_effort',
        movedCount: 1,
        errorCount: 1,
        sourceCollections: [{ type: 'cryovial_box', id: existingCryoBoxId, name: 'Cryo-A' }],
        targetCollections: [{ type: 'cryovial_box', id: targetCryoBoxId, name: 'Cryo-B' }],
      })
      const targets = await getTargets(ctx.db, events[0]!.id)
      expect(targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)).toContain(
        `container:${reg.entries[0]!.containerIds[0]}:moved`,
      )
    })

    it('records one collection.moved event for POST /api/collections/move', async () => {
      const res = await ctx.request('/api/collections/move', {
        method: 'POST',
        json: {
          moves: [
            {
              collectionType: 'micronix_plate',
              identifier: { type: 'id', id: existingPlateId },
              targetLocationId: locationBId,
            },
            {
              collectionType: 'box',
              identifier: { type: 'id', id: existingBoxId },
              targetLocationId: locationBId,
            },
          ],
          atomicMode: 'all_or_nothing',
        },
      })
      expect(res.status).toBe(200)

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('collection.moved')
      expect(evt.category).toBe('move')
      expect(evt.outcome).toBe('succeeded')
      expect(evt.summary).toEqual({
        collectionType: 'mixed',
        movedCount: 2,
        fromLocationPath: 'Freezer 1',
        toLocationPath: 'Freezer 2',
        collections: [
          { type: 'micronix_plate', id: existingPlateId, name: 'Plate-A' },
          { type: 'box', id: existingBoxId, name: 'Box-A' },
        ],
      })

      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`micronix_plate:${existingPlateId}:moved`)
      expect(pairs).toContain(`box:${existingBoxId}:moved`)
      expect(pairs).toContain(`location:${locationAId}:source_location`)
      expect(pairs).toContain(`location:${locationBId}:target_location`)
    })

    it('records one sheet.moved event for POST /api/collections/sheets/move', async () => {
      const now = utcNow()
      const [s1] = await ctx.db
        .insert(sheet)
        .values({ name: 'Sheet-1', boxId: existingBoxId, created: now, lastUpdated: now })
        .returning()
      const [s2] = await ctx.db
        .insert(sheet)
        .values({ name: 'Sheet-2', boxId: existingBoxId, created: now, lastUpdated: now })
        .returning()

      const res = await ctx.request('/api/collections/sheets/move', {
        method: 'POST',
        json: {
          sheetIds: [s1!.id, s2!.id],
          targetCollectionId: targetBagId,
          targetCollectionType: 'bag',
        },
      })
      expect(res.status).toBe(200)

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      const evt = events[0]!
      expect(evt.action).toBe('sheet.moved')
      expect(evt.category).toBe('move')
      expect(evt.outcome).toBe('succeeded')
      expect(evt.summary).toEqual({
        movedCount: 2,
        targetCollectionType: 'bag',
        targetCollectionName: 'Bag-A',
        sourceCollections: [{ type: 'box', id: existingBoxId, name: 'Box-A' }],
      })

      const targets = await getTargets(ctx.db, evt.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`sheet:${s1!.id}:moved`)
      expect(pairs).toContain(`sheet:${s2!.id}:moved`)
      expect(pairs).toContain(`box:${existingBoxId}:source_collection`)
      expect(pairs).toContain(`bag:${targetBagId}:target_collection`)

      // Missing target records no event
      const failRes = await ctx.request('/api/collections/sheets/move', {
        method: 'POST',
        json: {
          sheetIds: [s1!.id],
          targetCollectionId: 999999,
          targetCollectionType: 'box',
        },
      })
      expect(failRes.status).toBe(404)
      expect(await getEvents(ctx.db)).toHaveLength(1)
    })

    it('records scan_move.executed for moving paper containers across sheets', async () => {
      const now = utcNow()
      const [srcSheet] = await ctx.db
        .insert(sheet)
        .values({ name: 'Paper-Src', boxId: existingBoxId, created: now, lastUpdated: now })
        .returning()
      const [dstSheet] = await ctx.db
        .insert(sheet)
        .values({ name: 'Paper-Dst', boxId: targetBoxId, created: now, lastUpdated: now })
        .returning()

      const subj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'PAPER-MOVE-SUBJ' })
      const reg = await registerSpecimens(ctx.db, [
        {
          source: { subjectId: subj.id },
          specimenTypeId: dbsTypeId,
          containers: [
            {
              containerType: 'paper',
              sublabel: 'SPOT-1',
              collection: { type: 'sheet', id: srcSheet!.id },
            },
          ],
        },
      ])
      const paperContainerId = reg.entries[0]!.containerIds[0]!
      await ctx.db.delete(activityEvents)

      const res = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'Paper-Src', toCollectionName: 'Paper-Dst' }],
          moves: [{ identifier: { type: 'container_id', containerId: paperContainerId }, targetPosition: '' }],
        },
      })
      expect(res.status).toBe(200)

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      expect(events[0]!.action).toBe('scan_move.executed')
      expect(events[0]!.summary).toMatchObject({
        collectionType: 'sheet',
        movedCount: 1,
        sourceCollections: [{ type: 'sheet', id: srcSheet!.id, name: 'Paper-Src' }],
        targetCollections: [{ type: 'sheet', id: dstSheet!.id, name: 'Paper-Dst' }],
      })
      const targets = await getTargets(ctx.db, events[0]!.id)
      const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(pairs).toContain(`container:${paperContainerId}:moved`)
      expect(pairs).toContain(`sheet:${srcSheet!.id}:source_collection`)
      expect(pairs).toContain(`sheet:${dstSheet!.id}:target_collection`)
    })

    it('records partial collection.moved in best_effort mode when one collection fails validation', async () => {
      const res = await ctx.request('/api/collections/move', {
        method: 'POST',
        json: {
          moves: [
            {
              collectionType: 'micronix_plate',
              identifier: { type: 'id', id: existingPlateId },
              targetLocationId: locationBId,
            },
            {
              collectionType: 'micronix_plate',
              identifier: { type: 'id', id: 999999 },
              targetLocationId: locationBId,
            },
          ],
          atomicMode: 'best_effort',
        },
      })
      expect(res.status).toBe(200)

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(1)
      expect(events[0]!.action).toBe('collection.moved')
      expect(events[0]!.outcome).toBe('partial')
      expect(events[0]!.summary).toMatchObject({
        collectionType: 'micronix_plate',
        movedCount: 1,
        errorCount: 1,
        fromLocationPath: 'Freezer 1',
        toLocationPath: 'Freezer 2',
      })
    })
  })

  describe('Location creation (web)', () => {
    it('records one location.created event for root and child POST /api/locations', async () => {
      const rootRes = await ctx.request('/api/locations', {
        method: 'POST',
        json: {
          name: 'Freezer 9',
          storageTypeId: String(storageTypeId),
          canContainCollections: false,
        },
      })
      expect(rootRes.status).toBe(201)
      const rootBody = (await rootRes.json()) as { location: { id: number } }

      const childRes = await ctx.request('/api/locations', {
        method: 'POST',
        json: {
          parentId: rootBody.location.id,
          name: 'Shelf A',
          canContainCollections: true,
        },
      })
      expect(childRes.status).toBe(201)
      const childBody = (await childRes.json()) as { location: { id: number } }

      const events = await getEvents(ctx.db)
      expect(events).toHaveLength(2)

      const rootEvt = events[0]!
      expect(rootEvt.action).toBe('location.created')
      expect(rootEvt.category).toBe('data')
      expect(rootEvt.targetType).toBe('location')
      expect(rootEvt.targetId).toBe(String(rootBody.location.id))
      expect(rootEvt.targetLabel).toBe('Freezer 9')
      expect(rootEvt.summary).toEqual({
        path: 'Freezer 9',
        storageType: 'Freezer',
        canContainCollections: false,
        createdCount: 1,
      })

      const childEvt = events[1]!
      expect(childEvt.action).toBe('location.created')
      expect(childEvt.targetType).toBe('location')
      expect(childEvt.targetId).toBe(String(childBody.location.id))
      expect(childEvt.targetLabel).toBe('Freezer 9 → Shelf A')
      expect(childEvt.summary).toEqual({
        path: 'Freezer 9 → Shelf A',
        canContainCollections: true,
        parentPath: 'Freezer 9',
        createdCount: 1,
      })
      const childTargets = await getTargets(ctx.db, childEvt.id)
      const childPairs = childTargets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
      expect(childPairs).toContain(`location:${childBody.location.id}:created`)
      expect(childPairs).toContain(`location:${rootBody.location.id}:parent`)
    })
  })

  describe('Validate routes write no events', () => {
    it('leaves zero activity rows after bulk-combined, specimens/bulk, and subjects/bulk validate routes', async () => {
      const existingSubj = await createTestStudySubject(ctx.db, { studyId: study1Id, name: 'VAL-SUBJ' })

      const r1 = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'VAL-NEW-1',
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'VAL-BC-1',
                    collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A01' },
                  },
                },
              ],
            },
          ],
        },
      })
      expect(r1.status).toBe(200)

      const r2 = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          atomicMode: 'per_subject',
          subjects: [
            {
              subjectName: 'VAL-NEW-2',
              specimens: [{ specimenTypeName: 'Whole Blood' }],
            },
            {
              subjectName: 'VAL-BAD',
              specimens: [{ specimenTypeName: 'MissingType' }],
            },
          ],
        },
      })
      expect(r2.status).toBe(200)

      const r3 = await ctx.request('/api/specimens/bulk/validate', {
        method: 'POST',
        json: {
          specimens: [
            {
              sourceType: 'subject',
              sourceId: existingSubj.id,
              specimenTypeName: 'Whole Blood',
              container: {
                containerType: 'micronix_tube',
                barcode: 'VAL-BC-2',
                collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A02' },
              },
            },
          ],
        },
      })
      expect(r3.status).toBe(200)

      const r4 = await ctx.request('/api/subjects/bulk/validate', {
        method: 'POST',
        json: {
          subjects: [{ studyShortCode: 'MAL-01', name: 'VAL-SUBJ-NEW' }],
        },
      })
      expect(r4.status).toBe(200)

      expect(await getEvents(ctx.db)).toHaveLength(0)
      expect(await getTargets(ctx.db)).toHaveLength(0)
    })
  })

  describe('Privacy', () => {
    it('stores no Subject names or barcodes in either table across bulk imports and moves, apart from single-record target_label', async () => {
      const bulkSubj1 = 'PRIVACY-SUBJ-ALPHA-991'
      const bulkSubj2 = 'PRIVACY-SUBJ-BETA-992'
      const bulkSubj3 = 'PRIVACY-SUBJ-BULK-993'
      const singleSubj = 'PRIVACY-SUBJ-SINGLE-994'
      const bc1 = 'PRIVACY-BC-777001'
      const bc2 = 'PRIVACY-BC-777002'
      const bc3 = 'PRIVACY-BC-777003'
      const bc4 = 'PRIVACY-BC-777004'

      // 1. Bulk combined import
      const r1 = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          atomicMode: 'full_file',
          fileName: 'privacy-test.csv',
          subjects: [
            {
              subjectName: bulkSubj1,
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: bc1,
                    collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A01' },
                  },
                },
              ],
            },
            {
              subjectName: bulkSubj2,
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: bc2,
                    collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A02' },
                  },
                },
              ],
            },
          ],
        },
      })
      expect(r1.status).toBe(201)

      // 2. Bulk subjects import
      const r2 = await ctx.request('/api/subjects/bulk', {
        method: 'POST',
        json: {
          subjects: [{ studyShortCode: 'MAL-01', name: bulkSubj3 }],
        },
      })
      expect(r2.status).toBe(201)

      // 3. Bulk specimens import
      const r3 = await ctx.request('/api/specimens/bulk', {
        method: 'POST',
        json: {
          specimens: [
            {
              sourceType: 'subject',
              studyShortCode: 'MAL-01',
              subjectName: bulkSubj3,
              specimenTypeName: 'Whole Blood',
              container: {
                containerType: 'micronix_tube',
                barcode: bc3,
                collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A03' },
              },
            },
          ],
        },
      })
      expect(r3.status).toBe(201)

      // 4. Scan move
      const r4 = await ctx.request('/api/collections/containers/move', {
        method: 'POST',
        json: {
          mappings: [{ fromCollectionName: 'Plate-A', toCollectionName: 'Plate-B' }],
          moves: [{ identifier: { type: 'barcode', barcode: bc1 }, targetPosition: 'A01' }],
        },
      })
      expect(r4.status).toBe(200)

      // Check all bulk/move events have ZERO occurrences of any Subject name or barcode
      const bulkAndMoveEvents = await getEvents(ctx.db)
      const bulkAndMoveTargets = await getTargets(ctx.db)
      const dumpedBulk = JSON.stringify({ events: bulkAndMoveEvents, targets: bulkAndMoveTargets })
      for (const secret of [bulkSubj1, bulkSubj2, bulkSubj3, bc1, bc2, bc3]) {
        expect(dumpedBulk).not.toContain(secret)
      }

      // 5. Single-subject with-specimens: single subject name allowed ONLY as target_label; barcode never stored
      const r5 = await ctx.request('/api/subjects/with-specimens', {
        method: 'POST',
        json: {
          studyShortCode: 'MAL-01',
          subjectName: singleSubj,
          specimens: [
            {
              specimenTypeName: 'Whole Blood',
              container: {
                containerType: 'micronix_tube',
                barcode: bc4,
                collection: { type: 'micronix_plate', name: 'Plate-A', position: 'A04' },
              },
            },
          ],
        },
      })
      expect(r5.status).toBe(201)

      const allEvents = await getEvents(ctx.db)
      const singleEvt = allEvents.find((e) => e.action === 'import.subjects_with_specimens')!
      expect(singleEvt.targetLabel).toBe(singleSubj)
      expect(JSON.stringify(singleEvt.summary)).not.toContain(singleSubj)
      expect(JSON.stringify(singleEvt)).not.toContain(bc4)
      expect(JSON.stringify(await getTargets(ctx.db, singleEvt.id))).not.toContain(singleSubj)
      expect(JSON.stringify(await getTargets(ctx.db, singleEvt.id))).not.toContain(bc4)
    })
  })
})

describe('MCP activity events for import, validate_import, and create_location (#170)', () => {
  let mcp: McpTestContext

  afterEach(async () => {
    if (mcp) {
      await mcp.cleanup()
    }
  })

  async function seedMcpFixtures() {
    const st = await createTestStorageType(mcp.db, { name: 'Freezer' })
    const loc = await createTestLocation(mcp.db, {
      name: 'Freezer 1',
      storageTypeId: String(st.id),
      canContainCollections: true,
    })
    const studyRow = await createTestStudy(mcp.db, { title: 'MCP Study', shortCode: 'MCP-01' })
    const ulUnit = await createTestUnit(mcp.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
    const plasma = await createTestSpecimenType(mcp.db, { name: 'Plasma' })
    await mcp.db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: ulUnit.id })
    await mcp.db.insert(specimenTypeContainerType).values({
      specimenTypeId: plasma.id,
      containerType: 'micronix_tube',
    })
    await setContainerDefaults(mcp.db, {
      micronix_tube: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
    })
    const plate = await createTestMicronixPlate(mcp.db, { name: 'MCP-Plate-1', locationId: loc.id })
    return { st, loc, studyRow, plate }
  }

  it('records nothing for start_import and validate_import, and one MCP import.bulk_combined event for import with channel mcp, app name, fileName, and transferId', async () => {
    mcp = await setupMcpTest({
      user: { email: 'admin@lab.org', name: 'Alex Kim', role: 'admin' },
      mcpOptions: { publicOrigin: TEST_ORIGIN },
    })
    const claude = await mcp.connectAs(mcp.user.id, { clientName: 'Claude Code' })
    const { studyRow, plate } = await seedMcpFixtures()

    const startRes = await claude.client.callTool({
      name: 'start_import',
      arguments: {
        containerType: 'micronix_tube',
        atomicMode: 'full_file',
        defaultStudyShortCode: 'MCP-01',
        fileName: 'claude-batch.csv',
      },
    })
    expect(startRes.isError).not.toBe(true)
    const { importId, uploadUrl } = parseToolJson(startRes) as {
      importId: string
      uploadUrl: string
    }

    const csv = [
      'study_short_code,subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
      'MCP-01,MCP-SUBJ-SECRET-1,Plasma,2025-04-01,MCP-Plate-1,MCP-BC-SECRET-1,A01',
      'MCP-01,MCP-SUBJ-SECRET-2,Plasma,2025-04-01,MCP-Plate-1,MCP-BC-SECRET-2,A02',
    ].join('\n')

    const putRes = await uploadCsvToLink(mcp.app, uploadUrl, csv)
    expect(putRes.status).toBe(200)

    const valRes = await claude.client.callTool({
      name: 'validate_import',
      arguments: { importId },
    })
    expect(valRes.isError).not.toBe(true)
    expect(parseToolJson(valRes).canImport).toBe(true)

    // Staging + validate must record zero events
    expect(await getEvents(mcp.db)).toHaveLength(0)
    expect(await getTargets(mcp.db)).toHaveLength(0)

    const importRes = await claude.client.callTool({
      name: 'import',
      arguments: { importId },
    })
    expect(importRes.isError).not.toBe(true)

    const events = await getEvents(mcp.db)
    expect(events).toHaveLength(1)
    const evt = events[0]!
    expect(evt.action).toBe('import.bulk_combined')
    expect(evt.category).toBe('import')
    expect(evt.outcome).toBe('succeeded')
    expect(evt.channel).toBe('mcp')
    expect(evt.actorName).toBe('Alex Kim')
    expect(evt.actorRole).toBe('member') // Member-capped per ADR 0012/0013
    expect(evt.connectedAppId).toBe(claude.connection.connectionId)
    expect(evt.connectedAppName).toBe('Claude Code')
    expect(evt.targetType).toBe('study')
    expect(evt.targetId).toBe(String(studyRow.id))
    expect(evt.targetLabel).toBe('MCP-01')
    expect(evt.summary).toMatchObject({
      atomicMode: 'full_file',
      containerType: 'micronix_tube',
      studyShortCodes: ['MCP-01'],
      subjectsCreated: 2,
      specimensCreated: 2,
      containersCreated: 2,
      fileName: 'claude-batch.csv',
      transferId: importId,
    })

    const targets = await getTargets(mcp.db, evt.id)
    expect(targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)).toContain(
      `micronix_plate:${plate.id}:target_collection`,
    )
    expect(targets.filter((t) => t.entityType === 'subject' && t.relation === 'created')).toHaveLength(2)
    expect(targets.filter((t) => t.entityType === 'container' && t.relation === 'created')).toHaveLength(2)

    // Privacy: no Subject names or barcodes stored
    const dumped = JSON.stringify({ events, targets })
    expect(dumped).not.toContain('MCP-SUBJ-SECRET-1')
    expect(dumped).not.toContain('MCP-SUBJ-SECRET-2')
    expect(dumped).not.toContain('MCP-BC-SECRET-1')
    expect(dumped).not.toContain('MCP-BC-SECRET-2')
  })

  it('records one partial MCP import.bulk_combined event for per_subject MCP import with a failing subject', async () => {
    mcp = await setupMcpTest({
      user: { email: 'member@lab.org', name: 'Sam Rivera', role: 'member' },
      mcpOptions: { publicOrigin: TEST_ORIGIN },
    })
    const desktop = await mcp.connectAs(mcp.user.id, { clientName: 'Claude Desktop' })
    await seedMcpFixtures()

    const startRes = await desktop.client.callTool({
      name: 'start_import',
      arguments: {
        containerType: 'micronix_tube',
        atomicMode: 'per_subject',
        defaultStudyShortCode: 'MCP-01',
        fileName: 'partial-mcp.csv',
      },
    })
    const { importId, uploadUrl } = parseToolJson(startRes) as {
      importId: string
      uploadUrl: string
    }

    const csv = [
      'study_short_code,subject_name,specimen_type_name,collection_date,plate_name,barcode,position',
      'MCP-01,MCP-OK,Plasma,2025-04-01,MCP-Plate-1,MCP-OK-BC,A01',
      'MCP-01,MCP-FAIL,UnknownType,2025-04-01,MCP-Plate-1,MCP-FAIL-BC,A02',
    ].join('\n')

    await uploadCsvToLink(mcp.app, uploadUrl, csv)
    const valRes = await desktop.client.callTool({ name: 'validate_import', arguments: { importId } })
    expect(parseToolJson(valRes).canImport).toBe(true)
    expect(await getEvents(mcp.db)).toHaveLength(0)

    const importRes = await desktop.client.callTool({ name: 'import', arguments: { importId } })
    expect(importRes.isError).not.toBe(true)

    const events = await getEvents(mcp.db)
    expect(events).toHaveLength(1)
    const evt = events[0]!
    expect(evt.action).toBe('import.bulk_combined')
    expect(evt.outcome).toBe('partial')
    expect(evt.channel).toBe('mcp')
    expect(evt.connectedAppId).toBe(desktop.connection.connectionId)
    expect(evt.connectedAppName).toBe('Claude Desktop')
    expect(evt.summary).toMatchObject({
      atomicMode: 'per_subject',
      containerType: 'micronix_tube',
      subjectsCreated: 1,
      specimensCreated: 1,
      containersCreated: 1,
      failedSubjectsCount: 1,
      fileName: 'partial-mcp.csv',
      transferId: importId,
    })
    const targets = await getTargets(mcp.db, evt.id)
    expect(targets.filter((t) => t.entityType === 'subject' && t.relation === 'created')).toHaveLength(1)
    expect(targets.filter((t) => t.entityType === 'container' && t.relation === 'created')).toHaveLength(1)
  })

  it('records one location.created event for MCP create_location and none on idempotent re-run', async () => {
    mcp = await setupMcpTest({
      user: { email: 'member@lab.org', name: 'Sam Rivera', role: 'member' },
      mcpOptions: { publicOrigin: TEST_ORIGIN },
    })
    const claude = await mcp.connectAs(mcp.user.id, { clientName: 'Claude Code' })
    const { loc } = await seedMcpFixtures()

    const res = await claude.client.callTool({
      name: 'create_location',
      arguments: {
        path: 'Freezer 1 → Shelf A → Rack 2',
        canContainCollections: true,
      },
    })
    expect(res.isError).not.toBe(true)
    const payload = parseToolJson(res) as {
      location: { id: number; path: string }
      created: Array<{ id: number }>
    }
    expect(payload.created).toHaveLength(2)

    const events = await getEvents(mcp.db)
    expect(events).toHaveLength(1)
    const evt = events[0]!
    expect(evt.action).toBe('location.created')
    expect(evt.category).toBe('data')
    expect(evt.channel).toBe('mcp')
    expect(evt.connectedAppId).toBe(claude.connection.connectionId)
    expect(evt.connectedAppName).toBe('Claude Code')
    expect(evt.targetType).toBe('location')
    expect(evt.targetId).toBe(String(payload.location.id))
    expect(evt.targetLabel).toBe('Freezer 1 → Shelf A → Rack 2')
    expect(evt.summary).toEqual({
      path: 'Freezer 1 → Shelf A → Rack 2',
      canContainCollections: true,
      parentPath: 'Freezer 1',
      createdCount: 2,
    })

    const targets = await getTargets(mcp.db, evt.id)
    const pairs = targets.map((t) => `${t.entityType}:${t.entityId}:${t.relation}`)
    expect(pairs).toContain(`location:${payload.created[0]!.id}:created`)
    expect(pairs).toContain(`location:${payload.created[1]!.id}:created`)
    expect(pairs).toContain(`location:${loc.id}:parent`)

    // Re-running on the same existing path creates nothing and records no additional event
    const idempotentRes = await claude.client.callTool({
      name: 'create_location',
      arguments: {
        path: 'Freezer 1 → Shelf A → Rack 2',
        canContainCollections: true,
      },
    })
    expect(idempotentRes.isError).not.toBe(true)
    expect(await getEvents(mcp.db)).toHaveLength(1)
  })
})
