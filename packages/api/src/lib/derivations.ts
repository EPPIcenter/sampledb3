import { containerQuantityBoundsError, quantityDrawError, quantityUsedError, type ContainerWriteInput } from '@sampledb/contract'
import type { Database } from '../db/client'
import type { ExtractTablesWithRelations } from 'drizzle-orm'
import type { SQLiteTransaction } from 'drizzle-orm/sqlite-core'
import type * as schema from '../db/schema'
import {
  containerDerivation,
  cryovialTube,
  micronixTube,
  paper,
  specimen,
  specimenType,
  staticWell,
  storageContainer,
  unit,
} from '../db/schema'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { validateContainerTypeForSpecimenType } from '../lib/validation'
import { getDefaultUnit } from './defaults'
import { utcNow } from './datetime'
import { isDateOrTimestamp, isIsoCalendarDate } from './date-filters'
import { createContainerForSpecimen, pickContainerQuantity } from './container-creation'
import { withWriteTransaction } from '../db/write-transaction'
import { insertedRow } from './inserted-row'
import { ConflictError, ValidationError } from './error-handler'
import { truncateFreeText, withActivityScope } from './activity'

export type DerivationType = string

export interface CreateDerivationInput {
  parentContainerId: number
  derivationType: DerivationType
  specimenTypeName: string
  container: ContainerWriteInput
  quantity?: number
  unitSymbol?: string
  quantityUsed?: number
  reduceParentQuantity?: boolean
  derivationDate?: string
  protocol?: string
  notes?: string
  properties?: Record<string, unknown>
  operatorId?: number
  userId?: number
}

export interface DerivationWarning {
  // Never produced: units are not converted or compared yet. Quantity bounds are errors (derivationQuantityError).
  code: 'INCOMPATIBLE_UNITS'
  message: string
}

export interface CreateDerivationResult {
  derivation: typeof containerDerivation.$inferSelect
  parentContainer: typeof storageContainer.$inferSelect
  childContainer: typeof storageContainer.$inferSelect
  specimen: typeof specimen.$inferSelect | undefined
  specimenCreated?: boolean
  warnings: DerivationWarning[]
}

async function resolveDerivationContainerLabel(
  database: DatabaseOrTransaction,
  containerId: number,
): Promise<string | undefined> {
  const m = await database
    .select({ barcode: micronixTube.barcode })
    .from(micronixTube)
    .where(eq(micronixTube.id, containerId))
    .get()
  if (m?.barcode) return m.barcode

  const c = await database
    .select({ barcode: cryovialTube.barcode, position: cryovialTube.position })
    .from(cryovialTube)
    .where(eq(cryovialTube.id, containerId))
    .get()
  if (c) return c.barcode || c.position || undefined

  const p = await database
    .select({ sublabel: paper.sublabel })
    .from(paper)
    .where(eq(paper.id, containerId))
    .get()
  if (p?.sublabel) return p.sublabel

  const w = await database
    .select({ position: staticWell.position })
    .from(staticWell)
    .where(eq(staticWell.id, containerId))
    .get()
  if (w?.position) return w.position

  return undefined
}

type DatabaseOrTransaction =
  | Database
  | SQLiteTransaction<'sync', void, typeof schema, ExtractTablesWithRelations<typeof schema>>

