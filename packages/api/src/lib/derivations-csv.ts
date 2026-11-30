import type { Database } from '../db/client'
import {
  containerDerivation,
  cryovialBox,
  location,
  micronixPlate,
  specimen,
  storageContainer,
} from '../db/schema'
import { eq } from 'drizzle-orm'
import {
  containerQuantityBoundsError,
  csvRowToContainerWriteInput,
  parseCsv as parseCsvCells,
  parseGridPosition,
  quantityDrawError,
  quantityUsedError,
  PAPER_DERIVATION_USE_SUBLABEL_NOT_CONTAINER_BARCODE,
  PAPER_DERIVATION_USE_SUBLABEL_NOT_POSITION,
  type ContainerCsvRow,
} from '@sampledb/contract'
import { createDerivation, type CreateDerivationInput } from './derivations'
import { withRolledBackTransaction, withWriteTransaction } from '../db/write-transaction'
import { isDateOrTimestamp } from './date-filters'
import { resolveParentContainerId } from './derivations/parent-container-resolver'
import { describeArchivedHolders, findTubesUsingBarcode } from './identifier-resolution'
import { checkGridPositionOccupancy } from './container-occupancy'
import { CollectionPlanner } from './specimen-registration/collections'
import { ConflictError, sqliteConstraintConflict, ValidationError } from './error-handler'
import { exemptCurrentRequestFromActivityGuard, extractBaseFileName, withActivityScope } from './activity'

/**
 * Map technical DB/constraint errors to messages that are clear for non-technical users.
 */
function toUserFriendlyDerivationError(rawMessage: string, fallback: string): string {
  const m = rawMessage
  if (
    m.includes('UNIQUE constraint failed') &&
    (m.includes('micronix_tube') || m.includes('cryovial_tube')) &&
    (m.includes('position') && m.includes('collection_id'))
  ) {
    return 'That position (e.g. A01) is already used in that plate or box. Each position in a collection must be used only once. Use a different position or a different collection name.'
  }
  if (m.includes('UNIQUE constraint failed') && m.includes('container_barcode')) {
    return 'That barcode is already used for another container. Use a different barcode. Barcodes are scanned and provided by you; the system does not assign them.'
  }
  if (m.includes('FOREIGN KEY constraint failed') || m.includes('NOT NULL constraint failed')) {
    return 'A required value is missing or does not match existing data (e.g. parent container, collection, or specimen type). Check your CSV and try again.'
  }
  return fallback
}

/** A CSV value conflicts only with a shared setting that is set; '' means "In CSV (per row)". */
function conflictsWithSetting(csvValue: string | undefined, settingValue: string): boolean {
  return !!csvValue && settingValue !== '' && csvValue !== settingValue
}

export interface BulkDerivationSettings {
  // When set, same for all rows; when empty string, column must be in CSV (per row)
  derivationType: string
  specimenTypeName: string
  containerType: 'micronix_tube' | 'cryovial_tube' | 'paper' | ''
  protocol: string
  derivationDate: string
  
  // Default fields (can be overridden per row in CSV)
  quantity?: number
  unitSymbol?: string
  quantityUsed?: number
  reduceParentQuantity?: boolean
  
  // Validation flags
  validateSourceSpecimenType?: boolean
}

export interface DerivationCsvRow {
  // Parent identification
  parent_container_id?: string
  parent_container_barcode?: string
  parent_container_type?: 'micronix_tube' | 'cryovial_tube' | 'paper'
  // For study subjects (paper)
  parent_study_short_code?: string
  parent_subject_name?: string
  parent_specimen_type_name?: string
  parent_collection_date?: string
  // For control batches (paper or cryovial) - NEW, optimized for common use case
  parent_control_batch_name?: string
  parent_control_batch_id?: string
  // For cryovial tubes (study or control)
  parent_box_barcode?: string
  parent_position?: string

  // Derivation data (can be overridden by settings)
  derivation_type?: string
  specimen_type_name?: string
  container_type?: 'micronix_tube' | 'cryovial_tube' | 'paper'
  quantity?: string
  unit_symbol?: string
  quantity_used?: string
  reduce_parent_quantity?: string
  derivation_date?: string
  protocol?: string
  notes?: string
  plate_name?: string
  box_name?: string
  bag_name?: string
  sheet_name?: string
  collection_barcode?: string
  location_id?: string
  collection_location_id?: string
  container_barcode?: string
  sublabel?: string
  position?: string
}

export interface DerivationCsvResultRow {
  index: number
  success: boolean
  error?: string
  warnings?: string[]
  derivationId?: number
  parentContainerId?: number
  childContainerId?: number
  collectionStatus?: 'existing' | 'will_be_created'
  /** User-facing summary: derivation type name */
  derivationTypeName?: string
  /** User-facing summary: parent container/source (e.g. barcode, or box · position) */
  parentSummary?: string
  /** User-facing summary: child placement (e.g. collection · position) */
  childSummary?: string
}

