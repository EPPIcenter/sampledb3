import type {
  BulkImportColumnName,
  BulkImportProblemKind,
  ContainerWriteInput,
  ContainerWriteType,
} from '@sampledb/contract'
import type { Specimen } from '../../db/schema'
import type { GridCollectionType, ParentCollectionType } from './tables'

/** A container to register: the unified write shape plus optional unit and quantity overrides. */
export type RegistrationContainer = ContainerWriteInput & {
  unitId?: number
  totalQuantity?: number
  remainingQuantity?: number
}

/** Where the specimen's material came from, already resolved to a record id. */
export type RegistrationSource = { subjectId: number } | { controlBatchId: number }

/**
 * One collection event and its containers. Name the Source, specimen type, and date to find or
 * create the Specimen, or name an existing Specimen to add containers (aliquots) to it.
 */
export type RegistrationEntry =
  | {
      source: RegistrationSource
      specimenTypeId: number
      /** Optional; validated and normalized to YYYY-MM-DD. */
      collectionDate?: string
      containers: RegistrationContainer[]
    }
  | {
      specimenId: number
      containers: RegistrationContainer[]
    }

export type RegistrationOptions = {
  userId?: number
  /**
   * How errors name the caller's input when a value repeats in it, for example 'your file'
   * for a CSV import. Defaults to 'this request'.
   */
  inputName?: string
}

/** Keyed to the input: entries[entryIndex].containers[containerIndex]. */
export type RegistrationError = {
  entryIndex: number
  containerIndex?: number
  field?: string
  message: string
}

const storedDataClashes = new WeakSet<RegistrationError>()

/**
 * Record that this error is a clash with stored data: an occupied position, a barcode or
 * sublabel in use, or a new Collection whose barcode-as-name clashes with a stored Collection.
 * The mark is kept off the error object so a registration error's wire shape does not change.
 */
export function markStoredDataClash(error: RegistrationError): RegistrationError {
  storedDataClashes.add(error)
  return error
}

/** True for an error the plan marked as a clash with stored data, not a fault in the input alone. */
export function isStoredDataClash(error: RegistrationError | undefined): boolean {
  return error !== undefined && storedDataClashes.has(error)
}

export type RegistrationSuggestionSource =
  | {
      type: 'collection'
      collectionType: GridCollectionType | ParentCollectionType
      by: 'name' | 'barcode'
      query: string
    }
  | {
      type: 'unit'
      containerType: ContainerWriteType
    }

export type RegistrationErrorMeta = {
  kind: BulkImportProblemKind
  column?: BulkImportColumnName
  value?: string
  suggestionSource?: RegistrationSuggestionSource
}

const errorMetaMap = new WeakMap<RegistrationError, RegistrationErrorMeta>()

/**
 * Attach structured problem metadata (kind, template column, offending value, suggestion source)
 * off the RegistrationError object so the existing registration error wire shape stays unchanged.
 */
export function attachRegistrationErrorMeta(
  error: RegistrationError,
  meta: RegistrationErrorMeta,
): RegistrationError {
  errorMetaMap.set(error, meta)
  return error
}

export function getRegistrationErrorMeta(
  error: RegistrationError | undefined,
): RegistrationErrorMeta | undefined {
  return error !== undefined ? errorMetaMap.get(error) : undefined
}

export type RegisteredEntry = {
  specimen: Specimen
  /** True when the Specimen existed before this entry, in the database or from an earlier entry. */
  reused: boolean
  containerIds: number[]
}

export type CreatedCollection = {
  type: GridCollectionType | ParentCollectionType | 'sheet'
  id: number
  name: string
}

export type RegistrationResult = {
  entries: RegisteredEntry[]
  collectionsCreated: CreatedCollection[]
}

/**
 * A write refused with every problem found, keyed however the caller keys its input.
 * Status 400: the input has problems, all listed. Status 409: a write hit a database constraint
 * the plan did not foresee (for example a concurrent registration).
 */
export class RefusedWithErrors<E extends { message: string }> extends Error {
  constructor(
    readonly status: 400 | 409,
    readonly errors: E[],
  ) {
    super(errors[0]?.message ?? 'Request refused')
    this.name = new.target.name
  }
}

/** Registration refused; errors are keyed to the registration's entries. */
export class SpecimenRegistrationError extends RefusedWithErrors<RegistrationError> {}
