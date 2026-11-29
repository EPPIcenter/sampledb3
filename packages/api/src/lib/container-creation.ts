import type { Database } from '../db/client'
import type { ContainerWriteInput } from '@sampledb/contract'
import type { DatabaseOrTransaction } from './db-types'
import {
  isStoredDataClash,
  registerSpecimens,
  SpecimenRegistrationError,
  type CreatedCollection,
} from './specimen-registration'
import { ConflictError } from './error-handler'
import type { ContainerSubtype } from './container-placement'

/** A Container subtype a write can name; `unknown` is only read back. */
export type ContainerType = Exclude<ContainerSubtype, 'unknown'>

export type ContainerQuantity = {
  unitId?: number
  totalQuantity?: number
  remainingQuantity?: number
}

export function pickContainerQuantity(src: ContainerQuantity): ContainerQuantity | undefined {
  const quantity: ContainerQuantity = {
    ...(src.unitId != null ? { unitId: src.unitId } : {}),
    ...(src.totalQuantity != null ? { totalQuantity: src.totalQuantity } : {}),
    ...(src.remainingQuantity != null ? { remainingQuantity: src.remainingQuantity } : {}),
  }
  return Object.keys(quantity).length > 0 ? quantity : undefined
}

/** `conflict` marks a failure that clashes with stored data: an occupied position or a barcode in use. */
export type CreateContainerResult = {
  success: boolean
  containerId?: number
  collectionsCreated?: CreatedCollection[]
  error?: string
  conflict?: true
}

export type CreateContainerForSpecimenOptions = {
  userId?: number
  quantity?: ContainerQuantity
  newlyCreatedSpecimen?: boolean
  skipControlBatchTargets?: boolean
  skipSpecimenTargets?: boolean
}

/**
 * Add one Container to an existing Specimen through Specimen registration.
 * Callers not yet migrated to registerSpecimens use this; it reports the first problem.
 * A write that hits a database constraint throws ConflictError, so every caller replies 409.
 */
export async function createContainerForSpecimen(
  specimenId: number,
  data: ContainerWriteInput,
  database: DatabaseOrTransaction,
  options?: CreateContainerForSpecimenOptions | number
): Promise<CreateContainerResult> {
  const opts: CreateContainerForSpecimenOptions =
    typeof options === 'number' ? { userId: options } : (options ?? {})
  try {
    const result = await registerSpecimens(
      database as Database,
      [{ specimenId, containers: [{ ...data, ...opts.quantity }] }],
      {
        userId: opts.userId,
        newlyCreatedSpecimen: opts.newlyCreatedSpecimen,
        skipControlBatchTargets: opts.skipControlBatchTargets,
        skipSpecimenTargets: opts.skipSpecimenTargets,
      }
    )
    return {
      success: true,
      containerId: result.entries[0]?.containerIds[0],
      collectionsCreated: result.collectionsCreated,
    }
  } catch (error) {
    if (error instanceof SpecimenRegistrationError) {
      if (error.status === 409) {
        const wireErrors = error.errors.map(({ entryIndex, containerIndex, field, message }) => ({
          entryIndex,
          ...(containerIndex !== undefined ? { containerIndex } : {}),
          ...(field !== undefined ? { field } : {}),
          message,
        }))
        throw new ConflictError(error.message, { errors: wireErrors })
      }
      // error.message is the first problem's, so the clash mark is read from the same problem.
      return { success: false, error: error.message, ...(isStoredDataClash(error.errors[0]) && { conflict: true as const }) }
    }
    throw error
  }
}