export interface CollectionStatus {
  name?: string
  barcode?: string
  status: 'existing' | 'will_be_created'
  containerType: 'micronix_tube' | 'cryovial_tube' | 'paper'
}

export interface ValidationResult {
  rows: Array<{
    index: number
    valid: boolean
    error?: string
    warnings?: string[]
    parentContainerId?: number
    collectionStatus?: 'existing' | 'will_be_created'
  }>
  collections: CollectionStatus[]
  summary: {
    total: number
    valid: number
    invalid: number
    warnings: number
  }
}

function parseBoolean(value?: string): boolean | undefined {
  if (value == null) return undefined
  const v = value.trim().toLowerCase()
  if (!v) return undefined
  return v === 'true' || v === '1' || v === 'yes' || v === 'y'
}

const BOOLEAN_WORDS = new Set(['true', 'false', '1', '0', 'yes', 'no', 'y', 'n'])

/** First problem with a row's typed cells, so a bad value is reported instead of silently dropped. */
function rowValueError(row: DerivationCsvRow): string | null {
  for (const column of ['quantity', 'quantity_used'] as const) {
    const raw = row[column]
    if (raw != null && raw.trim() !== '' && parseNumber(raw) === undefined) {
      return `${column} '${raw}' is not a number`
    }
  }
  const flag = row.reduce_parent_quantity
  if (flag != null && flag.trim() !== '' && !BOOLEAN_WORDS.has(flag.trim().toLowerCase())) {
    return `reduce_parent_quantity '${flag}' must be true or false`
  }
  const date = row.derivation_date
  if (date != null && date.trim() !== '' && !isDateOrTimestamp(date)) {
    return `derivation_date '${date}' is not a date (use YYYY-MM-DD)`
  }
  return null
}

/** The quantity used a row draws from its Parent container, or undefined when it draws none. */
function rowQuantityDraw(row: DerivationCsvRow, settings: BulkDerivationSettings | undefined): number | undefined {
  const reduce = parseBoolean(row.reduce_parent_quantity) ?? settings?.reduceParentQuantity ?? true
  return reduce ? rowQuantityUsed(row, settings) : undefined
}

function rowQuantityUsed(row: DerivationCsvRow, settings: BulkDerivationSettings | undefined): number | undefined {
  return row.quantity_used ? parseNumber(row.quantity_used) : settings?.quantityUsed
}

/** A row's Child container quantity or quantity used out of bounds, before looking at the Parent container. */
function rowQuantityError(row: DerivationCsvRow, settings: BulkDerivationSettings | undefined): string | null {
  const quantity = row.quantity ? parseNumber(row.quantity) : settings?.quantity
  if (quantity != null) {
    const childError = containerQuantityBoundsError({ totalQuantity: quantity, remainingQuantity: quantity })
    if (childError) return `Child container: ${childError}`
  }
  const quantityUsed = rowQuantityUsed(row, settings)
  return quantityUsed == null ? null : quantityUsedError(quantityUsed)
}

function parseNumber(value?: string): number | undefined {
  if (value == null || value.trim() === '') return undefined
  const n = Number(value)
  // Number('Infinity') is a number, but not a quantity anyone can hold.
  return Number.isFinite(n) ? n : undefined
}

/** Build a short user-facing label for the parent (no internal IDs). */
function buildParentSummary(row: DerivationCsvRow): string {
  const b = (row.parent_container_barcode ?? '').trim()
  const box = (row.parent_box_barcode ?? '').trim()
  const pos = (row.parent_position ?? '').trim()
  if (b) return b
  if (box && pos) return `${box} · ${pos}`
  const study = (row.parent_study_short_code ?? '').trim()
  const subj = (row.parent_subject_name ?? '').trim()
  const spec = (row.parent_specimen_type_name ?? '').trim()
  const date = (row.parent_collection_date ?? '').trim()
  if (study || subj || spec || date) {
    return [study, subj, spec, date].filter(Boolean).join(' · ')
  }
  const ctrl = (row.parent_control_batch_name ?? row.parent_control_batch_id ?? '').trim()
  if (ctrl) return ctrl
  return 'Parent'
}

/** Build a short user-facing label for the child placement (no internal IDs). */
function buildChildSummary(row: DerivationCsvRow): string {
  const containerType = row.container_type || 'micronix_tube'
  const name = (childCollectionRef(row, containerType).name ?? '').trim()
  const barcode = (row.collection_barcode ?? '').trim()
  const pos = (row.position ?? '').trim()
  const parts: string[] = []
  if (name) parts.push(name)
  else if (barcode) parts.push(barcode)
  if (pos) parts.push(pos)
  if (parts.length) return parts.join(' · ')
  const cb = (row.container_barcode ?? '').trim()
  const sublabel = (row.sublabel ?? '').trim()
  if (containerType === 'paper') {
    if (sublabel) return sublabel
    if (cb) return `Sublabel ${cb}`
  }
  if (cb) return `Barcode ${cb}`
  return 'Child'
}

