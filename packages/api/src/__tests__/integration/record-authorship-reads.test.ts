import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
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
import { createQpcrExperimentsRoutes } from '../../routes/qpcr-experiments'
import { createReagentsRoutes } from '../../routes/reagents'
import { createExportRoutes } from '../../routes/export'
import {
  bag,
  box,
  cryovialBox,
  cryovialTube,
  micronixPlate,
  micronixTube,
  paper,
  sheet,
  specimen,
  storageContainer,
  study,
  studySubject,
  users,
} from '../../db/schema'
import {
  createTestLocation,
  createTestSpecimenType,
  createTestStorageType,
  createTestStrain,
  createTestUnit,
} from '../helpers/factories'
import { utcNow } from '../../lib/datetime'
import { loadContainerReadViews } from '../../lib/container-read-view'
import { runContainerExportPreview } from '../../lib/export/container-export'
import { enrichContainerData } from '../../lib/export/enrich'
import { formatAsCSV, formatAsJSON } from '../../lib/export/format'

/** Recursively assert that no object in a wire JSON payload has raw integer createdBy or updatedBy. */
function assertNoRawAuditIntegers(value: unknown, path = '$'): void {
  if (value === null || value === undefined || typeof value !== 'object') return
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoRawAuditIntegers(item, `${path}[${idx}]`))
    return
  }
  const obj = value as Record<string, unknown>
  if ('createdBy' in obj && typeof obj.createdBy === 'number') {
    throw new Error(`Raw integer createdBy found at ${path}: ${obj.createdBy}`)
  }
  if ('updatedBy' in obj && typeof obj.updatedBy === 'number') {
    throw new Error(`Raw integer updatedBy found at ${path}: ${obj.updatedBy}`)
  }
  for (const [k, v] of Object.entries(obj)) {
    assertNoRawAuditIntegers(v, `${path}.${k}`)
  }
}

