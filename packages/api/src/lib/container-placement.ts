import type { Database } from '../db/client'
import {
  micronixPlate,
  micronixTube,
  cryovialBox,
  cryovialTube,
  box,
  bag,
  paper,
  sheet,
  staticWell,
  location,
} from '../db/schema'
import { eq, inArray } from 'drizzle-orm'

/** Every Container type, in display order. `'unknown'` is a Container with no subtype row. */
export const CONTAINER_SUBTYPES = ['micronix_tube', 'cryovial_tube', 'paper', 'static_well', 'unknown'] as const

export type ContainerSubtype = (typeof CONTAINER_SUBTYPES)[number]

export type CollectionType = 'micronix_plate' | 'cryovial_box' | 'sheet'

export type ParentCollectionType = 'box' | 'bag'

export type ContainerPlacementCollection = {
  type: CollectionType
  id: number
  name: string
  position?: string | null
}

export type ContainerPlacementLocation = {
  id: number
  name: string
  path: string
}

export type ContainerPlacementParentCollection = {
  type: ParentCollectionType
  id: number
  name: string
}

export type KnownContainerSubtype = Exclude<ContainerSubtype, 'unknown'>

/** A typed Container in a Collection. */
export type KnownContainerPlacement = {
  containerType: KnownContainerSubtype
  collection: ContainerPlacementCollection
  location: ContainerPlacementLocation | null
  parentCollection: ContainerPlacementParentCollection | null
  locationPath?: string
}

/**
 * A typed Container with no Collection: an Archived container (ADR 0015). Its subtype row keeps its
 * identifier but has no Collection, Grid position, or Location. The last-known placement lives in
 * the archive snapshot on storage_container, not here.
 */
export type ArchivedContainerPlacement = {
  containerType: KnownContainerSubtype
  collection: null
  location: null
  parentCollection: null
  locationPath?: undefined
}

/** A Container with no subtype row. */
export type UnknownContainerPlacement = {
  containerType: 'unknown'
  collection: null
  location: null
  parentCollection: null
  locationPath?: undefined
}

export type ContainerPlacement = KnownContainerPlacement | ArchivedContainerPlacement | UnknownContainerPlacement

export type MicronixSubtypeDetails = {
  barcode: string | null
  position: string | null
  plateId: number | null
  plateName: string | null
  locationId: number | null
}

export type CryovialSubtypeDetails = {
  barcode: string | null
  position: string | null
  boxId: number | null
  boxName: string | null
  locationId: number | null
}

export type PaperSubtypeDetails = {
  sublabel: string | null
  sheetId: number | null
  sheetName: string | null
  boxId: number | null
  bagId: number | null
}

export type StaticWellSubtypeDetails = {
  position: string | null
  plateId: number | null
  plateName: string | null
  locationId: number | null
}

export type ContainerSubtypeMaps = {
  micronixById: Map<number, MicronixSubtypeDetails>
  cryovialById: Map<number, CryovialSubtypeDetails>
  paperById: Map<number, PaperSubtypeDetails>
  staticWellById: Map<number, StaticWellSubtypeDetails>
}

export type ResolvedContainerPlacementBundle = {
  placements: Map<number, ContainerPlacement>
  subtypes: ContainerSubtypeMaps
}

type LocationPathInput = {
  path?: string | null
  locationPath?: string | null
  name?: string | null
  locationName?: string | null
} | null | undefined

/** Format a location path with optional parent collection name (box, bag, plate). */
export function formatLocationPath(loc: LocationPathInput, parentName?: string): string | undefined {
  if (!loc) return parentName || undefined
  const path = loc.path ?? loc.locationPath
  const name = loc.name ?? loc.locationName
  if (path) {
    return parentName ? `${path} → ${parentName}` : path
  }
  if (name) {
    return parentName ? `${name} → ${parentName}` : name
  }
  return parentName || undefined
}

export const UNKNOWN_CONTAINER_PLACEMENT: UnknownContainerPlacement = {
  containerType: 'unknown',
  collection: null,
  location: null,
  parentCollection: null,
}

