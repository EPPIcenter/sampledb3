import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../../__tests__/helpers/authenticated-route-test'
import {
  createTestBox,
  createTestContainerTypeUnit,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestPaper,
  createTestSheet,
  createTestSpecimen,
  createTestSpecimenType,
  createTestSpecimenTypeContainerType,
  createTestStorageContainer,
  createTestStorageType,
  createTestStrain,
  createTestStudy,
  createTestStudySubject,
  createTestTag,
  createTestUnit,
  seedLargeTestStudy,
} from '../../../__tests__/helpers/factories'
import { activityEvents, activityEventTargets, storageContainer } from '../../../db/schema'
import { setScannerConfigurations } from '../../settings'
import { createActivityRoutes } from '../../../routes/activity'
import { createCollectionsRoutes } from '../../../routes/collections'
import { createContainersRoutes } from '../../../routes/containers'
import { createControlsRoutes } from '../../../routes/controls'
import { createDataAuditRoutes } from '../../../routes/data-audit'
import { createDerivationsRoutes } from '../../../routes/derivations'
import { createImportsRoutes } from '../../../routes/imports'
import { createLocationsRoutes } from '../../../routes/locations'
import { createQpcrExperimentsRoutes } from '../../../routes/qpcr-experiments'
import { createReagentsRoutes } from '../../../routes/reagents'
import { createSpecimenTypesRoutes } from '../../../routes/specimen-types'
import { createStorageTypesRoutes } from '../../../routes/storage-types'
import { createStrainsRoutes } from '../../../routes/strains'
import { createStudiesRoutes } from '../../../routes/studies'
import { createSubjectsRoutes } from '../../../routes/subjects'
import { createTagsRoutes } from '../../../routes/tags'
import { createUnitsRoutes } from '../../../routes/units'
import { ACTIVITY_GUARD_EXCEPTIONS } from '../guard'
import { REDACTED_PLACEHOLDER } from '../redaction'
import { MAX_DELETE_CASCADE_TARGETS, MAX_FREE_TEXT_PREVIEW_LENGTH } from '../types'

async function getEvents(ctx: AuthenticatedRouteTestContext) {
  return ctx.db.select().from(activityEvents).all()
}

async function getTargetsForEvent(ctx: AuthenticatedRouteTestContext, eventId: number) {
  return ctx.db
    .select()
    .from(activityEventTargets)
    .where(eq(activityEventTargets.eventId, eventId))
    .all()
}

