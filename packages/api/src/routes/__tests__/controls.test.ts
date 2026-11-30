import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { authenticatedRequest } from '../../__tests__/helpers/test-client'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import { createControlsRoutes } from '../controls'
import {
  containerTypeUnit,
  controlBatch,
  controlDefinition,
  specimen,
  specimenTypeContainerType,
  storageContainer,
} from '../../db/schema'
import {
  createTestControlBatch,
  createTestControlDefinition,
  createTestLocation,
  createTestMicronixPlate,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStorageType,
  createTestStrain,
  createTestUnit,
} from '../../__tests__/helpers/factories'
import type { Database } from '../../db/client'
import { clearDefaultsCache } from '../../lib/defaults'
import { utcNow } from '../../lib/datetime'
import { clearSettingsCache, setContainerDefaults } from '../../lib/settings'

const BASE = '/api/blood-controls'

/**
 * What a control batch with micronix tubes needs: two blood control definitions, a 'DNA'
 * specimen type that allows micronix tubes, and an empty plate. `batch` builds one request batch.
 */
async function seedMicronixBatchFixtures(db: Database) {
  clearSettingsCache()
  clearDefaultsCache()
  const unit = await createTestUnit(db, { symbol: 'uL', name: 'microliter', category: 'volume' })
  await setContainerDefaults(db, {
    micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
  })
  await db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: unit.id })
  const def100 = await createTestControlDefinition(db, { name: 'D100', controlType: 'blood' })
  const def200 = await createTestControlDefinition(db, { name: 'D200', controlType: 'blood' })
  const specimenType = await createTestSpecimenType(db, { name: 'DNA' })
  await db.insert(specimenTypeContainerType).values({ specimenTypeId: specimenType.id, containerType: 'micronix_tube', created: utcNow() })
  const storageType = await createTestStorageType(db, { name: 'Freezer' })
  const location = await createTestLocation(db, { name: 'Loc', storageTypeId: String(storageType.id), canContainCollections: true })
  const plate = await createTestMicronixPlate(db, { name: 'Plate1', locationId: location.id })
  const specimens = (barcode: string, position: string, specimenTypeName = 'DNA') => [
    {
      specimenTypeName,
      containers: [{ containerType: 'micronix_tube', barcode, collection: { type: 'micronix_plate', id: plate.id, position } }],
    },
  ]
  const batch = (controlDefinitionId: number, name: string, barcode: string, position: string, specimenTypeName?: string) => ({
    batch: { controlDefinitionId, name },
    specimens: specimens(barcode, position, specimenTypeName),
  })
  return { def100, def200, batch, specimens, location, unit, specimenType }
}