/**
 * The collection a row's child container goes into, as the CSV names it: the plate or
 * cryovial box for tubes, or the box or bag holding the sheet for paper.
 */
type ChildCollectionRef = {
  name?: string
  barcode?: string
  /** Paper only: whether `name` is a box or a bag. */
  paperParentType?: 'box' | 'bag'
}

function childCollectionRef(
  row: DerivationCsvRow,
  containerType: DerivationCsvRow['container_type'] | 'micronix_tube',
): ChildCollectionRef {
  // Column names align with csvRowToContainerWriteInput (contract write CSV mapper).
  const barcode = row.collection_barcode
  if (containerType === 'cryovial_tube') return { name: row.box_name, barcode }
  if (containerType === 'paper') {
    return row.box_name || !row.bag_name
      ? { name: row.box_name, barcode, paperParentType: 'box' }
      : { name: row.bag_name, barcode, paperParentType: 'bag' }
  }
  return { name: row.plate_name, barcode }
}

/** Paper goes on a sheet in a box or bag that must already exist: the error for one that does not. */
function missingPaperParentError(ref: ChildCollectionRef): string {
  const kind = ref.paperParentType === 'bag' ? 'Bag' : 'Box'
  return `${kind} '${ref.name ?? ''}' not found. Create it before importing paper derivations.`
}

function getCollectionNameLabelForType(
  containerType: DerivationCsvRow['container_type'] | 'micronix_tube',
): string {
  if (containerType === 'cryovial_tube') return 'box_name'
  if (containerType === 'paper') return 'box_name or bag_name'
  return 'plate_name'
}

function derivationCsvRowToContainerWrite(
  row: DerivationCsvRow,
  containerType: 'micronix_tube' | 'cryovial_tube' | 'paper',
  defaultLocationId?: number,
) {
  const csvRow: ContainerCsvRow = {
    container_type: containerType,
    plate_name: row.plate_name,
    box_name: row.box_name,
    bag_name: row.bag_name,
    sheet_name: row.sheet_name,
    collection_barcode: row.collection_barcode,
    ...(containerType !== 'paper'
      ? { location_id: row.location_id, collection_location_id: row.collection_location_id }
      : {}),
    barcode: containerType === 'paper' ? undefined : row.container_barcode,
    sublabel: row.sublabel,
    position: row.position,
  }
  return csvRowToContainerWriteInput(csvRow, {
    defaultContainerType: containerType,
    requireSheetName: containerType === 'paper',
    ...(containerType !== 'paper' && defaultLocationId != null ? { defaultLocationId } : {}),
  })
}

/**
 * Parse derivation CSV text into header-keyed rows using the shared contract
 * parser (handles quoting, BOM, and embedded newlines). Blank lines are
 * skipped, matching the previous line-based parser.
 */
export function parseCsv(text: string): DerivationCsvRow[] {
  // Drop rows with no values at all (blank lines, or Excel's trailing ",,,," rows).
  const cells = parseCsvCells(text)
    .filter(row => row.some(cell => cell.trim() !== ''))
  if (cells.length === 0) return []

  // Headers are matched case-insensitively ("Plate_Name" -> plate_name).
  const headers = cells[0].map(h => h.trim().toLowerCase())
  const rows: DerivationCsvRow[] = []

  for (let i = 1; i < cells.length; i++) {
    const cols = cells[i]
    const row: any = {}
    headers.forEach((h, idx) => {
      row[h as keyof DerivationCsvRow] = cols[idx]?.trim()
    })
    rows.push(row as DerivationCsvRow)
  }

  return rows
}

async function resolveCollectionId(
  database: Database,
  containerType: DerivationCsvRow['container_type'],
  { name: collectionName, barcode: collectionBarcode, paperParentType = 'box' }: ChildCollectionRef,
): Promise<{ id?: number; status: 'existing' | 'will_be_created' }> {
  if (!collectionName && !collectionBarcode) {
    return { status: 'will_be_created' }
  }

  if (containerType === 'micronix_tube') {
    if (collectionBarcode) {
      const plate = await database
        .select({ id: micronixPlate.id })
        .from(micronixPlate)
        .where(eq(micronixPlate.barcode, collectionBarcode.trim()))
        .get()
      if (plate) return { id: plate.id, status: 'existing' }
    }
    if (collectionName) {
      const plate = await database
        .select({ id: micronixPlate.id })
        .from(micronixPlate)
        .where(eq(micronixPlate.name, collectionName.trim()))
        .get()
      if (plate) return { id: plate.id, status: 'existing' }
    }
    return { status: 'will_be_created' }
  }

  if (containerType === 'cryovial_tube') {
    if (collectionBarcode) {
      const box = await database
        .select({ id: cryovialBox.id })
        .from(cryovialBox)
        .where(eq(cryovialBox.barcode, collectionBarcode.trim()))
        .get()
      if (box) return { id: box.id, status: 'existing' }
    }
    if (collectionName) {
      const box = await database
        .select({ id: cryovialBox.id })
        .from(cryovialBox)
        .where(eq(cryovialBox.name, collectionName.trim()))
        .get()
      if (box) return { id: box.id, status: 'existing' }
    }
    return { status: 'will_be_created' }
  }

  if (containerType === 'paper') {
    // Paper goes on a sheet in the named box or bag; the sheet is created if missing,
    // but the box or bag itself must already exist.
    if (!collectionName) return { status: 'will_be_created' }
    const resolution = await new CollectionPlanner(database).resolveParent({
      type: paperParentType,
      name: collectionName.trim(),
    })
    return 'target' in resolution && 'existingId' in resolution.target
      ? { id: resolution.target.existingId, status: 'existing' }
      : { status: 'will_be_created' }
  }

  return { status: 'will_be_created' }
}

