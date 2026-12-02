import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import { setupTestDatabase, cleanupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createTestBox,
  createTestCryovialBox,
  createTestLocation,
  createTestMicronixPlate,
  createTestSheet,
  createTestSpecimenType,
  createTestStorageType,
  createTestStudy,
  createTestStudySubject,
  createTestUnit,
  createTestSpecimenTypeContainerType,
  createTestContainerTypeUnit,
  createTestStorageContainer,
  createTestMicronixTube,
  createTestArchivedContainer,
} from '../../../__tests__/helpers/factories'
import type { Database } from '../../../db/client'
import {
  cryovialTube,
  micronixPlate,
  micronixTube,
  paper,
  sheet,
  specimen,
  storageContainer,
} from '../../../db/schema'
import { setContainerDefaults } from '../../settings'
import { clearDefaultsCache } from '../../defaults'
import {
  checkSpecimenRegistration,
  isStoredDataClash,
  registerSpecimens,
  SpecimenRegistrationError,
  type RegistrationContainer,
  type RegistrationEntry,
} from '..'
import { planRegistration } from '../plan'
import { writeRegistration } from '../write'

const CONTAINER_TYPES = ['micronix_tube', 'cryovial_tube', 'paper', 'static_well'] as const

describe('Specimen registration', () => {
  let db: Database
  let sqlite: Awaited<ReturnType<typeof setupTestDatabase>>['sqlite']
  let subjectId: number
  let specimenTypeId: number
  let locationId: number
  let unitId: number
  let plate: { id: number; name: string }

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite

    const study = await createTestStudy(db, { title: 'Study 1', shortCode: 'ST1' })
    subjectId = (await createTestStudySubject(db, { studyId: study.id, name: 'S1' })).id
    specimenTypeId = (await createTestSpecimenType(db, { name: 'DNA' })).id
    const storageType = await createTestStorageType(db, { name: 'Freezer' })
    locationId = (await createTestLocation(db, { name: 'Shelf', storageTypeId: String(storageType.id), canContainCollections: true })).id
    unitId = (await createTestUnit(db, { symbol: 'uL', name: 'microliter', category: 'volume' })).id
    for (const containerType of CONTAINER_TYPES) {
      await createTestSpecimenTypeContainerType(db, { specimenTypeId, containerType })
      await createTestContainerTypeUnit(db, { containerType, unitId })
    }
    await setContainerDefaults(db, {
      micronix_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      cryovial_tube: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      paper: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
      static_well: { totalQuantity: 1, remainingQuantity: 1, defaultUnitSymbol: 'uL' },
    })
    plate = await createTestMicronixPlate(db, { name: 'P1', barcode: 'P1-BC', locationId })
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
  })

  const tube = (barcode: string, collection: Record<string, unknown>): RegistrationContainer => ({
    containerType: 'micronix_tube',
    barcode,
    collection: { type: 'micronix_plate', ...collection },
  })

  const paperOn = (sheetName: string, sublabel?: string, boxLocation = true): RegistrationContainer => ({
    containerType: 'paper',
    sublabel,
    collection: {
      type: 'sheet',
      name: sheetName,
      parent: { type: 'box', name: 'PaperBox', ...(boxLocation ? { locationId } : {}) },
    },
  })

  const entry = (containers: RegistrationContainer[], collectionDate = '2024-01-15'): RegistrationEntry => ({
    source: { subjectId },
    specimenTypeId,
    collectionDate,
    containers,
  })

  async function rejection(entries: RegistrationEntry[]): Promise<SpecimenRegistrationError> {
    const error = await registerSpecimens(db, entries).then(
      () => null,
      (e: unknown) => e,
    )
    if (!(error instanceof SpecimenRegistrationError)) throw new Error(`expected a registration error, got ${String(error)}`)
    return error
  }

  const count = async (table: typeof specimen | typeof storageContainer | typeof micronixPlate | typeof sheet) =>
    (await db.select().from(table)).length

  it('registers a specimen with a tube, normalizing the grid position', async () => {
    const result = await registerSpecimens(db, [entry([tube('T1', { name: 'P1', position: 'a1' })])])

    expect(result.entries).toHaveLength(1)
    expect(result.entries[0].reused).toBe(false)
    const [row] = await db.select().from(micronixTube).where(eq(micronixTube.id, result.entries[0].containerIds[0]))
    expect(row).toMatchObject({ collectionId: plate.id, barcode: 'T1', position: 'A01' })
  })

  it('reuses the specimen for the same Source, type, and date', async () => {
    await registerSpecimens(db, [entry([])])
    const result = await registerSpecimens(db, [
      entry([tube('T1', { name: 'P1', position: 'A01' })]),
      entry([tube('T2', { name: 'P1', position: 'A02' })], '1/15/2024'),
    ])

    expect(result.entries.map((e) => e.reused)).toEqual([true, true])
    expect(result.entries[0].specimen.id).toBe(result.entries[1].specimen.id)
    expect(await count(specimen)).toBe(1)
    expect(await count(storageContainer)).toBe(2)
  })

  it('merges entries for one collection event into one new specimen', async () => {
    const result = await registerSpecimens(db, [entry([]), entry([])])

    expect(result.entries.map((e) => e.reused)).toEqual([false, true])
    expect(await count(specimen)).toBe(1)
  })

  it('adds containers to an existing specimen named by id', async () => {
    const [first] = (await registerSpecimens(db, [entry([])])).entries
    const result = await registerSpecimens(db, [{ specimenId: first.specimen.id, containers: [tube('T1', { name: 'P1', position: 'A01' })] }])

    expect(result.entries[0]).toMatchObject({ reused: true, specimen: { id: first.specimen.id } })
    expect(result.entries[0].containerIds).toHaveLength(1)
  })

  it('reports every problem in the request and writes nothing', async () => {
    await registerSpecimens(db, [entry([tube('TAKEN', { name: 'P1', position: 'A01' })], '2024-01-01')])
    const before = await count(storageContainer)

    const error = await rejection([
      { source: { subjectId }, specimenTypeId: 9999, containers: [] },
      entry([], 'not-a-date'),
      entry([tube('T2', { name: 'P1', position: 'A01' })]),
      entry([tube('TAKEN', { name: 'P1', position: 'B01' })]),
      { specimenId: 9999, containers: [] },
    ])

    expect(error.status).toBe(400)
    expect(error.errors).toMatchObject([
      { entryIndex: 0, field: 'specimenTypeId', kind: 'unknown_specimen_type', message: 'Specimen type not found' },
      { entryIndex: 1, field: 'collectionDate', kind: 'invalid_collection_date', message: expect.stringContaining('Invalid date') },
      { entryIndex: 2, containerIndex: 0, field: 'position', kind: 'position_occupied', message: expect.stringContaining('Position A01 is already used') },
      { entryIndex: 3, containerIndex: 0, field: 'barcode', kind: 'barcode_in_use', message: expect.stringContaining("Barcode 'TAKEN' already exists") },
      { entryIndex: 4, field: 'specimenId', message: 'Specimen not found' },
    ])
    expect(await count(storageContainer)).toBe(before)
  })

  describe('Collection identity', () => {
    it('rejects a barcode that does not match the plate the name finds', async () => {
      const error = await rejection([entry([tube('T1', { name: 'P1', barcode: 'UNKNOWN', position: 'A02' })])])

      expect(error.errors[0]).toMatchObject({ field: 'collection', message: "Micronix plate 'P1' has barcode 'P1-BC', not 'UNKNOWN'." })
      expect(await count(storageContainer)).toBe(0)
    })

    it('rejects a name that does not match the plate the barcode finds', async () => {
      await createTestMicronixPlate(db, { name: 'P2', barcode: 'P2-BC', locationId })

      const error = await rejection([entry([tube('T1', { name: 'P2', barcode: 'P1-BC', position: 'A01' })])])

      expect(error.errors[0].message).toContain("point to different micronix plates: 'P1' and 'P2'")
    })

    it('names the id and the name when they find different plates', async () => {
      await createTestMicronixPlate(db, { name: 'P2', barcode: 'P2-BC', locationId })

      const error = await rejection([entry([tube('T1', { id: plate.id, name: 'P2', position: 'A01' })])])

      expect(error.errors[0].message).toBe("Collection id and name point to different micronix plates: 'P1' and 'P2'.")
    })

    it('names the id and the barcode when they find different plates', async () => {
      await createTestMicronixPlate(db, { name: 'P2', barcode: 'P2-BC', locationId })

      const error = await rejection([entry([tube('T1', { id: plate.id, barcode: 'P2-BC', position: 'A01' })])])

      expect(error.errors[0].message).toBe("Collection id and barcode point to different micronix plates: 'P1' and 'P2'.")
    })

    it('names all three identifiers when each finds a different box', async () => {
      const first = await createTestCryovialBox(db, { name: 'B1', barcode: 'B1-BC', locationId })
      await createTestCryovialBox(db, { name: 'B2', barcode: 'B2-BC', locationId })
      await createTestCryovialBox(db, { name: 'B3', barcode: 'B3-BC', locationId })

      const error = await rejection([
        entry([{ containerType: 'cryovial_tube', collection: { type: 'cryovial_box', id: first.id, barcode: 'B2-BC', name: 'B3', position: 'A01' } }]),
      ])

      expect(error.errors[0].message).toBe("Collection id, barcode, and name point to different cryovial boxes: 'B1', 'B2', and 'B3'.")
    })

    it('names the id when the plate it finds has another name', async () => {
      const error = await rejection([entry([tube('T1', { id: plate.id, name: 'OTHER', position: 'A01' })])])

      expect(error.errors[0].message).toBe(`Micronix plate id ${plate.id} is named 'P1', not 'OTHER'.`)
    })

    it('names the barcode when the plate it finds has another name', async () => {
      const error = await rejection([entry([tube('T1', { barcode: 'P1-BC', name: 'OTHER', position: 'A01' })])])

      expect(error.errors[0].message).toBe("Micronix plate with barcode 'P1-BC' is named 'P1', not 'OTHER'.")
    })

    it('treats a plate named by name and by barcode as one plate for position clashes', async () => {
      const error = await rejection([
        entry([tube('T1', { name: 'P1', position: 'A01' })]),
        entry([tube('T2', { barcode: 'P1-BC', position: 'A1' })]),
      ])

      expect(error.errors).toEqual([
        expect.objectContaining({ entryIndex: 1, field: 'position', message: expect.stringContaining('more than once in this request') }),
      ])
    })

    it('creates a missing plate once and lets later rows find it by name', async () => {
      const result = await registerSpecimens(db, [
        entry([tube('T1', { name: 'NEW', barcode: 'NEW-BC', locationId, position: 'A01' })]),
        entry([tube('T2', { name: 'NEW', position: 'A02' })]),
      ])

      expect(result.collectionsCreated).toEqual([{ type: 'micronix_plate', id: expect.any(Number), name: 'NEW' }])
      const [created] = await db.select().from(micronixPlate).where(eq(micronixPlate.name, 'NEW'))
      expect(created).toMatchObject({ barcode: 'NEW-BC', locationId })
    })

    it('rejects a new plate whose barcode, used as its name, is another plate\'s name', async () => {
      await createTestMicronixPlate(db, { name: 'BC-COLLIDE', locationId })

      const error = await rejection([
        entry([tube('T1', { barcode: 'BC-COLLIDE', locationId, position: 'A01' })]),
        entry([tube('T2', { name: 'P1', barcode: 'UNKNOWN', position: 'A02' })], '2024-02-01'),
      ])

      expect(error.status).toBe(400)
      expect(error.errors).toMatchObject([
        {
          entryIndex: 0,
          containerIndex: 0,
          field: 'collection',
          kind: 'collection_conflict',
          message:
            "A new micronix plate with barcode 'BC-COLLIDE' and no name would be named 'BC-COLLIDE', but a micronix plate with that name already exists. Give the new micronix plate a name.",
        },
        { entryIndex: 1, containerIndex: 0, field: 'collection', kind: 'collection_conflict' },
      ])
      expect(isStoredDataClash(error.errors[0])).toBe(true)
      expect(isStoredDataClash(error.errors[1])).toBe(false)
      expect(await count(micronixPlate)).toBe(2)
    })

    it('rejects a new plate whose barcode, used as its name, is the name of a plate the request already creates', async () => {
      const error = await rejection([
        entry([tube('T1', { name: 'NEW', locationId, position: 'A01' })]),
        entry([tube('T2', { barcode: 'NEW', locationId, position: 'A02' })], '2024-02-01'),
      ])

      expect(error.status).toBe(400)
      expect(error.errors).toMatchObject([
        {
          entryIndex: 1,
          containerIndex: 0,
          field: 'collection',
          kind: 'collection_conflict',
          message:
            "A new micronix plate with barcode 'NEW' and no name would be named 'NEW', but this request already creates a micronix plate with that name. Give the new micronix plate a name.",
        },
      ])
      expect(isStoredDataClash(error.errors[0])).toBe(false)
    })

    it('creates a plate from a barcode alone, named after the barcode', async () => {
      const result = await registerSpecimens(db, [
        entry([tube('T1', { barcode: 'ONLY-BC', locationId, position: 'A01' })]),
        entry([tube('T2', { barcode: 'ONLY-BC', position: 'A02' })], '2024-02-01'),
      ])

      expect(result.collectionsCreated).toEqual([{ type: 'micronix_plate', id: expect.any(Number), name: 'ONLY-BC' }])
    })

    it('treats a whitespace-only name as omitted, naming the new plate after its trimmed barcode and refusing if that name is taken', async () => {
      const created = await registerSpecimens(db, [
        entry([tube('T1', { name: '   ', barcode: ' BC-1 ', locationId, position: 'A01' })]),
      ])

      expect(created.collectionsCreated).toEqual([{ type: 'micronix_plate', id: expect.any(Number), name: 'BC-1' }])
      const plate = db.select().from(micronixPlate).where(eq(micronixPlate.id, created.collectionsCreated[0].id)).get()
      expect(plate).toMatchObject({ name: 'BC-1', barcode: 'BC-1' })

      // When a plate named 'BC-TAKEN' exists (without barcode), a blank name must trigger the barcode-as-name check.
      await createTestMicronixPlate(db, { name: 'BC-TAKEN', locationId })
      const error = await rejection([
        entry([tube('T2', { name: '   ', barcode: 'BC-TAKEN', locationId, position: 'A02' })], '2024-02-01'),
      ])
      expect(error.status).toBe(400)
      expect(error.errors[0].message).toContain("would be named 'BC-TAKEN', but a micronix plate with that name already exists")
      expect(isStoredDataClash(error.errors[0])).toBe(true)
    })

    it('treats a whitespace-only barcode as omitted instead of storing a blank barcode', async () => {
      const result = await registerSpecimens(db, [
        entry([tube('T1', { name: ' NEW ', barcode: '   ', locationId, position: 'A01' })]),
      ])

      expect(result.collectionsCreated).toEqual([{ type: 'micronix_plate', id: expect.any(Number), name: 'NEW' }])
      const plate = db.select().from(micronixPlate).where(eq(micronixPlate.id, result.collectionsCreated[0].id)).get()
      expect(plate).toMatchObject({ name: 'NEW', barcode: null })
    })

    it('trims surrounding whitespace on Collection names and barcodes before lookup and storage', async () => {
      const result = await registerSpecimens(db, [
        entry([tube('T1', { name: ' P1 ', position: 'A02' })]),
        entry([paperOn(' Sheet-Trim ', 's1')], '2024-02-01'),
        entry(
          [{ containerType: 'paper', sublabel: 's2', collection: { type: 'sheet', name: 'Sheet-Trim', parent: { type: 'box', name: ' PaperBox ' } } }],
          '2024-02-02',
        ),
      ])

      // Reused existing P1 and created one PaperBox + one Sheet-Trim (trimmed).
      expect(result.collectionsCreated.map((c) => [c.type, c.name])).toEqual([
        ['box', 'PaperBox'],
        ['sheet', 'Sheet-Trim'],
      ])
      const sheets = await db.select().from(sheet)
      expect(sheets.map((s) => s.name)).toEqual(['Sheet-Trim'])
    })

    it('refuses to create a plate without a location', async () => {
      const error = await rejection([entry([tube('T1', { name: 'NOPE', position: 'A01' })])])

      expect(error.errors[0].message).toBe('Collection not found and no location provided')
    })

    it('rejects two locations for one new plate', async () => {
      const storageType = await createTestStorageType(db, { name: 'Fridge' })
      const other = await createTestLocation(db, { name: 'Other', storageTypeId: String(storageType.id), canContainCollections: true })

      const error = await rejection([
        entry([tube('T1', { name: 'NEW', locationId, position: 'A01' })]),
        entry([tube('T2', { name: 'NEW', locationId: other.id, position: 'A02' })]),
      ])

      expect(error.errors[0]).toMatchObject({ entryIndex: 1, message: "Micronix plate 'NEW' is given two different locations in this request." })
    })
  })

  describe('Collection location', () => {
    let other: number

    beforeEach(async () => {
      const storageType = await createTestStorageType(db, { name: 'Fridge' })
      other = (await createTestLocation(db, { name: 'Other', storageTypeId: String(storageType.id), canContainCollections: true })).id
    })

    it('rejects a new plate given another location by a later call', async () => {
      await registerSpecimens(db, [entry([tube('T1', { name: 'NEW', locationId, position: 'A01' })])])

      const error = await rejection([entry([tube('T2', { name: 'NEW', locationId: other, position: 'A02' })])])

      expect(error.errors[0]).toMatchObject({ field: 'collection', message: "Micronix plate 'NEW' is stored at a different location from the one given." })
    })

    it('rejects a box given another location than the one it is stored at', async () => {
      await registerSpecimens(db, [entry([paperOn('Sheet-1')])])

      const error = await rejection([
        entry([{ containerType: 'paper', collection: { type: 'sheet', name: 'Sheet-2', parent: { type: 'box', name: 'PaperBox', locationId: other } } }]),
      ])

      expect(error.errors[0].message).toBe("Box 'PaperBox' is stored at a different location from the one given.")
    })

    it('accepts an existing plate given its own location or none', async () => {
      await expect(
        registerSpecimens(db, [entry([tube('T1', { name: 'P1', locationId, position: 'A02' }), tube('T2', { name: 'P1', position: 'A03' })])]),
      ).resolves.toBeDefined()
    })
  })

  describe('Paper on Sheets', () => {
    it('puts several papers on one new sheet', async () => {
      const result = await registerSpecimens(db, [
        entry([paperOn('Sheet-1', 's1')]),
        entry([paperOn('Sheet-1', 's2', false)], '2024-01-16'),
      ])

      expect(result.collectionsCreated.map((c) => c.type)).toEqual(['box', 'sheet'])
      const papers = await db.select().from(paper)
      expect(papers.map((p) => p.sheetId)).toEqual([papers[0].sheetId, papers[0].sheetId])
    })

    it('rejects a sublabel used twice on one sheet', async () => {
      await registerSpecimens(db, [entry([paperOn('Sheet-1', 's1')])])

      const error = await rejection([entry([paperOn('Sheet-1', 's1'), paperOn('Sheet-1', 's2'), paperOn('Sheet-1', 's2')])])

      expect(error.errors.map((e) => [e.containerIndex, e.message])).toEqual([
        [0, "Sublabel 's1' is already used on this sheet."],
        [2, "Sublabel 's2' is used more than once on this sheet in this request."],
      ])
      expect(isStoredDataClash(error.errors[0])).toBe(true)
      expect(isStoredDataClash(error.errors[1])).toBe(false)
    })

    it('does not create the box named beside a sheet id the sheet is not in', async () => {
      const storageType = await createTestStorageType(db, { name: 'Fridge' })
      const other = await createTestLocation(db, { name: 'Other', storageTypeId: String(storageType.id), canContainCollections: true })
      const box = await createTestBox(db, { name: 'RealBox', locationId })
      const existing = await createTestSheet(db, { name: 'Sheet-1', boxId: box.id })
      const paperIn = (collection: Extract<RegistrationContainer, { containerType: 'paper' }>['collection']): RegistrationContainer => ({
        containerType: 'paper',
        collection,
      })

      const error = await rejection([
        entry([
          // Rejected: the sheet is in RealBox. The box it names must not count as planned afterwards.
          paperIn({ type: 'sheet', id: existing.id, parent: { type: 'box', name: 'GhostBox', locationId } }),
          paperIn({ type: 'sheet', name: 'Sheet-2', parent: { type: 'box', name: 'GhostBox' } }),
          paperIn({ type: 'sheet', name: 'Sheet-3', parent: { type: 'box', name: 'GhostBox', locationId: other.id } }),
        ]),
      ])

      expect(error.status).toBe(400)
      expect(error.errors).toMatchObject([
        { entryIndex: 0, containerIndex: 0, field: 'collection', kind: 'collection_conflict', message: `Sheet id ${existing.id} is not in that box.` },
        { entryIndex: 0, containerIndex: 1, field: 'collection', kind: 'missing_collection', message: 'Collection (box) not found: GhostBox' },
      ])
    })
  })

  it('names the input a value repeats in as the caller asks', async () => {
    const entries = [entry([tube('T1', { name: 'P1', position: 'A02' }), tube('T1', { name: 'P1', position: 'A03' })])]

    const error = await registerSpecimens(db, entries, { inputName: 'your file' }).catch((e: unknown) => e)

    expect((error as SpecimenRegistrationError).errors[0].message).toBe(
      "Barcode 'T1' is used more than once in your file. Each barcode must be unique.",
    )
  })

  describe('tube barcodes across types', () => {
    const cryovial = (barcode: string, position: string): RegistrationContainer => ({
      containerType: 'cryovial_tube',
      barcode,
      collection: { type: 'cryovial_box', name: 'CB1', locationId, position },
    })

    it('rejects a micronix barcode a cryovial tube already has, ignoring case', async () => {
      await registerSpecimens(db, [entry([cryovial('CV-9', 'A01')])])

      const error = await rejection([entry([tube('cv-9', { name: 'P1', position: 'A01' })])])

      expect(error.errors).toMatchObject([
        { entryIndex: 0, containerIndex: 0, field: 'barcode', kind: 'barcode_in_use', message: "Barcode 'cv-9' already exists as 'CV-9'. Use a different barcode." },
      ])
      expect(await count(storageContainer)).toBe(1)
    })

    it('rejects a cryovial barcode a micronix tube already has', async () => {
      await registerSpecimens(db, [entry([tube('MX-9', { name: 'P1', position: 'A01' })])])

      const error = await rejection([entry([cryovial('MX-9', 'A01')])])

      expect(error.errors).toMatchObject([
        { entryIndex: 0, containerIndex: 0, field: 'barcode', kind: 'barcode_in_use', message: "Barcode 'MX-9' already exists. Use a different barcode." },
      ])
    })

    it('rejects a barcode an Archived container keeps and names that Container', async () => {
      const archived = await createTestArchivedContainer(db, { containerType: 'cryovial_tube', barcode: 'CV-ARCH', unitId })

      const error = await rejection([entry([tube('cv-arch', { name: 'P1', position: 'A01' })])])

      expect(error.errors).toMatchObject([
        {
          entryIndex: 0,
          containerIndex: 0,
          field: 'barcode',
          kind: 'barcode_in_use',
          message: `Barcode 'cv-arch' already exists as 'CV-ARCH' on archived Container ${archived.id}. Archived Containers keep their barcode; use a different barcode.`,
        },
      ])
    })

    it('rejects one barcode on two tube types in the same request', async () => {
      const error = await rejection([entry([tube('X1', { name: 'P1', position: 'A01' }), cryovial('x1', 'A01')])])

      expect(error.errors).toMatchObject([
        {
          entryIndex: 0,
          containerIndex: 1,
          field: 'barcode',
          kind: 'duplicate_barcode',
          message: "Barcode 'x1' is used more than once in this request. Each barcode must be unique.",
        },
      ])
    })
  })

  it('keys a missing position to the position field', async () => {
    const error = await rejection([entry([tube('T1', { name: 'P1' })])])

    expect(error.errors).toMatchObject([
      { entryIndex: 0, containerIndex: 0, field: 'position', kind: 'missing_required_value', message: 'Position is required for micronix tubes (e.g. A01).' },
    ])
  })

  describe('Grid position rule', () => {
    it.each([
      { position: 'Z99', message: 'Position "Z99" is outside a micronix plate (A01–H12)' },
      { position: 'A13', message: 'Position "A13" is outside a micronix plate (A01–H12)' },
      { position: 'I01', message: 'Position "I01" is outside a micronix plate (A01–H12)' },
      { position: 'hello world', message: expect.stringContaining('Position "hello world" is not a grid position') },
      { position: 'NA01', message: expect.stringContaining('Position "NA01" is not a grid position') },
    ])('rejects $position on a plate and writes nothing', async ({ position, message }) => {
      const error = await rejection([entry([tube('T1', { name: 'P1', position })])])

      expect(error.errors).toMatchObject([{ entryIndex: 0, containerIndex: 0, field: 'position', kind: 'invalid_position', message }])
      expect(await count(specimen)).toBe(0)
      expect(await count(storageContainer)).toBe(0)
    })

    it('accepts J10 in a cryovial box and rejects K01', async () => {
      const box = (barcode: string, position: string): RegistrationContainer => ({
        containerType: 'cryovial_tube',
        barcode,
        collection: { type: 'cryovial_box', name: 'BOX', locationId, position },
      })
      const error = await rejection([entry([box('C1', 'j10'), box('C2', 'K01')])])
      expect(error.errors).toMatchObject([
        { entryIndex: 0, containerIndex: 1, field: 'position', kind: 'invalid_position', message: 'Position "K01" is outside a cryovial box (A01–J10)' },
      ])

      await registerSpecimens(db, [entry([box('C1', 'j10')])])
      const [row] = await db.select().from(cryovialTube)
      expect(row?.position).toBe('J10')
    })

    it('registers into a plate that holds a legacy malformed position', async () => {
      const container = await createTestStorageContainer(db, { unitId })
      await createTestMicronixTube(db, { containerId: container.id, collectionId: plate.id, barcode: 'LEGACY', position: '--A01' })

      await registerSpecimens(db, [entry([tube('T1', { name: 'P1', position: 'A1' })])])

      const rows = await db.select().from(micronixTube)
      expect(Object.fromEntries(rows.map((r) => [r.barcode, r.position]))).toEqual({ LEGACY: '--A01', T1: 'A01' })
    })
  })

  it('reports a blank Micronix tube barcode as a validation error', async () => {
    const error = await rejection([entry([tube('   ', { name: 'P1', position: 'A01' })])])

    expect(error.status).toBe(400)
    expect(error.errors).toMatchObject([
      { entryIndex: 0, containerIndex: 0, field: 'barcode', kind: 'missing_required_value', message: 'Barcode is required for micronix tubes' },
    ])
    expect(await count(storageContainer)).toBe(0)
  })

  it('stores a Micronix tube barcode without the spaces around it', async () => {
    const result = await registerSpecimens(db, [entry([tube(' T1 ', { name: 'P1', position: 'A01' })])])

    const [row] = await db.select().from(micronixTube).where(eq(micronixTube.id, result.entries[0].containerIds[0]))
    expect(row.barcode).toBe('T1')
  })

  it('rejects a unit not allowed for the container type', async () => {
    const other = await createTestUnit(db, { symbol: 'mg', name: 'milligram', category: 'mass' })

    const error = await rejection([entry([{ ...tube('T1', { name: 'P1', position: 'A01' }), unitId: other.id }])])

    expect(error.errors[0]).toMatchObject({ field: 'unitId', message: expect.stringContaining("Unit 'mg' is not allowed") })
  })

  it('reports missing container defaults as a unitId validation problem', async () => {
    sqlite.exec('DELETE FROM settings')
    clearDefaultsCache(db)

    const error = await rejection([entry([tube('T1', { name: 'P1', position: 'A01' })])])

    expect(error.errors).toEqual([
      expect.objectContaining({ field: 'unitId', message: expect.stringContaining('Container defaults are not configured') }),
    ])
  })

  it('propagates a database error during unit/default lookup instead of turning it into a unitId validation problem', async () => {
    clearDefaultsCache(db)
    sqlite.exec('DROP TABLE container_type_unit')

    const caught = await registerSpecimens(db, [entry([tube('T1', { name: 'P1', position: 'A01' })])]).then(
      () => null,
      (e: unknown) => e,
    )

    expect(caught).toBeInstanceOf(Error)
    expect(caught).not.toBeInstanceOf(SpecimenRegistrationError)
  })

  it('rejects a quantity that is not finite and keys it to its own field', async () => {
    const error = await rejection([
      entry([
        { ...tube('T1', { name: 'P1', position: 'A01' }), totalQuantity: Infinity },
        { ...tube('T2', { name: 'P1', position: 'A02' }), totalQuantity: 5, remainingQuantity: Infinity },
      ]),
    ])

    expect(error.errors).toMatchObject([
      { entryIndex: 0, containerIndex: 0, field: 'totalQuantity', kind: 'invalid_quantity', message: 'Total quantity must be a finite number (got Infinity).' },
      { entryIndex: 0, containerIndex: 1, field: 'remainingQuantity', kind: 'invalid_quantity', message: 'Remaining quantity must be a finite number (got Infinity).' },
    ])
    expect(await count(storageContainer)).toBe(0)
  })

  describe('checkSpecimenRegistration', () => {
    it('writes nothing and reports no errors for a registration that would succeed', async () => {
      const entries = [entry([tube('T1', { name: 'NEW', locationId, position: 'A01' }), paperOn('Sheet-1')])]

      expect(await checkSpecimenRegistration(db, entries)).toEqual([])
      expect([await count(specimen), await count(micronixPlate), await count(sheet)]).toEqual([0, 1, 0])
      await expect(registerSpecimens(db, entries)).resolves.toBeDefined()
    })

    it('returns the errors registerSpecimens would throw', async () => {
      const errors = await checkSpecimenRegistration(db, [entry([tube('T1', { name: 'P1', barcode: 'UNKNOWN', position: 'A01' })])])

      expect(errors).toHaveLength(1)
    })

    it('rolls back to a savepoint inside an open transaction', async () => {
      sqlite.exec('BEGIN')
      await registerSpecimens(db, [entry([])])
      await checkSpecimenRegistration(db, [entry([tube('T1', { name: 'P1', position: 'A01' })], '2024-02-01')])
      sqlite.exec('COMMIT')

      expect([await count(specimen), await count(storageContainer)]).toEqual([1, 0])
    })
  })

  it('reports a constraint hit while writing as a 409', async () => {
    // Plan, then let another write take the well before this one writes: the race a plan cannot see.
    const { plan, errors } = await planRegistration(db, [entry([tube('T1', { name: 'P1', position: 'A01' })])])
    expect(errors).toEqual([])
    await registerSpecimens(db, [entry([tube('T0', { name: 'P1', position: 'A01' })], '2024-01-01')])

    const error = await writeRegistration(db, plan, undefined).then(
      () => null,
      (e: unknown) => e,
    )

    expect(error).toBeInstanceOf(SpecimenRegistrationError)
    expect(error).toMatchObject({ status: 409, errors: [{ entryIndex: 0, containerIndex: 0 }] })
  })

  it('blames a constraint hit on a new collection on the row that asked for it', async () => {
    // Rows 0 and 1 use the existing plate; row 2 creates P2. Another write creates P2 first.
    const entries = [
      entry([tube('T1', { name: 'P1', position: 'A01' })]),
      entry([paperOn('Sheet-1'), tube('T2', { name: 'P2', locationId, position: 'A01' })], '2024-02-01'),
    ]
    const { plan, errors } = await planRegistration(db, entries)
    expect(errors).toEqual([])
    await createTestMicronixPlate(db, { name: 'P2', barcode: 'P2-BC', locationId })
    sqlite.exec('CREATE UNIQUE INDEX test_plate_name ON micronix_plate(name)')

    const error = await writeRegistration(db, plan, undefined).then(
      () => null,
      (e: unknown) => e,
    )

    expect(error).toBeInstanceOf(SpecimenRegistrationError)
    expect(error).toMatchObject({ status: 409 })
    expect((error as SpecimenRegistrationError).errors).toEqual([
      { entryIndex: 1, containerIndex: 1, kind: 'conflict', message: 'A record with this name already exists.' },
    ])
  })
})