describe('Controls API', () => {
  let ctx: AuthenticatedRouteTestContext

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: {
        email: 'admin@test.com',
        name: 'Admin',
        password: 'password123',
        role: 'admin',
      },
      additionalUsers: [{ key: 'member', email: 'member@test.com', password: 'password123', role: 'member' }],
      mount: (app, { db }) => {
        app.route('/api/blood-controls', createControlsRoutes(db))
      },
    })
  })

  afterEach(() => {
    ctx.cleanup()
  })

  describe(`GET ${BASE}`, () => {
    it('returns 200 and controls list when authenticated', async () => {
      const res = await ctx.request(BASE, {
        method: 'GET',
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { controls: unknown[] }
      expect(data).toHaveProperty('controls')
      expect(Array.isArray(data.controls)).toBe(true)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), BASE, { method: 'GET' })
      expect(res.status).toBe(401)
    })
  })

  describe(`GET ${BASE}/:id`, () => {
    it('returns 404 for non-existent definition', async () => {
      const res = await ctx.request(`${BASE}/99999`, {
        method: 'GET',
      })
      expect(res.status).toBe(404)
      const data = (await res.json()) as { error: string }
      expect(data.error).toContain('not found')
    })

    it('returns 400 for invalid ID', async () => {
      const res = await ctx.request(`${BASE}/notanid`, {
        method: 'GET',
      })
      expect(res.status).toBe(400)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), `${BASE}/1`, { method: 'GET' })
      expect(res.status).toBe(401)
    })

    it('returns 200 and definition when it exists', async () => {
      const def = await createTestControlDefinition(ctx.db, {
        name: 'Test Control Def',
        controlType: 'blood',
      })
      const res = await ctx.request(`${BASE}/${def.id}`, {
        method: 'GET',
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { control: { id: number; name: string } }
      expect(data.control).toBeDefined()
      expect(data.control.id).toBe(def.id)
      expect(data.control.name).toBe('Test Control Def')
    })
  })

  describe(`POST ${BASE}/batches/create-many-with-specimens`, () => {
    it('gives two unnamed batches with the same definition and date different names', async () => {
      const unit = await createTestUnit(ctx.db, { symbol: 'uL', name: 'microliter', category: 'volume' })
      await setContainerDefaults(ctx.db, {
        micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      })
      await ctx.db.insert(containerTypeUnit).values({ containerType: 'micronix_tube', unitId: unit.id })
      const def = await createTestControlDefinition(ctx.db, { name: 'D100' })
      const specimenType = await createTestSpecimenType(ctx.db, { name: 'DNA' })
      await ctx.db.insert(specimenTypeContainerType).values({ specimenTypeId: specimenType.id, containerType: 'micronix_tube', created: utcNow() })
      const storageType = await createTestStorageType(ctx.db, { name: 'Freezer' })
      const location = await createTestLocation(ctx.db, { name: 'Loc', storageTypeId: String(storageType.id) })
      const plate = await createTestMicronixPlate(ctx.db, { name: 'Plate1', locationId: location.id })
      const tube = (barcode: string, position: string) => ({
        containerType: 'micronix_tube',
        barcode,
        collection: { type: 'micronix_plate', id: plate.id, position },
      })

      const res = await ctx.request(`${BASE}/batches/create-many-with-specimens`, {
        method: 'POST',
        json: {
          batches: [
            { batch: { controlDefinitionId: def.id, productionDate: '2024-06-01' }, specimens: [{ specimenTypeName: 'DNA', containers: [tube('MT1', 'A01')] }] },
            { batch: { controlDefinitionId: def.id, productionDate: '2024-06-01' }, specimens: [{ specimenTypeName: 'DNA', containers: [tube('MT2', 'A02')] }] },
          ],
        },
      })

      expect(res.status).toBe(201)
      const data = (await res.json()) as { batches: Array<{ batch: { name: string } }> }
      expect(data.batches.map((b) => b.batch.name)).toEqual(['D100 2024-06-01', 'D100 2024-06-01 (1)'])
    })
  })

  describe(`GET ${BASE}/batches`, () => {
    it('returns 200 and batches list when authenticated', async () => {
      const res = await ctx.request(`${BASE}/batches`, {
        method: 'GET',
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { batches: unknown[] }
      expect(data).toHaveProperty('batches')
      expect(Array.isArray(data.batches)).toBe(true)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), `${BASE}/batches`, { method: 'GET' })
      expect(res.status).toBe(401)
    })
  })

  describe(`POST ${BASE}/:id/batches`, () => {
    it('returns 201 when creating a batch', async () => {
      const definition = await createTestControlDefinition(ctx.db, {
        name: 'Batch Test Def',
        controlType: 'blood',
      })
      const res = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { productionDate: '2024-01-01' },
      })
      expect(res.status).toBe(201)
      const data = (await res.json()) as { batch: { id: number; controlDefinitionId: number } }
      expect(data.batch).toBeDefined()
      expect(data.batch.controlDefinitionId).toBe(definition.id)
    })

    it('stores batch properties as a JSON object and reads them back as one', async () => {
      const definition = await createTestControlDefinition(ctx.db, { name: 'Props Def', controlType: 'blood' })
      const properties = { lead_person: 'Ann', nested: { strains: [1, 2] } }

      const res = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { productionDate: '2024-01-01', properties },
      })

      expect(res.status).toBe(201)
      const created = (await res.json()) as { batch: { id: number; properties: unknown } }
      expect(created.batch.properties).toEqual(properties)
      const stored = ctx.sqlite
        .prepare('SELECT json_type(properties) AS type FROM control_batch WHERE id = ?')
        .get(created.batch.id) as { type: string }
      expect(stored.type).toBe('object')
      const readRes = await ctx.request(`${BASE}/batches/${created.batch.id}`, { method: 'GET' })
      expect(((await readRes.json()) as { batch: { properties: unknown } }).batch.properties).toEqual(properties)
    })

    it('returns 404 when definition does not exist', async () => {
      const res = await ctx.request(`${BASE}/99999/batches`, {
        method: 'POST',
        json: { productionDate: '2024-01-01' },
      })
      expect(res.status).toBe(404)
    })

    it('returns 401 when not authenticated', async () => {
      const definition = await createTestControlDefinition(ctx.db, {
        name: 'Def For Auth Test',
        controlType: 'blood',
      })
      const res = await authenticatedRequest(ctx.createRequestApp(), `${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { productionDate: '2024-01-01' },
      })
      expect(res.status).toBe(401)
    })
  })

  describe(`POST ${BASE}/definitions/find`, () => {
    it('returns 200 and definition when composition and density match', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Find Strain' })
      const unit = await createTestUnit(ctx.db, {
        symbol: 'p/ul',
        name: 'parasites per microliter',
        category: 'concentration',
      })
      const existing = await createTestControlDefinition(ctx.db, {
        name: 'Existing Find Def',
        controlType: 'blood',
        properties: {
          strains: [{ id: strain.id, name: 'Find Strain', percentage: 100 }],
          targetDensity: 500,
          targetDensityUnitId: unit.id,
        },
      })
      const res = await ctx.request(`${BASE}/definitions/find`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensity: 500,
          targetDensityUnitId: unit.id,
        },
      })
      expect(res.status).toBe(200)
      const data = (await res.json()) as { control: { id: number; name: string; unitSymbol?: string } }
      expect(data.control).toBeDefined()
      expect(data.control.id).toBe(existing.id)
      expect(data.control.name).toBe('Existing Find Def')
    })

    it('returns 404 when no definition matches and does not create', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'No Match Strain' })
      const listRes = await ctx.request(BASE, {
        method: 'GET',
      })
      expect(listRes.status).toBe(200)
      const listData = (await listRes.json()) as { controls?: unknown[] }
      const countBefore = Array.isArray(listData.controls) ? listData.controls.length : 0

      const findRes = await ctx.request(`${BASE}/definitions/find`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensity: 99999,
        },
      })
      expect(findRes.status).toBe(404)
      const findData = (await findRes.json()) as { error: string }
      expect(findData.error).toContain('No control definition found')

      const listRes2 = await ctx.request(BASE, {
        method: 'GET',
      })
      const listData2 = (await listRes2.json()) as { controls?: unknown[] }
      const countAfter = Array.isArray(listData2.controls) ? listData2.controls.length : 0
      expect(countAfter).toBe(countBefore)
    })
  })

  describe(`POST ${BASE}/definitions/bulk`, () => {
    it('creates multiple definitions for same composition with different densities', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Bulk Strain' })
      const unit = await createTestUnit(ctx.db, {
        symbol: 'p/ul',
        name: 'parasites per microliter',
        category: 'concentration',
      })
      const res = await ctx.request(`${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensities: [100, 500, 1000],
          targetDensityUnitId: unit.id,
          names: ['Bulk 100', 'Bulk 500', 'Bulk 1K'],
        },
      })
      expect(res.status).toBe(201)
      const data = (await res.json()) as { controls: Array<{ id: number; name: string; targetDensity?: number }> }
      expect(data.controls).toBeDefined()
      expect(data.controls).toHaveLength(3)
      const densities = data.controls.map((c) => c.targetDensity).sort((a, b) => (a ?? 0) - (b ?? 0))
      expect(densities).toEqual([100, 500, 1000])
      const ids = data.controls.map((c) => c.id)
      expect(new Set(ids).size).toBe(3)
    })

    it('returns existing definition when composition and density already exist (get-or-create)', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Bulk Existing Strain' })
      const unit = await createTestUnit(ctx.db, {
        symbol: 'p/ul',
        name: 'parasites per microliter',
        category: 'concentration',
      })
      const existing = await createTestControlDefinition(ctx.db, {
        name: 'Existing Bulk Def',
        controlType: 'blood',
        properties: {
          strains: [{ id: strain.id, name: 'Bulk Existing Strain', percentage: 100 }],
          targetDensity: 500,
          targetDensityUnitId: unit.id,
        },
      })
      const res = await ctx.request(`${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensities: [500, 1000],
          targetDensityUnitId: unit.id,
          names: ['Existing Bulk Def', 'New 1K'],
        },
      })
      expect(res.status).toBe(201)
      const data = (await res.json()) as { controls: Array<{ id: number; name: string; targetDensity?: number }> }
      expect(data.controls).toHaveLength(2)
      const at500 = data.controls.find((c) => c.targetDensity === 500)
      expect(at500).toBeDefined()
      expect(at500!.id).toBe(existing.id)
      expect(at500!.name).toBe('Existing Bulk Def')
      const at1000 = data.controls.find((c) => c.targetDensity === 1000)
      expect(at1000).toBeDefined()
      expect(at1000!.id).not.toBe(existing.id)
    })

    it('returns 400 when targetDensities is empty', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain Empty' })
      const res = await ctx.request(`${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensities: [],
          names: [],
        },
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 when strains are missing', async () => {
      const res = await ctx.request(`${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [],
          targetDensities: [100, 200],
          names: ['A', 'B'],
        },
      })
      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string }
      expect(body.error).toContain('strain')
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), `${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [{ strainId: 1, percentage: 100 }],
          targetDensities: [100],
          names: ['One'],
        },
      })
      expect(res.status).toBe(401)
    })

    it('uses provided names when names array is supplied and length matches targetDensities', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Name Strain' })
      const unit = await createTestUnit(ctx.db, {
        symbol: 'p/ul',
        name: 'parasites per microliter',
        category: 'concentration',
      })
      const res = await ctx.request(`${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensities: [100, 500, 1000],
          targetDensityUnitId: unit.id,
          names: ['Custom 100', 'Custom 500', 'Custom 1K'],
        },
      })
      expect(res.status).toBe(201)
      const data = (await res.json()) as { controls: Array<{ id: number; name: string; targetDensity?: number }> }
      expect(data.controls).toHaveLength(3)
      expect(new Set(data.controls.map((c) => c.name))).toEqual(new Set(['Custom 100', 'Custom 500', 'Custom 1K']))
      expect(data.controls.map((c) => c.targetDensity).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([100, 500, 1000])
    })

    it('returns 400 when names is missing', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain N' })
      const res = await ctx.request(`${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensities: [100, 500],
        },
      })
      expect(res.status).toBe(400)
    })

    it('returns 400 when names length does not match targetDensities length', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain N' })
      const res = await ctx.request(`${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensities: [100, 500],
          names: ['Only One Name'],
        },
      })
      expect(res.status).toBe(400)
    })

    it('returns 409 when provided name is already used by another definition', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain Dup' })
      const unit = await createTestUnit(ctx.db, {
        symbol: 'p/ul',
        name: 'parasites per microliter',
        category: 'concentration',
      })
      await createTestControlDefinition(ctx.db, {
        name: 'Taken Name',
        controlType: 'blood',
        properties: {
          strains: [{ id: strain.id, name: 'Strain Dup', percentage: 100 }],
          targetDensity: 999,
          targetDensityUnitId: unit.id,
        },
      })
      const res = await ctx.request(`${BASE}/definitions/bulk`, {
        method: 'POST',
        json: {
          strains: [{ strainId: strain.id, percentage: 100 }],
          targetDensities: [200, 300],
          targetDensityUnitId: unit.id,
          names: ['Taken Name', 'Other Name'],
        },
      })
      expect(res.status).toBe(409)
      const body = (await res.json()) as { error?: string; errorCode?: string }
      expect(body.errorCode).toBe('CONFLICT')
      expect(body.error).toBe('Control definition name "Taken Name" is already in use')
    })
  })

  describe(`PATCH ${BASE}/:id`, () => {
    it('rejects a controlType change so a definition cannot leave the blood routes', async () => {
      const def = await createTestControlDefinition(ctx.db, { name: 'Blood A', controlType: 'blood' })

      const res = await ctx.request(`${BASE}/${def.id}`, { method: 'PATCH', json: { controlType: 'antibody' } })

      expect(res.status).toBe(400)
      const body = (await res.json()) as { error: string; errorCode: string }
      expect(body.errorCode).toBe('VALIDATION_ERROR')
      expect(body.error).toMatch(/controlType/)
      const [stored] = await ctx.db.select().from(controlDefinition).where(eq(controlDefinition.id, def.id))
      expect(stored?.controlType).toBe('blood')
    })

    it('accepts the unchanged controlType the edit form sends', async () => {
      const def = await createTestControlDefinition(ctx.db, { name: 'Blood A', controlType: 'blood' })

      const res = await ctx.request(`${BASE}/${def.id}`, {
        method: 'PATCH',
        json: { controlType: 'blood', name: 'Blood B' },
      })

      expect(res.status).toBe(200)
      const data = (await res.json()) as { control: { name: string; controlType: string } }
      expect(data.control).toMatchObject({ name: 'Blood B', controlType: 'blood' })
    })

    it('returns 409 when renaming to an existing definition name', async () => {
      await createTestControlDefinition(ctx.db, { name: 'Taken' })
      const def = await createTestControlDefinition(ctx.db, { name: 'Mine' })

      const res = await ctx.request(`${BASE}/${def.id}`, { method: 'PATCH', json: { name: 'Taken' } })

      expect(res.status).toBe(409)
    })

    it('returns 409 when changing density to match another definition', async () => {
      const strain = await createTestStrain(ctx.db, { name: '3D7' })
      const strains = [{ id: strain.id, name: '3D7', percentage: 100 }]
      await createTestControlDefinition(ctx.db, { name: 'D100', properties: { strains, targetDensity: 100 } })
      const def = await createTestControlDefinition(ctx.db, { name: 'D200', properties: { strains, targetDensity: 200 } })

      const res = await ctx.request(`${BASE}/${def.id}`, { method: 'PATCH', json: { targetDensity: 100 } })

      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({
        error: 'A control definition with this combination of density and strains already exists',
        errorCode: 'CONFLICT',
        existingDefinition: { name: 'D100' },
      })
    })

    it('returns 409 when a properties patch changes density to match another definition', async () => {
      const strain = await createTestStrain(ctx.db, { name: '3D7' })
      const strains = [{ id: strain.id, name: '3D7', percentage: 100 }]
      await createTestControlDefinition(ctx.db, { name: 'D100', properties: { strains, targetDensity: 100 } })
      const def = await createTestControlDefinition(ctx.db, { name: 'D200', properties: { strains, targetDensity: 200 } })

      const res = await ctx.request(`${BASE}/${def.id}`, { method: 'PATCH', json: { properties: { targetDensity: 100 } } })

      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ errorCode: 'CONFLICT', existingDefinition: { name: 'D100' } })
      const [stored] = await ctx.db.select().from(controlDefinition).where(eq(controlDefinition.id, def.id))
      expect(stored?.properties).toMatchObject({ targetDensity: 200 })
    })

    it('returns 409 when a properties patch changes strains to match another definition', async () => {
      const strainA = await createTestStrain(ctx.db, { name: '3D7' })
      const strainB = await createTestStrain(ctx.db, { name: 'Dd2' })
      const strainsA = [{ id: strainA.id, name: '3D7', percentage: 100 }]
      const strainsB = [{ id: strainB.id, name: 'Dd2', percentage: 100 }]
      await createTestControlDefinition(ctx.db, { name: 'A100', properties: { strains: strainsA, targetDensity: 100 } })
      const def = await createTestControlDefinition(ctx.db, { name: 'B100', properties: { strains: strainsB, targetDensity: 100 } })

      const res = await ctx.request(`${BASE}/${def.id}`, { method: 'PATCH', json: { properties: { strains: strainsA } } })

      expect(res.status).toBe(409)
    })

    it('accepts a properties patch that leaves the composition alone', async () => {
      // Two definitions that already share a composition (data from before the rule) stay editable.
      const strain = await createTestStrain(ctx.db, { name: '3D7' })
      const strains = [{ id: strain.id, name: '3D7', percentage: 100 }]
      await createTestControlDefinition(ctx.db, { name: 'First', properties: { strains, targetDensity: 100 } })
      const def = await createTestControlDefinition(ctx.db, { name: 'Second', properties: { strains, targetDensity: 100 } })

      const res = await ctx.request(`${BASE}/${def.id}`, { method: 'PATCH', json: { properties: { note: 'recount' } } })

      expect(res.status).toBe(200)
      const [stored] = await ctx.db.select().from(controlDefinition).where(eq(controlDefinition.id, def.id))
      expect(stored?.properties).toMatchObject({ note: 'recount', targetDensity: 100 })
    })

    it('does not count the definition being edited as a duplicate', async () => {
      const strain = await createTestStrain(ctx.db, { name: '3D7' })
      const strains = [{ id: strain.id, name: '3D7', percentage: 100 }]
      const def = await createTestControlDefinition(ctx.db, { name: 'D200', properties: { strains, targetDensity: 200 } })

      const res = await ctx.request(`${BASE}/${def.id}`, { method: 'PATCH', json: { targetDensity: 200 } })

      expect(res.status).toBe(200)
    })

    it('returns 409 when clearing targetDensityUnitId via properties creates a duplicate composition', async () => {
      const strain = await createTestStrain(ctx.db, { name: '3D7' })
      const unit = await createTestUnit(ctx.db, {
        symbol: 'p/ul',
        name: 'parasites per microliter',
        category: 'concentration',
      })
      const strains = [{ id: strain.id, name: '3D7', percentage: 100 }]
      await createTestControlDefinition(ctx.db, { name: 'NoUnit', properties: { strains, targetDensity: 100 } })
      const withUnit = await createTestControlDefinition(ctx.db, {
        name: 'WithUnit',
        properties: { strains, targetDensity: 100, targetDensityUnitId: unit.id, targetDensityUnitSymbol: unit.symbol },
      })

      const res = await ctx.request(`${BASE}/${withUnit.id}`, {
        method: 'PATCH',
        json: { properties: { targetDensityUnitId: null } },
      })

      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ errorCode: 'CONFLICT', existingDefinition: { name: 'NoUnit' } })
    })

    it('returns 409 when clearing top-level targetDensityUnitId creates a duplicate composition', async () => {
      const strain = await createTestStrain(ctx.db, { name: '3D7' })
      const unit = await createTestUnit(ctx.db, {
        symbol: 'p/ul',
        name: 'parasites per microliter',
        category: 'concentration',
      })
      const strains = [{ id: strain.id, name: '3D7', percentage: 100 }]
      await createTestControlDefinition(ctx.db, { name: 'NoUnit', properties: { strains, targetDensity: 100 } })
      const withUnit = await createTestControlDefinition(ctx.db, {
        name: 'WithUnit',
        properties: { strains, targetDensity: 100, targetDensityUnitId: unit.id, targetDensityUnitSymbol: unit.symbol },
      })

      const res = await ctx.request(`${BASE}/${withUnit.id}`, {
        method: 'PATCH',
        json: { targetDensityUnitId: null },
      })

      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ errorCode: 'CONFLICT', existingDefinition: { name: 'NoUnit' } })
    })

    it('returns 400 for malformed strains or density fields inside properties', async () => {
      const strain = await createTestStrain(ctx.db, { name: '3D7' })
      const def = await createTestControlDefinition(ctx.db, {
        name: 'ValidDef',
        properties: { strains: [{ id: strain.id, name: '3D7', percentage: 100 }], targetDensity: 100 },
      })

      for (const badProperties of [
        { strains: [null] },
        { strains: [{}] },
        { strains: [{ id: strain.id }] },
        { strains: [{ id: strain.id, percentage: 150 }] },
        { strains: 'not-an-array' },
        { targetDensity: 'not-a-number' },
        { targetDensityUnitId: 'not-an-int' },
        { targetDensityUnitId: 1.5 },
      ]) {
        const res = await ctx.request(`${BASE}/${def.id}`, {
          method: 'PATCH',
          json: { properties: badProperties },
        })
        expect(res.status).toBe(400)
        expect(await res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' })
      }
    })
  })

  describe(`PATCH ${BASE}/batches/:id`, () => {
    it('returns 200 and updates batch name', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain Patch' })
      const definition = await createTestControlDefinition(ctx.db, {
        name: 'DefPatch',
        properties: {
          strains: [{ id: strain.id, name: 'Strain Patch', percentage: 100 }],
          targetDensity: 500,
        },
      })
      const createRes = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { name: 'Original Name', productionDate: '2026-04-01' },
      })
      expect(createRes.status).toBe(201)
      const { batch } = (await createRes.json()) as { batch: { id: number } }

      const patchRes = await ctx.request(`${BASE}/batches/${batch.id}`, {
        method: 'PATCH',
        json: { name: 'Updated Name' },
      })
      expect(patchRes.status).toBe(200)
      const patchData = (await patchRes.json()) as { batch: { id: number; name: string } }
      expect(patchData.batch.name).toBe('Updated Name')
    })

    it('returns 200 and updates production date', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain Date' })
      const definition = await createTestControlDefinition(ctx.db, {
        name: 'DefDate',
        properties: {
          strains: [{ id: strain.id, name: 'Strain Date', percentage: 100 }],
          targetDensity: 600,
        },
      })
      const createRes = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { name: 'BatchDate', productionDate: '2026-01-01' },
      })
      expect(createRes.status).toBe(201)
      const { batch } = (await createRes.json()) as { batch: { id: number } }

      const patchRes = await ctx.request(`${BASE}/batches/${batch.id}`, {
        method: 'PATCH',
        json: { productionDate: '2026-06-15' },
      })
      expect(patchRes.status).toBe(200)
      const patchData = (await patchRes.json()) as { batch: { id: number; productionDate: string } }
      expect(patchData.batch.productionDate).toBe('2026-06-15')
    })

    it('returns 409 when name already exists', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain Dup' })
      const definition = await createTestControlDefinition(ctx.db, {
        name: 'DefDup',
        properties: {
          strains: [{ id: strain.id, name: 'Strain Dup', percentage: 100 }],
          targetDensity: 700,
        },
      })
      const firstCreate = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { name: 'Existing Batch', productionDate: '2026-04-01' },
      })
      expect(firstCreate.status).toBe(201)

      const dupCreate = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { name: 'Existing Batch', productionDate: '2026-04-01' },
      })
      expect(dupCreate.status).toBe(409)
      expect(await dupCreate.json()).toMatchObject({ errorCode: 'CONFLICT' })

      const createRes = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { name: 'Second Batch', productionDate: '2026-04-02' },
      })
      expect(createRes.status).toBe(201)
      const { batch } = (await createRes.json()) as { batch: { id: number } }

      const patchRes = await ctx.request(`${BASE}/batches/${batch.id}`, {
        method: 'PATCH',
        json: { name: 'Existing Batch' },
      })
      expect(patchRes.status).toBe(409)
      expect(await patchRes.json()).toMatchObject({ errorCode: 'CONFLICT' })
    })

    it('returns 404 for non-existent batch', async () => {
      const res = await ctx.request(`${BASE}/batches/99999`, {
        method: 'PATCH',
        json: { name: 'Ghost Batch' },
      })
      expect(res.status).toBe(404)
    })
  })

  describe(`DELETE ${BASE}/batches/:batchId/specimens/:specimenId`, () => {
    it('returns 200 and deletes the specimen from the batch', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain Del' })
      const definition = await createTestControlDefinition(ctx.db, {
        name: 'DefDel',
        properties: {
          strains: [{ id: strain.id, name: 'Strain Del', percentage: 100 }],
          targetDensity: 800,
        },
      })
      const createRes = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { name: 'BatchDel', productionDate: '2026-04-01' },
      })
      expect(createRes.status).toBe(201)
      const { batch } = (await createRes.json()) as { batch: { id: number } }

      const { specimen } = await import('../../db/schema')
      const { eq } = await import('drizzle-orm')
      const { createTestSpecimenType } = await import('../../__tests__/helpers/factories')
      const specType = await createTestSpecimenType(ctx.db, { name: 'Blood Del' })
      const [spec] = await ctx.db.insert(specimen).values({
        controlBatchId: batch.id,
        specimenTypeId: specType.id,
        collectionDate: '2026-04-01',
      }).returning()

      const delRes = await ctx.request(`${BASE}/batches/${batch.id}/specimens/${spec.id}`, {
        method: 'DELETE',
      })
      expect(delRes.status).toBe(200)

      const remaining = await ctx.db.select().from(specimen).where(eq(specimen.id, spec.id)).get()
      expect(remaining).toBeUndefined()
    })

    it('returns 404 when specimen does not belong to the batch', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain NotBelong' })
      const definition = await createTestControlDefinition(ctx.db, {
        name: 'DefNotBelong',
        properties: {
          strains: [{ id: strain.id, name: 'Strain NotBelong', percentage: 100 }],
          targetDensity: 900,
        },
      })
      const createRes = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { name: 'BatchNotBelong', productionDate: '2026-04-01' },
      })
      expect(createRes.status).toBe(201)
      const { batch } = (await createRes.json()) as { batch: { id: number } }

      const delRes = await ctx.request(`${BASE}/batches/${batch.id}/specimens/99999`, {
        method: 'DELETE',
      })
      expect(delRes.status).toBe(404)
    })

    it('returns 403 when a non-admin member tries to delete a specimen from a batch', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain MemberForbid' })
      const definition = await createTestControlDefinition(ctx.db, {
        name: 'DefMemberForbid',
        properties: {
          strains: [{ id: strain.id, name: 'Strain MemberForbid', percentage: 100 }],
          targetDensity: 900,
        },
      })
      const createRes = await ctx.request(`${BASE}/${definition.id}/batches`, {
        method: 'POST',
        json: { name: 'BatchMemberForbid', productionDate: '2026-04-01' },
      })
      expect(createRes.status).toBe(201)
      const { batch } = (await createRes.json()) as { batch: { id: number } }

      const specType = await createTestSpecimenType(ctx.db, { name: 'Blood MemberForbid' })
      const [spec] = await ctx.db
        .insert(specimen)
        .values({
          controlBatchId: batch.id,
          specimenTypeId: specType.id,
          collectionDate: '2026-04-01',
        })
        .returning()

      const delRes = await ctx.request(`${BASE}/batches/${batch.id}/specimens/${spec.id}`, {
        method: 'DELETE',
        cookie: ctx.cookies.member,
      })
      expect(delRes.status).toBe(403)

      const remaining = await ctx.db.select().from(specimen).where(eq(specimen.id, spec.id)).get()
      expect(remaining).toBeDefined()
    })
  })

  describe(`POST ${BASE}`, () => {
    it('returns 201 when creating a control definition with valid payload', async () => {
      const strain = await createTestStrain(ctx.db, { name: 'Strain A' })
      const unit = await createTestUnit(ctx.db, {
        symbol: 'p/ul',
        name: 'parasites per microliter',
        category: 'concentration',
      })
      const res = await ctx.request(BASE, {
        method: 'POST',
        json: {
          targetDensity: 1000,
          targetDensityUnitId: unit.id,
          strains: [{ strainId: strain.id, percentage: 100 }],
        },
      })
      expect(res.status).toBe(201)
      const data = (await res.json()) as { control: { id: number; name: string } }
      expect(data.control).toBeDefined()
      expect(data.control.id).toBeDefined()
    })

    it('returns 400 when strains are missing', async () => {
      const res = await ctx.request(BASE, {
        method: 'POST',
        json: {
          targetDensity: 1000,
          strains: [],
        },
      })
      expect(res.status).toBe(400)
      const data = (await res.json()) as { error: string }
      expect(data.error).toContain('strain')
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), BASE, {
        method: 'POST',
        json: { targetDensity: 1000, strains: [] },
      })
      expect(res.status).toBe(401)
    })
  })
  describe(`DELETE ${BASE}/batches/:id`, () => {
    async function createBatchWithSpecimen(name: string) {
      const definition = await createTestControlDefinition(ctx.db, { name: `Def-${name}` })
      const batch = await createTestControlBatch(ctx.db, definition.id, { name })
      const specType = await createTestSpecimenType(ctx.db, { name: `Type-${name}` })
      const spec = await createTestSpecimen(ctx.db, specType.id, { controlBatchId: batch.id })
      return { batch, spec }
    }

    it('returns 403 to a member and keeps the Control batch and its Specimens', async () => {
      const { batch, spec } = await createBatchWithSpecimen('BatchMemberDel')
      const res = await ctx.request(`${BASE}/batches/${batch.id}`, { method: 'DELETE', cookie: ctx.cookies.member })
      expect(res.status).toBe(403)
      expect(await ctx.db.select().from(controlBatch).where(eq(controlBatch.id, batch.id)).get()).toBeDefined()
      expect(await ctx.db.select().from(specimen).where(eq(specimen.id, spec.id)).get()).toBeDefined()
    })

    it('lets an admin delete the Control batch and its Specimens', async () => {
      const { batch, spec } = await createBatchWithSpecimen('BatchAdminDel')
      const res = await ctx.request(`${BASE}/batches/${batch.id}`, { method: 'DELETE' })
      expect(res.status).toBe(200)
      expect(await ctx.db.select().from(controlBatch).where(eq(controlBatch.id, batch.id)).get()).toBeUndefined()
      expect(await ctx.db.select().from(specimen).where(eq(specimen.id, spec.id)).get()).toBeUndefined()
    })
  })

  describe(`POST ${BASE}/batches/create-many-with-specimens`, () => {
    const path = `${BASE}/batches/create-many-with-specimens`

    it('returns 201 and creates every batch with its specimens and containers', async () => {
      const { def100, def200, batch } = await seedMicronixBatchFixtures(ctx.db)

      const res = await ctx.request(path, {
        method: 'POST',
        json: { batches: [batch(def100.id, 'B100', 'MT1', 'A01'), batch(def200.id, 'B200', 'MT2', 'A02')] },
      })

      expect(res.status).toBe(201)
      const data = (await res.json()) as {
        batches: Array<{ batch: { name: string; controlDefinitionId: number }; specimens: Array<{ containerCount: number }> }>
      }
      expect(data.batches.map((created) => created.batch)).toMatchObject([
        { name: 'B100', controlDefinitionId: def100.id },
        { name: 'B200', controlDefinitionId: def200.id },
      ])
      expect(data.batches.map((created) => created.specimens.map((s) => s.containerCount))).toEqual([[1], [1]])
      expect(await ctx.db.select().from(controlBatch).all()).toHaveLength(2)
      expect(await ctx.db.select().from(specimen).all()).toHaveLength(2)
      expect(await ctx.db.select().from(storageContainer).all()).toHaveLength(2)
    })

    it('returns 409 for a conflict in a later batch and creates none of them', async () => {
      const { def100, def200, batch } = await seedMicronixBatchFixtures(ctx.db)
      const conflicts = [
        // The second batch reuses the first one's name, tube barcode, or position.
        { second: batch(def200.id, 'B100', 'MT2', 'A02'), error: "Control batch 2 ('B100'): Batch name 'B100' already exists. No control batches were created." },
        { second: batch(def200.id, 'B200', 'MT1', 'A02'), error: "Control batch 2 ('B200'): Barcode 'MT1' already exists. Use a different barcode. No control batches were created." },
        {
          second: batch(def200.id, 'B200', 'MT2', 'A01'),
          error: "Control batch 2 ('B200'): Position A01 is already used in this plate. Use a different position or plate. No control batches were created.",
        },
      ]

      for (const { second, error } of conflicts) {
        const res = await ctx.request(path, {
          method: 'POST',
          json: { batches: [batch(def100.id, 'B100', 'MT1', 'A01'), second] },
        })

        expect(res.status).toBe(409)
        expect(await res.json()).toMatchObject({ error, errorCode: 'CONFLICT' })
        expect(await ctx.db.select().from(controlBatch).all()).toHaveLength(0)
        expect(await ctx.db.select().from(specimen).all()).toHaveLength(0)
        expect(await ctx.db.select().from(storageContainer).all()).toHaveLength(0)
      }
    })

    it('returns 400 for bad input in a later batch and creates none of them', async () => {
      const { def100, def200, batch } = await seedMicronixBatchFixtures(ctx.db)

      const res = await ctx.request(path, {
        method: 'POST',
        json: { batches: [batch(def100.id, 'B100', 'MT1', 'A01'), batch(def200.id, 'B200', 'MT2', 'A02', 'Nope')] },
      })

      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({
        error: "Control batch 2 ('B200'): Specimen type not found: Nope. No control batches were created.",
        errorCode: 'VALIDATION_ERROR',
      })
      expect(await ctx.db.select().from(controlBatch).all()).toHaveLength(0)
      expect(await ctx.db.select().from(storageContainer).all()).toHaveLength(0)
    })

    it('returns 400 for a body that does not match the schema', async () => {
      const { def100, batch } = await seedMicronixBatchFixtures(ctx.db)
      // A batch may omit its name here (it is generated), so the mismatch is the missing definition.
      const noDefinition = { ...batch(def100.id, 'B100', 'MT1', 'A01'), batch: { name: 'B100' } }

      for (const json of [{ batches: [] }, { batches: [noDefinition] }]) {
        const res = await ctx.request(path, { method: 'POST', json })
        expect(res.status).toBe(400)
        expect(await res.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' })
      }
      expect(await ctx.db.select().from(controlBatch).all()).toHaveLength(0)
    })

    it('returns 401 when not authenticated', async () => {
      const res = await authenticatedRequest(ctx.createRequestApp(), path, { method: 'POST', json: { batches: [] } })
      expect(res.status).toBe(401)
    })
  })

  describe(`POST ${BASE}/batches/create-with-specimens`, () => {
    it('returns 409 for a duplicate batch name, a duplicate tube barcode, and an occupied position', async () => {
      const { def100, def200, batch } = await seedMicronixBatchFixtures(ctx.db)
      const first = await ctx.request(`${BASE}/batches/create-with-specimens`, {
        method: 'POST',
        json: batch(def100.id, 'B100', 'MT1', 'A01'),
      })
      expect(first.status).toBe(201)

      const conflicts = [
        { json: batch(def200.id, 'B100', 'MT2', 'A02'), error: "Batch name 'B100' already exists" },
        { json: batch(def200.id, 'B200', 'MT1', 'A02'), error: "Barcode 'MT1' already exists. Use a different barcode." },
        { json: batch(def200.id, 'B200', 'MT2', 'A01'), error: 'Position A01 is already used in this plate. Use a different position or plate.' },
      ]
      for (const { json, error } of conflicts) {
        const res = await ctx.request(`${BASE}/batches/create-with-specimens`, { method: 'POST', json })
        expect(res.status).toBe(409)
        expect(await res.json()).toMatchObject({ error, errorCode: 'CONFLICT' })
      }
      expect(await ctx.db.select().from(controlBatch).all()).toHaveLength(1)
      expect(await ctx.db.select().from(storageContainer).all()).toHaveLength(1)
    })

    it('returns 409 for a paper sublabel already used on an existing sheet and for a new plate barcode clashing with a stored plate name', async () => {
      const { def100, def200, location, unit, specimenType } = await seedMicronixBatchFixtures(ctx.db)
      await setContainerDefaults(ctx.db, {
        micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
        paper: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      })
      await ctx.db.insert(containerTypeUnit).values({ containerType: 'paper', unitId: unit.id })
      await ctx.db.insert(specimenTypeContainerType).values({
        specimenTypeId: specimenType.id,
        containerType: 'paper',
        created: utcNow(),
      })

      // Seed a paper with sublabel 'S1' on Sheet-1 in PaperBox.
      const seedPaper = await ctx.request(`${BASE}/batches/create-with-specimens`, {
        method: 'POST',
        json: {
          batch: { controlDefinitionId: def100.id, name: 'B-Paper-1' },
          specimens: [
            {
              specimenTypeName: 'DNA',
              containers: [
                {
                  containerType: 'paper',
                  sublabel: 'S1',
                  collection: { type: 'sheet', name: 'Sheet-1', parent: { type: 'box', name: 'PaperBox', locationId: location.id } },
                },
              ],
            },
          ],
        },
      })
      expect(seedPaper.status).toBe(201)

      const dupSublabel = await ctx.request(`${BASE}/batches/create-with-specimens`, {
        method: 'POST',
        json: {
          batch: { controlDefinitionId: def200.id, name: 'B-Paper-2' },
          specimens: [
            {
              specimenTypeName: 'DNA',
              containers: [
                {
                  containerType: 'paper',
                  sublabel: 'S1',
                  collection: { type: 'sheet', name: 'Sheet-1', parent: { type: 'box', name: 'PaperBox', locationId: location.id } },
                },
              ],
            },
          ],
        },
      })
      expect(dupSublabel.status).toBe(409)
      expect(await dupSublabel.json()).toMatchObject({
        error: "Sublabel 'S1' is already used on this sheet.",
        errorCode: 'CONFLICT',
      })

      // Plate1 already exists (seeded by seedMicronixBatchFixtures) with no barcode; creating a
      // new plate given only barcode 'Plate1' clashes with that stored Collection name.
      const plateNameClash = await ctx.request(`${BASE}/batches/create-with-specimens`, {
        method: 'POST',
        json: {
          batch: { controlDefinitionId: def200.id, name: 'B-Plate-Clash' },
          specimens: [
            {
              specimenTypeName: 'DNA',
              containers: [
                {
                  containerType: 'micronix_tube',
                  barcode: 'MT-CLASH',
                  collection: { type: 'micronix_plate', barcode: 'Plate1', locationId: location.id, position: 'A01' },
                },
              ],
            },
          ],
        },
      })
      expect(plateNameClash.status).toBe(409)
      expect(await plateNameClash.json()).toMatchObject({
        error: expect.stringContaining("would be named 'Plate1', but a micronix plate with that name already exists"),
        errorCode: 'CONFLICT',
      })
    })

    it('returns 400 for an unknown specimen type or control definition', async () => {
      const { def100, batch } = await seedMicronixBatchFixtures(ctx.db)

      for (const json of [batch(def100.id, 'B100', 'MT1', 'A01', 'Nope'), batch(99999, 'B100', 'MT1', 'A01')]) {
        const res = await ctx.request(`${BASE}/batches/create-with-specimens`, { method: 'POST', json })
        expect(res.status).toBe(400)
      }
      expect(await ctx.db.select().from(controlBatch).all()).toHaveLength(0)
    })
  })

  describe(`POST ${BASE}/batches/:id/specimens/bulk`, () => {
    it('returns 409 for an occupied position and 400 for an unknown specimen type', async () => {
      const { def100, specimens } = await seedMicronixBatchFixtures(ctx.db)
      const existing = await createTestControlBatch(ctx.db, def100.id, { name: 'B100' })
      const path = `${BASE}/batches/${existing.id}/specimens/bulk`
      const first = await ctx.request(path, { method: 'POST', json: { specimens: specimens('MT1', 'A01') } })
      expect(first.status).toBe(201)

      const occupied = await ctx.request(path, { method: 'POST', json: { specimens: specimens('MT2', 'A01') } })
      const unknownType = await ctx.request(path, { method: 'POST', json: { specimens: specimens('MT3', 'A03', 'Nope') } })

      expect(occupied.status).toBe(409)
      expect(unknownType.status).toBe(400)
      expect(await ctx.db.select().from(storageContainer).all()).toHaveLength(1)
    })

    it('returns 404 when the control batch does not exist', async () => {
      const { specimens } = await seedMicronixBatchFixtures(ctx.db)
      const res = await ctx.request(`${BASE}/batches/999999/specimens/bulk`, {
        method: 'POST',
        json: { specimens: specimens('MT1', 'A01') },
      })

      expect(res.status).toBe(404)
      expect(await res.json()).toMatchObject({ errorCode: 'NOT_FOUND' })
    })
  })
})