describe('Record authorship on API reads & exports (#164)', () => {
  let ctx: AuthenticatedRouteTestContext
  let activeUserId: number
  let deactivatedUserId: number
  let locationId: number
  let unitId: number
  let specimenTypeId: number
  let strainId: number

  beforeEach(async () => {
    ctx = await setupAuthenticatedRouteTest({
      user: { email: 'maya@test.com', name: 'Maya Chen', password: 'password123', role: 'admin' },
      additionalUsers: [
        { key: 'former', email: 'jane@test.com', name: 'Jane Doe', password: 'password123', role: 'member' },
      ],
      settings: { pagination: true },
      mount: (app, { db, sqlite }) => {
        app.route('/api/studies', createStudiesRoutes(db, sqlite))
        app.route('/api/subjects', createSubjectsRoutes(db))
        app.route('/api/specimens', createSpecimensRoutes(db))
        app.route('/api/containers', createContainersRoutes(db))
        app.route('/api/collections', createCollectionsRoutes(db))
        app.route('/api/locations', createLocationsRoutes(db, sqlite))
        app.route('/api/blood-controls', createControlsRoutes(db))
        app.route('/api/qpcr-experiments', createQpcrExperimentsRoutes(db))
        app.route('/api/reagents', createReagentsRoutes(db))
        app.route('/api/export', createExportRoutes(db))
      },
    })

    const maya = await ctx.db.select().from(users).where(eq(users.email, 'maya@test.com')).get()
    const jane = await ctx.db.select().from(users).where(eq(users.email, 'jane@test.com')).get()
    activeUserId = maya!.id
    deactivatedUserId = jane!.id

    // Soft-delete Jane to test deactivated attribution
    await ctx.db
      .update(users)
      .set({ deletedAt: utcNow() })
      .where(eq(users.id, deactivatedUserId))

    const st = await createTestStorageType(ctx.db, { name: 'Freezer' })
    const loc = await createTestLocation(ctx.db, {
      name: 'Freezer 1',
      storageTypeId: String(st.id),
      canContainCollections: true,
      createdBy: activeUserId,
    })
    locationId = loc.id
    const u = await createTestUnit(ctx.db, { symbol: 'uL', name: 'Microliter', category: 'volume' })
    unitId = u.id
    const blood = await createTestSpecimenType(ctx.db, { name: 'Whole Blood' })
    specimenTypeId = blood.id
    const strain = await createTestStrain(ctx.db, { name: '3D7' })
    strainId = strain.id
  })

  afterEach(() => {
    ctx.cleanup()
  })

  it('returns resolved createdByUser / updatedByUser (active, deactivated, and omitted for legacy) on all detail endpoints without raw integers', async () => {
    const now = utcNow()

    // Study: created by active Maya, updated by deactivated Jane
    const [studyRow] = await ctx.db
      .insert(study)
      .values({
        title: 'Malaria Study',
        shortCode: 'MAL-1',
        isLongitudinal: true,
        leadPerson: 'Dr. Lead',
        created: now,
        lastUpdated: now,
        createdBy: activeUserId,
        updatedBy: deactivatedUserId,
      })
      .returning()

    // Legacy study: null creator/updater
    const [legacyStudyRow] = await ctx.db
      .insert(study)
      .values({
        title: 'Legacy Study',
        shortCode: 'LEG-1',
        isLongitudinal: false,
        leadPerson: 'Dr. Legacy',
        created: now,
        lastUpdated: now,
        createdBy: null,
        updatedBy: null,
      })
      .returning()

    // Study detail & summary
    for (const url of [`/api/studies/${studyRow!.id}`, `/api/studies/${studyRow!.id}/summary`]) {
      const res = await ctx.request(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { study: Record<string, unknown> }
      assertNoRawAuditIntegers(body)
      expect(body.study.createdByUser).toEqual({ id: activeUserId, name: 'Maya Chen' })
      expect(body.study.updatedByUser).toEqual({ id: deactivatedUserId, name: 'Jane Doe', deactivated: true })
    }

    const legacyStudyRes = await ctx.request(`/api/studies/${legacyStudyRow!.id}`)
    expect(legacyStudyRes.status).toBe(200)
    const legacyStudyBody = (await legacyStudyRes.json()) as { study: Record<string, unknown> }
    assertNoRawAuditIntegers(legacyStudyBody)
    expect(legacyStudyBody.study).not.toHaveProperty('createdByUser')
    expect(legacyStudyBody.study).not.toHaveProperty('updatedByUser')

    // Subject: created by Maya, updated by deactivated Jane
    const [subjectRow] = await ctx.db
      .insert(studySubject)
      .values({
        studyId: studyRow!.id,
        name: 'SUB-01',
        created: now,
        lastUpdated: now,
        createdBy: activeUserId,
        updatedBy: deactivatedUserId,
      })
      .returning()

    for (const url of [`/api/subjects/${subjectRow!.id}`, `/api/subjects/${subjectRow!.id}/summary`]) {
      const res = await ctx.request(url)
      expect(res.status).toBe(200)
      const body = (await res.json()) as { subject: Record<string, unknown> }
      assertNoRawAuditIntegers(body)
      expect(body.subject.createdByUser).toEqual({ id: activeUserId, name: 'Maya Chen' })
      expect(body.subject.updatedByUser).toEqual({ id: deactivatedUserId, name: 'Jane Doe', deactivated: true })
    }

    // Specimen: created by deactivated Jane, updated by active Maya
    const [specRow] = await ctx.db
      .insert(specimen)
      .values({
        studySubjectId: subjectRow!.id,
        specimenTypeId,
        collectionDate: '2026-01-15',
        created: now,
        lastUpdated: now,
        createdBy: deactivatedUserId,
        updatedBy: activeUserId,
      })
      .returning()

    const specRes = await ctx.request(`/api/specimens/${specRow!.id}`)
    expect(specRes.status).toBe(200)
    const specBody = (await specRes.json()) as { specimen: Record<string, unknown> }
    assertNoRawAuditIntegers(specBody)
    expect(specBody.specimen.createdByUser).toEqual({ id: deactivatedUserId, name: 'Jane Doe', deactivated: true })
    expect(specBody.specimen.updatedByUser).toEqual({ id: activeUserId, name: 'Maya Chen' })

    // Collections: plate, cryovial_box, box, bag, sheet
    const [plateRow] = await ctx.db
      .insert(micronixPlate)
      .values({ name: 'PL-1', locationId, created: now, lastUpdated: now, createdBy: activeUserId, updatedBy: deactivatedUserId })
      .returning()
    const [cryoRow] = await ctx.db
      .insert(cryovialBox)
      .values({ name: 'CB-1', locationId, created: now, lastUpdated: now, createdBy: activeUserId, updatedBy: null })
      .returning()
    const [boxRow] = await ctx.db
      .insert(box)
      .values({ name: 'BX-1', locationId, created: now, lastUpdated: now, createdBy: deactivatedUserId, updatedBy: activeUserId })
      .returning()
    const [bagRow] = await ctx.db
      .insert(bag)
      .values({ name: 'BG-1', locationId, created: now, lastUpdated: now, createdBy: null, updatedBy: null })
      .returning()
    const [sheetRow] = await ctx.db
      .insert(sheet)
      .values({ name: 'SH-1', boxId: boxRow!.id, created: now, lastUpdated: now, createdBy: activeUserId, updatedBy: deactivatedUserId })
      .returning()

    // Container on plate + paper on sheet + legacy container on cryovial box
    const [contRow] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: specRow!.id,
        unitId,
        totalQuantity: 100,
        remainingQuantity: 100,
        created: now,
        lastUpdated: now,
        createdBy: activeUserId,
        updatedBy: deactivatedUserId,
      })
      .returning()
    await ctx.db.insert(micronixTube).values({ id: contRow!.id, collectionId: plateRow!.id, barcode: 'BC-AUTH-1', position: 'A01' })

    const [legacyContRow] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: specRow!.id,
        unitId,
        totalQuantity: 100,
        remainingQuantity: 100,
        created: now,
        lastUpdated: now,
        createdBy: null,
        updatedBy: null,
      })
      .returning()
    await ctx.db.insert(cryovialTube).values({ id: legacyContRow!.id, collectionId: cryoRow!.id, barcode: 'BC-LEG-1', position: 'A01' })

    const [paperContRow] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: specRow!.id,
        unitId,
        totalQuantity: 1,
        remainingQuantity: 1,
        created: now,
        lastUpdated: now,
        createdBy: deactivatedUserId,
        updatedBy: activeUserId,
      })
      .returning()
    await ctx.db.insert(paper).values({ id: paperContRow!.id, sheetId: sheetRow!.id, sublabel: 'S1' })

    // Container detail
    const contRes = await ctx.request(`/api/containers/${contRow!.id}`)
    expect(contRes.status).toBe(200)
    const contBody = (await contRes.json()) as { container: Record<string, unknown>; specimen: Record<string, unknown> }
    assertNoRawAuditIntegers(contBody)
    expect(contBody.container.createdByUser).toEqual({ id: activeUserId, name: 'Maya Chen' })
    expect(contBody.container.updatedByUser).toEqual({ id: deactivatedUserId, name: 'Jane Doe', deactivated: true })
    expect(contBody.specimen.createdByUser).toEqual({ id: deactivatedUserId, name: 'Jane Doe', deactivated: true })

    // Legacy container detail omits authorship
    const legContRes = await ctx.request(`/api/containers/${legacyContRow!.id}`)
    expect(legContRes.status).toBe(200)
    const legContBody = (await legContRes.json()) as { container: Record<string, unknown> }
    assertNoRawAuditIntegers(legContBody)
    expect(legContBody.container).not.toHaveProperty('createdByUser')
    expect(legContBody.container).not.toHaveProperty('updatedByUser')

    // All 5 collection detail endpoints
    const plateDetail = (await (await ctx.request(`/api/collections/plates/micronix/${plateRow!.id}`)).json()) as { plate: Record<string, unknown> }
    assertNoRawAuditIntegers(plateDetail)
    expect(plateDetail.plate.createdByUser).toEqual({ id: activeUserId, name: 'Maya Chen' })
    expect(plateDetail.plate.updatedByUser).toEqual({ id: deactivatedUserId, name: 'Jane Doe', deactivated: true })

    const cryoDetail = (await (await ctx.request(`/api/collections/boxes/cryovial/${cryoRow!.id}`)).json()) as { box: Record<string, unknown> }
    assertNoRawAuditIntegers(cryoDetail)
    expect(cryoDetail.box.createdByUser).toEqual({ id: activeUserId, name: 'Maya Chen' })
    expect(cryoDetail.box).not.toHaveProperty('updatedByUser')

    const boxDetail = (await (await ctx.request(`/api/collections/boxes/${boxRow!.id}`)).json()) as { box: Record<string, unknown> }
    assertNoRawAuditIntegers(boxDetail)
    expect(boxDetail.box.createdByUser).toEqual({ id: deactivatedUserId, name: 'Jane Doe', deactivated: true })
    expect(boxDetail.box.updatedByUser).toEqual({ id: activeUserId, name: 'Maya Chen' })

    const bagDetail = (await (await ctx.request(`/api/collections/bags/${bagRow!.id}`)).json()) as { bag: Record<string, unknown> }
    assertNoRawAuditIntegers(bagDetail)
    expect(bagDetail.bag).not.toHaveProperty('createdByUser')
    expect(bagDetail.bag).not.toHaveProperty('updatedByUser')

    const sheetDetail = (await (await ctx.request(`/api/collections/sheets/${sheetRow!.id}`)).json()) as { sheet: Record<string, unknown> }
    assertNoRawAuditIntegers(sheetDetail)
    expect(sheetDetail.sheet.createdByUser).toEqual({ id: activeUserId, name: 'Maya Chen' })
    expect(sheetDetail.sheet.updatedByUser).toEqual({ id: deactivatedUserId, name: 'Jane Doe', deactivated: true })

    // Other routes: location, controls, qpcr, reagents carry no raw createdBy / updatedBy integers
    const locDetail = await (await ctx.request(`/api/locations/${locationId}`)).json()
    assertNoRawAuditIntegers(locDetail)

    const ctrlCreate = await ctx.request('/api/blood-controls', {
      method: 'POST',
      json: { name: '3D7 200', targetDensity: 200, strains: [{ strainId, percentage: 100 }] },
    })
    expect(ctrlCreate.status).toBe(201)
    const ctrlCreateBody = (await ctrlCreate.json()) as { control: { id: number } }
    assertNoRawAuditIntegers(ctrlCreateBody)
    assertNoRawAuditIntegers(await (await ctx.request(`/api/blood-controls/${ctrlCreateBody.control.id}`)).json())

    const qpcrCreate = await ctx.request('/api/qpcr-experiments', {
      method: 'POST',
      json: { name: 'Exp 1', templateFormat: 'biorad' },
    })
    expect(qpcrCreate.status).toBe(201)
    const qpcrBody = (await qpcrCreate.json()) as { id: number }
    assertNoRawAuditIntegers(qpcrBody)
    assertNoRawAuditIntegers(await (await ctx.request(`/api/qpcr-experiments/${qpcrBody.id}`)).json())

    const reagentCreate = await ctx.request('/api/reagents', {
      method: 'POST',
      json: { name: 'Primer A', reagentType: 'primer' },
    })
    expect(reagentCreate.status).toBe(201)
    assertNoRawAuditIntegers(await reagentCreate.json())
  })

  it('keeps created_by / updated_by opt-in in exports and formats active, deactivated, and blank rows', async () => {
    const now = utcNow()
    const [studyRow] = await ctx.db
      .insert(study)
      .values({ title: 'Export Study', shortCode: 'EXP-1', isLongitudinal: false, leadPerson: 'Lead', created: now, lastUpdated: now })
      .returning()
    const [subRow] = await ctx.db
      .insert(studySubject)
      .values({ studyId: studyRow!.id, name: 'S1', created: now, lastUpdated: now })
      .returning()
    const [specRow] = await ctx.db
      .insert(specimen)
      .values({ studySubjectId: subRow!.id, specimenTypeId, collectionDate: '2026-01-10', created: now, lastUpdated: now })
      .returning()
    const [plateRow] = await ctx.db
      .insert(micronixPlate)
      .values({ name: 'EXP-PL-1', locationId, created: now, lastUpdated: now })
      .returning()

    const [c1] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: specRow!.id,
        unitId,
        totalQuantity: 100,
        remainingQuantity: 100,
        created: now,
        lastUpdated: now,
        createdBy: activeUserId,
        updatedBy: deactivatedUserId,
      })
      .returning()
    await ctx.db.insert(micronixTube).values({ id: c1!.id, collectionId: plateRow!.id, barcode: 'EXP-BC-1', position: 'A01' })

    const [c2] = await ctx.db
      .insert(storageContainer)
      .values({
        specimenId: specRow!.id,
        unitId,
        totalQuantity: 100,
        remainingQuantity: 100,
        created: now,
        lastUpdated: now,
        createdBy: null,
        updatedBy: null,
      })
      .returning()
    await ctx.db.insert(micronixTube).values({ id: c2!.id, collectionId: plateRow!.id, barcode: 'EXP-BC-2', position: 'A02' })

    const enriched = await enrichContainerData(ctx.db, [c1!, c2!])

    // Default CSV (no explicit columns) omits opt-in created_by / updated_by
    const defaultCsv = await formatAsCSV(ctx.db, enriched)
    const defaultHeader = defaultCsv.replace(/^\uFEFF/, '').split('\r\n')[0]!
    expect(defaultHeader).not.toContain('created_by')
    expect(defaultHeader).not.toContain('updated_by')

    // Opt-in CSV includes created_by and updated_by with active, deactivated, and blank cells
    const optInCsv = await formatAsCSV(ctx.db, enriched, ['barcode', 'created_by', 'updated_by'])
    const lines = optInCsv.replace(/^\uFEFF/, '').split('\r\n')
    expect(lines[0]).toBe('barcode,created_by,updated_by')
    expect(lines[1]).toBe('EXP-BC-1,Maya Chen,Jane Doe (deactivated)')
    expect(lines[2]).toBe('EXP-BC-2,,')

    // Opt-in JSON export keeps null for legacy blank rows
    const optInJson = await formatAsJSON(
      ctx.db,
      enriched,
      { study: 'EXP-1' },
      studyRow!,
      ['barcode', 'created_by', 'updated_by'],
    )
    expect(optInJson.containers[0]).toEqual({
      barcode: 'EXP-BC-1',
      created_by: 'Maya Chen',
      updated_by: 'Jane Doe (deactivated)',
    })
    expect(optInJson.containers[1]).toEqual({
      barcode: 'EXP-BC-2',
      created_by: null,
      updated_by: null,
    })

    // Preview helper supports opt-in columns
    const preview = await runContainerExportPreview(ctx.db, {
      selection: { kind: 'study', studyCode: 'EXP-1', filters: {} },
      limit: 10,
      columns: ['barcode', 'created_by', 'updated_by'],
    })
    expect(preview.columns).toEqual(['barcode', 'created_by', 'updated_by'])
    expect(preview.rows[0]?.created_by).toBe('Maya Chen')
    expect(preview.rows[0]?.updated_by).toBe('Jane Doe (deactivated)')
    expect(preview.rows[1]?.created_by).toBeUndefined()
    expect(preview.rows[1]?.updated_by).toBeUndefined()
  })

  it('loads users in a single batched query inside loadContainerReadViews (no N+1)', async () => {
    const now = utcNow()
    const [studyRow] = await ctx.db
      .insert(study)
      .values({ title: 'Batch Study', shortCode: 'BCH-1', isLongitudinal: false, leadPerson: 'Lead', created: now, lastUpdated: now })
      .returning()
    const [subRow] = await ctx.db
      .insert(studySubject)
      .values({ studyId: studyRow!.id, name: 'S1', created: now, lastUpdated: now })
      .returning()
    const [specRow] = await ctx.db
      .insert(specimen)
      .values({ studySubjectId: subRow!.id, specimenTypeId, created: now, lastUpdated: now, createdBy: activeUserId, updatedBy: activeUserId })
      .returning()
    const [plateRow] = await ctx.db
      .insert(micronixPlate)
      .values({ name: 'BCH-PL-1', locationId, created: now, lastUpdated: now })
      .returning()

    const containers: Array<typeof storageContainer.$inferSelect> = []
    for (let i = 1; i <= 5; i++) {
      const [c] = await ctx.db
        .insert(storageContainer)
        .values({
          specimenId: specRow!.id,
          unitId,
          totalQuantity: 10,
          remainingQuantity: 10,
          created: now,
          lastUpdated: now,
          createdBy: i % 2 === 0 ? activeUserId : deactivatedUserId,
          updatedBy: activeUserId,
        })
        .returning()
      await ctx.db
        .insert(micronixTube)
        .values({ id: c!.id, collectionId: plateRow!.id, barcode: `BCH-${i}`, position: `A0${i}` })
      containers.push(c!)
    }

    // Count SQL queries hitting the users table during loadContainerReadViews
    let userQueries = 0
    const origPrepare = ctx.sqlite.prepare.bind(ctx.sqlite)
    const origQuery = ctx.sqlite.query.bind(ctx.sqlite)
    ctx.sqlite.prepare = ((sqlText: string, ...rest: unknown[]) => {
      if (/\bfrom\s+["'`]?users["'`]?/i.test(sqlText)) userQueries++
      return (origPrepare as (...args: unknown[]) => ReturnType<typeof origPrepare>)(sqlText, ...rest)
    }) as typeof ctx.sqlite.prepare
    ctx.sqlite.query = ((sqlText: string) => {
      if (/\bfrom\s+["'`]?users["'`]?/i.test(sqlText)) userQueries++
      return origQuery(sqlText)
    }) as typeof ctx.sqlite.query

    try {
      const views = await loadContainerReadViews(ctx.db, containers)
      expect(views).toHaveLength(5)
      expect(userQueries).toBe(1)
    } finally {
      ctx.sqlite.prepare = origPrepare
      ctx.sqlite.query = origQuery
    }
  })
})