function toLocationFields(row: {
  locationId?: number | null
  locationPath?: string | null
  locationName?: string | null
}): ContainerPlacementLocation | null {
  if (!row.locationId) return null
  const name = row.locationName ?? ''
  const path = row.locationPath ?? name
  return { id: row.locationId, name, path }
}

function isUnknownPlacement(placement: ContainerPlacement): placement is UnknownContainerPlacement {
  return placement.containerType === 'unknown'
}

function archivedPlacement(containerType: KnownContainerSubtype): ArchivedContainerPlacement {
  return { containerType, collection: null, location: null, parentCollection: null }
}

function setPlacementIfUnset(
  map: Map<number, ContainerPlacement>,
  id: number,
  placement: KnownContainerPlacement | ArchivedContainerPlacement,
) {
  const current = map.get(id)
  if (current && !isUnknownPlacement(current)) return
  map.set(id, placement)
}

/** Resolve container type, collection, position, and location for storage container ids. */
export async function resolveContainerPlacements(
  database: Database,
  containerIds: number[],
): Promise<Map<number, ContainerPlacement>> {
  const placementMap = new Map<number, ContainerPlacement>()
  if (containerIds.length === 0) {
    return placementMap
  }

  for (const id of containerIds) {
    placementMap.set(id, { ...UNKNOWN_CONTAINER_PLACEMENT })
  }

  const [micronixTubesList, cryovialTubesList, papersList, staticWellsList] = await Promise.all([
    database
      .select({
        id: micronixTube.id,
        collectionId: micronixTube.collectionId,
        position: micronixTube.position,
        collectionName: micronixPlate.name,
        locationPath: location.path,
        locationName: location.name,
        locationId: location.id,
      })
      .from(micronixTube)
      .leftJoin(micronixPlate, eq(micronixTube.collectionId, micronixPlate.id))
      .leftJoin(location, eq(micronixPlate.locationId, location.id))
      .where(inArray(micronixTube.id, containerIds)),
    database
      .select({
        id: cryovialTube.id,
        collectionId: cryovialTube.collectionId,
        position: cryovialTube.position,
        collectionName: cryovialBox.name,
        locationPath: location.path,
        locationName: location.name,
        locationId: location.id,
      })
      .from(cryovialTube)
      .leftJoin(cryovialBox, eq(cryovialTube.collectionId, cryovialBox.id))
      .leftJoin(location, eq(cryovialBox.locationId, location.id))
      .where(inArray(cryovialTube.id, containerIds)),
    database
      .select({
        id: paper.id,
        sheetId: paper.sheetId,
        collectionName: sheet.name,
        boxId: sheet.boxId,
        bagId: sheet.bagId,
      })
      .from(paper)
      .leftJoin(sheet, eq(paper.sheetId, sheet.id))
      .where(inArray(paper.id, containerIds)),
    database
      .select({
        id: staticWell.id,
        collectionId: staticWell.collectionId,
        position: staticWell.position,
        collectionName: micronixPlate.name,
        locationPath: location.path,
        locationName: location.name,
        locationId: location.id,
      })
      .from(staticWell)
      .leftJoin(micronixPlate, eq(staticWell.collectionId, micronixPlate.id))
      .leftJoin(location, eq(micronixPlate.locationId, location.id))
      .where(inArray(staticWell.id, containerIds)),
  ])

  for (const tube of micronixTubesList) {
    if (tube.collectionId == null) {
      setPlacementIfUnset(placementMap, tube.id, archivedPlacement('micronix_tube'))
      continue
    }
    const locationPath = formatLocationPath(tube)
    setPlacementIfUnset(placementMap, tube.id, {
      containerType: 'micronix_tube',
      collection: {
        type: 'micronix_plate',
        id: tube.collectionId,
        name: tube.collectionName || 'Unknown',
        position: tube.position ?? null,
      },
      location: toLocationFields(tube),
      parentCollection: null,
      locationPath,
    })
  }

  for (const tube of cryovialTubesList) {
    if (tube.collectionId == null) {
      setPlacementIfUnset(placementMap, tube.id, archivedPlacement('cryovial_tube'))
      continue
    }
    const locationPath = formatLocationPath(tube)
    setPlacementIfUnset(placementMap, tube.id, {
      containerType: 'cryovial_tube',
      collection: {
        type: 'cryovial_box',
        id: tube.collectionId,
        name: tube.collectionName || 'Unknown',
        position: tube.position ?? null,
      },
      location: toLocationFields(tube),
      parentCollection: null,
      locationPath,
    })
  }

  const boxIds = [...new Set(papersList.map((p) => p.boxId).filter((id): id is number => id != null))]
  const bagIds = [...new Set(papersList.map((p) => p.bagId).filter((id): id is number => id != null))]

  const [boxesWithLocation, bagsWithLocation] = await Promise.all([
    boxIds.length > 0
      ? database
          .select({
            boxId: box.id,
            boxName: box.name,
            locationPath: location.path,
            locationName: location.name,
            locationId: location.id,
          })
          .from(box)
          .leftJoin(location, eq(box.locationId, location.id))
          .where(inArray(box.id, boxIds))
      : [],
    bagIds.length > 0
      ? database
          .select({
            bagId: bag.id,
            bagName: bag.name,
            locationPath: location.path,
            locationName: location.name,
            locationId: location.id,
          })
          .from(bag)
          .leftJoin(location, eq(bag.locationId, location.id))
          .where(inArray(bag.id, bagIds))
      : [],
  ])

  const boxLocationById = new Map(boxesWithLocation.map((row) => [row.boxId, row]))
  const bagLocationById = new Map(bagsWithLocation.map((row) => [row.bagId, row]))

  for (const p of papersList) {
    if (p.sheetId == null) {
      setPlacementIfUnset(placementMap, p.id, archivedPlacement('paper'))
      continue
    }
    let locationPath: string | undefined
    let locationFields: ContainerPlacementLocation | null = null
    let parentCollection: ContainerPlacementParentCollection | null = null

    if (p.boxId) {
      const parent = boxLocationById.get(p.boxId)
      if (parent) {
        locationPath = formatLocationPath(parent, parent.boxName)
        locationFields = toLocationFields(parent)
        parentCollection = { type: 'box', id: p.boxId, name: parent.boxName }
      }
    } else if (p.bagId) {
      const parent = bagLocationById.get(p.bagId)
      if (parent) {
        locationPath = formatLocationPath(parent, parent.bagName)
        locationFields = toLocationFields(parent)
        parentCollection = { type: 'bag', id: p.bagId, name: parent.bagName }
      }
    }

    setPlacementIfUnset(placementMap, p.id, {
      containerType: 'paper',
      collection: {
        type: 'sheet',
        id: p.sheetId,
        name: p.collectionName || 'Unknown',
      },
      location: locationFields,
      parentCollection,
      locationPath,
    })
  }

  for (const well of staticWellsList) {
    if (well.collectionId == null) {
      setPlacementIfUnset(placementMap, well.id, archivedPlacement('static_well'))
      continue
    }
    const locationPath = formatLocationPath(well)
    setPlacementIfUnset(placementMap, well.id, {
      containerType: 'static_well',
      collection: {
        type: 'micronix_plate',
        id: well.collectionId,
        name: well.collectionName || 'Unknown',
        position: well.position ?? null,
      },
      location: toLocationFields(well),
      parentCollection: null,
      locationPath,
    })
  }

  return placementMap
}

