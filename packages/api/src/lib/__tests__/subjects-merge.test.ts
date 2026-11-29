import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { setupTestDatabase, cleanupTestDatabase } from '../../__tests__/helpers/db-setup'
import {
  createTestStudy,
  createTestStudySubject,
  createTestSpecimenType,
  createTestStorageContainer,
  createTestUnit,
} from '../../__tests__/helpers/factories'
import { mergeSubjects, validateSubjectsForMerge } from '../subjects/merge'
import { studySubject, specimen, storageContainer } from '../../db/schema'
import type { Database } from '../../db/client'

describe('subjects merge', () => {
  let testDb: Database
  let sqlite: Awaited<ReturnType<typeof setupTestDatabase>>['sqlite']

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    testDb = setup.db
    sqlite = setup.sqlite
  })

  afterEach(() => {
    if (sqlite) cleanupTestDatabase(sqlite)
  })

  it('rejects merge across different studies', async () => {
    const studyA = await createTestStudy(testDb, { title: 'Study A', shortCode: 'MRG-A' })
    const studyB = await createTestStudy(testDb, { title: 'Study B', shortCode: 'MRG-B' })
    const target = await createTestStudySubject(testDb, { studyId: studyA.id, name: 'T' })
    const source = await createTestStudySubject(testDb, { studyId: studyB.id, name: 'S' })
    const result = await validateSubjectsForMerge(testDb, target.id, source.id)
    expect(result.valid).toBe(false)
    expect(result.error).toContain('same study')
  })

  it('transfers specimens and deletes source subject', async () => {
    const study = await createTestStudy(testDb, { title: 'Merge Study', shortCode: 'MRG-1' })
    const type = await createTestSpecimenType(testDb, { name: 'Whole Blood' })
    const target = await createTestStudySubject(testDb, { studyId: study.id, name: 'TARGET' })
    const source = await createTestStudySubject(testDb, { studyId: study.id, name: 'SOURCE' })
    const now = new Date().toISOString()
    await testDb.insert(specimen).values({
      studySubjectId: source.id,
      specimenTypeId: type.id,
      created: now,
      lastUpdated: now,
    })

    const result = await mergeSubjects(testDb, target.id, source.id, undefined)
    expect(result.specimensTransferred).toBe(1)
    expect(result.targetSubject.id).toBe(target.id)

    const remaining = await testDb.select().from(studySubject).where(eq(studySubject.id, source.id)).get()
    expect(remaining).toBeUndefined()
  })

  it('rolls back merged and transferred specimens when deleting the source subject fails partway', async () => {
    const study = await createTestStudy(testDb, { title: 'Rollback Study', shortCode: 'MRG-RB' })
    const blood = await createTestSpecimenType(testDb, { name: 'Whole Blood' })
    const dbs = await createTestSpecimenType(testDb, { name: 'DBS' })
    const unit = await createTestUnit(testDb, { symbol: 'uL', name: 'microliter', category: 'volume' })
    const target = await createTestStudySubject(testDb, { studyId: study.id, name: 'TARGET-RB' })
    const source = await createTestStudySubject(testDb, { studyId: study.id, name: 'SOURCE-RB' })
    const old = '2020-01-01T00:00:00.000Z'
    await testDb.update(studySubject).set({ lastUpdated: old }).where(eq(studySubject.id, target.id))

    const [targetBlood] = await testDb
      .insert(specimen)
      .values({ studySubjectId: target.id, specimenTypeId: blood.id, collectionDate: '2024-01-01', created: old, lastUpdated: old })
      .returning()
    const [sourceBlood] = await testDb
      .insert(specimen)
      .values({ studySubjectId: source.id, specimenTypeId: blood.id, collectionDate: '2024-01-01', created: old, lastUpdated: old })
      .returning()
    const [sourceDbs] = await testDb
      .insert(specimen)
      .values({ studySubjectId: source.id, specimenTypeId: dbs.id, collectionDate: '2024-02-01', created: old, lastUpdated: old })
      .returning()
    const container = await createTestStorageContainer(testDb, { specimenId: sourceBlood.id, unitId: unit.id })

    // Fail on the final delete of the source subject, after container merge, specimen delete,
    // specimen transfer, and target subject audit update have all run.
    sqlite.exec(`
      CREATE TRIGGER fail_source_subject_delete BEFORE DELETE ON study_subject
      WHEN OLD.id = ${source.id}
      BEGIN SELECT RAISE(ABORT, 'simulated merge failure'); END
    `)

    await expect(mergeSubjects(testDb, target.id, source.id, undefined)).rejects.toThrow('simulated merge failure')

    expect(sqlite.inTransaction).toBe(false)
    expect(await testDb.select().from(studySubject).where(eq(studySubject.id, source.id)).get()).toBeDefined()
    const afterTarget = await testDb.select().from(studySubject).where(eq(studySubject.id, target.id)).get()
    expect(afterTarget?.lastUpdated).toBe(old)

    const afterSourceBlood = await testDb.select().from(specimen).where(eq(specimen.id, sourceBlood.id)).get()
    expect(afterSourceBlood?.studySubjectId).toBe(source.id)
    const afterTargetBlood = await testDb.select().from(specimen).where(eq(specimen.id, targetBlood.id)).get()
    expect(afterTargetBlood?.studySubjectId).toBe(target.id)
    const afterSourceDbs = await testDb.select().from(specimen).where(eq(specimen.id, sourceDbs.id)).get()
    expect(afterSourceDbs?.studySubjectId).toBe(source.id)

    const afterContainer = await testDb.select().from(storageContainer).where(eq(storageContainer.id, container.id)).get()
    expect(afterContainer?.specimenId).toBe(sourceBlood.id)
  })
})
