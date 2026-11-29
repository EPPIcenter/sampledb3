import { eq, inArray, or, sql } from 'drizzle-orm'
import type { Database } from '../../db/client'
import {
  micronixPlate,
  micronixTube,
  staticWell,
  cryovialBox,
  cryovialTube,
  box,
  bag,
  sheet,
  paper,
  location,
} from '../../db/schema'
import { formatLocationPath } from '../container-enrichment'
import { collectDescendantLocationIds } from '../locations/location-read'
import { likeContains } from '../sql-like'
import type { CollectionListAllEntry, CollectionListEntry, CollectionType } from './types'

function toLocationSummary(loc: typeof location.$inferSelect | null): CollectionListEntry['location'] {
  if (!loc) return null
  return { id: loc.id, path: formatLocationPath(loc) }
}

async function listMicronixPlates(database: Database): Promise<CollectionListEntry[]> {
  const platesData = await database
    .select({ plate: micronixPlate, location: location })
    .from(micronixPlate)
    .leftJoin(location, eq(micronixPlate.locationId, location.id))

  const plateIds = platesData.map((p) => p.plate.id)
  const [tubeCounts, wellCounts] =
    plateIds.length > 0
      ? await Promise.all([
          database
            .select({
              collectionId: micronixTube.collectionId,
              count: sql<number>`COUNT(*)`.as('count'),
            })
            .from(micronixTube)
            .where(inArray(micronixTube.collectionId, plateIds))
            .groupBy(micronixTube.collectionId),
          database
            .select({
              collectionId: staticWell.collectionId,
              count: sql<number>`COUNT(*)`.as('count'),
            })
            .from(staticWell)
            .where(inArray(staticWell.collectionId, plateIds))
            .groupBy(staticWell.collectionId),
        ])
      : [[], []]

  const tubeCountMap = new Map(tubeCounts.map((t) => [t.collectionId, t.count]))
  const wellCountMap = new Map(wellCounts.map((w) => [w.collectionId, w.count]))

  return platesData.map((r) => ({
    id: r.plate.id,
    name: r.plate.name,
    barcode: r.plate.barcode,
    locationId: r.plate.locationId,
    itemCount: (tubeCountMap.get(r.plate.id) || 0) + (wellCountMap.get(r.plate.id) || 0),
    location: toLocationSummary(r.location),
  }))
}

async function listCryovialBoxes(database: Database): Promise<CollectionListEntry[]> {
  const boxesData = await database
    .select({ box: cryovialBox, location: location })
    .from(cryovialBox)
    .leftJoin(location, eq(cryovialBox.locationId, location.id))

  const boxIds = boxesData.map((b) => b.box.id)
  const tubeCounts =
    boxIds.length > 0
      ? await database
          .select({
            collectionId: cryovialTube.collectionId,
            count: sql<number>`COUNT(*)`.as('count'),
          })
          .from(cryovialTube)
          .where(inArray(cryovialTube.collectionId, boxIds))
          .groupBy(cryovialTube.collectionId)
      : []

  const tubeCountMap = new Map(tubeCounts.map((t) => [t.collectionId, t.count]))

  return boxesData.map((r) => ({
    id: r.box.id,
    name: r.box.name,
    barcode: r.box.barcode,
    locationId: r.box.locationId,
    itemCount: tubeCountMap.get(r.box.id) || 0,
    location: toLocationSummary(r.location),
  }))
}

async function listGenericBoxes(database: Database): Promise<CollectionListEntry[]> {
  const boxesData = await database
    .select({ box: box, location: location })
    .from(box)
    .leftJoin(location, eq(box.locationId, location.id))

  const boxIds = boxesData.map((b) => b.box.id)
  const sheetCounts =
    boxIds.length > 0
      ? await database
          .select({
            boxId: sheet.boxId,
            count: sql<number>`COUNT(*)`.as('count'),
          })
          .from(sheet)
          .where(inArray(sheet.boxId, boxIds))
          .groupBy(sheet.boxId)
      : []

  const sheetCountMap = new Map(sheetCounts.map((s) => [s.boxId, s.count]))

  return boxesData.map((r) => ({
    id: r.box.id,
    name: r.box.name,
    barcode: null,
    locationId: r.box.locationId,
    itemCount: sheetCountMap.get(r.box.id) || 0,
    location: toLocationSummary(r.location),
  }))
}

