import type { Database } from '../../db/client'
import { storageContainer, micronixTube, cryovialTube, micronixPlate, cryovialBox } from '../../db/schema'
import { eq, sql } from 'drizzle-orm'
import {
  resolveContainerPlacements,
  type ContainerPlacement,
  type KnownContainerPlacement,
} from '../container-placement'
import type { SearchResult } from './types'
import { likeContains } from '../sql-like'

type ContainerSearchRow = {
  id: number
  title: string
  barcode?: string | null
  position?: string | null
  collectionLabel: 'Plate' | 'Box'
  collectionName?: string | null
  /** Null for an Archived container (ADR 0015). */
  collectionId: number | null
  archivedAt?: string | null
  archivedFromCollectionName?: string | null
  archivedFromPosition?: string | null
  data: unknown
  idLookup?: boolean
}

function isKnownPlacement(
  placement: ContainerPlacement | undefined,
): placement is KnownContainerPlacement {
  // An unknown-type Container and an Archived container have no Collection.
  return placement?.collection != null
}

/** The Collection a row names when its placement is not known: its id, or `none` when it has no Collection. */
function fallbackCollectionName(row: ContainerSearchRow): string {
  return row.collectionId != null ? String(row.collectionId) : 'none'
}

function buildArchivedSearchSubtitle(row: ContainerSearchRow): string {
  const parts = ['Archived']
  if (row.idLookup && row.barcode) {
    parts.push(`Barcode: ${row.barcode}`)
  }
  if (row.archivedFromCollectionName) {
    const lastCollection = row.archivedFromPosition
      ? `Last in ${row.archivedFromCollectionName} (${row.archivedFromPosition})`
      : `Last in ${row.archivedFromCollectionName}`
    parts.push(lastCollection)
  }
  return parts.join(' • ')
}

function buildContainerSearchSubtitle(
  row: ContainerSearchRow,
  placement: ContainerPlacement | undefined,
): string {
  if (row.archivedAt != null) {
    return buildArchivedSearchSubtitle(row)
  }

  const known = isKnownPlacement(placement) ? placement : undefined

  if (row.idLookup) {
    if (row.barcode) {
      return known?.locationPath
        ? `Barcode: ${row.barcode} • ${known.locationPath}`
        : `Barcode: ${row.barcode}`
    }

    if (known?.collection) {
      const base = `${row.collectionLabel}: ${known.collection.name}`
      return known.locationPath ? `${base} • ${known.locationPath}` : base
    }

    return `${row.collectionLabel}: ${fallbackCollectionName(row)}`
  }

  const collectionName = known?.collection.name ?? row.collectionName ?? fallbackCollectionName(row)
  const position = known?.collection.position ?? row.position ?? 'N/A'
  let subtitle = `${row.collectionLabel}: ${collectionName}, Position: ${position}`

  if (known?.locationPath) {
    subtitle = `${subtitle} • ${known.locationPath}`
  }

  return subtitle
}

function toSearchResult(row: ContainerSearchRow, placement: ContainerPlacement | undefined): SearchResult {
  const known = isKnownPlacement(placement) ? placement : undefined

  return {
    type: 'container',
    id: row.id,
    title: row.title,
    subtitle: buildContainerSearchSubtitle(row, placement),
    url: `/containers/${row.id}`,
    locationId: known?.location?.id ?? null,
    locationPath: known?.locationPath ?? known?.location?.path,
    ...(row.archivedAt != null ? { archived: true } : {}),
    data: row.data,
  }
}

