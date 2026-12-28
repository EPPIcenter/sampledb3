import { and, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import type { Database } from '../../db/client'
import { bag, box, cryovialBox, micronixPlate, sheet } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { buildFieldChanges, exemptCurrentRequestFromActivityGuard, recordActivity } from '../activity'
import { utcNow } from '../datetime'
import { ConflictError, NotFoundError, ValidationError } from '../error-handler'
import { foldNameCase } from '../validation'
import type { CollectionType } from './types'

const MAX_IDENTIFIER_LENGTH = 255

/**
 * Edit a Collection's own identifiers. Omit a field to leave it as it is. A `barcode` that is null
 * or blank clears it. Where the Collection is stored changes through a Collection move instead.
 */
export const updateCollectionBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(MAX_IDENTIFIER_LENGTH).optional(),
    barcode: z
      .string()
      .trim()
      .max(MAX_IDENTIFIER_LENGTH)
      .nullable()
      .transform((value) => value || null)
      .optional(),
  })
  .strict()

export type UpdateCollectionInput = z.infer<typeof updateCollectionBodySchema>

export interface UpdatedCollection {
  id: number
  collectionType: CollectionType
  name: string
  barcode: string | null
}

interface Snapshot {
  name: string
  barcode: string | null
}

interface EditableCollectionKind {
  /** Sentence-case noun for messages, e.g. "Micronix plate". */
  label: string
  hasBarcode: boolean
  /** Where a name must be unique, for messages. */
  nameScope: string
  get(tx: Database, id: number): Snapshot | null
  /** Every Collection this one's name must differ from, itself included. */
  namesInScope(tx: Database, id: number): Array<{ id: number; name: string }>
  barcodeOwner?(tx: Database, barcode: string): { id: number; name: string } | undefined
  set(tx: Database, id: number, values: Partial<Snapshot> & { lastUpdated: string; updatedBy?: number }): void
}

function barcodedKind(table: typeof micronixPlate | typeof cryovialBox, label: string): EditableCollectionKind {
  return {
    label,
    hasBarcode: true,
    nameScope: '',
    get: (tx, id) =>
      tx.select({ name: table.name, barcode: table.barcode }).from(table).where(eq(table.id, id)).get() ?? null,
    namesInScope: (tx) => tx.select({ id: table.id, name: table.name }).from(table).all(),
    barcodeOwner: (tx, barcode) =>
      tx.select({ id: table.id, name: table.name }).from(table).where(eq(table.barcode, barcode)).get(),
    set: (tx, id, values) => {
      tx.update(table).set(values).where(eq(table.id, id)).run()
    },
  }
}

function sheetParentKind(table: typeof box | typeof bag, label: string): EditableCollectionKind {
  return {
    label,
    hasBarcode: false,
    nameScope: '',
    get: (tx, id) => {
      const row = tx.select({ name: table.name }).from(table).where(eq(table.id, id)).get()
      return row ? { name: row.name, barcode: null } : null
    },
    namesInScope: (tx) => tx.select({ id: table.id, name: table.name }).from(table).all(),
    set: (tx, id, { name, lastUpdated, updatedBy }) => {
      tx.update(table).set({ name, lastUpdated, updatedBy }).where(eq(table.id, id)).run()
    },
  }
}

