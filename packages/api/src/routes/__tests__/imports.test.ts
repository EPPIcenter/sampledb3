import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { authenticatedRequest } from '../../__tests__/helpers/test-client'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import { createImportsRoutes } from '../imports'
import {
  createTestStudy,
  createTestStudySubject,
  createTestSpecimenType,
  createTestLocation,
  createTestMicronixPlate,
  createTestStorageType,
  createTestUnit,
} from '../../__tests__/helpers/factories'
import { studySubject, specimen, specimenTypeContainerType, containerTypeUnit, micronixPlate, micronixTube, cryovialBox, box, sheet, settings, storageContainer } from '../../db/schema'
import {
  BULK_IMPORT_NEW_SUBJECTS_CAP,
  bulkCombinedImportResponseSchema,
  bulkCombinedValidateResponseSchema,
} from '@sampledb/contract'
import { setContainerDefaults } from '../../lib/settings'
import { eq } from 'drizzle-orm'
import { failInsertsWithUniqueViolation } from '../../__tests__/helpers/constraint-race'
import { specimenSummaryWireSchema } from '@sampledb/contract/wire'

describe('Imports API', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: {
        email: 'admin@test.com',
        name: 'Admin',
        password: 'password123',
        role: 'admin',
      },
      mount: (app, { db }) => {
        app.route('/api/imports', createImportsRoutes(db))
      },
    })
  })

  afterEach(() => {
    ctx.cleanup()
  })

  describe('POST /api/imports/derivations-csv', () => {
    it('returns 400 with invalid body (empty csv)', async () => {
      const res = await ctx.request('/api/imports/derivations-csv', {
        method: 'POST',
        json: { csv: '' },
      })
      expect(res.status).toBe(400)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/imports/derivations-csv', {
        method: 'POST',
        json: { csv: 'parent_container_id,container_type\n1,micronix_tube' },
      })
      expect(res.status).toBe(401)
    })
  })

  describe('POST /api/imports/derivations-csv/validate', () => {
    it('returns 400 with invalid body (empty csv)', async () => {
      const res = await ctx.request('/api/imports/derivations-csv/validate', {
        method: 'POST',
        json: { csv: '' },
      })
      expect(res.status).toBe(400)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), '/api/imports/derivations-csv/validate', {
        method: 'POST',
        json: { csv: 'header' },
      })
      expect(res.status).toBe(401)
    })
  })

  describe('derivation settings from the web defaults', () => {
    // The web sends '' for every setting left on "In CSV (per row)".
    const perRowSettings = {
      derivationType: '',
      specimenTypeName: '',
      containerType: '',
      protocol: '',
      derivationDate: '',
    }

    it('accepts containerType "" (per row) on validate', async () => {
      const res = await ctx.request('/api/imports/derivations-csv/validate', {
        method: 'POST',
        json: { csv: 'parent_container_id,container_type\n1,micronix_tube', settings: perRowSettings },
      })
      expect(res.status).toBe(200)
    })

    it('accepts containerType "" (per row) on import', async () => {
      const res = await ctx.request('/api/imports/derivations-csv', {
        method: 'POST',
        json: { csv: 'parent_container_id,container_type\n1,micronix_tube', dryRun: true, settings: perRowSettings },
      })
      expect(res.status).toBe(200)
    })
  })

  describe('POST /api/imports/bulk-combined', () => {
    it('imports a mixed-study plate into each subject\'s own study', async () => {
      const studyA = await createTestStudy(ctx.db, { title: 'Mixed A', shortCode: 'MIXA' })
      const studyB = await createTestStudy(ctx.db, { title: 'Mixed B', shortCode: 'MIXB' })
      await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const specimens = [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01' }]
      const body = {
        atomicMode: 'full_file',
        subjects: [
          { studyShortCode: 'MIXA', subjectName: 'SUBJ-1', specimens },
          { studyShortCode: 'MIXB', subjectName: 'SUBJ-1', specimens },
        ],
      }

      const validateRes = await ctx.request('/api/imports/bulk-combined/validate', { method: 'POST', json: body })
      expect(validateRes.status).toBe(200)
      expect(await validateRes.json()).toMatchObject({ valid: true })

      const res = await ctx.request('/api/imports/bulk-combined', { method: 'POST', json: body })
      expect(res.status).toBe(201)
      const subjects = await ctx.db.select().from(studySubject).where(eq(studySubject.name, 'SUBJ-1'))
      expect(subjects.map((s) => s.studyId).sort()).toEqual([studyA.id, studyB.id].sort())
    })

    it('full_file mode rolls back all data when any subject is invalid', async () => {
      await createTestStudy(ctx.db, { title: 'Import Study', shortCode: 'IMPBULK' })
      await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const beforeSubjects = await ctx.db.select().from(studySubject)
      const beforeSpecimens = await ctx.db.select().from(specimen)

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'IMPBULK',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'SUBJ-OK',
              specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01' }],
            },
            {
              subjectName: 'SUBJ-BAD',
              specimens: [{ specimenTypeName: 'Missing Type', collectionDate: '2025-01-02' }],
            },
          ],
        },
      })

      expect(res.status).toBe(400)
      const afterSubjects = await ctx.db.select().from(studySubject)
      const afterSpecimens = await ctx.db.select().from(specimen)
      expect(afterSubjects.length).toBe(beforeSubjects.length)
      expect(afterSpecimens.length).toBe(beforeSpecimens.length)
    })

    it('refuses a Subject name that differs from one the study has only by case, and imports nothing', async () => {
      const studyRecord = await createTestStudy(ctx.db, { title: 'Case Import', shortCode: 'CASEIMP' })
      await createTestStudySubject(ctx.db, { studyId: studyRecord.id, name: 'ABC-1' })
      await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'CASEIMP',
          atomicMode: 'full_file',
          subjects: [
            { subjectName: 'NEW-1', specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01' }] },
            { subjectName: 'abc-1', specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-02' }] },
          ],
        },
      })

      expect(res.status).toBe(400)
      expect(JSON.stringify(await res.json())).toContain(
        "Subject name 'abc-1' differs only by case from Subject 'ABC-1' in this study. Subject names in a study ignore case.",
      )
      expect((await ctx.db.select().from(studySubject)).map((s) => s.name)).toEqual(['ABC-1'])
      expect(await ctx.db.select().from(specimen)).toHaveLength(0)
    })

    it('refuses two Subjects in one file whose names differ only by case', async () => {
      await createTestStudy(ctx.db, { title: 'Case Import', shortCode: 'CASEIMP' })
      await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'CASEIMP',
          atomicMode: 'full_file',
          subjects: [
            { subjectName: 'Pair-1', specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01' }] },
            { subjectName: 'PAIR-1', specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-02' }] },
          ],
        },
      })

      expect(res.status).toBe(400)
      expect(JSON.stringify(await res.json())).toContain("Subject name 'PAIR-1' differs only by case from Subject 'Pair-1'")
      expect(await ctx.db.select().from(studySubject)).toHaveLength(0)
    })

    it('per_subject mode allows partial success and returns indexed errors', async () => {
      await createTestStudy(ctx.db, { title: 'Import Study2', shortCode: 'IMPBULK2' })
      await createTestSpecimenType(ctx.db, { name: 'Plasma' })

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'IMPBULK2',
          atomicMode: 'per_subject',
          subjects: [
            {
              subjectName: 'PARTIAL-OK',
              specimens: [{ specimenTypeName: 'Plasma', collectionDate: '2025-03-01' }],
            },
            {
              subjectName: 'PARTIAL-BAD',
              specimens: [{ specimenTypeName: 'Unknown Specimen', collectionDate: '2025-03-02' }],
            },
          ],
        },
      })

      expect(res.status).toBe(201)
      const data = (await res.json()) as { results: Array<{ subject: { name: string } }>; errors?: Array<{ index: number; error: string }> }
      expect(data.results).toHaveLength(1)
      expect(data.results[0].subject.name).toBe('PARTIAL-OK')
      expect(data.errors).toBeDefined()
      expect(data.errors?.[0]?.index).toBe(1)

      const persisted = await ctx.db
        .select()
        .from(studySubject)
      expect(persisted.find((s) => s.name === 'PARTIAL-OK')).toBeDefined()
      expect(persisted.find((s) => s.name === 'PARTIAL-BAD')).toBeUndefined()
    })

    it('returns 400 when container collection locationId cannot contain collections', async () => {
      await createTestStudy(ctx.db, { title: 'Location Check Study', shortCode: 'LOCCHECK' })
      const testSpecimenType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const noCollLoc = await createTestLocation(ctx.db, {
        name: 'No Collections Here',
        parentId: null,
        storageTypeId: String(storageType.id),
        canContainCollections: false,
      })
      const testUnit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      await ctx.db.insert(specimenTypeContainerType).values({
        specimenTypeId: testSpecimenType.id,
        containerType: 'micronix_tube',
      })
      await ctx.db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: testUnit.id })
      await setContainerDefaults(ctx.db, {
        micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      })

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'LOCCHECK',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'SUBJ1',
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-01-01',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'BC-LOC',
                    collection: {
                      type: 'micronix_plate',
                      name: 'Plate1',
                      locationId: noCollLoc.id,
                      position: 'A01',
                    },
                  },
                },
              ],
            },
          ],
        },
      })

      expect(res.status).toBe(400)
      const body = (await res.json()) as { error?: string }
      expect(body.error).toContain('cannot contain collections')

      const plates = await ctx.db.select().from(micronixPlate).where(eq(micronixPlate.name, 'Plate1'))
      expect(plates.length).toBe(0)
    })

    it('returns 400 when specimen container collectionLocationId points to a location that cannot contain collections', async () => {
      await createTestStudy(ctx.db, { title: 'Inline Loc Check Study', shortCode: 'INLINELOC' })
      const testSpecimenType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const noCollLoc = await createTestLocation(ctx.db, {
        name: 'No Collections',
        parentId: null,
        storageTypeId: String(storageType.id),
        canContainCollections: false,
      })
      const testUnit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      await ctx.db.insert(specimenTypeContainerType).values({
        specimenTypeId: testSpecimenType.id,
        containerType: 'cryovial_tube',
      })
      await ctx.db.insert(containerTypeUnit).values({ containerType: 'cryovial_tube', unitId: testUnit.id })
      await ctx.db.insert(settings).values({
        key: 'container_defaults',
        userId: null,
        value: {
          cryovial_tube: { totalQuantity: 1.0, remainingQuantity: 1.0, defaultUnitSymbol: 'uL' },
        },
      })

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'INLINELOC',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'SUBJ1',
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-01-01',
                  container: {
                    containerType: 'cryovial_tube',
                    barcode: 'BC1',
                    collection: {
                      type: 'cryovial_box',
                      name: 'NewBox',
                      locationId: noCollLoc.id,
                      position: 'A01',
                    },
                  },
                },
              ],
            },
          ],
        },
      })

      expect(res.status).toBe(400)
      const body = (await res.json()) as { error?: string }
      expect(body.error).toContain('cannot contain collections')

      const boxes = await ctx.db.select().from(cryovialBox).where(eq(cryovialBox.name, 'NewBox'))
      expect(boxes.length).toBe(0)
    })

    it('uses default unit for container when unitId is omitted in payload', async () => {
      await createTestStudy(ctx.db, { title: 'Unit Default Study', shortCode: 'UNITDEF' })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const testUnit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      await setContainerDefaults(ctx.db, {
        micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      })
      await ctx.db.insert(specimenTypeContainerType).values({
        specimenTypeId: specimenType.id,
        containerType: 'micronix_tube',
      })
      await ctx.db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: testUnit.id })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const loc = await createTestLocation(ctx.db, {
        name: 'LocUnit',
        parentId: null,
        storageTypeId: String(storageType.id),
        canContainCollections: true,
      })

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'UNITDEF',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'SUBJ1',
              specimens: [
                {
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-01-01',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'BC1',
                    collection: {
                      type: 'micronix_plate',
                      name: 'PlateUnit',
                      locationId: loc.id,
                      position: 'A01',
                    },
                  },
                },
              ],
            },
          ],
        },
      })

      expect(res.status).toBe(201)
      const data = (await res.json()) as { results: Array<{ specimens: Array<{ containerId?: number }> }> }
      const containerId = data.results[0].specimens[0].containerId
      expect(containerId).toBeDefined()
      const created = await ctx.db.select().from(storageContainer).where(eq(storageContainer.id, containerId!)).get()
      expect(created).toBeDefined()
      expect(created!.unitId).toBe(testUnit.id)
    })
    it('returns 409 with every error when a full_file write hits a constraint', async () => {
      await createTestStudy(ctx.db, { title: 'Race Study', shortCode: 'RACE' })
      await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      failInsertsWithUniqueViolation(ctx.sqlite, 'specimen')

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'RACE',
          atomicMode: 'full_file',
          subjects: [{ subjectName: 'SUBJ1', specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01' }] }],
        },
      })

      expect(res.status).toBe(409)
      const body = (await res.json()) as { details?: { errors?: unknown[] } }
      expect(body.details?.errors).toEqual([expect.objectContaining({ subjectIndex: 0, specimenIndex: 0 })])
    })

    it('returns wire DTOs without audit columns (createdBy, updatedBy)', async () => {
      await createTestStudy(ctx.db, { title: 'Wire Study', shortCode: 'WIRE' })
      await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })

      const res = await ctx.request('/api/imports/bulk-combined', {
        method: 'POST',
        json: {
          studyShortCode: 'WIRE',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'WIRE-SUBJ',
              specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01' }],
            },
          ],
        },
      })

      expect(res.status).toBe(201)
      const body = (await res.json()) as {
        results: Array<{
          subject: Record<string, unknown>
          specimens: Array<{ specimen?: Record<string, unknown>; containerCreated: boolean; createdBy?: unknown; updatedBy?: unknown }>
        }>
      }
      const subjectResult = body.results[0]
      expect(subjectResult.subject).not.toHaveProperty('createdBy')
      expect(subjectResult.subject).not.toHaveProperty('updatedBy')

      const specimenEntry = subjectResult.specimens[0]
      expect(specimenEntry).not.toHaveProperty('createdBy')
      expect(specimenEntry).not.toHaveProperty('updatedBy')
      expect(specimenEntry.specimen).toBeDefined()
      expect(specimenEntry.specimen).not.toHaveProperty('createdBy')
      expect(specimenEntry.specimen).not.toHaveProperty('updatedBy')
      expect(specimenSummaryWireSchema.safeParse(specimenEntry.specimen).success).toBe(true)
    })
  })

  describe('POST /api/imports/bulk-combined/validate', () => {
    it('returns valid: true for a valid payload (no containers)', async () => {
      await createTestStudy(ctx.db, { title: 'Validate Study', shortCode: 'VAL' })
      await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
      const res = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: {
          studyShortCode: 'VAL',
          atomicMode: 'full_file',
          subjects: [
            { subjectName: 'S1', specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01' }] },
            { subjectName: 'S2', specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-02' }] },
          ],
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { valid: boolean; errors: Array<{ message: string }> }
      expect(data.valid).toBe(true)
      expect(data.errors).toHaveLength(0)
    })

    it('returns valid: false and errors when study does not exist', async () => {
      const res = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: {
          studyShortCode: 'NOSTUDY',
          atomicMode: 'full_file',
          subjects: [{ subjectName: 'S1', specimens: [{ specimenTypeName: 'Any', collectionDate: '2025-01-01' }] }],
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { valid: boolean; errors: Array<{ message: string }> }
      expect(data.valid).toBe(false)
      expect(data.errors.length).toBeGreaterThan(0)
      expect(data.errors.some((e) => e.message.toLowerCase().includes('study') || e.message.includes('not found'))).toBe(true)
    })

    it('returns valid: false when specimen type is not found', async () => {
      await createTestStudy(ctx.db, { title: 'Val Study', shortCode: 'VAL2' })
      const res = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: {
          studyShortCode: 'VAL2',
          atomicMode: 'full_file',
          subjects: [
            { subjectName: 'S1', specimens: [{ specimenTypeName: 'Nonexistent Type', collectionDate: '2025-01-01' }] },
          ],
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { valid: boolean; errors: Array<{ message: string }> }
      expect(data.valid).toBe(false)
      expect(data.errors.some((e) => e.message.includes('Nonexistent Type') || e.message.includes('not found'))).toBe(true)
    })

    it('returns valid: false when container collection locationId cannot contain collections', async () => {
      await createTestStudy(ctx.db, { title: 'Val Loc', shortCode: 'VALLOC' })
      const testSpecimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
      const noCollLoc = await createTestLocation(ctx.db, {
        name: 'No Coll',
        parentId: null,
        storageTypeId: String(storageType.id),
        canContainCollections: false,
      })
      const testUnit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      await ctx.db.insert(specimenTypeContainerType).values({
        specimenTypeId: testSpecimenType.id,
        containerType: 'micronix_tube',
      })
      await ctx.db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: testUnit.id })
      await setContainerDefaults(ctx.db, {
        micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      })
      const res = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: {
          studyShortCode: 'VALLOC',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'S1',
              specimens: [
                {
                  specimenTypeName: 'Blood',
                  collectionDate: '2025-01-01',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: 'BC-VAL',
                    collection: {
                      type: 'micronix_plate',
                      name: 'P1',
                      locationId: noCollLoc.id,
                      position: 'A01',
                    },
                  },
                },
              ],
            },
          ],
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { valid: boolean; errors: Array<{ message: string }> }
      expect(data.valid).toBe(false)
      expect(data.errors.some((e) => e.message.includes('cannot contain collections'))).toBe(true)
    })

    describe('Grid position rule', () => {
      async function setupPlateImport() {
        await createTestStudy(ctx.db, { title: 'Grid Study', shortCode: 'GRID' })
        const specimenType = await createTestSpecimenType(ctx.db, { name: 'Blood' })
        const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
        const loc = await createTestLocation(ctx.db, {
          name: 'Shelf',
          parentId: null,
          storageTypeId: String(storageType.id),
          canContainCollections: true,
        })
        const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
        await ctx.db.insert(specimenTypeContainerType).values({ specimenTypeId: specimenType.id, containerType: 'micronix_tube' })
        await ctx.db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: unit.id })
        await setContainerDefaults(ctx.db, { micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' } })
        const row = (rowIndex: number, barcode: string, position: string) => ({
          subjectName: `S${rowIndex}`,
          specimens: [
            {
              rowIndex,
              specimenTypeName: 'Blood',
              collectionDate: '2025-01-01',
              container: {
                containerType: 'micronix_tube',
                barcode,
                collection: { type: 'micronix_plate', name: 'GRID-P1', locationId: loc.id, position },
              },
            },
          ],
        })
        return { row }
      }

      it.each([
        { position: 'Z99', message: 'Position "Z99" is outside a micronix plate (A01–H12)' },
        { position: 'A13', message: 'Position "A13" is outside a micronix plate (A01–H12)' },
        { position: 'hello world', message: expect.stringContaining('Position "hello world" is not a grid position') },
      ])('fails validation of $position with a row-numbered error', async ({ position, message }) => {
        const { row } = await setupPlateImport()
        const res = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: { studyShortCode: 'GRID', atomicMode: 'full_file', subjects: [row(1, 'BC-1', 'a1'), row(2, 'BC-2', position)] },
        })

        expect(res.status).toBe(200)
        const data = (await res.json()) as { valid: boolean; errors: Array<{ rowIndex?: number; message: string }> }
        expect(data.valid).toBe(false)
        expect(data.errors).toEqual([expect.objectContaining({ rowIndex: 2, message })])
      })

      it('rejects an out-of-range position on import with 400 and stores a1 as A01 otherwise', async () => {
        const { row } = await setupPlateImport()
        const bad = await ctx.request('/api/imports/bulk-combined', {
          method: 'POST',
          json: { studyShortCode: 'GRID', atomicMode: 'full_file', subjects: [row(1, 'BC-1', 'a1'), row(2, 'BC-2', 'Z99')] },
        })
        expect(bad.status).toBe(400)
        expect(await ctx.db.select().from(micronixTube)).toHaveLength(0)

        const good = await ctx.request('/api/imports/bulk-combined', {
          method: 'POST',
          json: { studyShortCode: 'GRID', atomicMode: 'full_file', subjects: [row(1, 'BC-1', 'a1'), row(2, 'BC-2', 'A2')] },
        })
        expect(good.status).toBe(201)
        const tubes = await ctx.db.select().from(micronixTube)
        expect(Object.fromEntries(tubes.map((t) => [t.barcode, t.position]))).toEqual({ 'BC-1': 'A01', 'BC-2': 'A02' })
      })
    })

    it('returns valid: false when collection date is invalid (future)', async () => {
      await createTestStudy(ctx.db, { title: 'Date Study', shortCode: 'DATED' })
      await createTestSpecimenType(ctx.db, { name: 'Blood' })
      const res = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: {
          studyShortCode: 'DATED',
          atomicMode: 'full_file',
          subjects: [
            { subjectName: 'S1', specimens: [{ specimenTypeName: 'Blood', collectionDate: '2030-01-01' }] },
          ],
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { valid: boolean; errors: Array<{ message: string }> }
      expect(data.valid).toBe(false)
      expect(data.errors.some((e) => e.message.toLowerCase().includes('date') || e.message.toLowerCase().includes('future'))).toBe(true)
    })

    it('maps row-level Zod schema failures to bulk-combined row errors with rowIndex (#93)', async () => {
      const res = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: {
          studyShortCode: 'VAL',
          atomicMode: 'full_file',
          subjects: [
            {
              subjectName: 'S1',
              specimens: [
                {
                  rowIndex: 4,
                  specimenTypeName: 'Blood',
                  container: {
                    containerType: 'micronix_tube',
                    barcode: '',
                    collection: { type: 'micronix_plate', name: 'P1', position: 'A01' },
                  },
                },
              ],
            },
          ],
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as {
        valid: boolean
        errors: Array<{ subjectIndex: number; specimenIndex?: number; rowIndex?: number; message: string }>
      }
      expect(data.valid).toBe(false)
      expect(data.errors).toContainEqual(
        expect.objectContaining({
          subjectIndex: 0,
          specimenIndex: 0,
          rowIndex: 4,
          message: expect.stringContaining('container.barcode'),
        }),
      )
    })

    it('keeps a 400 when bulk-combined/validate fails outside row paths', async () => {
      const res = await ctx.request('/api/imports/bulk-combined/validate', {
        method: 'POST',
        json: { atomicMode: 'invalid_mode', subjects: [] },
      })
      expect(res.status).toBe(400)
    })

    describe('richer validation problems (#147)', () => {
      it('returns kind, rowIndex, column, value, and closest matches for misspelled specimen type and Study short code', async () => {
        await createTestStudy(ctx.db, { title: 'Study 1', shortCode: 'ST1' })
        await createTestStudy(ctx.db, { title: 'Malaria', shortCode: 'MALARIA' })
        await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
        await createTestSpecimenType(ctx.db, { name: 'Plasma' })
        await createTestSpecimenType(ctx.db, { name: 'Serum' })

        const res = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: {
            atomicMode: 'full_file',
            subjects: [
              {
                studyShortCode: 'ST1',
                subjectName: 'S1',
                specimens: [{ specimenTypeName: 'Whol Blood', collectionDate: '2025-01-01', rowIndex: 2 }],
              },
              {
                studyShortCode: 'ST01',
                subjectName: 'S2',
                specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01', rowIndex: 3 }],
              },
            ],
          },
        })

        expect(res.status).toBe(200)
        const data = (await res.json()) as {
          valid: boolean
          errors: Array<{
            subjectIndex: number
            specimenIndex?: number
            rowIndex?: number
            kind?: string
            column?: string
            value?: string
            suggestions?: string[]
            message: string
          }>
        }
        expect(bulkCombinedValidateResponseSchema.safeParse(data).success).toBe(true)
        expect(data.valid).toBe(false)
        expect(data.errors).toEqual([
          {
            subjectIndex: 0,
            specimenIndex: 0,
            rowIndex: 2,
            kind: 'unknown_specimen_type',
            column: 'specimen_type_name',
            value: 'Whol Blood',
            suggestions: ['Whole Blood'],
            message: "Specimen type 'Whol Blood' not found",
          },
          {
            subjectIndex: 1,
            specimenIndex: 0,
            rowIndex: 3,
            kind: 'unknown_study',
            column: 'study_short_code',
            value: 'ST01',
            suggestions: ['ST1'],
            message: "Study short code 'ST01' not found",
          },
        ])
      })

      it('returns kind, column, and value for a Subject name differing only by case', async () => {
        const study = await createTestStudy(ctx.db, { title: 'Case Study', shortCode: 'CASE' })
        await createTestStudySubject(ctx.db, { studyId: study.id, name: 'ABC-1' })
        await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })

        const res = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: {
            studyShortCode: 'CASE',
            atomicMode: 'full_file',
            subjects: [
              {
                subjectName: 'abc-1',
                specimens: [{ specimenTypeName: 'Whole Blood', rowIndex: 4 }],
              },
            ],
          },
        })

        expect(res.status).toBe(200)
        const data = (await res.json()) as {
          valid: boolean
          errors: Array<{ kind?: string; column?: string; value?: string; rowIndex?: number; message: string }>
        }
        expect(data.valid).toBe(false)
        expect(data.errors).toEqual([
          expect.objectContaining({
            rowIndex: 4,
            kind: 'subject_name_conflict',
            column: 'subject_name',
            value: 'abc-1',
            message: expect.stringContaining("differs only by case from Subject 'ABC-1'"),
          }),
        ])
      })

      it('returns kind, column, value, and suggestions across date, position, barcode, collection, location, unit, and quantity problems', async () => {
        const study = await createTestStudy(ctx.db, { title: 'Rich Study', shortCode: 'RICH' })
        const blood = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
        const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
        const freezer = await createTestLocation(ctx.db, {
          name: 'Freezer 1',
          parentId: null,
          storageTypeId: String(storageType.id),
          canContainCollections: false,
        })
        const shelf = await createTestLocation(ctx.db, {
          name: 'Shelf A',
          parentId: freezer.id,
          canContainCollections: true,
        })
        const ul = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
        const mg = await createTestUnit(ctx.db, { symbol: 'mg', name: 'milligram', category: 'mass' })
        await ctx.db.insert(specimenTypeContainerType).values({
          specimenTypeId: blood.id,
          containerType: 'micronix_tube',
        })
        await ctx.db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: ul.id })
        await setContainerDefaults(ctx.db, {
          micronix_tube: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
        })
        const existingPlate = await createTestMicronixPlate(ctx.db, {
          name: 'Plate-01',
          barcode: 'PLT-01',
          locationId: shelf.id,
        })

        // Seed one existing tube occupying Plate-01 A01 with barcode EXIST-BC
        const seedRes = await ctx.request('/api/imports/bulk-combined', {
          method: 'POST',
          json: {
            studyShortCode: study.shortCode,
            atomicMode: 'full_file',
            subjects: [
              {
                subjectName: 'SEED',
                specimens: [
                  {
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-01',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'EXIST-BC',
                      collection: { type: 'micronix_plate', name: existingPlate.name, position: 'A01' },
                    },
                  },
                ],
              },
            ],
          },
        })
        expect(seedRes.status).toBe(201)

        const res = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: {
            studyShortCode: study.shortCode,
            atomicMode: 'full_file',
            subjects: [
              {
                subjectName: 'S1',
                specimens: [
                  // Row 2: invalid date + invalid position
                  {
                    rowIndex: 2,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: 'not-a-date',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'BC-R2',
                      collection: { type: 'micronix_plate', name: 'Plate-01', position: 'Z99' },
                    },
                  },
                  // Row 3: occupied position + existing barcode
                  {
                    rowIndex: 3,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-02',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'EXIST-BC',
                      collection: { type: 'micronix_plate', name: 'Plate-01', position: 'A01' },
                    },
                  },
                  // Row 4: valid anchor for in-file duplicate checks
                  {
                    rowIndex: 4,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-03',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'DUP-BC',
                      collection: { type: 'micronix_plate', name: 'Plate-01', position: 'B02' },
                    },
                  },
                  // Row 5: duplicate position & duplicate barcode in file
                  {
                    rowIndex: 5,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-04',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'DUP-BC',
                      collection: { type: 'micronix_plate', name: 'Plate-01', position: 'b2' },
                    },
                  },
                  // Row 6: misspelled missing plate name (no locationId) -> suggestions
                  {
                    rowIndex: 6,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-05',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'BC-R6',
                      collection: { type: 'micronix_plate', name: 'Plate-0l', position: 'A02' },
                    },
                  },
                  // Row 7: collection barcode mismatch on existing plate
                  {
                    rowIndex: 7,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-06',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'BC-R7',
                      collection: { type: 'micronix_plate', name: 'Plate-01', barcode: 'WRONG-BC', position: 'A03' },
                    },
                  },
                  // Row 8: location not found
                  {
                    rowIndex: 8,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-07',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'BC-R8',
                      collection: { type: 'micronix_plate', name: 'BrandNew1', locationId: 99999, position: 'A01' },
                    },
                  },
                  // Row 9: location cannot contain collections
                  {
                    rowIndex: 9,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-08',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'BC-R9',
                      collection: { type: 'micronix_plate', name: 'BrandNew2', locationId: freezer.id, position: 'A01' },
                    },
                  },
                  // Row 10: disallowed unit + invalid quantity
                  {
                    rowIndex: 10,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-09',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: 'BC-R10',
                      unitId: mg.id,
                      totalQuantity: -5,
                      collection: { type: 'micronix_plate', name: 'Plate-01', position: 'A04' },
                    },
                  },
                  // Row 11: disallowed container type (cryovial not configured for Whole Blood) + unknown unit
                  {
                    rowIndex: 11,
                    specimenTypeName: 'Whole Blood',
                    collectionDate: '2025-01-10',
                    container: {
                      containerType: 'cryovial_tube',
                      unitId: 99999,
                      collection: { type: 'cryovial_box', name: 'Cryo-1', locationId: shelf.id, position: 'A01' },
                    },
                  },
                ],
              },
            ],
          },
        })

        expect(res.status).toBe(200)
        const data = (await res.json()) as {
          valid: boolean
          errors: Array<{
            rowIndex?: number
            kind?: string
            column?: string
            value?: string
            suggestions?: string[]
            message: string
          }>
        }
        expect(data.valid).toBe(false)
        expect(data.errors).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ rowIndex: 2, kind: 'invalid_collection_date', column: 'collection_date', value: 'not-a-date' }),
            expect.objectContaining({ rowIndex: 2, kind: 'invalid_position', column: 'position', value: 'Z99' }),
            expect.objectContaining({ rowIndex: 3, kind: 'position_occupied', column: 'position', value: 'A01' }),
            expect.objectContaining({ rowIndex: 3, kind: 'barcode_in_use', column: 'barcode', value: 'EXIST-BC' }),
            expect.objectContaining({ rowIndex: 5, kind: 'duplicate_position', column: 'position', value: 'b2' }),
            expect.objectContaining({ rowIndex: 5, kind: 'duplicate_barcode', column: 'barcode', value: 'DUP-BC' }),
            expect.objectContaining({
              rowIndex: 6,
              kind: 'missing_collection',
              column: 'plate_name',
              value: 'Plate-0l',
              suggestions: ['Plate-01'],
            }),
            expect.objectContaining({ rowIndex: 7, kind: 'collection_conflict', column: 'collection_barcode', value: 'WRONG-BC' }),
            expect.objectContaining({ rowIndex: 8, kind: 'location_not_found', value: '99999' }),
            expect.objectContaining({ rowIndex: 9, kind: 'location_cannot_contain_collections', value: 'Freezer 1' }),
            expect.objectContaining({ rowIndex: 10, kind: 'disallowed_unit', value: 'mg', suggestions: ['uL'] }),
            expect.objectContaining({ rowIndex: 10, kind: 'invalid_quantity', value: '-5' }),
            expect.objectContaining({ rowIndex: 11, kind: 'disallowed_container_type', value: 'cryovial_tube' }),
            expect.objectContaining({ rowIndex: 11, kind: 'unknown_unit', value: '99999' }),
          ]),
        )
        // Problems without a template column omit `column`
        const locErr = data.errors.find((e) => e.rowIndex === 8)
        expect(locErr).not.toHaveProperty('column')
        const unitErr = data.errors.find((e) => e.rowIndex === 10 && e.kind === 'disallowed_unit')
        expect(unitErr).not.toHaveProperty('column')
      })

      it('returns sublabel_in_use and duplicate_sublabel with column sublabel for papers', async () => {
        const study = await createTestStudy(ctx.db, { title: 'Paper Study', shortCode: 'PAP' })
        const dbs = await createTestSpecimenType(ctx.db, { name: 'DBS' })
        const storageType = await createTestStorageType(ctx.db, { name: 'Bench', description: 'Test' })
        const loc = await createTestLocation(ctx.db, {
          name: 'Bench 1',
          parentId: null,
          storageTypeId: String(storageType.id),
          canContainCollections: true,
        })
        const spots = await createTestUnit(ctx.db, { symbol: 'spots', name: 'spots', category: 'count' })
        await ctx.db.insert(specimenTypeContainerType).values({ specimenTypeId: dbs.id, containerType: 'paper' })
        await ctx.db.insert(containerTypeUnit).values({ containerType: 'paper', unitId: spots.id })
        await setContainerDefaults(ctx.db, {
          paper: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'spots' },
        })

        // Seed existing paper with sublabel Spot-1 on Sheet-A in Bag-1
        const seedRes = await ctx.request('/api/imports/bulk-combined', {
          method: 'POST',
          json: {
            studyShortCode: study.shortCode,
            atomicMode: 'full_file',
            subjects: [
              {
                subjectName: 'P0',
                specimens: [
                  {
                    specimenTypeName: 'DBS',
                    container: {
                      containerType: 'paper',
                      sublabel: 'Spot-1',
                      collection: { type: 'sheet', name: 'Sheet-A', parent: { type: 'bag', name: 'Bag-1', locationId: loc.id } },
                    },
                  },
                ],
              },
            ],
          },
        })
        expect(seedRes.status).toBe(201)

        const res = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: {
            studyShortCode: study.shortCode,
            atomicMode: 'full_file',
            subjects: [
              {
                subjectName: 'P1',
                specimens: [
                  {
                    rowIndex: 2,
                    specimenTypeName: 'DBS',
                    container: {
                      containerType: 'paper',
                      sublabel: 'Spot-1',
                      collection: { type: 'sheet', name: 'Sheet-A', parent: { type: 'bag', name: 'Bag-1' } },
                    },
                  },
                  {
                    rowIndex: 3,
                    specimenTypeName: 'DBS',
                    container: {
                      containerType: 'paper',
                      sublabel: 'Spot-2',
                      collection: { type: 'sheet', name: 'Sheet-A', parent: { type: 'bag', name: 'Bag-1' } },
                    },
                  },
                  {
                    rowIndex: 4,
                    specimenTypeName: 'DBS',
                    container: {
                      containerType: 'paper',
                      sublabel: 'Spot-2',
                      collection: { type: 'sheet', name: 'Sheet-A', parent: { type: 'bag', name: 'Bag-1' } },
                    },
                  },
                ],
              },
            ],
          },
        })

        expect(res.status).toBe(200)
        const data = (await res.json()) as {
          valid: boolean
          errors: Array<{ rowIndex?: number; kind?: string; column?: string; value?: string; message: string }>
        }
        expect(data.valid).toBe(false)
        expect(data.errors).toEqual([
          expect.objectContaining({ rowIndex: 2, kind: 'sublabel_in_use', column: 'sublabel', value: 'Spot-1' }),
          expect.objectContaining({ rowIndex: 4, kind: 'duplicate_sublabel', column: 'sublabel', value: 'Spot-2' }),
        ])
      })

      it('includes kind, column, and value on row-level Zod schema validation errors', async () => {
        const res = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: {
            atomicMode: 'full_file',
            subjects: [
              {
                subjectName: 'S1',
                specimens: [
                  {
                    rowIndex: 2,
                    specimenTypeName: 'Blood',
                    container: {
                      containerType: 'micronix_tube',
                      barcode: '',
                      collection: { type: 'micronix_plate', name: 'P1', position: 'A01' },
                    },
                  },
                  {
                    rowIndex: 3,
                    specimenTypeName: 'Blood',
                    container: {
                      containerType: 'paper',
                      barcode: 'BAD-PAPER-BC',
                      collection: { type: 'sheet', name: 'Sheet-1', parent: { type: 'box', name: 'Box-1' } },
                    },
                  },
                ],
              },
            ],
          },
        })

        expect(res.status).toBe(200)
        const data = (await res.json()) as {
          valid: boolean
          errors: Array<{
            rowIndex?: number
            kind?: string
            column?: string
            value?: string
            message: string
          }>
        }
        expect(data.valid).toBe(false)
        expect(data.errors).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              rowIndex: 2,
              kind: 'missing_required_value',
              column: 'study_short_code',
              message: expect.stringContaining('studyShortCode'),
            }),
            expect.objectContaining({
              rowIndex: 2,
              kind: 'missing_required_value',
              column: 'barcode',
              message: expect.stringContaining('container.barcode'),
            }),
            expect.objectContaining({
              rowIndex: 3,
              kind: 'invalid_field_value',
              column: 'barcode',
              value: 'BAD-PAPER-BC',
              message: expect.stringContaining('sublabel'),
            }),
          ]),
        )
      })

      it('returns full validate summary with reused/created counts, newSubjects, and collectionsCreated (and writes nothing), matching import summary', async () => {
        const study = await createTestStudy(ctx.db, { title: 'Summary Study', shortCode: 'SUM' })
        const blood = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
        const dbs = await createTestSpecimenType(ctx.db, { name: 'DBS' })
        const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
        const freezer = await createTestLocation(ctx.db, {
          name: 'Freezer 1',
          parentId: null,
          storageTypeId: String(storageType.id),
          canContainCollections: false,
        })
        const shelf = await createTestLocation(ctx.db, {
          name: 'Shelf A',
          parentId: freezer.id,
          canContainCollections: true,
        })
        const ul = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
        const spots = await createTestUnit(ctx.db, { symbol: 'spots', name: 'spots', category: 'count' })
        await ctx.db.insert(specimenTypeContainerType).values([
          { specimenTypeId: blood.id, containerType: 'micronix_tube' },
          { specimenTypeId: dbs.id, containerType: 'paper' },
        ])
        await ctx.db.insert(containerTypeUnit).values([
          { containerType: 'micronix_tube', unitId: ul.id },
          { containerType: 'paper', unitId: spots.id },
        ])
        await setContainerDefaults(ctx.db, {
          micronix_tube: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
          paper: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'spots' },
        })
        const oldPlate = await createTestMicronixPlate(ctx.db, { name: 'OLD-PLATE', locationId: shelf.id })

        // Seed EXISTING-SUBJ with one pre-existing Whole Blood 2025-01-01 Specimen
        const seedRes = await ctx.request('/api/imports/bulk-combined', {
          method: 'POST',
          json: {
            studyShortCode: study.shortCode,
            atomicMode: 'full_file',
            subjects: [
              {
                subjectName: 'EXISTING-SUBJ',
                specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01' }],
              },
            ],
          },
        })
        expect(seedRes.status).toBe(201)

        const payload = {
          studyShortCode: study.shortCode,
          atomicMode: 'full_file' as const,
          subjects: [
            {
              subjectName: 'EXISTING-SUBJ',
              specimens: [
                {
                  rowIndex: 2,
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-01-01',
                  container: {
                    containerType: 'micronix_tube' as const,
                    barcode: 'BC-EX-1',
                    collection: { type: 'micronix_plate' as const, name: oldPlate.name, position: 'A01' },
                  },
                },
                {
                  rowIndex: 3,
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-01-01',
                  container: {
                    containerType: 'micronix_tube' as const,
                    barcode: 'BC-EX-2',
                    collection: { type: 'micronix_plate' as const, name: oldPlate.name, position: 'A02' },
                  },
                },
              ],
            },
            {
              subjectName: 'NEW-SUBJ-1',
              specimens: [
                {
                  rowIndex: 4,
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-02-01',
                  container: {
                    containerType: 'micronix_tube' as const,
                    barcode: 'BC-NEW-1',
                    collection: { type: 'micronix_plate' as const, name: 'NEW-PLATE', locationId: shelf.id, position: 'A01' },
                  },
                },
                {
                  rowIndex: 5,
                  specimenTypeName: 'Whole Blood',
                  collectionDate: '2025-02-01',
                  container: {
                    containerType: 'micronix_tube' as const,
                    barcode: 'BC-NEW-2',
                    collection: { type: 'micronix_plate' as const, name: 'NEW-PLATE', locationId: shelf.id, position: 'A02' },
                  },
                },
              ],
            },
            {
              subjectName: 'NEW-SUBJ-2',
              specimens: [
                {
                  rowIndex: 6,
                  specimenTypeName: 'DBS',
                  collectionDate: '2025-02-02',
                  container: {
                    containerType: 'paper' as const,
                    sublabel: 'Spot-1',
                    collection: {
                      type: 'sheet' as const,
                      name: 'Sheet-1',
                      parent: { type: 'box' as const, name: 'NEW-BOX', locationId: shelf.id },
                    },
                  },
                },
              ],
            },
          ],
        }

        const expectedCollections = [
          { type: 'micronix_plate', name: 'NEW-PLATE', locationPath: 'Freezer 1 → Shelf A' },
          { type: 'box', name: 'NEW-BOX', locationPath: 'Freezer 1 → Shelf A' },
          { type: 'sheet', name: 'Sheet-1', locationPath: 'Freezer 1 → Shelf A' },
        ]

        const validateRes = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: payload,
        })
        expect(validateRes.status).toBe(200)
        const validateData = (await validateRes.json()) as {
          valid: boolean
          errors: unknown[]
          summary?: {
            subjectsCreated: number
            subjectsUpdated: number
            specimensCreated: number
            specimensReused: number
            containersCreated: number
            collectionsCreated: Array<{ type: string; name: string; locationPath: string }>
            newSubjects: { names: string[]; total: number; truncated: boolean }
          }
        }
        expect(bulkCombinedValidateResponseSchema.safeParse(validateData).success).toBe(true)
        expect(validateData.valid).toBe(true)
        expect(validateData.errors).toEqual([])
        expect(validateData.summary).toEqual({
          subjectsCreated: 2,
          subjectsUpdated: 1,
          specimensCreated: 2,
          specimensReused: 1,
          containersCreated: 5,
          collectionsCreated: expectedCollections,
          newSubjects: {
            names: ['NEW-SUBJ-1', 'NEW-SUBJ-2'],
            total: 2,
            truncated: false,
          },
        })

        // Validation must still write nothing
        expect(await ctx.db.select().from(studySubject)).toHaveLength(1)
        expect(await ctx.db.select().from(specimen)).toHaveLength(1)
        expect(await ctx.db.select().from(storageContainer)).toHaveLength(0)
        expect(await ctx.db.select().from(micronixPlate)).toHaveLength(1)
        expect(await ctx.db.select().from(box)).toHaveLength(0)
        expect(await ctx.db.select().from(sheet)).toHaveLength(0)

        // Running the actual import produces the matching import summary including collectionsCreated
        const importRes = await ctx.request('/api/imports/bulk-combined', {
          method: 'POST',
          json: payload,
        })
        expect(importRes.status).toBe(201)
        const importData = (await importRes.json()) as {
          summary: {
            subjectsCreated: number
            subjectsUpdated: number
            specimensCreated: number
            specimensReused: number
            containersCreated: number
            collectionsCreated: Array<{ type: string; name: string; locationPath: string }>
          }
        }
        expect(bulkCombinedImportResponseSchema.safeParse(importData).success).toBe(true)
        expect(importData.summary).toEqual({
          subjectsCreated: 2,
          subjectsUpdated: 1,
          specimensCreated: 2,
          specimensReused: 1,
          containersCreated: 5,
          collectionsCreated: expectedCollections,
        })
      })

      it('caps newSubjects.names at BULK_IMPORT_NEW_SUBJECTS_CAP with total and truncated flag', async () => {
        await createTestStudy(ctx.db, { title: 'Cap Study', shortCode: 'CAP' })
        await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
        const total = BULK_IMPORT_NEW_SUBJECTS_CAP + 5
        const subjects = Array.from({ length: total }, (_, i) => ({
          subjectName: `SUBJ-${String(i + 1).padStart(3, '0')}`,
          specimens: [{ specimenTypeName: 'Whole Blood', collectionDate: '2025-01-01', rowIndex: i + 2 }],
        }))

        const res = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: { studyShortCode: 'CAP', atomicMode: 'full_file', subjects },
        })
        expect(res.status).toBe(200)
        const data = (await res.json()) as {
          valid: boolean
          summary: { newSubjects: { names: string[]; total: number; truncated: boolean } }
        }
        expect(data.valid).toBe(true)
        expect(data.summary.newSubjects.names).toHaveLength(BULK_IMPORT_NEW_SUBJECTS_CAP)
        expect(data.summary.newSubjects.names[0]).toBe('SUBJ-001')
        expect(data.summary.newSubjects.names[BULK_IMPORT_NEW_SUBJECTS_CAP - 1]).toBe(
          `SUBJ-${String(BULK_IMPORT_NEW_SUBJECTS_CAP).padStart(3, '0')}`,
        )
        expect(data.summary.newSubjects.total).toBe(total)
        expect(data.summary.newSubjects.truncated).toBe(true)
        expect(await ctx.db.select().from(studySubject)).toHaveLength(0)
      })

      it('reports only succeeding subjects and collections in per_subject validate and import summaries', async () => {
        const study = await createTestStudy(ctx.db, { title: 'Per Subj Study', shortCode: 'PERSUB' })
        const blood = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
        const storageType = await createTestStorageType(ctx.db, { name: 'Freezer', description: 'Test' })
        const freezer = await createTestLocation(ctx.db, {
          name: 'Freezer 2',
          parentId: null,
          storageTypeId: String(storageType.id),
          canContainCollections: false,
        })
        const shelf = await createTestLocation(ctx.db, {
          name: 'Shelf B',
          parentId: freezer.id,
          canContainCollections: true,
        })
        const ul = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
        await ctx.db.insert(specimenTypeContainerType).values({ specimenTypeId: blood.id, containerType: 'micronix_tube' })
        await ctx.db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: ul.id })
        await setContainerDefaults(ctx.db, {
          micronix_tube: { totalQuantity: 100, remainingQuantity: 100, defaultUnitSymbol: 'uL' },
        })

        const payload = {
          studyShortCode: study.shortCode,
          atomicMode: 'per_subject' as const,
          subjects: [
            {
              subjectName: 'Good1',
              specimens: [
                {
                  rowIndex: 2,
                  specimenTypeName: 'Whole Blood',
                  container: {
                    containerType: 'micronix_tube' as const,
                    barcode: 'PS-1',
                    collection: { type: 'micronix_plate' as const, name: 'Plate-OK', locationId: shelf.id, position: 'A01' },
                  },
                },
              ],
            },
            {
              subjectName: 'BadSubj',
              specimens: [
                {
                  rowIndex: 3,
                  specimenTypeName: 'Whol Blood',
                  container: {
                    containerType: 'micronix_tube' as const,
                    barcode: 'PS-BAD',
                    collection: { type: 'micronix_plate' as const, name: 'Plate-FAIL', locationId: shelf.id, position: 'A01' },
                  },
                },
              ],
            },
            {
              subjectName: 'Good2',
              specimens: [
                {
                  rowIndex: 4,
                  specimenTypeName: 'Whole Blood',
                  container: {
                    containerType: 'micronix_tube' as const,
                    barcode: 'PS-2',
                    collection: { type: 'micronix_plate' as const, name: 'Plate-OK', locationId: shelf.id, position: 'A02' },
                  },
                },
              ],
            },
          ],
        }

        const validateRes = await ctx.request('/api/imports/bulk-combined/validate', {
          method: 'POST',
          json: payload,
        })
        expect(validateRes.status).toBe(200)
        const validateData = (await validateRes.json()) as {
          valid: boolean
          errors: Array<{ rowIndex?: number; kind?: string }>
          summary: {
            subjectsCreated: number
            subjectsUpdated: number
            specimensCreated: number
            specimensReused: number
            containersCreated: number
            collectionsCreated: Array<{ type: string; name: string; locationPath: string }>
            newSubjects: { names: string[]; total: number; truncated: boolean }
          }
        }
        expect(validateData.valid).toBe(false)
        expect(validateData.errors).toEqual([
          expect.objectContaining({ rowIndex: 3, kind: 'unknown_specimen_type' }),
        ])
        expect(validateData.summary).toEqual({
          subjectsCreated: 2,
          subjectsUpdated: 0,
          specimensCreated: 2,
          specimensReused: 0,
          containersCreated: 2,
          collectionsCreated: [{ type: 'micronix_plate', name: 'Plate-OK', locationPath: 'Freezer 2 → Shelf B' }],
          newSubjects: { names: ['Good1', 'Good2'], total: 2, truncated: false },
        })
        expect(await ctx.db.select().from(micronixPlate)).toHaveLength(0)

        const importRes = await ctx.request('/api/imports/bulk-combined', {
          method: 'POST',
          json: payload,
        })
        expect(importRes.status).toBe(201)
        const importData = (await importRes.json()) as {
          summary: {
            subjectsCreated: number
            subjectsUpdated: number
            specimensCreated: number
            specimensReused: number
            containersCreated: number
            collectionsCreated: Array<{ type: string; name: string; locationPath: string }>
          }
        }
        expect(importData.summary).toEqual({
          subjectsCreated: 2,
          subjectsUpdated: 0,
          specimensCreated: 2,
          specimensReused: 0,
          containersCreated: 2,
          collectionsCreated: [{ type: 'micronix_plate', name: 'Plate-OK', locationPath: 'Freezer 2 → Shelf B' }],
        })
      })
    })
  })
})
