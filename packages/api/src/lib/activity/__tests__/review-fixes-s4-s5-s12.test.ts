import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { asc, eq } from 'drizzle-orm'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database } from '../../../db/client'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../../__tests__/helpers/authenticated-route-test'
import {
  createTestBox,
  createTestContainerTypeUnit,
  createTestControlBatch,
  createTestControlDefinition,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestStorageType,
  createTestStudy,
  createTestStudySubject,
  createTestUnit,
} from '../../../__tests__/helpers/factories'
import {
  activityEvents,
  activityEventTargets,
  specimenTypeContainerType,
  storageContainer,
} from '../../../db/schema'
import { executeMoves } from '../../container-move'
import { deleteEmptyCollections } from '../../data-audit'
import { deleteSpecimenFromBatch } from '../../controls/batch-delete'
import { createBatchWithSpecimens, addSpecimensToBatch } from '../../controls/batch-with-specimens'
import { createDerivation } from '../../derivations'
import { registerSpecimens } from '../../specimen-registration'
import { withActivityScope } from '../recorder'
import { MAX_SUMMARY_BYTES } from '../types'
import { createSettingsRoutes } from '../../../routes/settings'
import { createSubjectsRoutes } from '../../../routes/subjects'

async function createRootCollectionLocation(db: Database, name: string) {
  const st = await createTestStorageType(db, { name: `Freezer-${name}`, description: 'Test freezer' })
  return createTestLocation(db, {
    name,
    storageTypeId: String(st.id),
    canContainCollections: true,
  })
}

