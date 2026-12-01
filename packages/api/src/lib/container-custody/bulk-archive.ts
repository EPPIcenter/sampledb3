import { eq, inArray, sql } from 'drizzle-orm'
import type {
  ArchiveReason,
  BulkArchiveContainer,
  BulkArchivePreview,
  BulkArchiveProblem,
  BulkArchiveResult,
  BulkArchiveSelection,
  BulkArchiveSourceCollection,
} from '@sampledb/contract'
import type { Database } from '../../db/client'
import {
  cryovialBox,
  cryovialTube,
  micronixPlate,
  micronixTube,
  paper,
  sheet,
  staticWell,
  storageContainer,
  type StorageContainer,
} from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { capCollectionRefs, recordActivity, type ActivityTarget } from '../activity'
import { partitionCryovialBoxContainers, partitionPlateContainers } from '../collections/unplaced-containers'
import { resolveContainerPlacementBundle, type KnownContainerSubtype } from '../container-placement'
import { utcNow } from '../datetime'
import { ConflictError, NotFoundError } from '../error-handler'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../sql-helpers'
import {
  archiveSnapshotColumns,
  containerIdentifier,
  detachFromCollection,
  type TypedContainerPlacement,
} from './archive-snapshot'

export type BulkArchivePreviewInput = {
  selection: BulkArchiveSelection
}

export type BulkArchiveInput = {
  selection: BulkArchiveSelection
  reason?: ArchiveReason
  /** Set remaining quantity to zero on every archived Container. */
  zeroRemainingQuantity?: boolean
  /** Recorded as `archived_by` and `updated_by`. */
  userId?: number
}

/** Order the Activity summary lists Container types in. */
const CONTAINER_TYPE_ORDER: readonly KnownContainerSubtype[] = ['micronix_tube', 'cryovial_tube', 'static_well', 'paper']

type ArchivableContainer = {
  row: StorageContainer
  placement: TypedContainerPlacement
  wire: BulkArchiveContainer
}

type ResolvedSelection = {
  selectedCount: number
  archivable: ArchivableContainer[]
  problems: BulkArchiveProblem[]
}

type SelectionItem =
  | { kind: 'container'; containerId: number }
  | { kind: 'problem'; problem: BulkArchiveProblem }

/** How many matching tube ids an ambiguous-barcode problem lists before summarising the rest. */
const AMBIGUOUS_ID_PREVIEW_LIMIT = 5

/**
 * Resolve trimmed, deduplicated tube barcodes (micronix and cryovial, case-insensitive) into
 * either a single Container id or a per-barcode problem, preserving first-seen input order.
 * Paper sublabels are intentionally ignored.
 */
