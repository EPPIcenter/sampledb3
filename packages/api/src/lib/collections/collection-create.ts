import { eq } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { micronixPlate, cryovialBox, box, bag } from '../../db/schema'
import { utcNow } from '../datetime'
import { formatLocationPath } from '../container-enrichment'
import {
  assertLocationCanContainCollections,
  CollectionLocationNotAllowedError,
  CollectionLocationNotFoundError,
} from './collection-lifecycle'
import type { CreateCollectionInput } from './types'

export {
  CollectionLocationNotFoundError,
  CollectionLocationNotAllowedError,
} from './collection-lifecycle'
import { insertedRow } from '../inserted-row'
import { collectAuditUserIds, loadUserAttributions, withUserAttribution } from '../user-attribution'
import { withWriteTransaction } from '../../db/write-transaction'
import { recordActivity } from '../activity'

export class CollectionNameExistsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CollectionNameExistsError'
  }
}

export async function createMicronixPlate(database: Database, input: CreateCollectionInput) {
  const loc = assertLocationCanContainCollections(database, input.locationId)
  const existing = await database.select().from(micronixPlate).where(eq(micronixPlate.name, input.name)).get()
  if (existing) throw new CollectionNameExistsError('Plate with this name already exists')

  const now = utcNow()
  const locationPath = formatLocationPath(loc)
  const newPlate = await withWriteTransaction(database, async (tx) => {
    const inserted = await tx
      .insert(micronixPlate)
      .values({
        name: input.name,
        locationId: input.locationId,
        barcode: input.barcode || null,
        created: now,
        lastUpdated: now,
        createdBy: input.userId,
        updatedBy: input.userId,
      })
      .returning()
    const created = insertedRow(inserted, 'plate')
    await recordActivity(tx, {
      action: 'collection.created',
      targetType: 'micronix_plate',
      targetId: created.id,
      targetLabel: created.name,
      summary: {
        collectionType: 'micronix_plate',
        locationPath,
      },
      targets: [
        { entityType: 'micronix_plate', entityId: created.id, relation: 'created' },
        { entityType: 'location', entityId: input.locationId, relation: 'target_location' },
      ],
    })
    return created
  })
  const userMap = await loadUserAttributions(database, collectAuditUserIds([newPlate]))
  return { plate: { ...withUserAttribution(newPlate, userMap), locationPath } }
}

export async function createCryovialBox(database: Database, input: CreateCollectionInput) {
  const loc = assertLocationCanContainCollections(database, input.locationId)
  const existing = await database.select().from(cryovialBox).where(eq(cryovialBox.name, input.name)).get()
  if (existing) throw new CollectionNameExistsError('Cryovial box with this name already exists')

  const now = utcNow()
  const locationPath = formatLocationPath(loc)
  const newBox = await withWriteTransaction(database, async (tx) => {
    const inserted = await tx
      .insert(cryovialBox)
      .values({
        name: input.name,
        locationId: input.locationId,
        barcode: input.barcode || null,
        created: now,
        lastUpdated: now,
        createdBy: input.userId,
        updatedBy: input.userId,
      })
      .returning()
    const created = insertedRow(inserted, 'cryovial box')
    await recordActivity(tx, {
      action: 'collection.created',
      targetType: 'cryovial_box',
      targetId: created.id,
      targetLabel: created.name,
      summary: {
        collectionType: 'cryovial_box',
        locationPath,
      },
      targets: [
        { entityType: 'cryovial_box', entityId: created.id, relation: 'created' },
        { entityType: 'location', entityId: input.locationId, relation: 'target_location' },
      ],
    })
    return created
  })
  const userMap = await loadUserAttributions(database, collectAuditUserIds([newBox]))
  return { box: { ...withUserAttribution(newBox, userMap), locationPath } }
}

export async function createGenericBox(database: Database, input: CreateCollectionInput) {
  const loc = assertLocationCanContainCollections(database, input.locationId)
  const existing = await database.select().from(box).where(eq(box.name, input.name)).get()
  if (existing) throw new CollectionNameExistsError('Box with this name already exists')

  const now = utcNow()
  const locationPath = formatLocationPath(loc)
  const newBox = await withWriteTransaction(database, async (tx) => {
    const inserted = await tx
      .insert(box)
      .values({
        name: input.name,
        locationId: input.locationId,
        created: now,
        lastUpdated: now,
        createdBy: input.userId,
        updatedBy: input.userId,
      })
      .returning()
    const created = insertedRow(inserted, 'box')
    await recordActivity(tx, {
      action: 'collection.created',
      targetType: 'box',
      targetId: created.id,
      targetLabel: created.name,
      summary: {
        collectionType: 'box',
        locationPath,
      },
      targets: [
        { entityType: 'box', entityId: created.id, relation: 'created' },
        { entityType: 'location', entityId: input.locationId, relation: 'target_location' },
      ],
    })
    return created
  })
  const userMap = await loadUserAttributions(database, collectAuditUserIds([newBox]))
  return { box: { ...withUserAttribution(newBox, userMap), locationPath } }
}

export async function createBag(database: Database, input: CreateCollectionInput) {
  const loc = assertLocationCanContainCollections(database, input.locationId)
  const existing = await database.select().from(bag).where(eq(bag.name, input.name)).get()
  if (existing) throw new CollectionNameExistsError('Bag with this name already exists')

  const now = utcNow()
  const locationPath = formatLocationPath(loc)
  const newBag = await withWriteTransaction(database, async (tx) => {
    const inserted = await tx
      .insert(bag)
      .values({
        name: input.name,
        locationId: input.locationId,
        created: now,
        lastUpdated: now,
        createdBy: input.userId,
        updatedBy: input.userId,
      })
      .returning()
    const created = insertedRow(inserted, 'bag')
    await recordActivity(tx, {
      action: 'collection.created',
      targetType: 'bag',
      targetId: created.id,
      targetLabel: created.name,
      summary: {
        collectionType: 'bag',
        locationPath,
      },
      targets: [
        { entityType: 'bag', entityId: created.id, relation: 'created' },
        { entityType: 'location', entityId: input.locationId, relation: 'target_location' },
      ],
    })
    return created
  })
  const userMap = await loadUserAttributions(database, collectAuditUserIds([newBag]))
  return { bag: { ...withUserAttribution(newBag, userMap), locationPath } }
}
