import { ARCHIVE_REASONS, type ArchiveReason } from '@sampledb/contract'
import type { ContainerLastPlacementWire } from '@sampledb/contract/wire'

/** Display labels for each Archive reason (ADR 0015). */
export const ARCHIVE_REASON_LABELS: Record<ArchiveReason, string> = {
  consumed: 'Consumed',
  discarded: 'Discarded',
  shipped: 'Shipped',
  lost: 'Lost',
  damaged: 'Damaged',
  other: 'Other',
}

export const ARCHIVE_REASON_OPTIONS = ARCHIVE_REASONS.map((value) => ({ value, label: ARCHIVE_REASON_LABELS[value] }))

/** Display labels for the Collections a Container can be archived from. */
export const COLLECTION_TYPE_LABELS: Record<ContainerLastPlacementWire['collectionType'], string> = {
  micronix_plate: 'Micronix plate',
  cryovial_box: 'Cryovial box',
  sheet: 'Sheet',
}

export type ContainerStatusLabel = 'Archived' | 'In Use' | 'Exhausted'

/**
 * User-facing status label for a Container: Archived takes precedence over quantity
 * status (ADR 0015), so an Archived container never reports In Use.
 */
export function getContainerStatusLabel(container: {
  archivedAt?: string | null
  remainingQuantity?: number | null
}): ContainerStatusLabel {
  if (container.archivedAt != null) return 'Archived'
  return (container.remainingQuantity ?? 0) > 0 ? 'In Use' : 'Exhausted'
}

/**
 * Where an Archived container was, in one line: "Micronix plate Plate 9, position B03".
 * The Location path is shown separately.
 */
export function describeLastPlacement(placement: ContainerLastPlacementWire): string {
  const collection = placement.collectionName
    ? `${COLLECTION_TYPE_LABELS[placement.collectionType]} ${placement.collectionName}`
    : `A ${COLLECTION_TYPE_LABELS[placement.collectionType].toLowerCase()}`
  return placement.position ? `${collection}, position ${placement.position}` : collection
}
