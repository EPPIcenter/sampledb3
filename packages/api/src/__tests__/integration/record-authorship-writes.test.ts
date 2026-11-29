import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../helpers/authenticated-route-test'
import { createStudiesRoutes } from '../../routes/studies'
import { createSubjectsRoutes } from '../../routes/subjects'
import { createSpecimensRoutes } from '../../routes/specimens'
import { createContainersRoutes } from '../../routes/containers'
import { createCollectionsRoutes } from '../../routes/collections'
import { createLocationsRoutes } from '../../routes/locations'
import { createControlsRoutes } from '../../routes/controls'
import { createDerivationsRoutes } from '../../routes/derivations'
import { createImportsRoutes } from '../../routes/imports'
import { createSetupRoutes } from '../../routes/setup'
import { createLocationPath } from '../../lib/location-creation'
import { setContainerDefaults } from '../../lib/settings'
import {
  bag,
  box,
  containerTypeUnit,
  controlBatch,
  controlDefinition,
  cryovialBox,
  location,
  micronixPlate,
  micronixTube,
  sheet,
  specimen,
  specimenTypeContainerType,
  storageContainer,
  study,
  studySubject,
  users,
} from '../../db/schema'
import {
  createTestBox,
  createTestControlDefinition,
  createTestLocation,
  createTestMicronixPlate,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageType,
  createTestStrain,
  createTestStudy,
  createTestStudySubject,
  createTestTag,
  createTestUnit,
} from '../helpers/factories'
import { setupTestDatabase, cleanupTestDatabase } from '../helpers/db-setup'
import { setRequestDatabase } from '../../lib/db-context'
import { utcNow } from '../../lib/datetime'
import { Hono } from 'hono'
import { activityGuardMiddleware } from '../../lib/activity/guard'

