import { inArray } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { cryovialTube, micronixTube, paper, staticWell } from '../../db/schema'
import type {
  ArchivedContainerPlacement,
  CollectionType,
  ContainerSubtypeMaps,
  KnownContainerPlacement,
  KnownContainerSubtype,
} from '../container-placement'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../sql-helpers'

/** A typed Container's placement: in a Collection, or (for a damaged record) with none. */
export type TypedContainerPlacement = KnownContainerPlacement | ArchivedContainerPlacement

/**
 * The Collection type each Container type lives in: the snapshot type when the Collection is
 * already gone, and the only Collection type a restore may return the Container to.
 */
export const COLLECTION_TYPE_BY_CONTAINER_TYPE: Record<KnownContainerSubtype, CollectionType> = {
  micronix_tube: 'micronix_plate',
  cryovial_tube: 'cryovial_box',
  static_well: 'micronix_plate',
  paper: 'sheet',
}

export const CONTAINER_TYPE_LABEL: Record<KnownContainerSubtype, string> = {
  micronix_tube: 'Micronix tube',
  cryovial_tube: 'Cryovial tube',
  static_well: 'Static well',
  paper: 'Paper',
}

/** The Container's barcode (tubes) or sublabel (paper), when it has one. Static wells have neither. */
export function containerIdentifier(
  id: number,
  containerType: KnownContainerSubtype,
  subtypes: ContainerSubtypeMaps,
): string | undefined {
  const identifier =
    containerType === 'micronix_tube'
      ? subtypes.micronixById.get(id)?.barcode
      : containerType === 'cryovial_tube'
        ? subtypes.cryovialById.get(id)?.barcode
        : containerType === 'paper'
          ? subtypes.paperById.get(id)?.sublabel
          : null
  return identifier ? identifier : undefined
}

/** The Container's own barcode or sublabel, else its type and position; never a list of identifiers. */
export function containerLabel(
  id: number,
  containerType: KnownContainerSubtype,
  position: string | null,
  subtypes: ContainerSubtypeMaps,
): string {
  const identifier = containerIdentifier(id, containerType, subtypes)
  if (identifier) return identifier
  const typeLabel = CONTAINER_TYPE_LABEL[containerType]
  return position ? `${typeLabel} ${position}` : typeLabel
}

/**
 * The `storage_container` archive columns for a Container leaving `placement`: the last-known
 * Collection, Grid position and Location path (ADR 0015). The snapshot has no foreign key, so the
 * Collection can be deleted once it is empty.
 */
export function archiveSnapshotColumns(placement: TypedContainerPlacement) {
  const collection = placement.collection
  return {
    archivedFromCollectionType: collection?.type ?? COLLECTION_TYPE_BY_CONTAINER_TYPE[placement.containerType],
    archivedFromCollectionId: collection?.id ?? null,
    archivedFromCollectionName: collection?.name ?? null,
    archivedFromPosition: collection?.position ?? null,
    archivedFromLocationPath: placement.locationPath ?? null,
  }
}

/** Clear the Collection and Grid position on the subtype rows of Containers of one type. */
export async function detachFromCollection(
  tx: Database,
  containerType: KnownContainerSubtype,
  ids: readonly number[],
): Promise<void> {
  for (const chunk of chunkArray([...ids], SQL_IN_CHUNK_SIZE)) {
    switch (containerType) {
      case 'micronix_tube':
        await tx.update(micronixTube).set({ collectionId: null, position: null }).where(inArray(micronixTube.id, chunk))
        break
      case 'cryovial_tube':
        await tx.update(cryovialTube).set({ collectionId: null, position: null }).where(inArray(cryovialTube.id, chunk))
        break
      case 'static_well':
        await tx.update(staticWell).set({ collectionId: null, position: null }).where(inArray(staticWell.id, chunk))
        break
      case 'paper':
        await tx.update(paper).set({ sheetId: null }).where(inArray(paper.id, chunk))
        break
    }
  }
}
