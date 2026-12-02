/**
 * Plan a registration: resolve every Specimen, Collection, unit, and placement, and collect
 * every problem. Reads only; the write step trusts the plan.
 */
import { and, eq, isNull } from 'drizzle-orm'
import {
  BULK_IMPORT_BASE_TEMPLATE_COLUMNS,
  containerQuantityBoundsError,
  getBulkImportCollectionNameColumn,
  parseGridPosition,
  type BulkImportColumnName,
} from '@sampledb/contract'
import type { Database } from '../../db/client'
import {
  controlBatch,
  paper,
  specimen,
  specimenType,
  studySubject,
  unit,
  type Specimen,
} from '../../db/schema'
import {
  ContainerDefaultsNotConfiguredError,
  getDefaultRemainingQuantity,
  getDefaultTotalQuantity,
  getDefaultUnit,
} from '../defaults'
import { checkGridPositionOccupancy, occupiedGridPositionMessage } from '../container-occupancy'
import {
  validateCollectionDate,
  validateContainerTypeForSpecimenType,
  validateUnitForContainerType,
} from '../validation'
import { GRID_COLLECTION_OF } from './tables'
import { describeArchivedHolders, findTubesUsingBarcode } from '../identifier-resolution'
import { CollectionPlanner, targetKey, type CollectionTarget, type GridCollectionType, type PlannedCollection, type Resolution } from './collections'
import { validateContainerWriteFields, type ContainerWriteField } from './container-fields'
import {
  markStoredDataClash,
  type RegistrationContainer,
  type RegistrationEntry,
  type RegistrationError,
  type RegistrationErrorMeta,
  type RegistrationSource,
} from './types'

const COLLECTION_DATE_COLUMN: BulkImportColumnName = BULK_IMPORT_BASE_TEMPLATE_COLUMNS[3]

export type PlannedSpecimen =
  | { existing: Specimen }
  | {
      existing: null
      source: RegistrationSource
      specimenTypeId: number
      collectionDate: string | null
    }

export type PlannedContainer = {
  entryIndex: number
  containerIndex: number
  input: RegistrationContainer
  unitId: number
  totalQuantity: number
  remainingQuantity: number
  /** Plate or box for tubes and wells, Sheet for paper. */
  collection: CollectionTarget
  position: string | null
}

export type RegistrationPlan = {
  specimens: PlannedSpecimen[]
  /** entries[i] registers specimens[specimenIndexOfEntry[i]]; undefined when the entry has errors. */
  specimenIndexOfEntry: Array<number | undefined>
  containers: PlannedContainer[]
  collections: PlannedCollection[]
}

function findSpecimen(
  database: Database,
  source: RegistrationSource,
  specimenTypeId: number,
  collectionDate: string | null,
): Specimen | null {
  const sourceCondition =
    'subjectId' in source
      ? eq(specimen.studySubjectId, source.subjectId)
      : eq(specimen.controlBatchId, source.controlBatchId)
  const dateCondition = collectionDate == null ? isNull(specimen.collectionDate) : eq(specimen.collectionDate, collectionDate)
  return (
    database
      .select()
      .from(specimen)
      .where(and(sourceCondition, eq(specimen.specimenTypeId, specimenTypeId), dateCondition))
      .get() ?? null
  )
}

/** What makes two entries the same Specimen (ADR 0010, Specimen identity). */
type SpecimenIdentity =
  | { kind: 'existing'; specimenId: number }
  | { kind: 'new'; source: RegistrationSource; specimenTypeId: number; collectionDate: string | null }

function specimenIdentityKey(identity: SpecimenIdentity): string {
  if (identity.kind === 'existing') return `id:${identity.specimenId}`
  const { source, specimenTypeId, collectionDate } = identity
  const sourceKey = 'subjectId' in source ? `subject:${source.subjectId}` : `control:${source.controlBatchId}`
  return `${sourceKey}:${specimenTypeId}:${collectionDate ?? ''}`
}

/** Something a request may use only once. */
type Claim =
  | { kind: 'barcode'; barcode: string }
  | { kind: 'position'; gridType: GridCollectionType; collection: CollectionTarget; position: string }
  | { kind: 'sublabel'; sheet: CollectionTarget; sublabel: string }

function claimKey(claim: Claim): string {
  switch (claim.kind) {
    case 'barcode':
      // Tube barcodes are unique across types and case.
      return `barcode:${claim.barcode.toLowerCase()}`
    case 'position':
      return `position:${claim.gridType}:${targetKey(claim.collection)}:${claim.position}`
    case 'sublabel':
      return `sublabel:${targetKey(claim.sheet)}:${claim.sublabel}`
  }
}