type DerivationChildContainerType = 'micronix_tube' | 'cryovial_tube' | 'paper'

function resolveChildContainerType(
  row: DerivationCsvRow,
  settings?: BulkDerivationSettings,
): { ok: true; containerType: DerivationChildContainerType } | { ok: false; error: string } {
  const raw = (settings?.containerType || row.container_type || '').trim()
  if (!raw) {
    return { ok: false, error: 'container_type is required' }
  }
  if (raw !== 'micronix_tube' && raw !== 'cryovial_tube' && raw !== 'paper') {
    return { ok: false, error: `Unsupported container_type '${raw}'. Use micronix_tube, cryovial_tube, or paper.` }
  }
  return { ok: true, containerType: raw }
}

function collectionRunKey(containerType: DerivationChildContainerType, id: number): string {
  return `${containerType}:${id}`
}

async function resolveCollectionStatus(
  database: Database,
  containerType: DerivationChildContainerType,
  ref: ChildCollectionRef,
  createdInThisRun: Set<string>,
): Promise<{ id?: number; status: 'existing' | 'will_be_created' }> {
  const info = await resolveCollectionId(database, containerType, ref)
  if (info.id !== undefined && createdInThisRun.has(collectionRunKey(containerType, info.id))) {
    return { id: info.id, status: 'will_be_created' }
  }
  return info
}

async function recordCreatedCollection(
  database: Database,
  containerType: DerivationChildContainerType,
  ref: ChildCollectionRef,
  createdInThisRun: Set<string>,
): Promise<void> {
  const info = await resolveCollectionId(database, containerType, ref)
  if (info.id !== undefined) {
    createdInThisRun.add(collectionRunKey(containerType, info.id))
  }
}

/**
 * Map a known input or SQLite constraint error to a user-facing message, or null for an
 * unexpected internal error that should propagate as a 500.
 */
function formatKnownDerivationRowError(error: unknown): string | null {
  if (error instanceof ValidationError || error instanceof ConflictError) {
    return error.message
  }
  const constraint = error instanceof Error ? sqliteConstraintConflict(error) : null
  if (constraint !== null) {
    const rawMessage = error instanceof Error ? error.message : String(error)
    return toUserFriendlyDerivationError(rawMessage, constraint)
  }
  return null
}

function buildCreateDerivationInput(
  row: DerivationCsvRow,
  parentContainerId: number,
  container: CreateDerivationInput['container'],
  settings?: BulkDerivationSettings,
  userId?: number,
): CreateDerivationInput {
  return {
    parentContainerId,
    derivationType: settings?.derivationType || row.derivation_type!,
    specimenTypeName: settings?.specimenTypeName || row.specimen_type_name!,
    container,
    quantity: row.quantity ? parseNumber(row.quantity) : settings?.quantity,
    unitSymbol: row.unit_symbol || settings?.unitSymbol,
    quantityUsed: row.quantity_used ? parseNumber(row.quantity_used) : settings?.quantityUsed,
    // A blank cell falls back to the shared setting rather than the library default.
    reduceParentQuantity: parseBoolean(row.reduce_parent_quantity) ?? settings?.reduceParentQuantity,
    derivationDate: settings?.derivationDate || row.derivation_date || undefined,
    protocol: settings?.protocol || row.protocol!,
    notes: row.notes,
    userId,
  }
}