async function resolveBarcodeSelection(database: Database, rawBarcodes: readonly string[]): Promise<SelectionItem[]> {
  const uniqueBarcodes: Array<{ display: string; folded: string }> = []
  const seenFolded = new Set<string>()
  for (const raw of rawBarcodes) {
    const display = raw.trim()
    if (!display) continue
    const folded = display.toLowerCase()
    if (seenFolded.has(folded)) continue
    seenFolded.add(folded)
    uniqueBarcodes.push({ display, folded })
  }

  const matchesByFolded = new Map<string, number[]>()
  const addMatch = (rawBarcode: string | null, id: number) => {
    if (rawBarcode == null) return
    const folded = rawBarcode.trim().toLowerCase()
    const existing = matchesByFolded.get(folded)
    if (existing) existing.push(id)
    else matchesByFolded.set(folded, [id])
  }

  const foldedValues = uniqueBarcodes.map((entry) => entry.folded)
  for (const chunk of chunkArray(foldedValues, SQL_IN_CHUNK_SIZE)) {
    const [micronixMatches, cryovialMatches] = await Promise.all([
      database
        .select({ id: micronixTube.id, barcode: micronixTube.barcode })
        .from(micronixTube)
        .where(inArray(sql`lower(trim(${micronixTube.barcode}))`, chunk)),
      database
        .select({ id: cryovialTube.id, barcode: cryovialTube.barcode })
        .from(cryovialTube)
        .where(inArray(sql`lower(trim(${cryovialTube.barcode}))`, chunk)),
    ])
    for (const row of micronixMatches) addMatch(row.barcode, row.id)
    for (const row of cryovialMatches) addMatch(row.barcode, row.id)
  }

  return uniqueBarcodes.map(({ display, folded }): SelectionItem => {
    const matchedIds = (matchesByFolded.get(folded) ?? []).sort((a, b) => a - b)
    if (matchedIds.length === 0) {
      return {
        kind: 'problem',
        problem: {
          code: 'unknown_barcode',
          identifier: display,
          message: `No tube found with barcode ${display}`,
        },
      }
    }
    if (matchedIds.length > 1) {
      const listed = matchedIds
        .slice(0, AMBIGUOUS_ID_PREVIEW_LIMIT)
        .map((id) => `#${id}`)
        .join(', ')
      const more = matchedIds.length > AMBIGUOUS_ID_PREVIEW_LIMIT ? `, and ${matchedIds.length - AMBIGUOUS_ID_PREVIEW_LIMIT} more` : ''
      return {
        kind: 'problem',
        problem: {
          code: 'ambiguous_barcode',
          identifier: display,
          message: `Barcode ${display} matches ${matchedIds.length} tubes (${listed}${more}); archive the right one from its Collection instead`,
        },
      }
    }
    return { kind: 'container', containerId: matchedIds[0] }
  })
}

/** The Container ids a Collection selection names, after checking the Collection exists. */
async function collectionContainerIds(
  database: Database,
  { type, id, scope }: Extract<BulkArchiveSelection, { kind: 'collection' }>['collection'],
): Promise<number[]> {
  switch (type) {
    case 'micronix_plate': {
      const plate = await database.select({ id: micronixPlate.id }).from(micronixPlate).where(eq(micronixPlate.id, id)).get()
      if (!plate) throw new NotFoundError('Micronix plate', id)
      // Tubes before static wells, as the plate page partitions them.
      const [tubes, wells] = await Promise.all([
        database.select({ id: micronixTube.id, position: micronixTube.position }).from(micronixTube).where(eq(micronixTube.collectionId, id)),
        database.select({ id: staticWell.id, position: staticWell.position }).from(staticWell).where(eq(staticWell.collectionId, id)),
      ])
      const entries = [...tubes, ...wells]
      return (scope === 'unplaced' ? partitionPlateContainers(entries).unplaced : entries).map((entry) => entry.id)
    }
    case 'cryovial_box': {
      const box = await database.select({ id: cryovialBox.id }).from(cryovialBox).where(eq(cryovialBox.id, id)).get()
      if (!box) throw new NotFoundError('Cryovial box', id)
      const tubes = await database
        .select({ id: cryovialTube.id, position: cryovialTube.position })
        .from(cryovialTube)
        .where(eq(cryovialTube.collectionId, id))
      return (scope === 'unplaced' ? partitionCryovialBoxContainers(tubes).unplaced : tubes).map((entry) => entry.id)
    }
    case 'sheet': {
      const found = await database.select({ id: sheet.id }).from(sheet).where(eq(sheet.id, id)).get()
      if (!found) throw new NotFoundError('Sheet', id)
      // The contract refuses `unplaced` for a Sheet, which has no grid.
      const papers = await database.select({ id: paper.id }).from(paper).where(eq(paper.sheetId, id))
      return papers.map((entry) => entry.id)
    }
  }
}

/**
 * Resolve a selection to the Containers it would archive and the items it cannot, in selection order.
 * Reads only, so the preview and the archive see the same rules.
 */