async function listBags(database: Database): Promise<CollectionListEntry[]> {
  const bagsData = await database
    .select({ bag: bag, location: location })
    .from(bag)
    .leftJoin(location, eq(bag.locationId, location.id))

  const bagIds = bagsData.map((b) => b.bag.id)
  const sheetCounts =
    bagIds.length > 0
      ? await database
          .select({
            bagId: sheet.bagId,
            count: sql<number>`COUNT(*)`.as('count'),
          })
          .from(sheet)
          .where(inArray(sheet.bagId, bagIds))
          .groupBy(sheet.bagId)
      : []

  const sheetCountMap = new Map(sheetCounts.map((s) => [s.bagId, s.count]))

  return bagsData.map((r) => ({
    id: r.bag.id,
    name: r.bag.name,
    barcode: null,
    locationId: r.bag.locationId,
    itemCount: sheetCountMap.get(r.bag.id) || 0,
    location: toLocationSummary(r.location),
  }))
}

export async function listAllCollections(database: Database): Promise<CollectionListAllEntry[]> {
  const [plates, cryovialBoxes, boxes, bags] = await Promise.all([
    listMicronixPlates(database),
    listCryovialBoxes(database),
    listGenericBoxes(database),
    listBags(database),
  ])

  return [
    ...plates.map((p) => ({ ...p, type: 'micronix_plate' as const })),
    ...cryovialBoxes.map((b) => ({ ...b, type: 'cryovial_box' as const })),
    ...boxes.map((b) => ({ ...b, type: 'box' as const })),
    ...bags.map((b) => ({ ...b, type: 'bag' as const })),
  ]
}

export async function listCollectionsByType(database: Database, type: CollectionType) {
  switch (type) {
    case 'micronix_plate':
      return listMicronixPlates(database)
    case 'cryovial_box': {
      const boxes = await database
        .select({
          box: cryovialBox,
          location: location,
          tubeCount: sql<number>`(SELECT COUNT(*) FROM ${cryovialTube} WHERE ${cryovialTube.collectionId} = ${cryovialBox.id})`,
        })
        .from(cryovialBox)
        .leftJoin(location, eq(cryovialBox.locationId, location.id))
      return boxes.map((r) => ({
        id: r.box.id,
        name: r.box.name,
        barcode: r.box.barcode,
        locationId: r.box.locationId,
        itemCount: r.tubeCount || 0,
        location: toLocationSummary(r.location),
      }))
    }
    case 'box': {
      const boxes = await database
        .select({
          box: box,
          location: location,
          sheetCount: sql<number>`(SELECT COUNT(*) FROM ${sheet} WHERE ${sheet.boxId} = ${box.id})`,
        })
        .from(box)
        .leftJoin(location, eq(box.locationId, location.id))
      return boxes.map((r) => ({
        id: r.box.id,
        name: r.box.name,
        locationId: r.box.locationId,
        itemCount: r.sheetCount || 0,
        location: toLocationSummary(r.location),
      }))
    }
    case 'bag': {
      const bags = await database
        .select({
          bag: bag,
          location: location,
          sheetCount: sql<number>`(SELECT COUNT(*) FROM ${sheet} WHERE ${sheet.bagId} = ${bag.id})`,
        })
        .from(bag)
        .leftJoin(location, eq(bag.locationId, location.id))
      return bags.map((r) => ({
        id: r.bag.id,
        name: r.bag.name,
        locationId: r.bag.locationId,
        itemCount: r.sheetCount || 0,
        location: toLocationSummary(r.location),
      }))
    }
    case 'sheet': {
      const sheets = await database
        .select({
          sheet: sheet,
          paperCount: sql<number>`(SELECT COUNT(*) FROM ${paper} WHERE ${paper.sheetId} = ${sheet.id})`,
        })
        .from(sheet)
      return sheets.map((r) => ({
        id: r.sheet.id,
        name: r.sheet.name,
        itemCount: r.paperCount || 0,
      }))
    }
    default:
      return []
  }
}