/** Per-request uniqueness: barcodes, Grid positions per Collection, sublabels per Sheet. */
class RequestClaims {
  private readonly taken = new Set<string>()

  /** How messages name the input a claim repeats in (RegistrationOptions.inputName). */
  constructor(readonly inputName: string) {}

  /** Returns false when the claim was already taken earlier in the request. */
  take(claim: Claim): boolean {
    const key = claimKey(claim)
    if (this.taken.has(key)) return false
    this.taken.add(key)
    return true
  }
}

export async function planRegistration(
  database: Database,
  entries: RegistrationEntry[],
  inputName = 'this request',
): Promise<{ plan: RegistrationPlan; errors: RegistrationError[] }> {
  const errors: RegistrationError[] = []
  const planner = new CollectionPlanner(database)
  const claims = new RequestClaims(inputName)
  const specimens: PlannedSpecimen[] = []
  const specimenIndexByKey = new Map<string, number>()
  const specimenIndexOfEntry: Array<number | undefined> = []
  const containers: PlannedContainer[] = []

  /** The index in `specimens` of the Specimen with this identity, planning it on first sight. */
  const specimenIndexFor = (identity: SpecimenIdentity, make: () => PlannedSpecimen): number => {
    const key = specimenIdentityKey(identity)
    const known = specimenIndexByKey.get(key)
    if (known !== undefined) return known
    specimens.push(make())
    specimenIndexByKey.set(key, specimens.length - 1)
    return specimens.length - 1
  }

  for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
    const entry = entries[entryIndex]
    const entryError = (field: string, message: string, meta?: RegistrationErrorMeta) => {
      errors.push({ entryIndex, field, message, ...meta })
    }
    let specimenTypeId: number | null = null

    if ('specimenId' in entry) {
      const existing = database.select().from(specimen).where(eq(specimen.id, entry.specimenId)).get()
      if (!existing) {
        entryError('specimenId', 'Specimen not found')
        specimenIndexOfEntry.push(undefined)
        continue
      }
      specimenTypeId = existing.specimenTypeId
      specimenIndexOfEntry.push(specimenIndexFor({ kind: 'existing', specimenId: existing.id }, () => ({ existing })))
    } else {
      let sourceOk = true
      if ('subjectId' in entry.source) {
        const subjectId = entry.source.subjectId
        if (!database.select({ id: studySubject.id }).from(studySubject).where(eq(studySubject.id, subjectId)).get()) {
          entryError('source', 'Subject not found')
          sourceOk = false
        }
      } else {
        const batchId = entry.source.controlBatchId
        if (!database.select({ id: controlBatch.id }).from(controlBatch).where(eq(controlBatch.id, batchId)).get()) {
          entryError('source', 'Control batch not found')
          sourceOk = false
        }
      }
      const typeExists = database
        .select({ id: specimenType.id })
        .from(specimenType)
        .where(eq(specimenType.id, entry.specimenTypeId))
        .get()
      if (typeExists) specimenTypeId = entry.specimenTypeId
      else entryError('specimenTypeId', 'Specimen type not found', { kind: 'unknown_specimen_type', column: BULK_IMPORT_BASE_TEMPLATE_COLUMNS[2] })

      const date = validateCollectionDate(entry.collectionDate)
      if (!date.valid) {
        entryError('collectionDate', date.error, {
          kind: 'invalid_collection_date',
          column: COLLECTION_DATE_COLUMN,
          ...(entry.collectionDate !== undefined ? { value: entry.collectionDate } : {}),
        })
      }

      if (sourceOk && specimenTypeId !== null && date.valid) {
        const identity = {
          kind: 'new' as const,
          source: entry.source,
          specimenTypeId,
          collectionDate: date.normalized ?? null,
        }
        specimenIndexOfEntry.push(
          specimenIndexFor(identity, () => {
            const { source, specimenTypeId: typeId, collectionDate } = identity
            const existing = findSpecimen(database, source, typeId, collectionDate)
            return existing ? { existing } : { existing: null, source, specimenTypeId: typeId, collectionDate }
          }),
        )
      } else {
        specimenIndexOfEntry.push(undefined)
      }
    }

    for (let containerIndex = 0; containerIndex < entry.containers.length; containerIndex++) {
      const planned = await planContainer(database, planner, claims, entry.containers[containerIndex], specimenTypeId)
      if ('errors' in planned) {
        for (const { clash, meta, ...problem } of planned.errors) {
          const error: RegistrationError = { entryIndex, containerIndex, ...problem, ...meta }
          errors.push(clash ? markStoredDataClash(error) : error)
        }
      } else {
        containers.push({ entryIndex, containerIndex, ...planned })
      }
    }
  }

  return { plan: { specimens, specimenIndexOfEntry, containers, collections: planner.planned }, errors }
}