describe('Record authorship across write paths (#164)', () => {
  let ctx: AuthenticatedRouteTestContext
  let actorId: number
  let otherUserId: number
  let locationId: number
  let secondLocationId: number
  let unitId: number
  let specimenTypeId: number
  let strainId: number

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: { email: 'admin@test.com', name: 'Admin Actor', password: 'password123', role: 'admin' },
      additionalUsers: [
        { key: 'editor', email: 'editor@test.com', name: 'Editor User', password: 'password123', role: 'member' },
      ],
      settings: { pagination: true },
      mount: (app, { db, sqlite }) => {
        app.route('/api/studies', createStudiesRoutes(db))
        app.route('/api/subjects', createSubjectsRoutes(db))
        app.route('/api/specimens', createSpecimensRoutes(db))
        app.route('/api/containers', createContainersRoutes(db))
        app.route('/api/collections', createCollectionsRoutes(db))
        app.route('/api/locations', createLocationsRoutes(db, sqlite))
        app.route('/api/blood-controls', createControlsRoutes(db))
        app.route('/api/derivations', createDerivationsRoutes(db))
        app.route('/api/imports', createImportsRoutes(db))
      },
    })

    const adminUser = await ctx.db.select().from(users).where(eq(users.email, 'admin@test.com')).get()
    const editorUser = await ctx.db.select().from(users).where(eq(users.email, 'editor@test.com')).get()
    actorId = adminUser!.id
    otherUserId = editorUser!.id

    const st = await createTestStorageType(ctx.db, { name: 'Freezer' })
    const loc = await createTestLocation(ctx.db, {
      name: 'Freezer A',
      storageTypeId: String(st.id),
      canContainCollections: true,
    })
    locationId = loc.id
    const loc2 = await createTestLocation(ctx.db, {
      name: 'Freezer B',
      storageTypeId: String(st.id),
      canContainCollections: true,
    })
    secondLocationId = loc2.id

    const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
    unitId = u.id
    const blood = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
    specimenTypeId = blood.id
    const dna = await createTestSpecimenType(ctx.db, { name: 'DNA' })

    for (const ct of ['micronix_tube', 'cryovial_tube', 'paper'] as const) {
      await ctx.db.insert(containerTypeUnit).values({ containerType: ct, unitId }).onConflictDoNothing()
      await ctx.db.insert(specimenTypeContainerType).values({ specimenTypeId: blood.id, containerType: ct }).onConflictDoNothing()
      await ctx.db.insert(specimenTypeContainerType).values({ specimenTypeId: dna.id, containerType: ct }).onConflictDoNothing()
    }
    await setContainerDefaults(ctx.db, {
      micronix_tube: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
      cryovial_tube: { totalQuantity: 500, remainingQuantity: 500, defaultUnitSymbol: 'uL' },
      paper: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      static_well: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
    })

    const strain = await createTestStrain(ctx.db, { name: '3D7' })
    strainId = strain.id
  })

  afterEach(() => {
    ctx.cleanup()
  })

  it('records acting user on derivation create (derived specimen, child container, auto-created collection, parent quantity update)', async () => {
    const studyRow = await createTestStudy(ctx.db, { title: 'Deriv Study', shortCode: 'DRV' })
    const subjectRow = await createTestStudySubject(ctx.db, { studyId: studyRow.id, name: 'SUB-1' })
    const parentSpec = await createTestSpecimen(ctx.db, specimenTypeId, {
      studySubjectId: subjectRow.id,
      collectionDate: '2026-01-10',
    })
    const parentPlate = await createTestMicronixPlate(ctx.db, { name: 'P-SRC', locationId })
    const now = utcNow()
    const [parentContainer] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: parentSpec.id,
        unitId,
        totalQuantity: 100,
        remainingQuantity: 100,
        created: now,
        lastUpdated: now,
        createdBy: actorId,
        updatedBy: actorId,
      })
      .returning()
    await ctx.db.insert(micronixTube).values({
      id: parentContainer!.id,
      collectionId: parentPlate.id,
      barcode: 'PARENT-BC-1',
      position: 'A01',
    })

    const res = await ctx.request(`/api/derivations/containers/${parentContainer!.id}/derive`, {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: {
        derivationType: 'dna_extraction',
        specimenTypeName: 'DNA',
        quantity: 50,
        quantityUsed: 20,
        reduceParentQuantity: true,
        container: {
          containerType: 'micronix_tube',
          barcode: 'CHILD-BC-1',
          collection: {
            type: 'micronix_plate',
            name: 'P-DERIV-NEW',
            locationId,
            position: 'B02',
          },
        },
      },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      childContainer: { id: number }
      specimen: { id: number }
    }

    const childRow = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, body.childContainer.id)).get()
    expect(childRow?.createdBy).toBe(otherUserId)
    expect(childRow?.updatedBy).toBe(otherUserId)

    const derivedSpecRow = await ctx.db.select().from(specimen).where(eq(specimen.id, body.specimen.id)).get()
    expect(derivedSpecRow?.createdBy).toBe(otherUserId)
    expect(derivedSpecRow?.updatedBy).toBe(otherUserId)

    const newPlateRow = await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.name, 'P-DERIV-NEW')).get()
    expect(newPlateRow?.createdBy).toBe(otherUserId)
    expect(newPlateRow?.updatedBy).toBe(otherUserId)

    const updatedParentRow = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, parentContainer.id)).get()
    expect(updatedParentRow?.remainingQuantity).toBe(80)
    expect(updatedParentRow?.updatedBy).toBe(otherUserId)
  })

  it('records acting user on derivation CSV import', async () => {
    const studyRow = await createTestStudy(ctx.db, { title: 'CSV Deriv Study', shortCode: 'CDRV' })
    const subjectRow = await createTestStudySubject(ctx.db, { studyId: studyRow.id, name: 'SUB-CSV-1' })
    const parentSpec = await createTestSpecimen(ctx.db, specimenTypeId, {
      studySubjectId: subjectRow.id,
      collectionDate: '2026-01-12',
    })
    const parentPlate = await createTestMicronixPlate(ctx.db, { name: 'P-CSV-SRC', locationId })
    const targetPlate = await createTestMicronixPlate(ctx.db, { name: 'P-CSV-DST', locationId })
    const now = utcNow()
    const [parentContainer] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: parentSpec.id,
        unitId,
        totalQuantity: 100,
        remainingQuantity: 100,
        created: now,
        lastUpdated: now,
        createdBy: actorId,
        updatedBy: actorId,
      })
      .returning()
    await ctx.db.insert(micronixTube).values({
      id: parentContainer!.id,
      collectionId: parentPlate.id,
      barcode: 'CSV-PARENT-1',
      position: 'A01',
    })

    const csv = [
      'parent_container_barcode,container_barcode,plate_name,position,quantity,quantity_used',
      `CSV-PARENT-1,CSV-CHILD-1,${targetPlate.name},A01,40,10`,
    ].join('\n')

    const res = await ctx.request('/api/imports/derivations-csv', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: {
        csv,
        settings: {
          derivationType: 'dna_extraction',
          specimenTypeName: 'DNA',
          containerType: 'micronix_tube',
          protocol: 'Standard',
          derivationDate: '2026-02-01',
          reduceParentQuantity: true,
        },
      },
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { rows: Array<{ success: boolean; childContainerId: number }> }
    expect(body.rows[0]?.success).toBe(true)

    const childRow = await ctx.db
      .select()
      .from(storageContainer)
      .where(eq(storageContainer.id, body.rows[0]!.childContainerId))
      .get()
    expect(childRow?.createdBy).toBe(otherUserId)
    expect(childRow?.updatedBy).toBe(otherUserId)

    const derivedSpec = await ctx.db.select().from(specimen).where(eq(specimen.id, childRow!.specimenId)).get()
    expect(derivedSpec?.createdBy).toBe(otherUserId)
    expect(derivedSpec?.updatedBy).toBe(otherUserId)

    const updatedParent = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, parentContainer.id)).get()
    expect(updatedParent?.updatedBy).toBe(otherUserId)
  })

  it('records acting user on control batch create-with-specimens, create-many-with-specimens, and add-specimens-bulk', async () => {
    const def = await createTestControlDefinition(ctx.db, {
      name: '3D7 100p/uL',
      controlType: 'blood',
      properties: { strains: [{ id: strainId, name: '3D7', percentage: 100 }], targetDensity: 100 },
    })
    const plate = await createTestMicronixPlate(ctx.db, { name: 'CTRL-PLATE-1', locationId })

    // 1. create-with-specimens
    const res1 = await ctx.request('/api/blood-controls/batches/create-with-specimens', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: {
        batch: { controlDefinitionId: def.id, name: 'BATCH-CWS-1', productionDate: '2026-02-01' },
        specimens: [
          {
            specimenTypeName: 'Whole Blood',
            collectionDate: '2026-02-01',
            containers: [
              {
                containerType: 'micronix_tube',
                barcode: 'CTRL-BC-1',
                collection: { type: 'micronix_plate', id: plate.id, position: 'A01' },
              },
            ],
          },
        ],
      },
    })
    expect(res1.status).toBe(201)
    const body1 = (await res1.json()) as {
      batch: { id: number }
      specimens: Array<{ id: number; containerIds: number[] }>
    }

    const batchRow1 = await ctx.db.select().from(controlBatch).where(eq(controlBatch.id, body1.batch.id)).get()
    expect(batchRow1?.createdBy).toBe(otherUserId)
    expect(batchRow1?.updatedBy).toBe(otherUserId)

    const specRow1 = await ctx.db.select().from(specimen).where(eq(specimen.id, body1.specimens[0]!.id)).get()
    expect(specRow1?.createdBy).toBe(otherUserId)
    expect(specRow1?.updatedBy).toBe(otherUserId)

    const contRow1 = await ctx.db
      .select()
      .from(storageContainer)
      .where(eq(storageContainer.id, body1.specimens[0]!.containerIds[0]!))
      .get()
    expect(contRow1?.createdBy).toBe(otherUserId)
    expect(contRow1?.updatedBy).toBe(otherUserId)

    // 2. add-specimens-bulk on existing batch
    const res2 = await ctx.request(`/api/blood-controls/batches/${body1.batch.id}/specimens/bulk`, {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: {
        specimens: [
          {
            specimenTypeName: 'DNA',
            collectionDate: '2026-02-02',
            containers: [
              {
                containerType: 'micronix_tube',
                barcode: 'CTRL-BC-2',
                collection: { type: 'micronix_plate', id: plate.id, position: 'A02' },
              },
            ],
          },
        ],
      },
    })
    expect(res2.status).toBe(201)
    const body2 = (await res2.json()) as { specimens: Array<{ id: number; containerIds: number[] }> }

    const specRow2 = await ctx.db.select().from(specimen).where(eq(specimen.id, body2.specimens[0]!.id)).get()
    expect(specRow2?.createdBy).toBe(otherUserId)
    expect(specRow2?.updatedBy).toBe(otherUserId)

    const contRow2 = await ctx.db
      .select()
      .from(storageContainer)
      .where(eq(storageContainer.id, body2.specimens[0]!.containerIds[0]!))
      .get()
    expect(contRow2?.createdBy).toBe(otherUserId)
    expect(contRow2?.updatedBy).toBe(otherUserId)

    // 3. create-many-with-specimens
    const res3 = await ctx.request('/api/blood-controls/batches/create-many-with-specimens', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: {
        batches: [
          {
            batch: { controlDefinitionId: def.id, name: 'BATCH-MANY-1', productionDate: '2026-02-03' },
            specimens: [
              {
                specimenTypeName: 'Whole Blood',
                collectionDate: '2026-02-03',
                containers: [
                  {
                    containerType: 'micronix_tube',
                    barcode: 'CTRL-BC-3',
                    collection: { type: 'micronix_plate', id: plate.id, position: 'A03' },
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    expect(res3.status).toBe(201)
    const body3 = (await res3.json()) as {
      batches: Array<{ batch: { id: number }; specimens: Array<{ id: number; containerIds: number[] }> }>
    }

    const batchRow3 = await ctx.db
      .select()
      .from(controlBatch)
      .where(eq(controlBatch.id, body3.batches[0]!.batch.id))
      .get()
    expect(batchRow3?.createdBy).toBe(otherUserId)
    expect(batchRow3?.updatedBy).toBe(otherUserId)

    const specRow3 = await ctx.db
      .select()
      .from(specimen)
      .where(eq(specimen.id, body3.batches[0]!.specimens[0]!.id))
      .get()
    expect(specRow3?.createdBy).toBe(otherUserId)
    expect(specRow3?.updatedBy).toBe(otherUserId)

    const contRow3 = await ctx.db
      .select()
      .from(storageContainer)
      .where(eq(storageContainer.id, body3.batches[0]!.specimens[0]!.containerIds[0]!))
      .get()
    expect(contRow3?.createdBy).toBe(otherUserId)
    expect(contRow3?.updatedBy).toBe(otherUserId)
  })

  it('records acting user on sheet move', async () => {
    const srcBox = await createTestBox(ctx.db, { name: 'SRC-BOX', locationId })
    const dstBox = await createTestBox(ctx.db, { name: 'DST-BOX', locationId })
    const now = utcNow()
    const [sheetRow] = await ctx.db
      .insert(sheet)
      .values({ name: 'Sheet 1', boxId: srcBox.id, created: now, lastUpdated: now, createdBy: actorId, updatedBy: actorId })
      .returning()

    const res = await ctx.request('/api/collections/sheets/move', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: {
        sheetIds: [sheetRow!.id],
        targetCollectionId: dstBox.id,
        targetCollectionType: 'box',
      },
    })
    expect(res.status).toBe(200)

    const updatedSheet = await ctx.db.select().from(sheet).where(eq(sheet.id, sheetRow!.id)).get()
    expect(updatedSheet?.boxId).toBe(dstBox.id)
    expect(updatedSheet?.createdBy).toBe(actorId)
    expect(updatedSheet?.updatedBy).toBe(otherUserId)
  })

  it('updates container updated_by and last_updated when adding or removing a Tag', async () => {
    const studyRow = await createTestStudy(ctx.db, { title: 'Tag Study', shortCode: 'TAG' })
    const subjectRow = await createTestStudySubject(ctx.db, { studyId: studyRow.id, name: 'TAG-SUB' })
    const spec = await createTestSpecimen(ctx.db, specimenTypeId, { studySubjectId: subjectRow.id })
    const oldTimestamp = '2020-01-01 00:00:00'
    const [container] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: spec.id,
        unitId,
        totalQuantity: 100,
        remainingQuantity: 100,
        created: oldTimestamp,
        lastUpdated: oldTimestamp,
        createdBy: actorId,
        updatedBy: actorId,
      })
      .returning()
    const tagRow = await createTestTag(ctx.db, { name: 'Priority' })

    // Add tag as editor
    const addRes = await ctx.request(`/api/containers/${container!.id}/tags`, {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { tagId: tagRow.id },
    })
    expect(addRes.status).toBe(200)

    const afterAdd = await ctx.db
      .select()
      .from(storageContainer)
      .where(eq(storageContainer.id, container!.id))
      .get()
    expect(afterAdd?.updatedBy).toBe(otherUserId)
    expect(afterAdd?.lastUpdated).not.toBe(oldTimestamp)

    // Reset timestamp to verify delete bumps it too
    await ctx.db
      .update(storageContainer)
      .set({ lastUpdated: oldTimestamp, updatedBy: otherUserId })
      .where(eq(storageContainer.id, container!.id))

    // Remove tag as admin
    const delRes = await ctx.request(`/api/containers/${container!.id}/tags/${tagRow.id}`, {
      method: 'DELETE',
    })
    expect(delRes.status).toBe(200)

    const afterDel = await ctx.db
      .select()
      .from(storageContainer)
      .where(eq(storageContainer.id, container!.id))
      .get()
    expect(afterDel?.updatedBy).toBe(actorId)
    expect(afterDel?.lastUpdated).not.toBe(oldTimestamp)
  })

  it('updates container updated_by when subject merge merges containers into matching specimen', async () => {
    const studyRow = await createTestStudy(ctx.db, { title: 'Merge Study', shortCode: 'MRG' })
    const target = await createTestStudySubject(ctx.db, { studyId: studyRow.id, name: 'TARGET' })
    const source = await createTestStudySubject(ctx.db, { studyId: studyRow.id, name: 'SOURCE' })
    const targetSpec = await createTestSpecimen(ctx.db, specimenTypeId, {
      studySubjectId: target.id,
      collectionDate: '2026-01-01',
    })
    const sourceSpec = await createTestSpecimen(ctx.db, specimenTypeId, {
      studySubjectId: source.id,
      collectionDate: '2026-01-01',
    })
    const now = utcNow()
    const [movedContainer] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: sourceSpec.id,
        unitId,
        totalQuantity: 1,
        remainingQuantity: 1,
        created: now,
        lastUpdated: now,
        createdBy: actorId,
        updatedBy: actorId,
      })
      .returning()

    const res = await ctx.request(`/api/subjects/${target.id}/merge`, {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { sourceId: source.id },
    })
    expect(res.status).toBe(200)

    const updatedContainer = await ctx.db
      .select()
      .from(storageContainer)
      .where(eq(storageContainer.id, movedContainer.id))
      .get()
    expect(updatedContainer?.specimenId).toBe(targetSpec.id)
    expect(updatedContainer?.updatedBy).toBe(otherUserId)
  })

  it('records acting user across all other create and update routes for all listed record types', async () => {
    // Studies: create & update
    const createStudyRes = await ctx.request('/api/studies', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { title: 'Auth Study', shortCode: 'AUTH', isLongitudinal: false, leadPerson: 'Lead' },
    })
    expect(createStudyRes.status).toBe(201)
    const createdStudyId = ((await createStudyRes.json()) as { study: { id: number } }).study.id
    let studyRow = await ctx.db.select().from(study).where(eq(study.id, createdStudyId)).get()
    expect(studyRow?.createdBy).toBe(otherUserId)
    expect(studyRow?.updatedBy).toBe(otherUserId)

    const updateStudyRes = await ctx.request(`/api/studies/${createdStudyId}`, {
      method: 'PUT',
      json: { title: 'Auth Study Updated' },
    })
    expect(updateStudyRes.status).toBe(200)
    studyRow = await ctx.db.select().from(study).where(eq(study.id, createdStudyId)).get()
    expect(studyRow?.createdBy).toBe(otherUserId)
    expect(studyRow?.updatedBy).toBe(actorId)

    // Subjects: single, bulk, update
    const createSubRes = await ctx.request('/api/subjects', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { studyId: createdStudyId, name: 'S-1' },
    })
    expect(createSubRes.status).toBe(201)
    const subId = ((await createSubRes.json()) as { subject: { id: number } }).subject.id
    let subRow = await ctx.db.select().from(studySubject).where(eq(studySubject.id, subId)).get()
    expect(subRow?.createdBy).toBe(otherUserId)
    expect(subRow?.updatedBy).toBe(otherUserId)

    const updateSubRes = await ctx.request(`/api/subjects/${subId}`, {
      method: 'PUT',
      json: { name: 'S-1-RENAMED' },
    })
    expect(updateSubRes.status).toBe(200)
    subRow = await ctx.db.select().from(studySubject).where(eq(studySubject.id, subId)).get()
    expect(subRow?.updatedBy).toBe(actorId)

    const bulkSubRes = await ctx.request('/api/subjects/bulk', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { subjects: [{ studyShortCode: 'AUTH', name: 'S-BULK-1' }] },
    })
    expect(bulkSubRes.status).toBe(201)
    const bulkSubId = ((await bulkSubRes.json()) as { subjects: Array<{ id: number }> }).subjects[0]!.id
    const bulkSubRow = await ctx.db.select().from(studySubject).where(eq(studySubject.id, bulkSubId)).get()
    expect(bulkSubRow?.createdBy).toBe(otherUserId)
    expect(bulkSubRow?.updatedBy).toBe(otherUserId)

    // Collections: create all 4 types + move
    const plateRes = await ctx.request('/api/collections/plates/micronix', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { name: 'PL-AUTH', locationId },
    })
    expect(plateRes.status).toBe(201)
    const plateId = ((await plateRes.json()) as { plate: { id: number } }).plate.id
    expect((await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plateId)).get())?.createdBy).toBe(otherUserId)

    const cryoRes = await ctx.request('/api/collections/boxes/cryovial', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { name: 'CB-AUTH', locationId },
    })
    expect(cryoRes.status).toBe(201)
    const cryoId = ((await cryoRes.json()) as { box: { id: number } }).box.id
    expect((await ctx.db.select().from(cryovialBox).where(eq(cryovialBox.id, cryoId)).get())?.createdBy).toBe(otherUserId)

    const boxRes = await ctx.request('/api/collections/boxes', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { name: 'BX-AUTH', locationId },
    })
    expect(boxRes.status).toBe(201)
    const boxId = ((await boxRes.json()) as { box: { id: number } }).box.id
    expect((await ctx.db.select().from(box).where(eq(box.id, boxId)).get())?.createdBy).toBe(otherUserId)

    const bagRes = await ctx.request('/api/collections/bags', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { name: 'BG-AUTH', locationId },
    })
    expect(bagRes.status).toBe(201)
    const bagId = ((await bagRes.json()) as { bag: { id: number } }).bag.id
    expect((await ctx.db.select().from(bag).where(eq(bag.id, bagId)).get())?.createdBy).toBe(otherUserId)

    const moveColRes = await ctx.request('/api/collections/move', {
      method: 'POST',
      json: {
        moves: [
          { collectionType: 'micronix_plate', identifier: { type: 'id', id: plateId }, targetLocationId: secondLocationId },
          { collectionType: 'cryovial_box', identifier: { type: 'id', id: cryoId }, targetLocationId: secondLocationId },
          { collectionType: 'box', identifier: { type: 'id', id: boxId }, targetLocationId: secondLocationId },
          { collectionType: 'bag', identifier: { type: 'id', id: bagId }, targetLocationId: secondLocationId },
        ],
      },
    })
    expect(moveColRes.status).toBe(200)
    expect((await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.id, plateId)).get())?.updatedBy).toBe(actorId)
    expect((await ctx.db.select().from(cryovialBox).where(eq(cryovialBox.id, cryoId)).get())?.updatedBy).toBe(actorId)
    expect((await ctx.db.select().from(box).where(eq(box.id, boxId)).get())?.updatedBy).toBe(actorId)
    expect((await ctx.db.select().from(bag).where(eq(bag.id, bagId)).get())?.updatedBy).toBe(actorId)

    // Specimens + Containers + Sheet creation via POST /specimens, POST /specimens/:id/containers, PATCH /containers/:id
    const createSpecRes = await ctx.request('/api/specimens', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: {
        sourceType: 'subject',
        sourceId: subId,
        specimenTypeId,
        collectionDate: '2026-03-01',
        container: {
          containerType: 'paper',
          sublabel: 'SPOT-1',
          collection: {
            type: 'sheet',
            name: 'SHEET-AUTO-1',
            parent: { type: 'box', id: boxId },
          },
        },
      },
    })
    expect(createSpecRes.status).toBe(201)
    const createSpecBody = (await createSpecRes.json()) as { specimen: { id: number }; container: { containerId: number } }
    expect((await ctx.db.select().from(specimen).where(eq(specimen.id, createSpecBody.specimen.id)).get())?.createdBy).toBe(otherUserId)
    expect((await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, createSpecBody.container.containerId)).get())?.createdBy).toBe(otherUserId)
    const autoSheet = await ctx.db.select().from(sheet).where(eq(sheet.name, 'SHEET-AUTO-1')).get()
    expect(autoSheet?.createdBy).toBe(otherUserId)
    expect(autoSheet?.updatedBy).toBe(otherUserId)

    const patchContRes = await ctx.request(`/api/containers/${createSpecBody.container.containerId}`, {
      method: 'PATCH',
      json: { comment: 'Updated comment' },
    })
    expect(patchContRes.status).toBe(200)
    expect((await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, createSpecBody.container.containerId)).get())?.updatedBy).toBe(actorId)

    // Locations: POST /locations, PUT /locations/:id, createLocationPath (MCP seam)
    const locRes = await ctx.request('/api/locations', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { parentId: locationId, name: 'Shelf 1', canContainCollections: true },
    })
    expect(locRes.status).toBe(201)
    const newLocId = ((await locRes.json()) as { location: { id: number } }).location.id
    expect((await ctx.db.select().from(location).where(eq(location.id, newLocId)).get())?.createdBy).toBe(otherUserId)

    const updateLocRes = await ctx.request(`/api/locations/${newLocId}`, {
      method: 'PUT',
      json: { name: 'Shelf 1 Renamed' },
    })
    expect(updateLocRes.status).toBe(200)
    expect((await ctx.db.select().from(location).where(eq(location.id, newLocId)).get())?.updatedBy).toBe(actorId)

    const pathRes = await createLocationPath(ctx.db, {
      segments: ['Freezer A', 'MCP Shelf'],
      canContainCollections: true,
      createdBy: otherUserId,
    })
    expect(pathRes.location.createdBy).toBe(otherUserId)
    expect(pathRes.location.updatedBy).toBe(otherUserId)

    // Control definitions & batches: POST /controls, POST /controls/definitions/bulk, PATCH /controls/:id, POST /controls/:id/batches, PATCH /controls/batches/:id
    const ctrlRes = await ctx.request('/api/blood-controls', {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: {
        name: '3D7 500p/uL',
        targetDensity: 500,
        strains: [{ strainId, percentage: 100 }],
      },
    })
    expect(ctrlRes.status).toBe(201)
    const defId = ((await ctrlRes.json()) as { control: { id: number } }).control.id
    expect((await ctx.db.select().from(controlDefinition).where(eq(controlDefinition.id, defId)).get())?.createdBy).toBe(otherUserId)

    const patchDefRes = await ctx.request(`/api/blood-controls/${defId}`, {
      method: 'PATCH',
      json: { name: '3D7 500p/uL Renamed' },
    })
    expect(patchDefRes.status).toBe(200)
    expect((await ctx.db.select().from(controlDefinition).where(eq(controlDefinition.id, defId)).get())?.updatedBy).toBe(actorId)

    const batchRes = await ctx.request(`/api/blood-controls/${defId}/batches`, {
      method: 'POST',
      cookie: ctx.cookies.editor,
      json: { name: 'BATCH-EMPTY-1', productionDate: '2026-03-01' },
    })
    expect(batchRes.status).toBe(201)
    const batchId = ((await batchRes.json()) as { batch: { id: number } }).batch.id
    expect((await ctx.db.select().from(controlBatch).where(eq(controlBatch.id, batchId)).get())?.createdBy).toBe(otherUserId)

    const patchBatchRes = await ctx.request(`/api/blood-controls/batches/${batchId}`, {
      method: 'PATCH',
      json: { name: 'BATCH-EMPTY-1-RENAMED' },
    })
    expect(patchBatchRes.status).toBe(200)
    expect((await ctx.db.select().from(controlBatch).where(eq(controlBatch.id, batchId)).get())?.updatedBy).toBe(actorId)
  })

  it('records setup admin user on initial locations created by POST /setup/initialize', async () => {
    const setup = await setupTestDatabase()
    try {
      const app = new Hono()
      app.use('*', async (c, next) => {
        setRequestDatabase(c, setup.db)
        await next()
      })
      app.use('*', activityGuardMiddleware())
      app.route('/api/setup', createSetupRoutes(setup.db))
      const res = await app.request('/api/setup/initialize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          adminName: 'Initial Admin',
          adminEmail: 'init@test.com',
          adminPassword: 'password1234',
          storageTypes: [{ name: 'Freezer', description: 'Cold storage' }],
          specimenTypes: [{ name: 'Whole Blood' }],
          units: [
            { symbol: 'items', name: 'Items', category: 'count' },
            { symbol: 'spots', name: 'Spots', category: 'count' },
            { symbol: 'tubes', name: 'Tubes', category: 'count' },
            { symbol: 'µL', name: 'Microliter', category: 'volume' },
            { symbol: 'mL', name: 'Milliliter', category: 'volume' },
          ],
          locations: [{ name: 'Main Freezer', storageTypeId: 'Freezer', description: 'Primary' }],
        }),
      })
      expect(res.status).toBe(200)
      const loc = await setup.db.select().from(location).where(eq(location.name, 'Main Freezer')).get()
      expect(loc?.createdBy).toBe(1)
      expect(loc?.updatedBy).toBe(1)
    } finally {
      cleanupTestDatabase(setup.sqlite)
    }
  })

  it('static audit: every insert/update on the listed tables sets createdBy/updatedBy', () => {
    const srcRoot = join(import.meta.dir, '../..')
    const listedTables = new Set([
      'study',
      'studySubject',
      'specimen',
      'storageContainer',
      'micronixPlate',
      'cryovialBox',
      'box',
      'bag',
      'sheet',
      'location',
      'controlDefinition',
      'controlBatch',
    ])

    // Only non-persisting (rolled-back validation), demo seed, or materialized-path sync updates are exempt.
    const allowedExemptions = new Set([
      'lib/derivations-csv.ts:insert:location', // rolled-back validation placeholder inside withRolledBackTransaction
      'lib/location-helpers.ts:update:location', // materialized path cascade only (parent update sets updatedBy)
      'lib/demo-seed.ts', // standalone demo seeder, no acting user
    ])

    function collectTsFiles(dir: string): string[] {
      const files: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name === '__tests__' || entry.name === 'scripts' || entry.name === 'migrations') continue
          files.push(...collectTsFiles(full))
        } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
          files.push(full)
        }
      }
      return files
    }

    function extractCallArg(source: string, callStartIndex: number): string {
      const openIdx = source.indexOf('(', callStartIndex)
      if (openIdx === -1) return ''
      let depth = 0
      for (let i = openIdx; i < source.length; i++) {
        const ch = source[i]
        if (ch === '(') depth++
        else if (ch === ')') {
          depth--
          if (depth === 0) return source.slice(openIdx + 1, i)
        }
      }
      return source.slice(openIdx + 1)
    }

    const violations: string[] = []
    const files = [...collectTsFiles(join(srcRoot, 'routes')), ...collectTsFiles(join(srcRoot, 'lib'))]
    const callPattern = /\.(insert|update)\((\w+)\)/g

    for (const file of files) {
      const rel = relative(srcRoot, file).replace(/\\/g, '/')
      if (allowedExemptions.has(rel)) continue
      const text = readFileSync(file, 'utf8')
      let match: RegExpExecArray | null
      callPattern.lastIndex = 0
      while ((match = callPattern.exec(text)) !== null) {
        const [, op, tableName] = match
        if (!listedTables.has(tableName)) continue
        if (allowedExemptions.has(`${rel}:${op}:${tableName}`)) continue

        const lineNumber = text.slice(0, match.index).split('\n').length
        const after = text.slice(match.index)
        const methodMatch = op === 'insert' ? /\.values\s*\(/.exec(after) : /\.set\s*\(/.exec(after)
        const argText = methodMatch ? extractCallArg(after, methodMatch.index) : ''
        const beforeText = text.slice(Math.max(0, match.index - 1200), match.index)

        // Check direct fields, `...audit`, or a local variable constructed right before the call
        const trimmedArg = argText.trim()
        const isIdentArg = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(trimmedArg)
        const payloadSource = isIdentArg ? beforeText : argText

        if (op === 'insert') {
          const hasCreatedBy = /\bcreatedBy\b/.test(payloadSource) || /\.\.\.audit\b/.test(payloadSource)
          const hasUpdatedBy = /\bupdatedBy\b/.test(payloadSource) || /\.\.\.audit\b/.test(payloadSource)
          if (!hasCreatedBy || !hasUpdatedBy) {
            violations.push(`${rel}:${lineNumber} insert(${tableName}) missing createdBy/updatedBy`)
          }
        } else {
          const hasUpdatedBy = /\bupdatedBy\b/.test(payloadSource) || /\.\.\.audit\b/.test(payloadSource)
          if (!hasUpdatedBy) {
            violations.push(`${rel}:${lineNumber} update(${tableName}) missing updatedBy`)
          }
        }
      }
    }

    expect(violations).toEqual([])
  })
})