async function executeDerivationCsvRow(
  tx: Database,
  row: DerivationCsvRow,
  settings: BulkDerivationSettings | undefined,
  createdInThisRun: Set<string>,
  options?: { defaultLocationId?: number; userId?: number },
) {
  const valueError = rowValueError(row)
  if (valueError) throw new ValidationError(valueError)
  const parentContainerId = await resolveParentContainerId(tx, row)
  const resolvedType = resolveChildContainerType(row, settings)
  if (!resolvedType.ok) {
    throw new ValidationError(resolvedType.error)
  }
  const childContainerType = resolvedType.containerType
  const containerParsed = derivationCsvRowToContainerWrite(row, childContainerType, options?.defaultLocationId)
  if (!containerParsed.success) {
    throw new ValidationError(containerParsed.error)
  }
  const childCollection = childCollectionRef(row, childContainerType)
  const collectionInfo = await resolveCollectionStatus(tx, childContainerType, childCollection, createdInThisRun)
  // An import creates a missing sheet, but not the box or bag that holds it.
  if (childContainerType === 'paper' && collectionInfo.status !== 'existing') {
    throw new ValidationError(missingPaperParentError(childCollection))
  }

  const input = buildCreateDerivationInput(row, parentContainerId, containerParsed.data, settings, options?.userId)
  const result = await createDerivation(tx, input)
  if (collectionInfo.id === undefined) {
    await recordCreatedCollection(tx, childContainerType, childCollection, createdInThisRun)
  }

  return {
    result,
    parentContainerId,
    collectionStatus: collectionInfo.status,
    derivationTypeName: ((settings?.derivationType || row.derivation_type) ?? '').trim() || undefined,
    parentSummary: buildParentSummary(row),
    childSummary: buildChildSummary(row),
  }
}