async function resolveSelection(database: Database, selection: BulkArchiveSelection): Promise<ResolvedSelection> {
  const items: SelectionItem[] =
    selection.kind === 'containers'
      ? [...new Set(selection.containerIds)].map((containerId): SelectionItem => ({ kind: 'container', containerId }))
      : selection.kind === 'collection'
        ? (await collectionContainerIds(database, selection.collection))
            .sort((a, b) => a - b)
            .map((containerId): SelectionItem => ({ kind: 'container', containerId }))
        : await resolveBarcodeSelection(database, selection.barcodes)

  const archivable: ArchivableContainer[] = []
  const problems: BulkArchiveProblem[] = []
  for (const chunk of chunkArray(items, SQL_IN_CHUNK_SIZE)) {
    const chunkIds = chunk
      .filter((item): item is Extract<SelectionItem, { kind: 'container' }> => item.kind === 'container')
      .map((item) => item.containerId)

    const rowsById = new Map<number, StorageContainer>()
    if (chunkIds.length > 0) {
      for (const row of await database.select().from(storageContainer).where(inArray(storageContainer.id, chunkIds))) {
        rowsById.set(row.id, row)
      }
    }
    const existingIds = chunkIds.filter((id) => rowsById.has(id))
    const { placements, subtypes } =
      existingIds.length > 0
        ? await resolveContainerPlacementBundle(database, existingIds)
        : {
            placements: new Map(),
            subtypes: {
              micronixById: new Map(),
              cryovialById: new Map(),
              paperById: new Map(),
              staticWellById: new Map(),
            },
          }

    for (const item of chunk) {
      if (item.kind === 'problem') {
        problems.push(item.problem)
        continue
      }
      const id = item.containerId
      const row = rowsById.get(id)
      if (!row) {
        problems.push({ code: 'not_found', containerId: id, message: `Container ${id} not found` })
        continue
      }
      const placement = placements.get(id)
      if (!placement || placement.containerType === 'unknown') {
        problems.push({
          code: 'untyped',
          containerId: id,
          message: `Container ${id} has no type, so it has no Collection to archive it from`,
        })
        continue
      }
      const identifier = containerIdentifier(id, placement.containerType, subtypes)
      if (row.archivedAt != null) {
        problems.push({
          code: 'already_archived',
          containerId: id,
          ...(identifier ? { identifier } : {}),
          message: `${identifier ?? `Container ${id}`} is already archived`,
        })
        continue
      }
      const collection = placement.collection
      archivable.push({
        row,
        placement,
        wire: {
          id,
          containerType: placement.containerType,
          ...(identifier ? { identifier } : {}),
          ...(collection ? { collection: { type: collection.type, id: collection.id, name: collection.name } } : {}),
          ...(collection?.position ? { position: collection.position } : {}),
        },
      })
    }
  }

  return { selectedCount: items.length, archivable, problems }
}

/** Each source Collection once, in first-seen order, with how many selected Containers leave it. */
function sourceCollectionsOf(archivable: readonly ArchivableContainer[]): BulkArchiveSourceCollection[] {
  const byKey = new Map<string, BulkArchiveSourceCollection>()
  for (const { wire } of archivable) {
    if (!wire.collection) continue
    const key = `${wire.collection.type}:${wire.collection.id}`
    const existing = byKey.get(key)
    if (existing) existing.count += 1
    else byKey.set(key, { ...wire.collection, count: 1 })
  }
  return [...byKey.values()]
}

/**
 * Preview a bulk archive (ADR 0015) without changing data: the Containers it would archive, the
 * Collections they leave, and the selected items it would skip. Throws NotFoundError when a selected
 * Collection does not exist.
 */
export async function previewBulkArchive(database: Database, { selection }: BulkArchivePreviewInput): Promise<BulkArchivePreview> {
  const { selectedCount, archivable, problems } = await resolveSelection(database, selection)
  return {
    selectedCount,
    archivableCount: archivable.length,
    containers: archivable.map((container) => container.wire),
    sourceCollections: sourceCollectionsOf(archivable),
    problems,
  }
}