describe('Activity events for data edits, deletes, reference data, and redaction (#172)', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: { email: 'admin@test.com', name: 'Admin Operator', role: 'admin' },
      additionalUsers: [
        { key: 'member', email: 'member@test.com', name: 'Lab Member', role: 'member' },
      ],
      mount: (app, { db, sqlite }) => {
        app.route('/api/studies', createStudiesRoutes(db, sqlite))
        app.route('/api/subjects', createSubjectsRoutes(db))
        app.route('/api/containers', createContainersRoutes(db))
        app.route('/api/collections', createCollectionsRoutes(db))
        app.route('/api/admin/data-audit', createDataAuditRoutes(db))
        app.route('/api/locations', createLocationsRoutes(db, sqlite))
        app.route('/api/derivations', createDerivationsRoutes(db))
        app.route('/api/imports', createImportsRoutes(db))
        app.route('/api/blood-controls', createControlsRoutes(db))
        app.route('/api/qpcr-experiments', createQpcrExperimentsRoutes(db))
        app.route('/api/reagents', createReagentsRoutes(db))
        app.route('/api/specimen-types', createSpecimenTypesRoutes(db))
        app.route('/api/storage-types', createStorageTypesRoutes(db))
        app.route('/api/strains', createStrainsRoutes(db))
        app.route('/api/tags', createTagsRoutes(db))
        app.route('/api/units', createUnitsRoutes(db))
        app.route('/api/activity', createActivityRoutes(db))
      },
      clearSetupActivityEvents: true,
    })
  })

  afterEach(() => {
    ctx.cleanup()
  })

  describe('Studies', () => {
    it('records study.created and study.updated with truncated long descriptions', async () => {
      const longDesc = 'Study description '.repeat(20)
      const createRes = await ctx.request('/api/studies', {
        method: 'POST',
        json: {
          title: 'Malaria Cohort',
          shortCode: 'MAL-1',
          leadPerson: 'Dr. Rivera',
          isLongitudinal: true,
          description: longDesc,
        },
      })
      expect(createRes.status).toBe(201)
      const createdBody = await createRes.json()
      const studyId = createdBody.study.id

      let events = await getEvents(ctx)
      expect(events).toHaveLength(1)
      expect(events[0].action).toBe('study.created')
      expect(events[0].category).toBe('data')
      expect(events[0].targetType).toBe('study')
      expect(events[0].targetId).toBe(String(studyId))
      expect(events[0].targetLabel).toBe('MAL-1')
      expect(events[0].summary).toMatchObject({
        shortCode: 'MAL-1',
        title: 'Malaria Cohort',
        isLongitudinal: true,
        leadPerson: 'Dr. Rivera',
      })
      expect((events[0].summary?.description as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)

      const newLongDesc = 'Updated protocol note '.repeat(20)
      const updateRes = await ctx.request(`/api/studies/${studyId}`, {
        method: 'PUT',
        json: {
          title: 'Malaria Cohort 2026',
          description: newLongDesc,
        },
      })
      expect(updateRes.status).toBe(200)

      events = await getEvents(ctx)
      expect(events).toHaveLength(2)
      const editEvent = events[1]
      expect(editEvent.action).toBe('study.updated')
      const changes = editEvent.summary?.changes as Record<string, { from: unknown; to: unknown }>
      expect(changes.title).toEqual({ from: 'Malaria Cohort', to: 'Malaria Cohort 2026' })
      expect((changes.description.from as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect((changes.description.to as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect(changes.leadPerson).toBeUndefined()
    })

    it('records study.deleted with exact counts, 500 descendant links, and targetsTruncated on cascade > 500', async () => {
      const studyRow = await createTestStudy(ctx.db, {
        title: 'Large Cascade Study',
        shortCode: 'BIG-DEL',
        leadPerson: 'Lead',
      })
      const specType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
      // 200 subjects + 200 specimens + 200 containers = 600 descendants (> 500)
      seedLargeTestStudy(
        ctx.sqlite,
        { studyId: studyRow.id, specimenTypeId: specType.id, unitId: u.id },
        200,
      )

      const delRes = await ctx.request(`/api/studies/${studyRow.id}`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events).toHaveLength(1)
      expect(events[0].action).toBe('study.deleted')
      expect(events[0].category).toBe('delete')
      expect(events[0].targetType).toBe('study')
      expect(events[0].targetId).toBe(String(studyRow.id))
      expect(events[0].targetLabel).toBe('BIG-DEL')
      expect(events[0].summary).toEqual({
        shortCode: 'BIG-DEL',
        isTutorial: false,
        subjectsDeleted: 200,
        specimensDeleted: 200,
        containersDeleted: 200,
        targetsTruncated: true,
        destructive: true,
      })

      const targets = await getTargetsForEvent(ctx, events[0].id)
      const rootLinks = targets.filter((t) => t.entityType === 'study')
      const descendantLinks = targets.filter((t) => t.entityType !== 'study')
      expect(rootLinks).toEqual([
        { eventId: events[0].id, entityType: 'study', entityId: String(studyRow.id), relation: 'deleted' },
      ])
      expect(descendantLinks).toHaveLength(MAX_DELETE_CASCADE_TARGETS)
    })
  })

  describe('Subjects', () => {
    it('records subject.created, subject.updated, and subject.merged', async () => {
      const st = await createTestStudy(ctx.db, { title: 'Subj Study', shortCode: 'SUBJ-1', leadPerson: 'PI' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'Plasma' })
      const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })

      const createRes1 = await ctx.request('/api/subjects', {
        method: 'POST',
        json: { studyId: st.id, name: 'SUBJ-A' },
      })
      expect(createRes1.status).toBe(201)
      const subjAId = (await createRes1.json()).subject.id

      const createRes2 = await ctx.request('/api/subjects', {
        method: 'POST',
        json: { studyId: st.id, name: 'SUBJ-B' },
      })
      expect(createRes2.status).toBe(201)
      const subjBId = (await createRes2.json()).subject.id

      const editRes = await ctx.request(`/api/subjects/${subjAId}`, {
        method: 'PUT',
        json: { name: 'SUBJ-A-RENAMED' },
      })
      expect(editRes.status).toBe(200)

      // Seed a specimen + container on subjB to test merge counts
      const spec = await createTestSpecimen(ctx.db, specType.id, {
        studySubjectId: subjBId,
        collectionDate: '2026-01-10',
      })
      await createTestStorageContainer(ctx.db, { specimenId: spec.id, unitId: u.id })

      const mergeRes = await ctx.request(`/api/subjects/${subjAId}/merge`, {
        method: 'POST',
        json: { sourceId: subjBId },
      })
      expect(mergeRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events.map((e) => e.action)).toEqual([
        'subject.created',
        'subject.created',
        'subject.updated',
        'subject.merged',
      ])

      expect(events[0]).toMatchObject({
        targetType: 'subject',
        targetId: String(subjAId),
        targetLabel: 'SUBJ-A',
        summary: { studyShortCode: 'SUBJ-1' },
      })
      expect(events[2]).toMatchObject({
        targetType: 'subject',
        targetId: String(subjAId),
        targetLabel: 'SUBJ-A-RENAMED',
        summary: {
          studyShortCode: 'SUBJ-1',
          changes: { name: { from: 'SUBJ-A', to: 'SUBJ-A-RENAMED' } },
        },
      })
      expect(events[3]).toMatchObject({
        targetType: 'subject',
        targetId: String(subjAId),
        targetLabel: 'SUBJ-A-RENAMED',
        summary: {
          studyShortCode: 'SUBJ-1',
          sourceSubjectName: 'SUBJ-B',
          targetSubjectName: 'SUBJ-A-RENAMED',
          specimensMoved: 1,
          specimensMerged: 0,
          containersMoved: 1,
        },
      })
      const mergeTargets = await getTargetsForEvent(ctx, events[3].id)
      expect(mergeTargets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ entityType: 'subject', entityId: String(subjAId), relation: 'merged_into' }),
          expect.objectContaining({ entityType: 'subject', entityId: String(subjBId), relation: 'merged_from' }),
          expect.objectContaining({ entityType: 'study', entityId: String(st.id), relation: 'study' }),
          expect.objectContaining({ entityType: 'specimen', entityId: String(spec.id), relation: 'moved' }),
        ]),
      )
    })
  })

  describe('Containers (PATCH, Tag add/remove, truncation, exact quantity diff, redaction)', () => {
    it('records container.updated with truncated long comment, exact quantity diff, tag add/remove, and end-to-end redaction', async () => {
      const st = await createTestStudy(ctx.db, { title: 'C Study', shortCode: 'CS-1', leadPerson: 'PI' })
      const subj = await createTestStudySubject(ctx.db, { studyId: st.id, name: 'S1' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
      await createTestContainerTypeUnit(ctx.db, { containerType: 'micronix_tube', unitId: u.id })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'F1',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'PL-1', locationId: loc.id })
      const spec = await createTestSpecimen(ctx.db, specType.id, { studySubjectId: subj.id })
      const container = await createTestStorageContainer(ctx.db, {
        specimenId: spec.id,
        unitId: u.id,
      })
      await ctx.db
        .update(storageContainer)
        .set({
          totalQuantity: 100.5,
          remainingQuantity: 100.5,
          comment: 'Initial long comment ' + 'A'.repeat(250),
        })
        .where(eq(storageContainer.id, container.id))
      await createTestMicronixTube(ctx.db, {
        id: container.id,
        collectionId: plate.id,
        barcode: 'MT-9001',
        position: 'A01',
      })
      const qcTag = await createTestTag(ctx.db, { name: 'QC-Hold' })

      const newComment = 'Sensitive patient note ' + 'B'.repeat(250)
      const patchRes = await ctx.request(`/api/containers/${container.id}`, {
        method: 'PATCH',
        json: {
          remainingQuantity: 42.25,
          comment: newComment,
        },
      })
      expect(patchRes.status).toBe(200)

      const addTagRes = await ctx.request(`/api/containers/${container.id}/tags`, {
        method: 'POST',
        json: { tagId: qcTag.id },
      })
      expect(addTagRes.status).toBe(200)

      const rmTagRes = await ctx.request(`/api/containers/${container.id}/tags/${qcTag.id}`, {
        method: 'DELETE',
      })
      expect(rmTagRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events.map((e) => e.action)).toEqual([
        'container.updated',
        'container.tag_added',
        'container.tag_removed',
      ])

      const updateEvent = events[0]
      expect(updateEvent.targetLabel).toBe('MT-9001')
      const changes = updateEvent.summary?.changes as Record<string, { from: unknown; to: unknown }>
      expect(changes.remainingQuantity).toEqual({ from: 100.5, to: 42.25 })
      expect((changes.comment.from as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect((changes.comment.to as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect((changes.comment.to as string).startsWith('Sensitive patient note')).toBe(true)

      expect(events[1].summary).toEqual({ tagName: 'QC-Hold', tagId: qcTag.id })
      expect(events[2].summary).toEqual({ tagName: 'QC-Hold', tagId: qcTag.id })

      // Redact the container.updated event and verify sensitive text is gone from DB
      const redactRes = await ctx.request(`/api/activity/${updateEvent.id}/redact`, {
        method: 'POST',
      })
      expect(redactRes.status).toBe(200)
      const allEventsAfter = await getEvents(ctx)
      expect(JSON.stringify(allEventsAfter)).not.toContain('Sensitive patient note')
      expect(allEventsAfter.find((e) => e.id === updateEvent.id)?.summary).toEqual({
        containerType: 'micronix_tube',
        changes: {
          comment: { from: REDACTED_PLACEHOLDER, to: REDACTED_PLACEHOLDER },
          remainingQuantity: { from: 100.5, to: 42.25 },
        },
      })
      expect(allEventsAfter.some((e) => e.action === 'activity.redacted')).toBe(true)
    })
  })

  describe('Collections & Sheets', () => {
    it('records collection.created for all 4 collection types, collection.deleted_with_contents (with sheets), and collection.deleted_empty', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'Freezer 1',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })

      expect(
        (await ctx.request('/api/collections/plates/micronix', { method: 'POST', json: { name: 'P1', locationId: loc.id } })).status,
      ).toBe(201)
      expect(
        (await ctx.request('/api/collections/boxes/cryovial', { method: 'POST', json: { name: 'CB1', locationId: loc.id } })).status,
      ).toBe(201)
      const boxRes = await ctx.request('/api/collections/boxes', {
        method: 'POST',
        json: { name: 'B1', locationId: loc.id },
      })
      expect(boxRes.status).toBe(201)
      const boxId = (await boxRes.json()).box.id

      const bagRes = await ctx.request('/api/collections/bags', {
        method: 'POST',
        json: { name: 'BAG1', locationId: loc.id },
      })
      expect(bagRes.status).toBe(201)
      const bagId = (await bagRes.json()).bag.id

      // Add a sheet + paper + specimen + subject to the box, then delete-with-contents
      const st = await createTestStudy(ctx.db, { title: 'Paper Study', shortCode: 'PS-1', leadPerson: 'PI' })
      const subj = await createTestStudySubject(ctx.db, { studyId: st.id, name: 'PS-SUBJ' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'DBS' })
      const u = await createTestUnit(ctx.db, { symbol: 'spots', name: 'Spots', category: 'count' })
      const sh = await createTestSheet(ctx.db, { name: 'Sheet-1', boxId })
      const spec = await createTestSpecimen(ctx.db, specType.id, { studySubjectId: subj.id })
      const cont = await createTestStorageContainer(ctx.db, { specimenId: spec.id, unitId: u.id })
      await createTestPaper(ctx.db, { id: cont.id, sheetId: sh.id, sublabel: 'Spot-1' })

      const delBoxRes = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'box', id: boxId, removeEmptySubjects: true },
      })
      expect(delBoxRes.status).toBe(200)

      // Delete empty bag via data-audit
      const delEmptyRes = await ctx.request('/api/admin/data-audit/empty-collections/delete', {
        method: 'POST',
        json: { ids: { bag: [bagId] } },
      })
      expect(delEmptyRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events.map((e) => e.action)).toEqual([
        'collection.created',
        'collection.created',
        'collection.created',
        'collection.created',
        'collection.deleted_with_contents',
        'collection.deleted_empty',
      ])

      const delWithContents = events[4]
      expect(delWithContents).toMatchObject({
        category: 'delete',
        targetType: 'box',
        targetId: String(boxId),
        targetLabel: 'B1',
        summary: {
          collectionType: 'box',
          containersDeleted: 1,
          specimensDeleted: 1,
          subjectsDeleted: 1,
          sheetsDeleted: 1,
          destructive: true,
        },
      })
      const delTargets = await getTargetsForEvent(ctx, delWithContents.id)
      expect(delTargets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ entityType: 'box', entityId: String(boxId), relation: 'deleted' }),
          expect.objectContaining({ entityType: 'sheet', entityId: String(sh.id), relation: 'deleted' }),
          expect.objectContaining({ entityType: 'subject', entityId: String(subj.id), relation: 'deleted' }),
          expect.objectContaining({ entityType: 'specimen', entityId: String(spec.id), relation: 'deleted' }),
          expect.objectContaining({ entityType: 'container', entityId: String(cont.id), relation: 'deleted' }),
        ]),
      )

      expect(events[5]).toMatchObject({
        category: 'delete',
        targetType: 'bag',
        targetId: String(bagId),
        targetLabel: 'BAG1',
        summary: {
          collectionType: 'bag',
          emptyCollectionsDeleted: 1,
          collectionNames: ['BAG1'],
        },
      })
      expect((events[5]!.summary as Record<string, unknown>).destructive).toBeUndefined()
    })

    it('records collection.deleted_with_contents with exact counts, 500 descendant links, and targetsTruncated on cascade > 500', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'F-BigBox',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const st = await createTestStudy(ctx.db, { title: 'Big Box Study', shortCode: 'BBS-1', leadPerson: 'PI' })
      const subj = await createTestStudySubject(ctx.db, { studyId: st.id, name: 'BBS-S1' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'DBS' })
      const u = await createTestUnit(ctx.db, { symbol: 'spots', name: 'Spots', category: 'count' })
      const bigBox = await createTestBox(ctx.db, { name: 'BIG-BOX', locationId: loc.id })
      const sh = await createTestSheet(ctx.db, { name: 'BIG-SHEET', boxId: bigBox.id })

      // Seed 520 papers on the sheet under one specimen -> 522 descendants (> 500)
      const spec = await createTestSpecimen(ctx.db, specType.id, { studySubjectId: subj.id })
      ctx.sqlite.exec('BEGIN')
      const addContainer = ctx.sqlite.prepare(
        "INSERT INTO storage_container (specimen_id, unit_id, total_quantity, remaining_quantity, created, last_updated) VALUES (?, ?, 1, 1, '2024-01-01', '2024-01-01')",
      )
      const addPaper = ctx.sqlite.prepare('INSERT INTO paper (id, sheet_id, sublabel) VALUES (?, ?, ?)')
      for (let i = 0; i < 520; i++) {
        const res = addContainer.run(spec.id, u.id)
        addPaper.run(res.lastInsertRowid, sh.id, `Spot-${i}`)
      }
      ctx.sqlite.exec('COMMIT')

      const delRes = await ctx.request('/api/collections/delete-with-contents', {
        method: 'POST',
        json: { collectionType: 'box', id: bigBox.id, removeEmptySubjects: true },
      })
      expect(delRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events).toHaveLength(1)
      expect(events[0].action).toBe('collection.deleted_with_contents')
      expect(events[0].summary).toEqual({
        collectionType: 'box',
        containersDeleted: 520,
        specimensDeleted: 1,
        subjectsDeleted: 1,
        sheetsDeleted: 1,
        targetsTruncated: true,
        destructive: true,
      })

      const targets = await getTargetsForEvent(ctx, events[0].id)
      const descendantLinks = targets.filter(
        (t) => t.relation === 'deleted' && t.entityType !== 'box',
      )
      expect(descendantLinks).toHaveLength(MAX_DELETE_CASCADE_TARGETS)
    })
  })

  describe('Locations (edit and delete)', () => {
    it('records location.updated (with truncated description) and location.deleted', async () => {
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const root = await createTestLocation(ctx.db, {
        name: 'Freezer A',
        storageTypeId: String(storageType.id),
      })
      const shelf = await createTestLocation(ctx.db, {
        name: 'Shelf 1',
        parentId: root.id,
        canContainCollections: true,
      })

      const longDesc = 'Location notes '.repeat(25)
      const editRes = await ctx.request(`/api/locations/${shelf.id}`, {
        method: 'PUT',
        json: { name: 'Shelf 1A', description: longDesc },
      })
      expect(editRes.status).toBe(200)

      const delRes = await ctx.request(`/api/locations/${shelf.id}`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events.map((e) => e.action)).toEqual(['location.updated', 'location.deleted'])
      const changes = events[0].summary?.changes as Record<string, { from: unknown; to: unknown }>
      expect(changes.name).toEqual({ from: 'Shelf 1', to: 'Shelf 1A' })
      expect((changes.description.to as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect(events[1]).toMatchObject({
        category: 'delete',
        targetType: 'location',
        targetId: String(shelf.id),
      })
    })
  })

  describe('Derivations (single and CSV)', () => {
    it('records derivation.created, derivation.updated, derivation.deleted, and import.derivations_csv (zero on validate)', async () => {
      const st = await createTestStudy(ctx.db, { title: 'Deriv Study', shortCode: 'DS-1', leadPerson: 'PI' })
      const subj = await createTestStudySubject(ctx.db, { studyId: st.id, name: 'DS-S1' })
      const bloodType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const dnaType = await createTestSpecimenType(ctx.db, { name: 'DNA' })
      await createTestSpecimenTypeContainerType(ctx.db, { specimenTypeId: bloodType.id, containerType: 'micronix_tube' })
      await createTestSpecimenTypeContainerType(ctx.db, { specimenTypeId: dnaType.id, containerType: 'micronix_tube' })
      const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
      await createTestContainerTypeUnit(ctx.db, { containerType: 'micronix_tube', unitId: u.id, isDefault: true })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'F-Deriv',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const srcPlate = await createTestMicronixPlate(ctx.db, { name: 'SRC-PL', locationId: loc.id })
      const dstPlate = await createTestMicronixPlate(ctx.db, { name: 'DST-PL', locationId: loc.id })
      const spec = await createTestSpecimen(ctx.db, bloodType.id, {
        studySubjectId: subj.id,
        collectionDate: '2026-01-15',
      })
      const parentCont = await createTestStorageContainer(ctx.db, {
        specimenId: spec.id,
        unitId: u.id,
      })
      await ctx.db
        .update(storageContainer)
        .set({ totalQuantity: 100, remainingQuantity: 100 })
        .where(eq(storageContainer.id, parentCont.id))
      await createTestMicronixTube(ctx.db, {
        id: parentCont.id,
        collectionId: srcPlate.id,
        barcode: 'PAR-01',
        position: 'A01',
      })

      // Single derivation
      const deriveRes = await ctx.request(`/api/derivations/containers/${parentCont.id}/derive`, {
        method: 'POST',
        json: {
          derivationType: 'dna_extraction',
          specimenTypeName: 'DNA',
          container: {
            containerType: 'micronix_tube',
            barcode: 'CHILD-01',
            collection: { type: 'micronix_plate', id: dstPlate.id, position: 'A01' },
          },
          quantity: 50,
          unitSymbol: 'uL',
          quantityUsed: 20,
          protocol: 'Protocol '.repeat(30),
          notes: 'Notes '.repeat(40),
        },
      })
      expect(deriveRes.status).toBe(200)
      const derivationId = (await deriveRes.json()).derivation.id

      // Edit derivation
      const editRes = await ctx.request(`/api/derivations/derivations/${derivationId}`, {
        method: 'PATCH',
        json: { notes: 'Updated notes '.repeat(20) },
      })
      expect(editRes.status).toBe(200)

      // Validate CSV must leave 0 new events
      const csvText = [
        'parent_container_barcode,derivation_type,specimen_type_name,container_type,plate_name,position,container_barcode,quantity,unit_symbol',
        'PAR-01,dna_extraction,DNA,micronix_tube,DST-PL,A02,CHILD-02,25,uL',
        'PAR-01,dna_extraction,DNA,micronix_tube,DST-PL,A03,CHILD-03,25,uL',
      ].join('\n')
      const valRes = await ctx.request('/api/imports/derivations-csv/validate', {
        method: 'POST',
        json: { csv: csvText },
      })
      expect(valRes.status).toBe(200)
      expect(await getEvents(ctx)).toHaveLength(2)

      // Import CSV must write ONE import.derivations_csv event (not 2 derivation.created)
      const csvRes = await ctx.request('/api/imports/derivations-csv', {
        method: 'POST',
        json: { csv: csvText, fileName: 'dna_batch.csv' },
      })
      expect(csvRes.status).toBe(200)

      // Delete derivation
      const delRes = await ctx.request(`/api/derivations/derivations/${derivationId}`, {
        method: 'DELETE',
      })
      expect(delRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events.map((e) => e.action)).toEqual([
        'derivation.created',
        'derivation.updated',
        'import.derivations_csv',
        'derivation.deleted',
      ])
      expect((events[0].summary?.protocol as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect((events[0].summary?.notes as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect(events[2]).toMatchObject({
        category: 'import',
        summary: {
          derivationsCreated: 2,
          containersCreated: 2,
          fileName: 'dna_batch.csv',
        },
      })
      expect(events[3]).toMatchObject({
        category: 'delete',
        summary: {
          derivationType: 'dna_extraction',
          parentContainerId: parentCont.id,
          destructive: true,
        },
      })
    })
  })

  describe('Control definitions and Control batches', () => {
    it('records control definition & batch create/edit/bulk/create-with-specimens/specimen-delete/batch-delete events', async () => {
      const strain = await createTestStrain(ctx.db, { name: '3D7' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'DBS' })
      await createTestSpecimenTypeContainerType(ctx.db, { specimenTypeId: specType.id, containerType: 'micronix_tube' })
      const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
      await createTestContainerTypeUnit(ctx.db, { containerType: 'micronix_tube', unitId: u.id, isDefault: true })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'F-Ctrl',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'CTRL-PL', locationId: loc.id })

      // Create control definition
      const defRes = await ctx.request('/api/blood-controls', {
        method: 'POST',
        json: {
          name: '3D7 1000',
          targetDensity: 1000,
          strains: [{ strainId: strain.id, percentage: 100 }],
        },
      })
      expect(defRes.status).toBe(201)
      const defId = (await defRes.json()).control.id

      // Update control definition
      const patchDefRes = await ctx.request(`/api/blood-controls/${defId}`, {
        method: 'PATCH',
        json: { name: '3D7 1k' },
      })
      expect(patchDefRes.status).toBe(200)

      // Bulk create control definitions
      const bulkDefRes = await ctx.request('/api/blood-controls/definitions/bulk', {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensities: [100, 10],
          names: ['3D7 100', '3D7 10'],
        },
      })
      expect(bulkDefRes.status).toBe(201)

      // Create empty batch
      const batchRes = await ctx.request(`/api/blood-controls/${defId}/batches`, {
        method: 'POST',
        json: { name: 'BATCH-EMPTY', productionDate: '2026-02-01' },
      })
      expect(batchRes.status).toBe(201)
      const emptyBatchId = (await batchRes.json()).batch.id

      // Update batch
      const patchBatchRes = await ctx.request(`/api/blood-controls/batches/${emptyBatchId}`, {
        method: 'PATCH',
        json: { name: 'BATCH-RENAMED' },
      })
      expect(patchBatchRes.status).toBe(200)

      // Create batch with specimens
      const withSpecRes = await ctx.request('/api/blood-controls/batches/create-with-specimens', {
        method: 'POST',
        json: {
          batch: { controlDefinitionId: defId, name: 'BATCH-WITH-SPEC', productionDate: '2026-02-02' },
          specimens: [
            {
              specimenTypeName: 'DBS',
              collectionDate: '2026-02-02',
              containers: [
                {
                  containerType: 'micronix_tube',
                  barcode: 'CTRL-T1',
                  quantity: 50,
                  unitSymbol: 'uL',
                  collection: { type: 'micronix_plate', id: plate.id, position: 'A01' },
                },
              ],
            },
          ],
        },
      })
      expect(withSpecRes.status).toBe(201)
      const withSpecBody = await withSpecRes.json()
      const specBatchId = withSpecBody.batch.id
      const specId = withSpecBody.specimens[0].id

      // Bulk add specimens to batch
      const bulkAddRes = await ctx.request(`/api/blood-controls/batches/${specBatchId}/specimens/bulk`, {
        method: 'POST',
        json: {
          specimens: [
            {
              specimenTypeName: 'DBS',
              collectionDate: '2026-02-03',
              containers: [
                {
                  containerType: 'micronix_tube',
                  barcode: 'CTRL-T2',
                  quantity: 50,
                  unitSymbol: 'uL',
                  collection: { type: 'micronix_plate', id: plate.id, position: 'A02' },
                },
              ],
            },
          ],
        },
      })
      expect(bulkAddRes.status).toBe(201)

      // Create many batches with specimens -> folds into ONE event
      const manyRes = await ctx.request('/api/blood-controls/batches/create-many-with-specimens', {
        method: 'POST',
        json: {
          batches: [
            {
              batch: { controlDefinitionId: defId, name: 'BATCH-M1', productionDate: '2026-02-04' },
              specimens: [
                {
                  specimenTypeName: 'DBS',
                  containers: [
                    {
                      containerType: 'micronix_tube',
                      barcode: 'CTRL-M1',
                      quantity: 50,
                      unitSymbol: 'uL',
                      collection: { type: 'micronix_plate', id: plate.id, position: 'A03' },
                    },
                  ],
                },
              ],
            },
            {
              batch: { controlDefinitionId: defId, name: 'BATCH-M2', productionDate: '2026-02-05' },
              specimens: [
                {
                  specimenTypeName: 'DBS',
                  containers: [
                    {
                      containerType: 'micronix_tube',
                      barcode: 'CTRL-M2',
                      quantity: 50,
                      unitSymbol: 'uL',
                      collection: { type: 'micronix_plate', id: plate.id, position: 'A04' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      })
      expect(manyRes.status).toBe(201)

      // Delete one specimen from batch
      const delSpecRes = await ctx.request(
        `/api/blood-controls/batches/${specBatchId}/specimens/${specId}`,
        { method: 'DELETE' },
      )
      expect(delSpecRes.status).toBe(200)

      // Delete whole batch
      const delBatchRes = await ctx.request(`/api/blood-controls/batches/${specBatchId}`, {
        method: 'DELETE',
      })
      expect(delBatchRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events.map((e) => e.action)).toEqual([
        'control_definition.created',
        'control_definition.updated',
        'control_definition.created',
        'control_batch.created',
        'control_batch.updated',
        'control_batch.created_with_specimens',
        'specimen.registered',
        'control_batch.created_with_specimens',
        'control_batch.specimen_deleted',
        'control_batch.deleted',
      ])
      expect(events[2].summary).toEqual({ controlType: 'blood', createdCount: 2 })
      expect(events[5].summary).toMatchObject({
        batchCount: 1,
        specimensCreated: 1,
        containersCreated: 1,
        controlDefinitionName: '3D7 1k',
      })
      expect(events[7].summary).toMatchObject({
        batchCount: 2,
        specimensCreated: 2,
        containersCreated: 2,
      })
      expect(events[8].summary).toEqual({
        controlBatchName: 'BATCH-WITH-SPEC',
        containersDeleted: 1,
        destructive: true,
      })
      expect(events[9].summary).toEqual({
        controlDefinitionName: '3D7 1k',
        specimensDeleted: 1,
        containersDeleted: 1,
        destructive: true,
      })
    })

    it('records fileName (base name only), containerType, and collectionsCreated for control batch with specimens (Spec 2)', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'W2' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
      await createTestSpecimenTypeContainerType(ctx.db, { specimenTypeId: specType.id, containerType: 'micronix_tube' })
      await createTestSpecimenTypeContainerType(ctx.db, { specimenTypeId: specType.id, containerType: 'cryovial_tube' })
      await createTestContainerTypeUnit(ctx.db, { containerType: 'micronix_tube', unitId: u.id, isDefault: true })
      await createTestContainerTypeUnit(ctx.db, { containerType: 'cryovial_tube', unitId: u.id, isDefault: true })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'F-Spec2',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })

      const defRes = await ctx.request('/api/blood-controls', {
        method: 'POST',
        json: {
          name: 'W2 5k',
          controlType: 'blood',
          targetDensity: 5000,
          strains: [{ strainId: strain.id, percentage: 100 }],
        },
      })
      expect(defRes.status).toBe(201)
      const defId = ((await defRes.json()) as { control: { id: number } }).control.id

      // Single batch with newly auto-created plate and path-prefixed fileName
      const singleRes = await ctx.request('/api/blood-controls/batches/create-with-specimens', {
        method: 'POST',
        json: {
          fileName: '/Users/alice/imports/controls-single.csv',
          batch: { controlDefinitionId: defId, name: 'BATCH-S2-1', productionDate: '2026-03-01' },
          specimens: [
            {
              specimenTypeName: 'Blood',
              containers: [
                {
                  containerType: 'micronix_tube',
                  barcode: 'S2-T1',
                  quantity: 50,
                  unitSymbol: 'uL',
                  collection: {
                    type: 'micronix_plate',
                    name: 'S2-NEW-PLATE',
                    locationId: loc.id,
                    position: 'A01',
                  },
                },
              ],
            },
          ],
        },
      })
      expect(singleRes.status).toBe(201)
      const singleBody = (await singleRes.json()) as {
        createdCollections: Array<{ type: string; id: number; name: string }>
      }
      expect(singleBody.createdCollections).toEqual([
        expect.objectContaining({ type: 'micronix_plate', name: 'S2-NEW-PLATE' }),
      ])

      // Multi-batch with mixed container types, Windows path-prefixed fileName, and new collections
      const manyRes = await ctx.request('/api/blood-controls/batches/create-many-with-specimens', {
        method: 'POST',
        json: {
          fileName: 'C:\\Users\\alice\\controls-multi.csv',
          batches: [
            {
              batch: { controlDefinitionId: defId, name: 'BATCH-S2-M1', productionDate: '2026-03-02' },
              specimens: [
                {
                  specimenTypeName: 'Blood',
                  containers: [
                    {
                      containerType: 'micronix_tube',
                      barcode: 'S2-M1',
                      quantity: 50,
                      unitSymbol: 'uL',
                      collection: {
                        type: 'micronix_plate',
                        name: 'S2-MULTI-PLATE',
                        locationId: loc.id,
                        position: 'A01',
                      },
                    },
                  ],
                },
              ],
            },
            {
              batch: { controlDefinitionId: defId, name: 'BATCH-S2-M2', productionDate: '2026-03-03' },
              specimens: [
                {
                  specimenTypeName: 'Blood',
                  containers: [
                    {
                      containerType: 'cryovial_tube',
                      barcode: 'S2-M2',
                      quantity: 50,
                      unitSymbol: 'uL',
                      collection: {
                        type: 'cryovial_box',
                        name: 'S2-MULTI-BOX',
                        locationId: loc.id,
                        position: 'A01',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      })
      expect(manyRes.status).toBe(201)

      const events = (await getEvents(ctx)).filter((e) => e.action === 'control_batch.created_with_specimens')
      expect(events).toHaveLength(2)
      expect(events[0].summary).toMatchObject({
        batchCount: 1,
        containerType: 'micronix_tube',
        specimensCreated: 1,
        containersCreated: 1,
        controlDefinitionName: 'W2 5k',
        fileName: 'controls-single.csv',
        collectionsCreated: [
          expect.objectContaining({ type: 'micronix_plate', name: 'S2-NEW-PLATE' }),
        ],
      })
      expect(events[1].summary).toMatchObject({
        batchCount: 2,
        containerType: 'mixed',
        specimensCreated: 2,
        containersCreated: 2,
        fileName: 'controls-multi.csv',
        collectionsCreated: expect.arrayContaining([
          expect.objectContaining({ type: 'micronix_plate', name: 'S2-MULTI-PLATE' }),
          expect.objectContaining({ type: 'cryovial_box', name: 'S2-MULTI-BOX' }),
        ]),
      })
    })
  })

  describe('qPCR experiments & Reagents', () => {
    it('records qpcr_experiment create, update, plate_saved, wells_updated, results_uploaded, delete and reagent create/update', async () => {
      const st = await createTestStudy(ctx.db, { title: 'qPCR Study', shortCode: 'Q-1', leadPerson: 'PI' })
      const subj = await createTestStudySubject(ctx.db, { studyId: st.id, name: 'Q-S1' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'DNA' })
      const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const loc = await createTestLocation(ctx.db, {
        name: 'F-qPCR',
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'Q-PL', locationId: loc.id })
      const spec = await createTestSpecimen(ctx.db, specType.id, { studySubjectId: subj.id })
      const cont = await createTestStorageContainer(ctx.db, { specimenId: spec.id, unitId: u.id })
      await createTestMicronixTube(ctx.db, {
        id: cont.id,
        collectionId: plate.id,
        barcode: 'Q-MT-01',
        position: 'A01',
      })
      await setScannerConfigurations(ctx.db, {
        configurations: [
          {
            id: 'scan-test',
            name: 'Test Scanner',
            barcodeColumn: 'Tube ID',
            positionType: 'single',
            positionColumn: 'Position',
            skipRows: 0,
            isDefault: true,
          },
        ],
      })

      const createExpRes = await ctx.request('/api/qpcr-experiments', {
        method: 'POST',
        json: { name: 'Exp 1', templateFormat: 'biorad' },
      })
      expect(createExpRes.status).toBe(201)
      const expId = (await createExpRes.json()).id

      const patchExpRes = await ctx.request(`/api/qpcr-experiments/${expId}`, {
        method: 'PATCH',
        json: { name: 'Exp 1 Updated' },
      })
      expect(patchExpRes.status).toBe(200)

      const plateRes = await ctx.request(`/api/qpcr-experiments/${expId}/plate`, {
        method: 'POST',
        json: {
          csvText: 'Position,Tube ID\nA01,Q-MT-01\n',
          scannerConfigurationId: 'scan-test',
        },
      })
      expect(plateRes.status).toBe(200)

      const wellsRes = await ctx.request(`/api/qpcr-experiments/${expId}/wells`, {
        method: 'PATCH',
        json: { positions: ['B01', 'B02'], contentType: 'negative' },
      })
      expect(wellsRes.status).toBe(200)

      const bioradCsv = [
        'Well,Fluor,Target,Content,Sample,Cq,Starting Quantity (SQ)',
        'A01,FAM,varATS,Unkn,Q-MT-01,24.5,100',
      ].join('\n')
      const resultsRes = await ctx.request(`/api/qpcr-experiments/${expId}/results`, {
        method: 'POST',
        json: {
          fileContent: Buffer.from(bioradCsv, 'utf-8').toString('base64'),
          fileName: 'run1.csv',
          instrumentType: 'Biorad_CFX',
        },
      })
      expect(resultsRes.status).toBe(201)

      const delExpRes = await ctx.request(`/api/qpcr-experiments/${expId}`, {
        method: 'DELETE',
      })
      expect(delExpRes.status).toBe(204)

      // Reagents
      const createReagentRes = await ctx.request('/api/reagents', {
        method: 'POST',
        json: { name: 'Taq Polymerase', reagentType: 'enzyme', vendor: 'NEB' },
      })
      expect(createReagentRes.status).toBe(201)
      const reagentId = (await createReagentRes.json()).reagent.id

      const patchReagentRes = await ctx.request(`/api/reagents/${reagentId}`, {
        method: 'PATCH',
        json: { vendor: 'Thermo' },
      })
      expect(patchReagentRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events.map((e) => e.action)).toEqual([
        'qpcr_experiment.created',
        'qpcr_experiment.updated',
        'qpcr_experiment.plate_saved',
        'qpcr_experiment.wells_updated',
        'qpcr_experiment.results_uploaded',
        'qpcr_experiment.deleted',
        'reagent.created',
        'reagent.updated',
      ])
      expect(events[2].summary).toEqual({ wellCount: 1 })
      expect(events[3].summary).toEqual({ updatedCount: 2 })
      expect(events[4].summary).toEqual({
        instrumentType: 'Biorad_CFX',
        fileName: 'run1.csv',
        runCount: 1,
        wellResultCount: 1,
      })
      expect(events[5].summary).toEqual({ status: 'results_uploaded', runsDeleted: 1, wellsDeleted: 3 })
      expect(events[6].summary).toEqual({ reagentType: 'enzyme', vendor: 'NEB' })
      expect(events[7].summary).toEqual({ changes: { vendor: { from: 'NEB', to: 'Thermo' } } })
    })
  })

  describe('Reference data (crud-routes + specimen type container types)', () => {
    it('records reference_data.created/updated/deleted and specimen_type container type events', async () => {
      const longDesc = 'Storage description '.repeat(20)
      const createStRes = await ctx.request('/api/storage-types', {
        method: 'POST',
        json: { name: 'LN2 Tank', description: longDesc },
      })
      expect(createStRes.status).toBe(201)
      const stId = (await createStRes.json()).data.id

      const updateStRes = await ctx.request(`/api/storage-types/${stId}`, {
        method: 'PUT',
        json: { name: 'LN2 Tank Updated', description: 'Short desc' },
      })
      expect(updateStRes.status).toBe(200)

      const delStRes = await ctx.request(`/api/storage-types/${stId}`, { method: 'DELETE' })
      expect(delStRes.status).toBe(200)

      const specTypeRes = await ctx.request('/api/specimen-types', {
        method: 'POST',
        json: { name: 'Saliva' },
      })
      expect(specTypeRes.status).toBe(201)
      const specTypeId = (await specTypeRes.json()).data.id

      const addCtRes = await ctx.request(`/api/specimen-types/${specTypeId}/container-types`, {
        method: 'POST',
        json: { containerType: 'cryovial_tube' },
      })
      expect(addCtRes.status).toBe(200)

      const rmCtRes = await ctx.request(
        `/api/specimen-types/${specTypeId}/container-types/cryovial_tube`,
        { method: 'DELETE' },
      )
      expect(rmCtRes.status).toBe(200)

      const events = await getEvents(ctx)
      expect(events.map((e) => e.action)).toEqual([
        'reference_data.created',
        'reference_data.updated',
        'reference_data.deleted',
        'reference_data.created',
        'specimen_type.container_type_added',
        'specimen_type.container_type_removed',
      ])
      expect(events[0].category).toBe('reference')
      expect((events[0].summary?.description as string).length).toBe(MAX_FREE_TEXT_PREVIEW_LENGTH)
      expect(events[1].summary).toMatchObject({
        entityType: 'storage_type',
        changes: {
          name: { from: 'LN2 Tank', to: 'LN2 Tank Updated' },
          description: { to: 'Short desc' },
        },
      })
      expect(events[2].summary).toEqual({
        entityType: 'storage_type',
        name: 'LN2 Tank Updated',
        destructive: true,
      })
      expect(events[4].summary).toEqual({
        specimenTypeName: 'Saliva',
        containerType: 'cryovial_tube',
      })
      expect(events[5].summary).toEqual({
        specimenTypeName: 'Saliva',
        containerType: 'cryovial_tube',
      })
    })
  })

  describe('activity guard coverage', () => {
    it('does not exempt any of the #172 instrumented routes', () => {
      const exceptionKeys = new Set(ACTIVITY_GUARD_EXCEPTIONS.map((r) => `${r.method} ${r.path}`))
      const instrumentedBy172 = [
        'POST /api/studies',
        'PUT /api/studies/:id',
        'DELETE /api/studies/:id',
        'POST /api/subjects',
        'PUT /api/subjects/:id',
        'POST /api/subjects/:targetId/merge',
        'PATCH /api/containers/:id',
        'POST /api/containers/:id/tags',
        'DELETE /api/containers/:id/tags/:tagId',
        // #187, #188: archiving and returning to storage record container.archived / container.restored (ADR 0015)
        'POST /api/containers/:id/archive',
        'POST /api/containers/:id/restore',
        // #192: bulk archive records one container.archived event
        'POST /api/containers/archive',
        'POST /api/collections/plates/micronix',
        'POST /api/collections/boxes/cryovial',
        'POST /api/collections/boxes',
        'POST /api/collections/bags',
        'POST /api/collections/delete-with-contents',
        'POST /api/admin/data-audit/empty-collections/delete',
        'PUT /api/locations/:id',
        'DELETE /api/locations/:id',
        'POST /api/derivations/containers/:id/derive',
        'PATCH /api/derivations/derivations/:id',
        'DELETE /api/derivations/derivations/:id',
        'POST /api/imports/derivations-csv',
        'POST /api/blood-controls',
        'PATCH /api/blood-controls/:id',
        'POST /api/blood-controls/definitions/bulk',
        'POST /api/blood-controls/:id/batches',
        'PATCH /api/blood-controls/batches/:id',
        'DELETE /api/blood-controls/batches/:id',
        'POST /api/blood-controls/batches/create-with-specimens',
        'POST /api/blood-controls/batches/create-many-with-specimens',
        'POST /api/blood-controls/batches/:id/specimens/bulk',
        'DELETE /api/blood-controls/batches/:batchId/specimens/:specimenId',
        'POST /api/qpcr-experiments',
        'PATCH /api/qpcr-experiments/:id',
        'DELETE /api/qpcr-experiments/:id',
        'POST /api/qpcr-experiments/:id/plate',
        'PATCH /api/qpcr-experiments/:id/wells',
        'POST /api/qpcr-experiments/:id/results',
        'POST /api/reagents',
        'PATCH /api/reagents/:id',
        'POST /api/specimen-types',
        'PUT /api/specimen-types/:id',
        'DELETE /api/specimen-types/:id',
        'POST /api/specimen-types/:id/container-types',
        'DELETE /api/specimen-types/:id/container-types/:containerType',
        'POST /api/storage-types',
        'PUT /api/storage-types/:id',
        'DELETE /api/storage-types/:id',
        'POST /api/strains',
        'PUT /api/strains/:id',
        'DELETE /api/strains/:id',
        'POST /api/tags',
        'PUT /api/tags/:id',
        'DELETE /api/tags/:id',
        'POST /api/units',
        'PUT /api/units/:id',
        'DELETE /api/units/:id',
      ]

      for (const key of instrumentedBy172) {
        expect(exceptionKeys.has(key)).toBe(false)
      }
    })

    it('does not exempt DELETE /api/collections/:collectionType/:id', () => {
      const exceptionKeys = new Set(ACTIVITY_GUARD_EXCEPTIONS.map((r) => `${r.method} ${r.path}`))
      expect(exceptionKeys.has('DELETE /api/collections/:collectionType/:id')).toBe(false)
    })
  })
})