/** Search containers by barcode or numeric container id. */
export async function searchContainers(database: Database, query: string): Promise<SearchResult[]> {
  const rows: ContainerSearchRow[] = []

  const micronixTubes = await database
    .select({
      id: micronixTube.id,
      barcode: micronixTube.barcode,
      position: micronixTube.position,
      plateId: micronixTube.collectionId,
      plateName: micronixPlate.name,
      archivedAt: storageContainer.archivedAt,
      archivedFromCollectionName: storageContainer.archivedFromCollectionName,
      archivedFromPosition: storageContainer.archivedFromPosition,
      type: sql<string>`'micronix_tube'`.as('type'),
    })
    .from(micronixTube)
    .innerJoin(storageContainer, eq(micronixTube.id, storageContainer.id))
    .leftJoin(micronixPlate, eq(micronixTube.collectionId, micronixPlate.id))
    .where(likeContains(micronixTube.barcode, query))
    .limit(10)

  for (const tube of micronixTubes) {
    rows.push({
      id: tube.id,
      title: `Micronix Tube: ${tube.barcode}`,
      barcode: tube.barcode,
      position: tube.position,
      collectionLabel: 'Plate',
      collectionName: tube.plateName,
      collectionId: tube.plateId,
      archivedAt: tube.archivedAt,
      archivedFromCollectionName: tube.archivedFromCollectionName,
      archivedFromPosition: tube.archivedFromPosition,
      data: tube,
    })
  }

  const cryovialTubes = await database
    .select({
      id: cryovialTube.id,
      barcode: cryovialTube.barcode,
      position: cryovialTube.position,
      boxId: cryovialTube.collectionId,
      boxName: cryovialBox.name,
      archivedAt: storageContainer.archivedAt,
      archivedFromCollectionName: storageContainer.archivedFromCollectionName,
      archivedFromPosition: storageContainer.archivedFromPosition,
      type: sql<string>`'cryovial_tube'`.as('type'),
    })
    .from(cryovialTube)
    .innerJoin(storageContainer, eq(cryovialTube.id, storageContainer.id))
    .leftJoin(cryovialBox, eq(cryovialTube.collectionId, cryovialBox.id))
    .where(likeContains(cryovialTube.barcode, query))
    .limit(10)

  for (const tube of cryovialTubes) {
    rows.push({
      id: tube.id,
      title: `Cryovial Tube: ${tube.barcode || 'No barcode'}`,
      barcode: tube.barcode,
      position: tube.position,
      collectionLabel: 'Box',
      collectionName: tube.boxName,
      collectionId: tube.boxId,
      archivedAt: tube.archivedAt,
      archivedFromCollectionName: tube.archivedFromCollectionName,
      archivedFromPosition: tube.archivedFromPosition,
      data: tube,
    })
  }

  const queryNum = parseInt(query)
  if (!isNaN(queryNum)) {
    const micronixById = await database
      .select({
        tube: micronixTube,
        archivedAt: storageContainer.archivedAt,
        archivedFromCollectionName: storageContainer.archivedFromCollectionName,
        archivedFromPosition: storageContainer.archivedFromPosition,
      })
      .from(micronixTube)
      .innerJoin(storageContainer, eq(micronixTube.id, storageContainer.id))
      .where(eq(micronixTube.id, queryNum))
      .limit(1)

    if (micronixById.length > 0) {
      const { tube, archivedAt, archivedFromCollectionName, archivedFromPosition } = micronixById[0]
      rows.push({
        id: tube.id,
        title: `Micronix Tube #${tube.id}`,
        barcode: tube.barcode,
        collectionLabel: 'Plate',
        collectionId: tube.collectionId,
        archivedAt,
        archivedFromCollectionName,
        archivedFromPosition,
        data: tube,
        idLookup: true,
      })
    } else {
      const cryovialById = await database
        .select({
          tube: cryovialTube,
          archivedAt: storageContainer.archivedAt,
          archivedFromCollectionName: storageContainer.archivedFromCollectionName,
          archivedFromPosition: storageContainer.archivedFromPosition,
        })
        .from(cryovialTube)
        .innerJoin(storageContainer, eq(cryovialTube.id, storageContainer.id))
        .where(eq(cryovialTube.id, queryNum))
        .limit(1)

      if (cryovialById.length > 0) {
        const { tube, archivedAt, archivedFromCollectionName, archivedFromPosition } = cryovialById[0]
        rows.push({
          id: tube.id,
          title: `Cryovial Tube #${tube.id}`,
          barcode: tube.barcode,
          collectionLabel: 'Box',
          collectionId: tube.collectionId,
          archivedAt,
          archivedFromCollectionName,
          archivedFromPosition,
          data: tube,
          idLookup: true,
        })
      }
    }
  }

  if (rows.length === 0) {
    return []
  }

  const placementMap = await resolveContainerPlacements(
    database,
    rows.map((row) => row.id),
  )

  return rows.map((row) => toSearchResult(row, placementMap.get(row.id)))
}