/**
 * Archive every archivable Container a selection names (ADR 0015), in one transaction: each leaves
 * its Collection and Grid position with a last-placement snapshot, and one `container.archived`
 * Activity event records the counts and capped source Collections (never identifiers), linked to
 * every archived Container, its Specimen and each source Collection. Selected items that cannot be
 * archived (missing, already archived, untyped) are skipped and returned.
 *
 * Throws NotFoundError when a selected Collection does not exist and ConflictError when nothing in
 * the selection can be archived.
 */
export async function executeBulkArchive(database: Database, input: BulkArchiveInput): Promise<BulkArchiveResult> {
  const { selection, reason, zeroRemainingQuantity = false, userId } = input

  return withWriteTransaction(database, async (tx) => {
    const { archivable, problems } = await resolveSelection(tx, selection)
    if (archivable.length === 0) {
      throw new ConflictError('There are no Containers to archive in this selection', undefined, { skipped: problems })
    }

    const now = utcNow()
    const idsByType = new Map<KnownContainerSubtype, number[]>()
    let zeroedCount = 0
    for (const { row, placement } of archivable) {
      const zeroes = zeroRemainingQuantity && row.remainingQuantity !== 0
      if (zeroes) zeroedCount += 1
      await tx
        .update(storageContainer)
        .set({
          archivedAt: now,
          archivedBy: userId ?? null,
          archiveReason: reason ?? null,
          ...archiveSnapshotColumns(placement),
          ...(zeroes ? { remainingQuantity: 0 } : {}),
          lastUpdated: now,
          updatedBy: userId ?? null,
        })
        .where(eq(storageContainer.id, row.id))
      const ids = idsByType.get(placement.containerType) ?? []
      ids.push(row.id)
      idsByType.set(placement.containerType, ids)
    }
    for (const [containerType, ids] of idsByType) {
      await detachFromCollection(tx, containerType, ids)
    }

    const sourceCollections = sourceCollectionsOf(archivable)
    const capped = capCollectionRefs(sourceCollections.map(({ type, id, name }) => ({ type, id, name })))
    const singleSource = sourceCollections.length === 1 ? sourceCollections[0] : undefined
    const specimenIds = [...new Set(archivable.map(({ row }) => row.specimenId))]
    const targets: ActivityTarget[] = [
      ...archivable.map(({ row }): ActivityTarget => ({ entityType: 'container', entityId: row.id, relation: 'moved' })),
      ...sourceCollections.map(
        ({ type, id }): ActivityTarget => ({ entityType: type, entityId: id, relation: 'source_collection' }),
      ),
      ...specimenIds.map((id): ActivityTarget => ({ entityType: 'specimen', entityId: id, relation: 'specimen' })),
    ]
    await recordActivity(tx, {
      action: 'container.archived',
      targetType: singleSource ? singleSource.type : null,
      targetId: singleSource ? singleSource.id : null,
      targetLabel: singleSource ? singleSource.name : null,
      summary: {
        archivedCount: archivable.length,
        selection: selection.kind,
        ...(selection.kind === 'collection' ? { scope: selection.collection.scope } : {}),
        containerTypes: CONTAINER_TYPE_ORDER.filter((type) => idsByType.has(type)),
        ...(reason ? { reason } : {}),
        ...(zeroedCount > 0 ? { zeroedCount } : {}),
        ...(problems.length > 0 ? { skippedCount: problems.length } : {}),
        ...(capped.items.length > 0 ? { sourceCollections: capped.items } : {}),
        ...(capped.truncated ? { sourceCollectionsTotal: capped.totalCount, sourceCollectionsTruncated: true } : {}),
      },
      targets,
    })

    return { archivedCount: archivable.length, zeroedCount, sourceCollections, skipped: problems }
  })
}