/** `clash` marks a problem with stored data (an occupied position, a barcode in use), not with the input alone. */
type ContainerProblem = { field: string; message: string; clash?: true; meta?: RegistrationErrorMeta }

function missingFieldColumn(input: RegistrationContainer, field: ContainerWriteField): BulkImportColumnName {
  if (field === 'barcode') return 'barcode'
  if (field === 'position') return 'position'
  if (field === 'sublabel') return 'sublabel'
  if (input.containerType === 'paper') {
    const col = input.collection
    if (!col || (col.id == null && (!col.parent || (col.parent.id == null && !col.parent.name?.trim())))) {
      return getBulkImportCollectionNameColumn(col?.parent?.type === 'bag' ? 'bag' : 'box')
    }
    return getBulkImportCollectionNameColumn('sheet')
  }
  return getBulkImportCollectionNameColumn(GRID_COLLECTION_OF[input.containerType])
}

async function planContainer(
  database: Database,
  planner: CollectionPlanner,
  claims: RequestClaims,
  input: RegistrationContainer,
  specimenTypeId: number | null,
): Promise<Omit<PlannedContainer, 'entryIndex' | 'containerIndex'> | { errors: ContainerProblem[] }> {
  const problems: ContainerProblem[] = []
  const containerType = input.containerType

  const fields = validateContainerWriteFields(input)
  if (!fields.valid) {
    return {
      errors: [
        {
          field: fields.field,
          message: fields.error,
          meta: { kind: 'missing_required_value', column: missingFieldColumn(input, fields.field) },
        },
      ],
    }
  }

  if (specimenTypeId !== null) {
    const allowed = await validateContainerTypeForSpecimenType(database, specimenTypeId, containerType)
    if (!allowed.valid) {
      problems.push({
        field: 'containerType',
        message: allowed.error ?? 'Container type not allowed',
        meta: { kind: 'disallowed_container_type', value: containerType },
      })
    }
  }

  let unitId = input.unitId ?? null
  let totalQuantity = 0
  let remainingQuantity = 0
  try {
    unitId ??= await getDefaultUnit(database, containerType)
    const unitAllowed = await validateUnitForContainerType(database, containerType, unitId)
    if (!unitAllowed.valid) {
      const unitRecord = database.select({ symbol: unit.symbol }).from(unit).where(eq(unit.id, unitId)).get()
      problems.push({
        field: 'unitId',
        message: unitAllowed.error ?? 'Unit not allowed',
        meta: unitRecord
          ? {
              kind: 'disallowed_unit',
              value: unitRecord.symbol,
              suggestionSource: { type: 'unit', containerType },
            }
          : {
              kind: 'unknown_unit',
              value: String(unitId),
              suggestionSource: { type: 'unit', containerType },
            },
      })
    }
    totalQuantity = input.totalQuantity ?? (await getDefaultTotalQuantity(database, containerType))
    remainingQuantity =
      input.remainingQuantity ?? input.totalQuantity ?? (await getDefaultRemainingQuantity(database, containerType))
    const quantityError = containerQuantityBoundsError({ totalQuantity, remainingQuantity })
    if (quantityError) {
      // The rule checks the total first, so an error is about the total when the total is out of bounds.
      const totalOutOfBounds = !Number.isFinite(totalQuantity) || totalQuantity < 0
      problems.push({
        field: totalOutOfBounds ? 'totalQuantity' : 'remainingQuantity',
        message: quantityError,
        meta: {
          kind: 'invalid_quantity',
          value: String(totalOutOfBounds ? totalQuantity : remainingQuantity),
        },
      })
    }
  } catch (error) {
    if (error instanceof ContainerDefaultsNotConfiguredError) {
      problems.push({
        field: 'unitId',
        message: error.message,
        meta: {
          kind: 'unknown_unit',
          suggestionSource: { type: 'unit', containerType },
        },
      })
    } else {
      throw error
    }
  }

  let collection: CollectionTarget | null = null
  let position: string | null = null

  if (input.containerType === 'paper') {
    // validateContainerWriteFields guarantees a collection.
    const resolved: Resolution = input.collection
      ? await planner.resolveSheet(input.collection)
      : {
          error: 'Collection is required for paper containers',
          meta: { kind: 'missing_required_value', column: getBulkImportCollectionNameColumn('box') },
        }
    if ('error' in resolved) {
      problems.push({
        field: 'collection',
        message: resolved.error,
        ...(resolved.clash && { clash: true as const }),
        ...(resolved.meta && { meta: resolved.meta }),
      })
    } else {
      collection = resolved.target
      const sublabel = input.sublabel?.trim()
      if (sublabel) {
        if ('existingId' in collection) {
          const taken = database
            .select({ id: paper.id })
            .from(paper)
            .where(and(eq(paper.sheetId, collection.existingId), eq(paper.sublabel, sublabel)))
            .get()
          if (taken) {
            problems.push({
              field: 'sublabel',
              message: `Sublabel '${sublabel}' is already used on this sheet.`,
              clash: true,
              meta: { kind: 'sublabel_in_use', column: 'sublabel', value: sublabel },
            })
          }
        }
        if (!claims.take({ kind: 'sublabel', sheet: collection, sublabel })) {
          problems.push({
            field: 'sublabel',
            message: `Sublabel '${sublabel}' is used more than once on this sheet in ${claims.inputName}.`,
            meta: { kind: 'duplicate_sublabel', column: 'sublabel', value: sublabel },
          })
        }
      }
    }
  } else {
    const gridType = GRID_COLLECTION_OF[input.containerType]
    const resolved: Resolution = input.collection
      ? await planner.resolveGrid(gridType, input.collection)
      : {
          error: 'Collection name or barcode is required',
          meta: { kind: 'missing_required_value', column: getBulkImportCollectionNameColumn(gridType) },
        }
    if ('error' in resolved) {
      problems.push({
        field: 'collection',
        message: resolved.error,
        ...(resolved.clash && { clash: true as const }),
        ...(resolved.meta && { meta: resolved.meta }),
      })
    } else {
      collection = resolved.target
      const rawPosition = input.collection?.position?.trim()
      const parsed = rawPosition ? parseGridPosition(rawPosition, gridType) : null
      if (parsed && !parsed.ok) {
        problems.push({
          field: 'position',
          message: parsed.error,
          meta: { kind: 'invalid_position', column: 'position', value: rawPosition },
        })
      }
      position = parsed?.ok ? parsed.position : null
      if (position) {
        if ('existingId' in collection) {
          const occupancy = await checkGridPositionOccupancy(database, {
            collectionKind: gridType,
            collectionId: collection.existingId,
            position,
          })
          if (occupancy.occupied) {
            problems.push({
              field: 'position',
              message: occupiedGridPositionMessage(position, gridType),
              clash: true,
              meta: { kind: 'position_occupied', column: 'position', value: rawPosition ?? position },
            })
          }
        }
        if (!claims.take({ kind: 'position', gridType, collection, position })) {
          problems.push({
            field: 'position',
            message: `Position ${position} in this plate/box is used more than once in ${claims.inputName}. Each position can only be used once.`,
            meta: { kind: 'duplicate_position', column: 'position', value: rawPosition ?? position },
          })
        }
      }
    }

    const barcode = 'barcode' in input ? input.barcode?.trim() : undefined
    if (barcode && (input.containerType === 'micronix_tube' || input.containerType === 'cryovial_tube')) {
      // A tube barcode must be new across every tube type, ignoring case and whitespace.
      const taken = await findTubesUsingBarcode(database, barcode)
      if (taken.length > 0) {
        const asVariant = taken.some((match) => match.barcode === barcode) ? '' : ` as '${taken[0].barcode}'`
        const archived = describeArchivedHolders(taken)
        problems.push({
          field: 'barcode',
          message: archived
            ? `Barcode '${barcode}' already exists${asVariant} on ${archived}. Archived Containers keep their barcode; use a different barcode.`
            : `Barcode '${barcode}' already exists${asVariant}. Use a different barcode.`,
          clash: true,
          meta: { kind: 'barcode_in_use', column: 'barcode', value: barcode },
        })
      }
      if (!claims.take({ kind: 'barcode', barcode })) {
        problems.push({
          field: 'barcode',
          message: `Barcode '${barcode}' is used more than once in ${claims.inputName}. Each barcode must be unique.`,
          meta: { kind: 'duplicate_barcode', column: 'barcode', value: barcode },
        })
      }
    }
  }

  if (problems.length > 0 || collection === null || unitId === null) {
    return { errors: problems }
  }
  return { input, unitId, totalQuantity, remainingQuantity, collection, position }
}