describe('Review fixes S4, S5, S12, and targetsTruncated', () => {
  describe('S4: chunked inArray lookups and skipping summary-only queries inside activity scope', () => {
    let db: Database
    let sqlite: SQLiteDatabase

    beforeEach(async () => {
      const setup = await setupTestDatabase()
      db = setup.db
      sqlite = setup.sqlite
    })

    afterEach(() => {
      cleanupTestDatabase(sqlite)
    })

    it('skips summary-only specimen_type and collection-name lookups when folding into an outer activity scope', async () => {
      const st = await createTestStudy(db, { title: 'Scope Study', shortCode: 'SC-1' })
      const subj = await createTestStudySubject(db, { studyId: st.id, name: 'SUBJ-1' })
      const specType = await createTestSpecimenType(db, { name: 'Whole Blood' })
      const u = await createTestUnit(db, { name: 'microliter', symbol: 'uL', category: 'volume' })
      await createTestContainerTypeUnit(db, { containerType: 'micronix_tube', unitId: u.id, isDefault: true })
      const loc = await createRootCollectionLocation(db, 'Freezer 1')
      const plate = await createTestMicronixPlate(db, { name: 'Plate-Scope', locationId: loc.id })
      await db
        .insert(specimenTypeContainerType)
        .values({ specimenTypeId: specType.id, containerType: 'micronix_tube' })
        .onConflictDoNothing()

      const preparedSql: string[] = []
      const origPrepare = sqlite.prepare.bind(sqlite)
      const origQuery = sqlite.query.bind(sqlite)
      sqlite.prepare = ((sqlText: string, ...rest: unknown[]) => {
        preparedSql.push(sqlText)
        return (origPrepare as (s: string, ...r: unknown[]) => ReturnType<SQLiteDatabase['prepare']>)(
          sqlText,
          ...rest,
        )
      }) as typeof sqlite.prepare
      sqlite.query = ((sqlText: string) => {
        preparedSql.push(sqlText)
        return origQuery(sqlText)
      }) as typeof sqlite.query

      try {
        await withActivityScope(
          db,
          {
            action: 'import.specimens_bulk',
            summary: { specimensCreated: 1, containersCreated: 1 },
          },
          async () => {
            await registerSpecimens(db, [
              {
                source: { subjectId: subj.id },
                specimenTypeId: specType.id,
                collectionDate: '2026-11-01',
                containers: [
                  {
                    containerType: 'micronix_tube',
                    barcode: 'SCOPE-BC-1',
                    unitId: u.id,
                    totalQuantity: 100,
                    remainingQuantity: 100,
                    collection: { type: 'micronix_plate', name: plate.name, position: 'A01' },
                  },
                ],
              },
            ])
          },
        )
      } finally {
        sqlite.prepare = origPrepare
        sqlite.query = origQuery
      }

      // After writing the container, recordSpecimenRegistrationActivity should NOT query
      // specimen_type.name or micronix_plate.name just to build a discarded summary.
      const summaryOnlySpecimenTypeQueries = preparedSql.filter(
        (s) => s.includes('select "name" from "specimen_type"'),
      )
      expect(summaryOnlySpecimenTypeQueries).toHaveLength(0)
    })
  })

  describe('S5: summaries stay under 4 KB with realistic large inputs', () => {
    let ctx: AuthenticatedRouteTestContext

    beforeEach(async () => {
      ctx = await setupAuthenticatedRouteTest({
        user: { email: 'admin@test.com', name: 'Admin User', role: 'admin' },
        mount: (app, { db }) => {
          app.route('/api/settings', createSettingsRoutes(db))
          app.route('/api/subjects', createSubjectsRoutes(db))
        },
      })
    })

    afterEach(() => {
      ctx.cleanup()
    })

    it('caps sourceCollections and targetCollections in scan_move.executed with totals and truncated flags', async () => {
      const st = await createTestStudy(ctx.db, { title: 'Move Study', shortCode: 'MV-1' })
      const subj = await createTestStudySubject(ctx.db, { studyId: st.id, name: 'MV-SUBJ' })
      const specType = await createTestSpecimenType(ctx.db, { name: 'DBS' })
      const spec = await createTestSpecimen(ctx.db, specType.id, {
        studySubjectId: subj.id,
      })
      const mvUnit = await createTestUnit(ctx.db, { name: 'microliter', symbol: 'uL', category: 'volume' })
      const loc = await createRootCollectionLocation(ctx.db, 'Freezer Move')

      const mappings: Array<{ fromCollectionName: string; toCollectionName: string }> = []
      const moves: Array<{
        identifier: { type: 'barcode'; barcode: string }
        targetPosition: string
        mappingIndex: number
      }> = []

      for (let i = 1; i <= 30; i++) {
        const srcName = `SOURCE-MICRONIX-PLATE-LONG-IDENTIFIER-NUMBER-${String(i).padStart(3, '0')}`
        const dstName = `TARGET-MICRONIX-PLATE-LONG-IDENTIFIER-NUMBER-${String(i).padStart(3, '0')}`
        const srcPlate = await createTestMicronixPlate(ctx.db, { name: srcName, locationId: loc.id })
        await createTestMicronixPlate(ctx.db, { name: dstName, locationId: loc.id })
        const container = await createTestStorageContainer(ctx.db, {
          specimenId: spec.id,
          unitId: mvUnit.id,
        })
        await createTestMicronixTube(ctx.db, {
          containerId: container.id,
          collectionId: srcPlate.id,
          barcode: `MV-BC-${String(i).padStart(3, '0')}`,
          position: 'A01',
        })
        mappings.push({ fromCollectionName: srcName, toCollectionName: dstName })
        moves.push({
          identifier: { type: 'barcode', barcode: `MV-BC-${String(i).padStart(3, '0')}` },
          targetPosition: 'A01',
          mappingIndex: i - 1,
        })
      }

      const result = await executeMoves(
        ctx.db,
        {
          collectionType: 'micronix_plate',
          mappings,
          moves,
          atomicMode: 'all_or_nothing',
        },
        { userId: 1 },
      )
      expect(result.success).toBe(true)
      expect(result.moved).toBe(30)

      const events = await ctx.db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'scan_move.executed'))
        .all()
      expect(events).toHaveLength(1)
      const summary = events[0]!.summary as Record<string, unknown>
      expect(Buffer.byteLength(JSON.stringify(summary), 'utf8')).toBeLessThanOrEqual(MAX_SUMMARY_BYTES)
      expect(summary.sourceCollectionsTotal).toBe(30)
      expect(summary.sourceCollectionsTruncated).toBe(true)
      expect(summary.targetCollectionsTotal).toBe(30)
      expect(summary.targetCollectionsTruncated).toBe(true)
      expect((summary.sourceCollections as unknown[]).length).toBeLessThan(30)
      expect((summary.targetCollections as unknown[]).length).toBeLessThan(30)
    })

    it('keeps setting.updated under 4 KB when saving 25 configurations with long names', async () => {
      const longConfigs = Array.from({ length: 25 }, (_, idx) => ({
        name: `Export Configuration With Very Long Descriptive Lab Name #${String(idx + 1).padStart(2, '0')} - ${'X'.repeat(80)}`,
        columns: ['barcode', 'position', 'study_short_code', 'subject_name'],
      }))

      const res = await ctx.request('/api/settings/export_configurations', {
        method: 'PUT',
        json: { configurations: longConfigs },
      })
      expect(res.status).toBe(200)

      const events = await ctx.db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'setting.updated'))
        .all()
      expect(events).toHaveLength(1)
      const summary = events[0]!.summary as Record<string, unknown>
      expect(Buffer.byteLength(JSON.stringify(summary), 'utf8')).toBeLessThanOrEqual(MAX_SUMMARY_BYTES)
      const after = summary.after as Record<string, unknown>
      expect(after.configurationCount).toBe(25)
      expect(after.namesTruncated).toBe(true)
    })

    it('caps studyShortCodes in bulk subject imports so summary stays under 4 KB', async () => {
      const subjectsPayload: Array<{ studyShortCode: string; name: string }> = []
      for (let i = 1; i <= 60; i++) {
        const code = `STUDY-LONG-CODE-${String(i).padStart(3, '0')}`
        await createTestStudy(ctx.db, { title: `Study ${i}`, shortCode: code })
        subjectsPayload.push({ studyShortCode: code, name: `SUBJ-${i}` })
      }

      const res = await ctx.request('/api/subjects/bulk', {
        method: 'POST',
        json: { subjects: subjectsPayload, fileName: 'many-studies.csv' },
      })
      expect(res.status).toBe(201)

      const events = await ctx.db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'import.subjects_bulk'))
        .all()
      expect(events).toHaveLength(1)
      const summary = events[0]!.summary as Record<string, unknown>
      expect(Buffer.byteLength(JSON.stringify(summary), 'utf8')).toBeLessThanOrEqual(MAX_SUMMARY_BYTES)
      expect(summary.studyShortCodesTotal).toBe(60)
      expect(summary.studyShortCodesTruncated).toBe(true)
      expect((summary.studyShortCodes as string[]).length).toBeLessThan(60)
    })
  })

  describe('S12: no duplicate target-relation rows in batch-with-specimens and derivations', () => {
    let db: Database
    let sqlite: SQLiteDatabase

    beforeEach(async () => {
      const setup = await setupTestDatabase()
      db = setup.db
      sqlite = setup.sqlite
    })

    afterEach(() => {
      cleanupTestDatabase(sqlite)
    })

    it('emits only one relation per specimen and control_batch in createBatchWithSpecimens and addSpecimensToBatch', async () => {
      const def = await createTestControlDefinition(db, { name: 'DBS Control', controlType: 'blood' })
      const specType = await createTestSpecimenType(db, { name: 'DBS' })
      const u = await createTestUnit(db, { name: 'microliter', symbol: 'uL', category: 'volume' })
      await createTestContainerTypeUnit(db, { containerType: 'micronix_tube', unitId: u.id, isDefault: true })
      const loc = await createRootCollectionLocation(db, 'Freezer Ctrl')
      const plate = await createTestMicronixPlate(db, { name: 'Ctrl-Plate-1', locationId: loc.id })
      await db
        .insert(specimenTypeContainerType)
        .values({ specimenTypeId: specType.id, containerType: 'micronix_tube' })
        .onConflictDoNothing()

      const created = await createBatchWithSpecimens(
        db,
        {
          batch: { controlDefinitionId: def.id, name: 'Batch-S12', productionDate: '2026-11-01' },
          specimens: [
            {
              specimenTypeName: 'DBS',
              collectionDate: '2026-11-01',
              containers: [
                {
                  containerType: 'micronix_tube',
                  barcode: 'CTRL-S12-01',
                  quantity: 50,
                  unitSymbol: 'uL',
                  collection: { type: 'micronix_plate', name: plate.name, position: 'A01' },
                },
              ],
            },
          ],
        },
        undefined,
      )

      const createEvents = await db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'control_batch.created_with_specimens'))
        .all()
      expect(createEvents).toHaveLength(1)

      const createTargets = await db
        .select()
        .from(activityEventTargets)
        .where(eq(activityEventTargets.eventId, createEvents[0]!.id))
        .all()
      const createBatchLinks = createTargets.filter(
        (t) => t.entityType === 'control_batch' && t.entityId === String(created.batch.id),
      )
      const createSpecLinks = createTargets.filter(
        (t) => t.entityType === 'specimen' && t.entityId === String(created.specimens[0]!.id),
      )
      expect(createBatchLinks.map((t) => t.relation)).toEqual(['created'])
      expect(createSpecLinks.map((t) => t.relation)).toEqual(['created'])

      // Now add another container to the same (reused) specimen via addSpecimensToBatch
      await addSpecimensToBatch(
        db,
        created.batch.id,
        {
          specimens: [
            {
              specimenTypeName: 'DBS',
              collectionDate: '2026-11-01',
              containers: [
                {
                  containerType: 'micronix_tube',
                  barcode: 'CTRL-S12-02',
                  quantity: 50,
                  unitSymbol: 'uL',
                  collection: { type: 'micronix_plate', name: plate.name, position: 'A02' },
                },
              ],
            },
          ],
        },
        undefined,
      )

      const addEvents = await db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'specimen.registered'))
        .orderBy(asc(activityEvents.id))
        .all()
      expect(addEvents).toHaveLength(1)

      const addTargets = await db
        .select()
        .from(activityEventTargets)
        .where(eq(activityEventTargets.eventId, addEvents[0]!.id))
        .all()
      const addBatchLinks = addTargets.filter(
        (t) => t.entityType === 'control_batch' && t.entityId === String(created.batch.id),
      )
      const addSpecLinks = addTargets.filter(
        (t) => t.entityType === 'specimen' && t.entityId === String(created.specimens[0]!.id),
      )
      expect(addBatchLinks.map((t) => t.relation)).toEqual(['updated'])
      expect(addSpecLinks.map((t) => t.relation)).toEqual(['updated'])
    })

    it('emits only one relation per derived specimen in createDerivation', async () => {
      const st = await createTestStudy(db, { title: 'Deriv Study', shortCode: 'DV-1' })
      const subj = await createTestStudySubject(db, { studyId: st.id, name: 'DV-SUBJ' })
      const parentType = await createTestSpecimenType(db, { name: 'Whole Blood' })
      const childType = await createTestSpecimenType(db, { name: 'DNA' })
      const unit = await createTestUnit(db, { name: 'microliter', symbol: 'uL', category: 'volume' })
      await createTestContainerTypeUnit(db, { containerType: 'micronix_tube', unitId: unit.id, isDefault: true })
      const loc = await createRootCollectionLocation(db, 'Freezer Deriv')
      const plate = await createTestMicronixPlate(db, { name: 'Deriv-Plate-1', locationId: loc.id })
      await db
        .insert(specimenTypeContainerType)
        .values([
          { specimenTypeId: parentType.id, containerType: 'micronix_tube' },
          { specimenTypeId: childType.id, containerType: 'micronix_tube' },
        ])
        .onConflictDoNothing()

      const parentSpec = await createTestSpecimen(db, parentType.id, {
        studySubjectId: subj.id,
      })
      const parentContainer = await createTestStorageContainer(db, {
        specimenId: parentSpec.id,
        unitId: unit.id,
      })
      await createTestMicronixTube(db, {
        containerId: parentContainer.id,
        collectionId: plate.id,
        barcode: 'DV-PARENT-1',
        position: 'A01',
      })

      const res = await createDerivation(db, {
        parentContainerId: parentContainer.id,
        derivationType: 'dna_extraction',
        specimenTypeName: 'DNA',
        container: {
          containerType: 'micronix_tube',
          barcode: 'DV-CHILD-1',
          collection: { type: 'micronix_plate', name: plate.name, position: 'A02' },
        },
        quantity: 50,
        unitSymbol: 'uL',
      })

      const events = await db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'derivation.created'))
        .all()
      expect(events).toHaveLength(1)

      const targets = await db
        .select()
        .from(activityEventTargets)
        .where(eq(activityEventTargets.eventId, events[0]!.id))
        .all()
      const specLinks = targets.filter(
        (t) => t.entityType === 'specimen' && t.entityId === String(res.specimen!.id),
      )
      expect(specLinks.map((t) => t.relation)).toEqual(['created'])
    })
  })

  describe('Spec (low): targetsTruncated on collection.deleted_empty and control_batch.specimen_deleted', () => {
    let db: Database
    let sqlite: SQLiteDatabase

    beforeEach(async () => {
      const setup = await setupTestDatabase()
      db = setup.db
      sqlite = setup.sqlite
    })

    afterEach(() => {
      cleanupTestDatabase(sqlite)
    })

    it('records targetsTruncated on collection.deleted_empty when > 500 empty collections are deleted', async () => {
      const loc = await createRootCollectionLocation(db, 'Freezer Empty')
      const boxIds: number[] = []
      for (let i = 1; i <= 505; i++) {
        const b = await createTestBox(db, { name: `EMPTY-BOX-${String(i).padStart(4, '0')}`, locationId: loc.id })
        boxIds.push(b.id)
      }

      const res = await deleteEmptyCollections(db, { ids: { box: boxIds } })
      expect(res.deleted).toBe(505)

      const events = await db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'collection.deleted_empty'))
        .all()
      expect(events).toHaveLength(1)
      const summary = events[0]!.summary as Record<string, unknown>
      expect(Buffer.byteLength(JSON.stringify(summary), 'utf8')).toBeLessThanOrEqual(MAX_SUMMARY_BYTES)
      expect(summary.emptyCollectionsDeleted).toBe(505)
      expect(summary.targetsTruncated).toBe(true)
    })

    it('records targetsTruncated on control_batch.specimen_deleted when > 500 containers are deleted', async () => {
      const def = await createTestControlDefinition(db, { name: 'Big Control', controlType: 'blood' })
      const batch = await createTestControlBatch(db, def.id, { name: 'Big Batch' })
      const specType = await createTestSpecimenType(db, { name: 'DBS' })
      const spec = await createTestSpecimen(db, specType.id, {
        controlBatchId: batch.id,
      })
      const ctrlUnit = await createTestUnit(db, { name: 'microliter', symbol: 'uL', category: 'volume' })

      const now = '2026-11-01 00:00:00'
      await db.insert(storageContainer).values(
        Array.from({ length: 505 }, () => ({
          specimenId: spec.id,
          unitId: ctrlUnit.id,
          totalQuantity: 1,
          remainingQuantity: 1,
          created: now,
          lastUpdated: now,
        })),
      )

      await deleteSpecimenFromBatch(db, batch.id, spec.id)

      const events = await db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'control_batch.specimen_deleted'))
        .all()
      expect(events).toHaveLength(1)
      const summary = events[0]!.summary as Record<string, unknown>
      expect(summary.containersDeleted).toBe(505)
      expect(summary.targetsTruncated).toBe(true)
    })
  })
})