/** Subtype-specific rows (barcodes, parent collection ids) for container detail enrichment. */
export async function resolveContainerSubtypeDetails(
  database: Database,
  containerIds: number[],
): Promise<ContainerSubtypeMaps> {
  const micronixById = new Map<number, MicronixSubtypeDetails>()
  const cryovialById = new Map<number, CryovialSubtypeDetails>()
  const paperById = new Map<number, PaperSubtypeDetails>()
  const staticWellById = new Map<number, StaticWellSubtypeDetails>()

  if (containerIds.length === 0) {
    return { micronixById, cryovialById, paperById, staticWellById }
  }

  const [micronixRows, cryovialRows, paperRows, staticWellRows] = await Promise.all([
    database
      .select({
        id: micronixTube.id,
        barcode: micronixTube.barcode,
        position: micronixTube.position,
        plateId: micronixPlate.id,
        plateName: micronixPlate.name,
        locationId: micronixPlate.locationId,
      })
      .from(micronixTube)
      .leftJoin(micronixPlate, eq(micronixTube.collectionId, micronixPlate.id))
      .where(inArray(micronixTube.id, containerIds)),
    database
      .select({
        id: cryovialTube.id,
        barcode: cryovialTube.barcode,
        position: cryovialTube.position,
        boxId: cryovialBox.id,
        boxName: cryovialBox.name,
        locationId: cryovialBox.locationId,
      })
      .from(cryovialTube)
      .leftJoin(cryovialBox, eq(cryovialTube.collectionId, cryovialBox.id))
      .where(inArray(cryovialTube.id, containerIds)),
    database
      .select({
        id: paper.id,
        sublabel: paper.sublabel,
        sheetId: sheet.id,
        sheetName: sheet.name,
        boxId: sheet.boxId,
        bagId: sheet.bagId,
      })
      .from(paper)
      .leftJoin(sheet, eq(paper.sheetId, sheet.id))
      .where(inArray(paper.id, containerIds)),
    database
      .select({
        id: staticWell.id,
        position: staticWell.position,
        plateId: micronixPlate.id,
        plateName: micronixPlate.name,
        locationId: micronixPlate.locationId,
      })
      .from(staticWell)
      .leftJoin(micronixPlate, eq(staticWell.collectionId, micronixPlate.id))
      .where(inArray(staticWell.id, containerIds)),
  ])

  for (const row of micronixRows) {
    micronixById.set(row.id, {
      barcode: row.barcode,
      position: row.position,
      plateId: row.plateId,
      plateName: row.plateName,
      locationId: row.locationId,
    })
  }

  for (const row of cryovialRows) {
    cryovialById.set(row.id, {
      barcode: row.barcode,
      position: row.position,
      boxId: row.boxId,
      boxName: row.boxName,
      locationId: row.locationId,
    })
  }

  for (const row of paperRows) {
    paperById.set(row.id, {
      sublabel: row.sublabel,
      sheetId: row.sheetId,
      sheetName: row.sheetName,
      boxId: row.boxId,
      bagId: row.bagId,
    })
  }

  for (const row of staticWellRows) {
    staticWellById.set(row.id, {
      position: row.position,
      plateId: row.plateId,
      plateName: row.plateName,
      locationId: row.locationId,
    })
  }

  return { micronixById, cryovialById, paperById, staticWellById }
}

/** Placement + subtype data for container detail reads (single entry point). */
export async function resolveContainerPlacementBundle(
  database: Database,
  containerIds: number[],
): Promise<ResolvedContainerPlacementBundle> {
  const [placements, subtypes] = await Promise.all([
    resolveContainerPlacements(database, containerIds),
    resolveContainerSubtypeDetails(database, containerIds),
  ])
  return { placements, subtypes }
}

const PLACEMENT_BATCH_SIZE = 500

/** Container subtype lookup derived from resolveContainerPlacements (chunked for SQLite limits). */
export async function resolveContainerTypes(
  database: Database,
  containerIds: number[],
): Promise<Map<number, ContainerSubtype>> {
  const typeMap = new Map<number, ContainerSubtype>()
  if (containerIds.length === 0) {
    return typeMap
  }

  for (let i = 0; i < containerIds.length; i += PLACEMENT_BATCH_SIZE) {
    const chunk = containerIds.slice(i, i + PLACEMENT_BATCH_SIZE)
    const placements = await resolveContainerPlacements(database, chunk)
    for (const [id, placement] of placements) {
      typeMap.set(id, placement.containerType)
    }
  }

  return typeMap
}
