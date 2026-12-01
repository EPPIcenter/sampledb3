import {
  ARCHIVE_REASONS,
  type ArchiveReason,
  type BulkArchiveContainer,
  type BulkArchiveProblemCode,
} from '@sampledb/contract'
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

/** Display labels for typed Containers in bulk archive tables. */
export const CONTAINER_TYPE_LABELS: Record<BulkArchiveContainer['containerType'], string> = {
  micronix_tube: 'Micronix tube',
  cryovial_tube: 'Cryovial tube',
  static_well: 'Static well',
  paper: 'Paper',
}

/** Short badges for why a selected item will be skipped in a bulk archive. */
export const BULK_ARCHIVE_PROBLEM_LABELS: Record<BulkArchiveProblemCode, string> = {
  unknown_barcode: 'Unknown barcode',
  ambiguous_barcode: 'Ambiguous barcode',
  already_archived: 'Already archived',
  not_found: 'Not found',
  untyped: 'Untyped',
}

const PASTED_BARCODE_HEADERS = new Set(['barcode', 'container_barcode', 'container barcode'])

/** Trim and deduplicate barcodes case-insensitively, keeping first-seen order and casing. */
export function deduplicateBarcodes(barcodes: readonly string[]): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of barcodes) {
    const trimmed = raw.trim().replace(/^"(.*)"$/, '$1').trim()
    if (!trimmed) continue
    const folded = trimmed.toLowerCase()
    if (seen.has(folded)) continue
    seen.add(folded)
    unique.push(trimmed)
  }
  return unique
}

/**
 * Split newline-, comma-, semicolon-, or tab-separated pasted barcodes into a deduplicated list.
 * Drops a leading CSV header token ("barcode", "container_barcode", "container barcode") when present.
 */
export function parsePastedBarcodes(text: string): string[] {
  const tokens = text
    .split(/[\r\n,;\t]+/)
    .map((token) => token.trim().replace(/^"(.*)"$/, '$1').trim())
    .filter((token) => token.length > 0)
  if (tokens.length > 0 && PASTED_BARCODE_HEADERS.has(tokens[0].toLowerCase())) {
    tokens.shift()
  }
  return deduplicateBarcodes(tokens)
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