export interface FindCollectionsOptions {
  query?: string
  type?: CollectionType
  locationId?: number
  page?: number
  limit?: number
}

export interface FoundCollectionEntry {
  id: number
  type: CollectionType
  name: string
  barcode?: string
  locationPath?: string
  parentCollection?: {
    type: 'box' | 'bag'
    id: number
    name: string
  }
  containerCount: number
  sheetCount?: number
  capacity?: number
}

export interface FindCollectionsResult {
  collections: FoundCollectionEntry[]
  pagination: {
    page: number
    limit: number
    total: number
    totalPages: number
    hasMore: boolean
  }
}

const DEFAULT_FIND_COLLECTIONS_LIMIT = 25
const MAX_FIND_COLLECTIONS_LIMIT = 50
const MICRONIX_PLATE_CAPACITY = 96
const CRYOVIAL_BOX_CAPACITY = 100

/**
 * Find Collections across plates, cryovial boxes, paper boxes, bags, and sheets by name or barcode,
 * optionally narrowed by Collection type or Location (including descendant Locations).
 * Returns canonical Location paths and true Container counts (Papers for boxes/bags/sheets).
 */
export async function findCollections(
  database: Database,
  options: FindCollectionsOptions = {},
): Promise<FindCollectionsResult> {
  const query = options.query?.trim() || undefined
  const page = Math.max(1, options.page ?? 1)
  const limit = Math.min(
    Math.max(1, options.limit ?? DEFAULT_FIND_COLLECTIONS_LIMIT),
    MAX_FIND_COLLECTIONS_LIMIT,
  )

  const allLocations = await database
    .select({ id: location.id, parentId: location.parentId, name: location.name, path: location.path })
    .from(location)
  const locationPathMap = new Map(allLocations.map((loc) => [loc.id, loc.path ?? loc.name]))
  const allowedLocationIds =
    options.locationId !== undefined
      ? collectDescendantLocationIds(allLocations, options.locationId)
      : undefined

  const includeType = (candidate: CollectionType) =>
    options.type === undefined || options.type === candidate

  const matchesLocation = (locId: number | null) =>
    allowedLocationIds === undefined || (locId !== null && allowedLocationIds.has(locId))

  const entries: FoundCollectionEntry[] = []

  if (includeType('micronix_plate')) {
    const plates = await database
      .select({
        id: micronixPlate.id,
        name: micronixPlate.name,
        barcode: micronixPlate.barcode,
        locationId: micronixPlate.locationId,
      })
      .from(micronixPlate)
      .where(
        query
          ? or(likeContains(micronixPlate.name, query), likeContains(micronixPlate.barcode, query))
          : undefined,
      )

    const filteredPlates = plates.filter((p) => matchesLocation(p.locationId))
    const plateIds = filteredPlates.map((p) => p.id)

    const [tubeCounts, wellCounts] =
      plateIds.length > 0
        ? await Promise.all([
            database
              .select({
                collectionId: micronixTube.collectionId,
                count: sql<number>`COUNT(*)`.as('count'),
              })
              .from(micronixTube)
              .where(inArray(micronixTube.collectionId, plateIds))
              .groupBy(micronixTube.collectionId),
            database
              .select({
                collectionId: staticWell.collectionId,
                count: sql<number>`COUNT(*)`.as('count'),
              })
              .from(staticWell)
              .where(inArray(staticWell.collectionId, plateIds))
              .groupBy(staticWell.collectionId),
          ])
        : [[], []]

    const tubeMap = new Map(tubeCounts.map((t) => [t.collectionId, t.count]))
    const wellMap = new Map(wellCounts.map((w) => [w.collectionId, w.count]))

    for (const p of filteredPlates) {
      const locPath = locationPathMap.get(p.locationId)
      entries.push({
        id: p.id,
        type: 'micronix_plate',
        name: p.name,
        ...(p.barcode ? { barcode: p.barcode } : {}),
        ...(locPath ? { locationPath: locPath } : {}),
        containerCount: (tubeMap.get(p.id) ?? 0) + (wellMap.get(p.id) ?? 0),
        capacity: MICRONIX_PLATE_CAPACITY,
      })
    }
  }

  if (includeType('cryovial_box')) {
    const boxes = await database
      .select({
        id: cryovialBox.id,
        name: cryovialBox.name,
        barcode: cryovialBox.barcode,
        locationId: cryovialBox.locationId,
      })
      .from(cryovialBox)
      .where(
        query
          ? or(likeContains(cryovialBox.name, query), likeContains(cryovialBox.barcode, query))
          : undefined,
      )

    const filteredBoxes = boxes.filter((b) => matchesLocation(b.locationId))
    const boxIds = filteredBoxes.map((b) => b.id)

    const tubeCounts =
      boxIds.length > 0
        ? await database
            .select({
              collectionId: cryovialTube.collectionId,
              count: sql<number>`COUNT(*)`.as('count'),
            })
            .from(cryovialTube)
            .where(inArray(cryovialTube.collectionId, boxIds))
            .groupBy(cryovialTube.collectionId)
        : []
    const tubeMap = new Map(tubeCounts.map((t) => [t.collectionId, t.count]))

    for (const b of filteredBoxes) {
      const locPath = locationPathMap.get(b.locationId)
      entries.push({
        id: b.id,
        type: 'cryovial_box',
        name: b.name,
        ...(b.barcode ? { barcode: b.barcode } : {}),
        ...(locPath ? { locationPath: locPath } : {}),
        containerCount: tubeMap.get(b.id) ?? 0,
        capacity: CRYOVIAL_BOX_CAPACITY,
      })
    }
  }

  if (includeType('box')) {
    const boxes = await database
      .select({ id: box.id, name: box.name, locationId: box.locationId })
      .from(box)
      .where(query ? likeContains(box.name, query) : undefined)

    const filteredBoxes = boxes.filter((b) => matchesLocation(b.locationId))
    const boxIds = filteredBoxes.map((b) => b.id)

    const [sheetCounts, paperCounts] =
      boxIds.length > 0
        ? await Promise.all([
            database
              .select({ boxId: sheet.boxId, count: sql<number>`COUNT(*)`.as('count') })
              .from(sheet)
              .where(inArray(sheet.boxId, boxIds))
              .groupBy(sheet.boxId),
            database
              .select({ boxId: sheet.boxId, count: sql<number>`COUNT(*)`.as('count') })
              .from(paper)
              .innerJoin(sheet, eq(paper.sheetId, sheet.id))
              .where(inArray(sheet.boxId, boxIds))
              .groupBy(sheet.boxId),
          ])
        : [[], []]

    const sheetMap = new Map(sheetCounts.map((s) => [s.boxId, s.count]))
    const paperMap = new Map(paperCounts.map((p) => [p.boxId, p.count]))

    for (const b of filteredBoxes) {
      const locPath = locationPathMap.get(b.locationId)
      entries.push({
        id: b.id,
        type: 'box',
        name: b.name,
        ...(locPath ? { locationPath: locPath } : {}),
        containerCount: paperMap.get(b.id) ?? 0,
        sheetCount: sheetMap.get(b.id) ?? 0,
      })
    }
  }

  if (includeType('bag')) {
    const bags = await database
      .select({ id: bag.id, name: bag.name, locationId: bag.locationId })
      .from(bag)
      .where(query ? likeContains(bag.name, query) : undefined)

    const filteredBags = bags.filter((b) => matchesLocation(b.locationId))
    const bagIds = filteredBags.map((b) => b.id)

    const [sheetCounts, paperCounts] =
      bagIds.length > 0
        ? await Promise.all([
            database
              .select({ bagId: sheet.bagId, count: sql<number>`COUNT(*)`.as('count') })
              .from(sheet)
              .where(inArray(sheet.bagId, bagIds))
              .groupBy(sheet.bagId),
            database
              .select({ bagId: sheet.bagId, count: sql<number>`COUNT(*)`.as('count') })
              .from(paper)
              .innerJoin(sheet, eq(paper.sheetId, sheet.id))
              .where(inArray(sheet.bagId, bagIds))
              .groupBy(sheet.bagId),
          ])
        : [[], []]

    const sheetMap = new Map(sheetCounts.map((s) => [s.bagId, s.count]))
    const paperMap = new Map(paperCounts.map((p) => [p.bagId, p.count]))

    for (const b of filteredBags) {
      const locPath = locationPathMap.get(b.locationId)
      entries.push({
        id: b.id,
        type: 'bag',
        name: b.name,
        ...(locPath ? { locationPath: locPath } : {}),
        containerCount: paperMap.get(b.id) ?? 0,
        sheetCount: sheetMap.get(b.id) ?? 0,
      })
    }
  }

  if (includeType('sheet')) {
    const sheets = await database
      .select({
        id: sheet.id,
        name: sheet.name,
        boxId: sheet.boxId,
        bagId: sheet.bagId,
        boxName: box.name,
        boxLocationId: box.locationId,
        bagName: bag.name,
        bagLocationId: bag.locationId,
      })
      .from(sheet)
      .leftJoin(box, eq(sheet.boxId, box.id))
      .leftJoin(bag, eq(sheet.bagId, bag.id))
      .where(query ? likeContains(sheet.name, query) : undefined)

    const filteredSheets = sheets.filter((s) =>
      matchesLocation(s.boxLocationId ?? s.bagLocationId ?? null),
    )
    const sheetIds = filteredSheets.map((s) => s.id)

    const paperCounts =
      sheetIds.length > 0
        ? await database
            .select({ sheetId: paper.sheetId, count: sql<number>`COUNT(*)`.as('count') })
            .from(paper)
            .where(inArray(paper.sheetId, sheetIds))
            .groupBy(paper.sheetId)
        : []
    const paperMap = new Map(paperCounts.map((p) => [p.sheetId, p.count]))

    for (const s of filteredSheets) {
      const effectiveLocationId = s.boxLocationId ?? s.bagLocationId ?? null
      const locPath = effectiveLocationId !== null ? locationPathMap.get(effectiveLocationId) : undefined
      const parentCollection =
        s.boxId !== null && s.boxName
          ? { type: 'box' as const, id: s.boxId, name: s.boxName }
          : s.bagId !== null && s.bagName
            ? { type: 'bag' as const, id: s.bagId, name: s.bagName }
            : undefined

      entries.push({
        id: s.id,
        type: 'sheet',
        name: s.name,
        ...(locPath ? { locationPath: locPath } : {}),
        ...(parentCollection ? { parentCollection } : {}),
        containerCount: paperMap.get(s.id) ?? 0,
      })
    }
  }

  const normalizedQuery = query?.toLowerCase()
  entries.sort((a, b) => {
    if (normalizedQuery) {
      const aExact =
        a.name.toLowerCase() === normalizedQuery ||
        a.barcode?.toLowerCase() === normalizedQuery
      const bExact =
        b.name.toLowerCase() === normalizedQuery ||
        b.barcode?.toLowerCase() === normalizedQuery
      if (aExact !== bExact) return aExact ? -1 : 1
    }
    return a.name.localeCompare(b.name) || a.type.localeCompare(b.type) || a.id - b.id
  })

  const total = entries.length
  const totalPages = total === 0 ? 0 : Math.ceil(total / limit)
  const offset = (page - 1) * limit
  const paged = entries.slice(offset, offset + limit)

  return {
    collections: paged,
    pagination: {
      page,
      limit,
      total,
      totalPages,
      hasMore: page < totalPages,
    },
  }
}