async function findOrCreateDerivedSpecimen(
  database: DatabaseOrTransaction,
  parentSpecimenId: number,
  specimenTypeName: string,
  userId?: number,
): Promise<{ id: number; created: boolean }> {
  const parentSpecimen = await database
    .select()
    .from(specimen)
    .where(eq(specimen.id, parentSpecimenId))
    .get()

  if (!parentSpecimen) {
    throw new Error('Parent specimen not found')
  }
  // The child is the same collection event, so it takes the parent's date as stored. Refuse to
  // copy a date that isn't YYYY-MM-DD rather than spread it to another Specimen (issue #104).
  if (parentSpecimen.collectionDate != null && !isIsoCalendarDate(parentSpecimen.collectionDate)) {
    throw new ValidationError(
      `Parent specimen ${parentSpecimen.id} has collection date '${parentSpecimen.collectionDate}', which is not YYYY-MM-DD. Correct it before deriving from it.`,
    )
  }

  const type = await database
    .select()
    .from(specimenType)
    .where(eq(specimenType.name, specimenTypeName))
    .get()

  if (!type) {
    throw new ValidationError(`Specimen type '${specimenTypeName}' not found`)
  }

  let where = eq(specimen.specimenTypeId, type.id) as ReturnType<typeof and>

  if (parentSpecimen.studySubjectId) {
    where = and(
      where,
      eq(specimen.studySubjectId, parentSpecimen.studySubjectId),
      sql`${specimen.controlBatchId} IS NULL`,
    )!
  } else if (parentSpecimen.controlBatchId) {
    where = and(
      where,
      eq(specimen.controlBatchId, parentSpecimen.controlBatchId),
      sql`${specimen.studySubjectId} IS NULL`,
    )!
  }

  // Same collection event as the parent; an undated parent must not match a dated specimen.
  where = and(
    where,
    parentSpecimen.collectionDate
      ? eq(specimen.collectionDate, parentSpecimen.collectionDate)
      : isNull(specimen.collectionDate),
  )!

  const existing = await database
    .select()
    .from(specimen)
    .where(where)
    .get()

  if (existing) {
    return { id: existing.id, created: false }
  }

  const now = utcNow()
  const inserted = await database
    .insert(specimen)
    .values({
      studySubjectId: parentSpecimen.studySubjectId,
      controlBatchId: parentSpecimen.controlBatchId,
      specimenTypeId: type.id,
      collectionDate: parentSpecimen.collectionDate || null,
      created: now,
      lastUpdated: now,
      createdBy: userId ?? null,
      updatedBy: userId ?? null,
    })
    .returning()
  const created = insertedRow(inserted, 'specimen')
  return { id: created.id, created: true }
}

async function resolveUnitIdForChild(
  database: DatabaseOrTransaction,
  containerType: ContainerWriteInput['containerType'],
  unitSymbol?: string,
): Promise<number> {
  if (unitSymbol) {
    const u = await database
      .select()
      .from(unit)
      .where(eq(unit.symbol, unitSymbol))
      .get()
    if (!u) {
      throw new ValidationError(`Unit with symbol '${unitSymbol}' not found`)
    }
    return u.id
  }

  return getDefaultUnit(database as Database, containerType)
}

/**
 * Why this Derivation's quantities are out of bounds, or null. The Child container's quantity
 * starts as both its total and remaining; a quantity used must be greater than 0 and, when it
 * reduces the Parent container, no more than the Parent container's remaining quantity.
 */
function derivationQuantityError(
  parent: typeof storageContainer.$inferSelect,
  input: CreateDerivationInput,
): string | null {
  if (input.quantity != null) {
    const childError = containerQuantityBoundsError({ totalQuantity: input.quantity, remainingQuantity: input.quantity })
    if (childError) return `Child container: ${childError}`
  }
  if (input.quantityUsed == null) return null
  return (input.reduceParentQuantity ?? true)
    ? quantityDrawError(input.quantityUsed, parent.remainingQuantity)
    : quantityUsedError(input.quantityUsed)
}

async function reduceParentQuantity(
  database: DatabaseOrTransaction,
  parent: typeof storageContainer.$inferSelect,
  quantityUsed: number | undefined,
  reduce: boolean,
  userId?: number,
): Promise<typeof storageContainer.$inferSelect> {
  if (!reduce || quantityUsed == null || parent.remainingQuantity == null) {
    return parent
  }

  const [updated] = await database
    .update(storageContainer)
    .set({
      remainingQuantity: parent.remainingQuantity - quantityUsed,
      lastUpdated: utcNow(),
      ...(userId !== undefined ? { updatedBy: userId } : {}),
    })
    .where(eq(storageContainer.id, parent.id))
    .returning()

  return updated
}

export async function createDerivation(
  database: DatabaseOrTransaction,
  input: CreateDerivationInput,
): Promise<CreateDerivationResult> {
  if (!('$client' in database)) {
    return createDerivationInTx(database, input)
  }
  return withWriteTransaction(database, (db) => createDerivationInTx(db, input))
}