export async function validateDerivationsCsv(
  database: Database,
  text: string,
  settings?: BulkDerivationSettings,
): Promise<ValidationResult> {
  const rows = parseCsv(text)
  if (rows.length === 0) {
    return {
      rows: [],
      collections: [],
      summary: { total: 0, valid: 0, invalid: 0, warnings: 0 },
    }
  }

  const validationRows: ValidationResult['rows'] = []
  const collectionsMap = new Map<string, CollectionStatus>()
  /** Track (collectionKey, position) to catch duplicate position in same collection within the CSV */
  const seenCollectionPosition = new Set<string>()
  /** Track tube container_barcode (lowercased) to catch duplicates within the CSV */
  const seenTubeBarcode = new Set<string>()
  /** Collections created inside the rolled-back transaction still report as will_be_created. */
  const createdInThisRun = new Set<string>()
  let validCount = 0
  let invalidCount = 0
  let warningCount = 0
  let firstParentSpecimenTypeId: number | null = null
  /** Parent container remaining quantity after the draws of earlier rows. */
  const parentRemaining = new Map<number, number | null>()

  // Run the real derivation write per row inside a transaction that always rolls back (ADR 0010),
  // so validation checks every rule the import enforces without persisting anything.
  await withRolledBackTransaction(database, async (tx) => {
    // A missing plate or cryovial box with no location_id in the CSV is allowed during validation
    // because the wizard's Collections step lets the user choose a Location before import.
    let placeholderLocationId: number | undefined
    const getPlaceholderLocationId = async (): Promise<number> => {
      if (placeholderLocationId !== undefined) return placeholderLocationId
      const [inserted] = await tx
        .insert(location)
        .values({
          parentId: null,
          name: '__validate_derivations_placeholder_location__',
          storageTypeId: '__validate_placeholder__',
          canContainCollections: true,
        })
        .returning({ id: location.id })
      placeholderLocationId = inserted.id
      return placeholderLocationId
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const validationRow: ValidationResult['rows'][0] = {
        index: i,
        valid: false,
      }

      try {
        // Validate required fields from settings
        if (settings) {
          if (conflictsWithSetting(row.derivation_type, settings.derivationType)) {
            validationRow.error = 'derivation_type in CSV conflicts with shared settings. Remove derivation_type from CSV.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          if (conflictsWithSetting(row.specimen_type_name, settings.specimenTypeName)) {
            validationRow.error = 'specimen_type_name in CSV conflicts with shared settings. Remove specimen_type_name from CSV.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          if (conflictsWithSetting(row.container_type, settings.containerType)) {
            validationRow.error = 'container_type in CSV conflicts with shared settings. Remove container_type from CSV.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          if (conflictsWithSetting(row.protocol, settings.protocol)) {
            validationRow.error = 'protocol in CSV conflicts with shared settings. Remove protocol from CSV.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          if (conflictsWithSetting(row.derivation_date, settings.derivationDate)) {
            validationRow.error = 'derivation_date in CSV conflicts with shared settings. Remove derivation_date from CSV.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
        }

        const valueError = rowValueError(row)
        if (valueError) {
          validationRow.error = valueError
          validationRows.push(validationRow)
          invalidCount++
          continue
        }

        const resolvedType = resolveChildContainerType(row, settings)
        if (!resolvedType.ok) {
          validationRow.error = resolvedType.error
          validationRows.push(validationRow)
          invalidCount++
          continue
        }
        const containerType = resolvedType.containerType
        const childCollection = childCollectionRef(row, containerType)
        const collectionName = childCollection.name
        if ((containerType === 'micronix_tube' || containerType === 'cryovial_tube') && !collectionName && !row.collection_barcode) {
          validationRow.error = `${getCollectionNameLabelForType(containerType)} or collection_barcode is required for ${containerType} derivations`
          validationRows.push(validationRow)
          invalidCount++
          continue
        }
        if (containerType === 'paper') {
          const paperParse = derivationCsvRowToContainerWrite(row, 'paper')
          if (!paperParse.success) {
            validationRow.error = paperParse.error
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
        }

        // Resolve parent container
        const parentContainerId = await resolveParentContainerId(tx, row)
        validationRow.parentContainerId = parentContainerId

        // Get parent specimen type for validation
        let currentParentSpecimenTypeId: number | null = null
        if (settings?.validateSourceSpecimenType && parentContainerId) {
          const parentContainer = await tx
            .select({ specimenId: storageContainer.specimenId })
            .from(storageContainer)
            .where(eq(storageContainer.id, parentContainerId))
            .get()

          if (parentContainer) {
            const parentSpecimen = await tx
              .select({ specimenTypeId: specimen.specimenTypeId })
              .from(specimen)
              .where(eq(specimen.id, parentContainer.specimenId))
              .get()

            if (parentSpecimen) {
              currentParentSpecimenTypeId = parentSpecimen.specimenTypeId

              // Compare against the first row whose parent resolved
              if (firstParentSpecimenTypeId === null) {
                firstParentSpecimenTypeId = currentParentSpecimenTypeId
              } else if (currentParentSpecimenTypeId !== firstParentSpecimenTypeId) {
                validationRow.warnings = validationRow.warnings || []
                validationRow.warnings.push('Source specimen type does not match other rows')
                warningCount++
              }
            }
          }
        }

        // Same bounds createDerivation enforces; rows drawing from one Parent container add up.
        const quantityError = rowQuantityError(row, settings)
        if (quantityError) {
          validationRow.error = quantityError
          validationRows.push(validationRow)
          invalidCount++
          continue
        }
        const draw = rowQuantityDraw(row, settings)
        let nextParentRemaining: number | null | undefined
        if (draw != null && parentContainerId) {
          let remaining = parentRemaining.get(parentContainerId)
          if (remaining === undefined) {
            const parentContainer = await tx
              .select({ remainingQuantity: storageContainer.remainingQuantity })
              .from(storageContainer)
              .where(eq(storageContainer.id, parentContainerId))
              .get()
            remaining = parentContainer?.remainingQuantity ?? null
          }
          const drawError = quantityDrawError(draw, remaining)
          if (drawError) {
            validationRow.error = parentRemaining.has(parentContainerId)
              ? `${drawError} Earlier rows in this file draw from the same Parent container.`
              : drawError
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          nextParentRemaining = remaining == null ? null : remaining - draw
        }

        // Resolve collection and track status
        const collectionInfo = await resolveCollectionStatus(tx, containerType, childCollection, createdInThisRun)
        validationRow.collectionStatus = collectionInfo.status

        if (containerType === 'paper' && collectionInfo.status !== 'existing') {
          validationRow.error = missingPaperParentError(childCollection)
          validationRows.push(validationRow)
          invalidCount++
          continue
        }

        // For tube types, validate position and check for duplicate (within CSV or existing collection)
        let positionKey: string | undefined
        if (containerType === 'micronix_tube' || containerType === 'cryovial_tube') {
          if (!row.position?.trim()) {
            validationRow.error = 'position is required for each row when deriving to a plate or box'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          // Grid position rule: normalize ("A2" -> "A02") so checks match what the import stores.
          const parsedPosition = parseGridPosition(row.position, containerType === 'micronix_tube' ? 'micronix_plate' : 'cryovial_box')
          if (!parsedPosition.ok) {
            validationRow.error = parsedPosition.error
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          const position = parsedPosition.position
          const collectionKey = `${collectionName || ''}_${row.collection_barcode || ''}_${containerType}`
          positionKey = `${collectionKey}\t${position}`

          // Check for duplicate (collection + position) within the CSV before querying tx
          // (earlier valid rows in this file have already written into tx).
          if (seenCollectionPosition.has(positionKey)) {
            validationRow.error = 'This position in this plate or box is used more than once in your file. Each position can only be used once.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }

          // Check if position is already used in an existing collection
          if (collectionInfo.id !== undefined) {
            // Shared check: on a plate, tubes and static wells both occupy cells.
            const occupancy = await checkGridPositionOccupancy(tx, {
              collectionKind: containerType === 'micronix_tube' ? 'micronix_plate' : 'cryovial_box',
              collectionId: collectionInfo.id,
              position,
            })
            if (occupancy.occupied) {
              const kind = containerType === 'micronix_tube' ? 'plate' : 'box'
              validationRow.error = `That position is already used in that ${kind}. Each position in a ${kind} can only be used once. Use a different position or a different ${kind}.`
              validationRows.push(validationRow)
              invalidCount++
              continue
            }
          }
        }

        // For micronix tubes, container_barcode is required (barcodes are scanned and provided externally)
        let normalizedTubeBarcode: string | undefined
        if (containerType === 'micronix_tube' || containerType === 'cryovial_tube') {
          const barcode = (row.container_barcode ?? '').toString().trim()
          if (!barcode && containerType === 'micronix_tube') {
            validationRow.error =
              'container_barcode is required for micronix tube derivations. Barcodes are scanned and provided by you; the system does not assign them.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          // Tube barcodes are unique across tube types, ignoring case.
          if (barcode && seenTubeBarcode.has(barcode.toLowerCase())) {
            validationRow.error =
              'That tube barcode is used more than once in your file. Each barcode must be unique.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          const takenBy = barcode ? await findTubesUsingBarcode(tx, barcode) : []
          if (takenBy.length > 0) {
            const archived = describeArchivedHolders(takenBy)
            validationRow.error = archived
              ? `That barcode belongs to ${archived}. Archived Containers keep their barcode; use a different barcode.`
              : 'That barcode is already used for another container. Use a different barcode. Barcodes are scanned and provided by you; the system does not assign them.'
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          if (barcode) normalizedTubeBarcode = barcode.toLowerCase()
        }

        if (containerType === 'paper') {
          if ((row.container_barcode ?? '').toString().trim()) {
            validationRow.error = PAPER_DERIVATION_USE_SUBLABEL_NOT_CONTAINER_BARCODE
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
          if ((row.position ?? '').toString().trim()) {
            validationRow.error = PAPER_DERIVATION_USE_SUBLABEL_NOT_POSITION
            validationRows.push(validationRow)
            invalidCount++
            continue
          }
        }

        // Perform the real derivation write in a per-row savepoint so every domain rule
        // (specimen type, allowed container type, unit, collection identity, constraints)
        // agrees with importDerivationsFromCsv.
        const needsPlaceholderLocation =
          (containerType === 'micronix_tube' || containerType === 'cryovial_tube') &&
          collectionInfo.id === undefined &&
          !row.location_id?.trim() &&
          !row.collection_location_id?.trim()
        const defaultLocationId = needsPlaceholderLocation ? await getPlaceholderLocationId() : undefined

        const containerParsed = derivationCsvRowToContainerWrite(row, containerType, defaultLocationId)
        if (!containerParsed.success) {
          validationRow.error = containerParsed.error
          validationRows.push(validationRow)
          invalidCount++
          continue
        }

        const input = buildCreateDerivationInput(row, parentContainerId, containerParsed.data, settings)
        await withWriteTransaction(tx, async (rowTx) => {
          await createDerivation(rowTx, input)
        })

        if (collectionInfo.id === undefined) {
          await recordCreatedCollection(tx, containerType, childCollection, createdInThisRun)
        }
        if (draw != null && parentContainerId && nextParentRemaining !== undefined) {
          parentRemaining.set(parentContainerId, nextParentRemaining)
        }
        if (positionKey) seenCollectionPosition.add(positionKey)
        if (normalizedTubeBarcode) seenTubeBarcode.add(normalizedTubeBarcode)

        // Track unique collections
        const collectionKey = `${collectionName || ''}_${row.collection_barcode || ''}_${containerType}`
        if (!collectionsMap.has(collectionKey) && (collectionName || row.collection_barcode)) {
          collectionsMap.set(collectionKey, {
            name: collectionName,
            barcode: row.collection_barcode,
            status: collectionInfo.status,
            containerType,
          })
        }

        validationRow.valid = true
        validCount++
      } catch (error: unknown) {
        const message = formatKnownDerivationRowError(error)
        if (message !== null) {
          validationRow.error = message
          invalidCount++
        } else {
          throw error
        }
      }

      validationRows.push(validationRow)
    }
  })

  return {
    rows: validationRows,
    collections: Array.from(collectionsMap.values()),
    summary: {
      total: rows.length,
      valid: validCount,
      invalid: invalidCount,
      warnings: warningCount,
    },
  }
}

export async function importDerivationsFromCsv(
  database: Database,
  text: string,
  options: { dryRun?: boolean; settings?: BulkDerivationSettings; userId?: number; fileName?: string } = {},
): Promise<{ rows: DerivationCsvResultRow[] }> {
  const rows = parseCsv(text)
  const results: DerivationCsvResultRow[] = []
  const settings = options.settings

  // Validate that required fields from settings are not in CSV
  if (settings) {
    for (const row of rows) {
      if (conflictsWithSetting(row.derivation_type, settings.derivationType)) {
        throw new ValidationError(`Row ${rows.indexOf(row) + 1}: derivation_type in CSV conflicts with shared settings. Remove derivation_type from CSV.`)
      }
      if (conflictsWithSetting(row.specimen_type_name, settings.specimenTypeName)) {
        throw new ValidationError(`Row ${rows.indexOf(row) + 1}: specimen_type_name in CSV conflicts with shared settings. Remove specimen_type_name from CSV.`)
      }
      if (conflictsWithSetting(row.container_type, settings.containerType)) {
        throw new ValidationError(`Row ${rows.indexOf(row) + 1}: container_type in CSV conflicts with shared settings. Remove container_type from CSV.`)
      }
      if (conflictsWithSetting(row.protocol, settings.protocol)) {
        throw new ValidationError(`Row ${rows.indexOf(row) + 1}: protocol in CSV conflicts with shared settings. Remove protocol from CSV.`)
      }
      if (conflictsWithSetting(row.derivation_date, settings.derivationDate)) {
        throw new ValidationError(`Row ${rows.indexOf(row) + 1}: derivation_date in CSV conflicts with shared settings. Remove derivation_date from CSV.`)
      }
    }
  }

  if (rows.length === 0) {
    exemptCurrentRequestFromActivityGuard('Derivations CSV contained no rows')
    return { rows: results }
  }

  const createdInThisRun = new Set<string>()
  const useTx = !options.dryRun

  if (useTx) {
    // All-or-nothing: throw on first error to trigger rollback
    // Wrap in try-catch to capture which row failed, but still let transaction rollback
    let failedRowIndex: number | null = null
    let transactionError: unknown = null

    try {
      await withWriteTransaction(database, async (tx) => {
        await withActivityScope(
          tx,
          { action: 'import.derivations_csv' },
          async (scope) => {
            let specimensCreated = 0
            for (let i = 0; i < rows.length; i++) {
              const row = rows[i]
              try {
                const executed = await executeDerivationCsvRow(tx, row, settings, createdInThisRun, {
                  userId: options.userId,
                })
                if (executed.result.specimenCreated) {
                  specimensCreated++
                }
                results.push({
                  index: i,
                  success: true,
                  derivationId: executed.result.derivation.id,
                  parentContainerId: executed.parentContainerId,
                  childContainerId: executed.result.childContainer.id,
                  warnings: executed.result.warnings.map(w => w.message),
                  collectionStatus: executed.collectionStatus,
                  derivationTypeName: executed.derivationTypeName,
                  parentSummary: executed.parentSummary,
                  childSummary: executed.childSummary,
                })
              } catch (error: unknown) {
                // Track which row failed and throw to trigger rollback
                failedRowIndex = i
                transactionError = error
                throw error
              }
            }

            const derivationsCreated = results.length
            const baseFileName = extractBaseFileName(options.fileName)
            scope.setTarget({
              targetType: null,
              targetId: null,
              targetLabel: baseFileName ?? `${derivationsCreated} derivation${derivationsCreated === 1 ? '' : 's'}`,
            })
            scope.setSummary({
              derivationsCreated,
              specimensCreated,
              containersCreated: derivationsCreated,
              ...(baseFileName !== undefined ? { fileName: baseFileName } : {}),
            })
          },
        )
      })
    } catch (error: unknown) {
      // Transaction failed and rolled back - return error for failed row only on known input or
      // constraint failures; rethrow unexpected internal errors so they become logged 500s.
      const idx = failedRowIndex as number | null
      if (idx !== null) {
        const cause = transactionError ?? error
        const friendlyMessage = formatKnownDerivationRowError(cause)
        if (friendlyMessage === null) {
          throw error
        }
        exemptCurrentRequestFromActivityGuard('Derivations CSV import rolled back on row error')
        results.push({
          index: idx,
          success: false,
          error: `Row ${idx + 1}: ${friendlyMessage} No derivations were created; please fix the error and try again.`,
        })
        // Mark all previous rows as failed due to transaction rollback
        for (let i = 0; i < idx; i++) {
          results[i] = {
            index: i,
            success: false,
            error: `Stopped at row ${idx + 1}. No derivations were created.`,
          }
        }
      } else {
        // Unknown error
        throw error
      }
    }
  } else {
    // Dry run: execute the real import inside a transaction that always rolls back (ADR 0010),
    // isolating each row in a savepoint so every row is checked and nothing is persisted.
    exemptCurrentRequestFromActivityGuard('Derivations CSV dry run')
    await withRolledBackTransaction(database, async (tx) => {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]
        try {
          const executed = await withWriteTransaction(tx, (rowTx) =>
            executeDerivationCsvRow(rowTx, row, settings, createdInThisRun),
          )
          results.push({
            index: i,
            success: true,
            parentContainerId: executed.parentContainerId,
            warnings: executed.result.warnings.map(w => w.message),
            collectionStatus: executed.collectionStatus,
            derivationTypeName: executed.derivationTypeName,
            parentSummary: executed.parentSummary,
            childSummary: executed.childSummary,
          })
        } catch (error: unknown) {
          const message = formatKnownDerivationRowError(error)
          if (message !== null) {
            results.push({
              index: i,
              success: false,
              error: message,
            })
          } else {
            throw error
          }
        }
      }
    })
  }

  return { rows: results }
}


