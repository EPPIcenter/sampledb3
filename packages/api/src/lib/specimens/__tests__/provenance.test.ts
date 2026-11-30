import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import type { Database } from '../../../db/client'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import { strain as strainTable } from '../../../db/schema'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createTestSpecimen,
  createTestSpecimenType,
  createTestStudy,
  createTestStudySubject,
  createTestStrain,
  createTestUnit,
  createTestControlDefinition,
  createTestControlBatch,
} from '../../../__tests__/helpers/factories'
import { resolveSpecimenSource, resolveSpecimenSources, type ControlSource } from '../provenance'

describe('specimen provenance', () => {
  let testDb: Database
  let sqlite: SQLiteDatabase

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    testDb = setup.db
    sqlite = setup.sqlite
  })

  afterEach(() => {
    if (sqlite) {
      cleanupTestDatabase(sqlite)
    }
  })

  describe('resolveSpecimenSource', () => {
    it('resolves a subject source with the full study chain', async () => {
      const study = await createTestStudy(testDb, {
        title: 'Malaria Cohort',
        shortCode: 'MAL01',
        leadPerson: 'Dr. Grant',
      })
      const subject = await createTestStudySubject(testDb, { studyId: study.id, name: 'P-001' })
      const specimenType = await createTestSpecimenType(testDb, { name: 'Whole Blood' })
      const spec = await createTestSpecimen(testDb, specimenType.id, { studySubjectId: subject.id })

      const source = await resolveSpecimenSource(testDb, spec.id)

      expect(source).toEqual({
        type: 'subject',
        id: subject.id,
        name: 'P-001',
        study: {
          id: study.id,
          title: 'Malaria Cohort',
          code: 'MAL01',
          leadPerson: 'Dr. Grant',
        },
      })
    })

    it('resolves a control source with definition, density, unit, and structured strain composition', async () => {
      const strainA = await createTestStrain(testDb, { name: '3D7' })
      const strainB = await createTestStrain(testDb, { name: 'Dd2' })
      const unitRow = await createTestUnit(testDb, { symbol: 'p/uL', name: 'parasites per uL', category: 'concentration' })
      const definition = await createTestControlDefinition(testDb, {
        name: 'Blood mix 3D7/Dd2',
        controlType: 'blood',
        properties: {
          strains: [
            { id: strainA.id, name: '3D7', percentage: 70 },
            { id: strainB.id, name: 'Dd2', percentage: 30 },
          ],
          targetDensity: 10000,
          targetDensityUnitId: unitRow.id,
        },
      })
      const batch = await createTestControlBatch(testDb, definition.id, {
        name: 'Batch-June',
        productionDate: '2026-06-01',
      })
      const specimenType = await createTestSpecimenType(testDb, { name: 'Control Blood' })
      const spec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })

      const source = await resolveSpecimenSource(testDb, spec.id)

      expect(source).toEqual({
        type: 'control',
        id: batch.id,
        name: 'Batch-June',
        productionDate: '2026-06-01',
        controlType: 'blood',
        definitionName: 'Blood mix 3D7/Dd2',
        definition: { id: definition.id, name: 'Blood mix 3D7/Dd2' },
        targetDensity: 10000,
        targetDensityUnit: 'p/uL',
        targetDensityUnitId: unitRow.id,
        strainComposition: '3D7 (70%); Dd2 (30%)',
        strains: [
          { strainId: strainA.id, name: '3D7', percentage: 70 },
          { strainId: strainB.id, name: 'Dd2', percentage: 30 },
        ],
        propertiesError: null,
      })

      // Renaming a strain in the strain table updates resolved names on subsequent reads
      await testDb.update(strainTable).set({ name: '3D7-Updated' }).where(eq(strainTable.id, strainA.id))
      const refreshed = (await resolveSpecimenSource(testDb, spec.id)) as ControlSource
      expect(refreshed.strains).toEqual([
        { strainId: strainA.id, name: '3D7-Updated', percentage: 70 },
        { strainId: strainB.id, name: 'Dd2', percentage: 30 },
      ])
      expect(refreshed.strainComposition).toBe('3D7-Updated (70%); Dd2 (30%)')
    })

    it('resolves legacy strain-id-only entries with null percentages and clean strainComposition', async () => {
      const strainA = await createTestStrain(testDb, { name: '3D7' })
      const strainB = await createTestStrain(testDb, { name: 'HB3' })
      const definition = await createTestControlDefinition(testDb, {
        name: 'Legacy Mix',
        controlType: 'blood',
        properties: { strains: [strainA.id, strainB.id] },
      })
      const batch = await createTestControlBatch(testDb, definition.id, { name: 'Legacy-Batch' })
      const specimenType = await createTestSpecimenType(testDb, { name: 'Control Blood' })
      const spec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })

      const source = (await resolveSpecimenSource(testDb, spec.id)) as ControlSource

      expect(source.strains).toEqual([
        { strainId: strainA.id, name: '3D7', percentage: null },
        { strainId: strainB.id, name: 'HB3', percentage: null },
      ])
      expect(source.strainComposition).toBe('3D7; HB3')
      expect(source.propertiesError).toBeNull()
    })

    it('reports propertiesError instead of throwing when control_definition.properties is corrupt JSON or invalid shape', async () => {
      const strainA = await createTestStrain(testDb, { name: '3D7' })
      const healthyDef = await createTestControlDefinition(testDb, {
        name: 'Healthy Control',
        controlType: 'blood',
        properties: { strains: [{ id: strainA.id, name: '3D7', percentage: 100 }] },
      })
      const corruptJsonDef = await createTestControlDefinition(testDb, {
        name: 'Corrupt JSON Control',
        controlType: 'blood',
      })
      const badShapeDef = await createTestControlDefinition(testDb, {
        name: 'Bad Shape Control',
        controlType: 'blood',
      })

      sqlite.query('UPDATE control_definition SET properties = ? WHERE id = ?').run('{not-json', corruptJsonDef.id)
      sqlite
        .query('UPDATE control_definition SET properties = ? WHERE id = ?')
        .run(JSON.stringify({ strains: 'not-an-array' }), badShapeDef.id)

      const healthyBatch = await createTestControlBatch(testDb, healthyDef.id, { name: 'Healthy-B' })
      const corruptBatch = await createTestControlBatch(testDb, corruptJsonDef.id, { name: 'Corrupt-B' })
      const badShapeBatch = await createTestControlBatch(testDb, badShapeDef.id, { name: 'BadShape-B' })

      const specimenType = await createTestSpecimenType(testDb, { name: 'Control Blood' })
      const healthySpec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: healthyBatch.id })
      const corruptSpec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: corruptBatch.id })
      const badShapeSpec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: badShapeBatch.id })

      const map = await resolveSpecimenSources(testDb, [healthySpec.id, corruptSpec.id, badShapeSpec.id])

      const healthy = map.get(healthySpec.id) as ControlSource
      expect(healthy.propertiesError).toBeNull()
      expect(healthy.strains).toEqual([{ strainId: strainA.id, name: '3D7', percentage: 100 }])

      const corrupt = map.get(corruptSpec.id) as ControlSource
      expect(corrupt.strains).toEqual([])
      expect(corrupt.strainComposition).toBeNull()
      expect(corrupt.targetDensity).toBeNull()
      expect(corrupt.targetDensityUnit).toBeNull()
      expect(corrupt.targetDensityUnitId).toBeNull()
      expect(corrupt.propertiesError).toContain('Invalid control properties JSON')

      const badShape = map.get(badShapeSpec.id) as ControlSource
      expect(badShape.strains).toEqual([])
      expect(badShape.propertiesError).toContain('strains must be an array')
    })

    it('returns null for a nonexistent specimen', async () => {
      expect(await resolveSpecimenSource(testDb, 999999)).toBeNull()
    })
  })

  describe('resolveSpecimenSources (batch)', () => {
    it('resolves mixed subject and control specimens in one map', async () => {
      const study = await createTestStudy(testDb, { title: 'S', shortCode: 'SS01' })
      const subject = await createTestStudySubject(testDb, { studyId: study.id, name: 'Subj' })
      const definition = await createTestControlDefinition(testDb, { name: 'Def', controlType: 'plasma_positive' })
      const batch = await createTestControlBatch(testDb, definition.id, { name: 'CtrlBatch' })
      const specimenType = await createTestSpecimenType(testDb, { name: 'Serum' })
      const subjectSpec = await createTestSpecimen(testDb, specimenType.id, { studySubjectId: subject.id })
      const controlSpec = await createTestSpecimen(testDb, specimenType.id, { controlBatchId: batch.id })

      const map = await resolveSpecimenSources(testDb, [subjectSpec.id, controlSpec.id, 424242])

      expect(map.get(subjectSpec.id)).toMatchObject({ type: 'subject', name: 'Subj' })
      expect(map.get(controlSpec.id)).toMatchObject({ type: 'control', name: 'CtrlBatch', controlType: 'plasma_positive' })
      expect(map.get(424242) ?? null).toBeNull()
    })

    it('returns an empty map for an empty input', async () => {
      const map = await resolveSpecimenSources(testDb, [])
      expect(map.size).toBe(0)
    })
  })
})