const EDITABLE_COLLECTION_KINDS: Record<CollectionType, EditableCollectionKind> = {
  micronix_plate: barcodedKind(micronixPlate, 'Micronix plate'),
  cryovial_box: barcodedKind(cryovialBox, 'Cryovial box'),
  box: sheetParentKind(box, 'Box'),
  bag: sheetParentKind(bag, 'Bag'),
  sheet: {
    label: 'Sheet',
    hasBarcode: false,
    nameScope: ' in this box or bag',
    get: (tx, id) => {
      const row = tx.select({ name: sheet.name }).from(sheet).where(eq(sheet.id, id)).get()
      return row ? { name: row.name, barcode: null } : null
    },
    // Sheet names repeat across boxes and bags; only Sheets beside this one can clash.
    namesInScope: (tx, id) => {
      const own = tx.select({ boxId: sheet.boxId, bagId: sheet.bagId }).from(sheet).where(eq(sheet.id, id)).get()
      if (!own) return []
      return tx
        .select({ id: sheet.id, name: sheet.name })
        .from(sheet)
        .where(
          and(
            own.boxId === null ? isNull(sheet.boxId) : eq(sheet.boxId, own.boxId),
            own.bagId === null ? isNull(sheet.bagId) : eq(sheet.bagId, own.bagId),
          ),
        )
        .all()
    },
    set: (tx, id, { name, lastUpdated, updatedBy }) => {
      tx.update(sheet).set({ name, lastUpdated, updatedBy }).where(eq(sheet.id, id)).run()
    },
  },
}

/**
 * Rename a Collection or change its barcode. A new name must differ from the others of its type (for
 * a Sheet, those in its box or bag) by more than case and surrounding spaces, which is the rule the
 * integrity report checks. Only a changed name is checked, so a Collection with a legacy clash can
 * still have its barcode edited.
 *
 * Throws `NotFoundError`, `ValidationError` (a barcode on a type without one) or `ConflictError`.
 */
export async function updateCollection(
  database: Database,
  request: { type: CollectionType; id: number; userId?: number },
  input: UpdateCollectionInput,
): Promise<UpdatedCollection> {
  const { type, id, userId } = request
  const kind = EDITABLE_COLLECTION_KINDS[type]

  if (input.barcode != null && !kind.hasBarcode) {
    throw new ValidationError(`${kind.label} collections do not have a barcode`)
  }

  // The checks and the update run with no await between them, so a concurrent edit can't slip in.
  return withWriteTransaction(database, async (tx) => {
    const before = kind.get(tx, id)
    if (!before) throw new NotFoundError(kind.label, id)

    const after: Snapshot = {
      name: input.name ?? before.name,
      barcode: input.barcode === undefined ? before.barcode : input.barcode,
    }
    const changes = buildFieldChanges({ ...before }, { ...after }, ['name', 'barcode'])
    if (Object.keys(changes).length === 0) {
      exemptCurrentRequestFromActivityGuard('No collection fields changed')
      return { id, collectionType: type, ...before }
    }

    if (after.name !== before.name) {
      const folded = foldNameCase(after.name)
      const clash = kind.namesInScope(tx, id).find((c) => c.id !== id && foldNameCase(c.name) === folded)
      if (clash) {
        const noun = kind.label.toLowerCase()
        throw new ConflictError(
          clash.name === after.name
            ? `A ${noun} named "${after.name}" already exists${kind.nameScope}`
            : `"${after.name}" differs only by case or spaces from the ${noun} "${clash.name}"${kind.nameScope}`,
        )
      }
    }

    if (after.barcode !== null && after.barcode !== before.barcode) {
      const owner = kind.barcodeOwner?.(tx, after.barcode)
      if (owner && owner.id !== id) {
        throw new ConflictError(
          `Barcode "${after.barcode}" is already used by the ${kind.label.toLowerCase()} "${owner.name}"`,
        )
      }
    }

    kind.set(tx, id, {
      ...(after.name !== before.name ? { name: after.name } : {}),
      ...(after.barcode !== before.barcode ? { barcode: after.barcode } : {}),
      lastUpdated: utcNow(),
      ...(userId !== undefined ? { updatedBy: userId } : {}),
    })

    await recordActivity(tx, {
      action: 'collection.updated',
      targetType: type,
      targetId: id,
      targetLabel: after.name,
      summary: { collectionType: type, changes },
      targets: [{ entityType: type, entityId: id, relation: 'updated' }],
    })

    return { id, collectionType: type, ...after }
  })
}