async function createDerivationInTx(
  database: DatabaseOrTransaction,
  input: CreateDerivationInput,
): Promise<CreateDerivationResult> {
  return withActivityScope(
    database as Database,
    { action: 'derivation.created' },
    async (scope) => {
      const parent = await database
        .select()
        .from(storageContainer)
        .where(eq(storageContainer.id, input.parentContainerId))
        .get()

      if (!parent) {
        throw new ValidationError('Parent container not found')
      }

      if (input.derivationDate !== undefined && !isDateOrTimestamp(input.derivationDate)) {
        throw new ValidationError(`Derivation date '${input.derivationDate}' is not a date (use YYYY-MM-DD)`)
      }

      const quantityError = derivationQuantityError(parent, input)
      if (quantityError) {
        throw new ValidationError(quantityError)
      }

      const derivedSpecimenInfo = await findOrCreateDerivedSpecimen(
        database,
        parent.specimenId,
        input.specimenTypeName,
        input.userId,
      )
      const derivedSpecimenId = derivedSpecimenInfo.id

      const specType = await database
        .select()
        .from(specimenType)
        .where(eq(specimenType.name, input.specimenTypeName))
        .get()

      if (!specType) {
        throw new ValidationError(`Specimen type '${input.specimenTypeName}' not found`)
      }

      const containerTypeValidation = await validateContainerTypeForSpecimenType(
        database as Database,
        specType.id,
        input.container.containerType
      )

      if (!containerTypeValidation.valid) {
        throw new ValidationError(containerTypeValidation.error || 'Container type not allowed for this specimen type')
      }

      const unitId = await resolveUnitIdForChild(database, input.container.containerType, input.unitSymbol)
      const quantity = input.quantity ?? 1.0

      const containerResult = await createContainerForSpecimen(derivedSpecimenId, input.container, database, {
        userId: input.userId,
        quantity: pickContainerQuantity({ unitId, totalQuantity: quantity, remainingQuantity: quantity }),
        newlyCreatedSpecimen: derivedSpecimenInfo.created,
        skipSpecimenTargets: !derivedSpecimenInfo.created,
      })

      if (!containerResult.success || containerResult.containerId == null) {
        const message = containerResult.error || 'Failed to create child container'
        throw containerResult.conflict ? new ConflictError(message) : new ValidationError(message)
      }

      const child = await database
        .select()
        .from(storageContainer)
        .where(eq(storageContainer.id, containerResult.containerId))
        .get()

      if (!child) {
        throw new Error('Child container not found after creation')
      }

      const updatedParent = await reduceParentQuantity(
        database,
        parent,
        input.quantityUsed,
        input.reduceParentQuantity ?? true,
        input.userId,
      )

      const now = utcNow()
      const [derivation] = await database
        .insert(containerDerivation)
        .values({
          parentContainerId: parent.id,
          childContainerId: child.id,
          derivationType: input.derivationType,
          derivationDate: input.derivationDate ?? now,
          operatorId: input.operatorId ?? null,
          protocol: input.protocol ?? null,
          notes: input.notes ?? null,
          properties: input.properties ?? null,
          created: now,
        })
        .returning()

      const derivedSpec = await database
        .select()
        .from(specimen)
        .where(eq(specimen.id, derivedSpecimenId))
        .get()

      const [parentLabel, childLabel] = await Promise.all([
        resolveDerivationContainerLabel(database, parent.id),
        resolveDerivationContainerLabel(database, child.id),
      ])

      scope.setTarget({
        targetType: 'derivation',
        targetId: derivation.id,
        targetLabel: input.derivationType,
      })
      scope.setSummary({
        derivationType: input.derivationType,
        ...(parentLabel ? { parentContainerLabel: parentLabel } : {}),
        ...(childLabel ? { childContainerLabel: childLabel } : {}),
        specimenType: input.specimenTypeName,
        ...(input.protocol !== undefined ? { protocol: truncateFreeText(input.protocol) } : {}),
        ...(input.notes !== undefined ? { notes: truncateFreeText(input.notes) } : {}),
      })
      scope.addTargets([
        { entityType: 'derivation', entityId: derivation.id, relation: 'created' },
        { entityType: 'container', entityId: parent.id, relation: 'parent' },
        { entityType: 'container', entityId: child.id, relation: 'child' },
        {
          entityType: 'specimen',
          entityId: derivedSpecimenId,
          relation: derivedSpecimenInfo.created ? 'created' : 'updated',
        },
      ])

      return {
        derivation,
        parentContainer: updatedParent,
        childContainer: child,
        specimen: derivedSpec,
        specimenCreated: derivedSpecimenInfo.created,
        warnings: [],
      }
    },
  )
}
