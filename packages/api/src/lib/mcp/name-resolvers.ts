import type { CallToolResult } from '@modelcontextprotocol/server'
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { PUBLIC_ACTIVITY_CATEGORIES } from '@sampledb/contract/wire'
import type { Database } from '../../db/client'
import {
  activityEvents,
  bag,
  box,
  controlBatch,
  controlDefinition,
  cryovialBox,
  cryovialTube,
  location,
  micronixPlate,
  micronixTube,
  sheet,
  specimenType,
  storageType,
  study,
  tag,
  users,
} from '../../db/schema'
import { ACTIVITY_ACTION_REGISTRY } from '../activity/actions'
import { ValidationError } from '../error-handler'
import { normalizeLocationPath } from '../locations/location-path'
import { findClosestMatches } from '../closest-matches'

export type ResolvableEntityKind =
  | 'study'
  | 'specimen_type'
  | 'storage_type'
  | 'tag'
  | 'location'
  | 'export_configuration'
  | 'export_column'
  | 'person'
  | 'collection'
  | 'container_barcode'
  | 'activity_action'
  | 'control_batch'
  | 'control_definition'

const ENTITY_LABELS: Record<ResolvableEntityKind, string> = {
  study: 'Study short code',
  specimen_type: 'specimen type',
  storage_type: 'storage type',
  tag: 'Tag',
  location: 'Location path',
  export_configuration: 'Export configuration',
  export_column: 'Export column',
  person: 'person',
  collection: 'Collection',
  container_barcode: 'Container barcode',
  activity_action: 'activity action',
  control_batch: 'Control batch',
  control_definition: 'Control definition',
}

export interface UnknownNameErrorPayload {
  error: 'UNKNOWN_NAME'
  entity: ResolvableEntityKind
  input: string
  message: string
  closestMatches: string[]
}

/**
 * Thrown by MCP name resolvers when a caller passes an unknown Study short code,
 * specimen type name, Tag name, or Location path. Carries the closest matches so
 * the client can correct a typo.
 */
export class UnknownNameError extends Error {
  readonly entity: ResolvableEntityKind
  readonly input: string
  readonly closestMatches: string[]

  constructor(entity: ResolvableEntityKind, input: string, closestMatches: readonly string[]) {
    const label = ENTITY_LABELS[entity]
    const suggestionText =
      closestMatches.length > 0
        ? ` Closest matches: ${closestMatches.join(', ')}.`
        : ''
    super(`Unknown ${label} "${input}".${suggestionText}`)
    this.name = 'UnknownNameError'
    this.entity = entity
    this.input = input
    this.closestMatches = [...closestMatches]
  }

  toPayload(): UnknownNameErrorPayload {
    return {
      error: 'UNKNOWN_NAME',
      entity: this.entity,
      input: this.input,
      message: this.message,
      closestMatches: this.closestMatches,
    }
  }

  toToolResult(): CallToolResult {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify(this.toPayload(), null, 2),
        },
      ],
    }
  }
}

export interface ResolvedStudy {
  id: number
  shortCode: string
  title: string
}

export interface ResolvedSpecimenType {
  id: number
  name: string
}

export interface ResolvedStorageType {
  id: number
  name: string
}

export interface ResolvedTag {
  id: number
  name: string
}

export interface ResolvedLocation {
  id: number
  name: string
  path: string
  parentId: number | null
  canContainCollections: boolean
}

function findByExactOrCaseInsensitive<T>(
  rows: readonly T[],
  getKey: (row: T) => string,
  target: string,
): T | undefined {
  const exact = rows.find((row) => getKey(row) === target)
  if (exact) return exact
  const lowered = target.toLowerCase()
  return rows.find((row) => getKey(row).toLowerCase() === lowered)
}

/**
 * Resolve a Study by short code (case-insensitive, trimmed).
 * Throws UnknownNameError with closest Study short codes when not found.
 */
export async function resolveStudyByShortCode(
  db: Database,
  shortCode: string,
): Promise<ResolvedStudy> {
  const trimmed = shortCode.trim()
  const rows = await db
    .select({ id: study.id, shortCode: study.shortCode, title: study.title })
    .from(study)

  if (trimmed.length > 0) {
    const match = findByExactOrCaseInsensitive(rows, (row) => row.shortCode, trimmed)
    if (match) return match
  }

  const closest = findClosestMatches(
    trimmed,
    rows.map((row) => row.shortCode),
  )
  throw new UnknownNameError('study', shortCode, closest)
}

export type ResolvedActivityStudy =
  | { kind: 'live'; study: ResolvedStudy }
  | { kind: 'historical'; shortCode: string; studyIds: string[] }

/**
 * Resolve a Study by short code for Activity queries, falling back to historical
 * Study events so deleted Studies remain queryable. Throws UnknownNameError with
 * closest live and historical Study short codes when not found.
 */
export async function resolveStudyForActivityByShortCode(
  db: Database,
  shortCode: string,
): Promise<ResolvedActivityStudy> {
  const trimmed = shortCode.trim()
  const rows = await db
    .select({ id: study.id, shortCode: study.shortCode, title: study.title })
    .from(study)

  if (trimmed.length > 0) {
    const match = findByExactOrCaseInsensitive(rows, (row) => row.shortCode, trimmed)
    if (match) return { kind: 'live', study: match }

    const lowered = trimmed.toLowerCase()
    const historicalRows = await db
      .selectDistinct({
        targetId: activityEvents.targetId,
        targetLabel: activityEvents.targetLabel,
      })
      .from(activityEvents)
      .where(
        and(
          inArray(activityEvents.category, [...PUBLIC_ACTIVITY_CATEGORIES]),
          eq(activityEvents.targetType, 'study'),
          sql`LOWER(COALESCE(${activityEvents.targetLabel}, '')) = ${lowered}`,
        ),
      )

    if (historicalRows.length > 0) {
      const studyIds = [
        ...new Set(
          historicalRows
            .map((r) => r.targetId)
            .filter((id): id is string => id !== null && id.length > 0),
        ),
      ]
      const resolvedLabel =
        historicalRows.find((r) => r.targetLabel)?.targetLabel ?? trimmed
      return { kind: 'historical', shortCode: resolvedLabel, studyIds }
    }
  }

  const historicalLabels = await db
    .selectDistinct({ targetLabel: activityEvents.targetLabel })
    .from(activityEvents)
    .where(
      and(
        inArray(activityEvents.category, [...PUBLIC_ACTIVITY_CATEGORIES]),
        eq(activityEvents.targetType, 'study'),
        isNotNull(activityEvents.targetLabel),
      ),
    )

  const candidates = new Set<string>(rows.map((r) => r.shortCode))
  for (const row of historicalLabels) {
    if (row.targetLabel) candidates.add(row.targetLabel)
  }

  throw new UnknownNameError('study', shortCode, findClosestMatches(trimmed, [...candidates]))
}

/**
 * Resolve a single specimen type by name (case-insensitive, trimmed).
 * Throws UnknownNameError with closest specimen type names when not found.
 */
export async function resolveSpecimenTypeByName(
  db: Database,
  name: string,
): Promise<ResolvedSpecimenType> {
  const [resolved] = await resolveSpecimenTypesByName(db, [name])
  return resolved
}

/**
 * Resolve one or more specimen types by name in a single query.
 * Throws UnknownNameError on the first unknown name with closest matches.
 */
export async function resolveSpecimenTypesByName(
  db: Database,
  names: readonly string[],
): Promise<ResolvedSpecimenType[]> {
  if (names.length === 0) return []

  const rows = await db
    .select({ id: specimenType.id, name: specimenType.name })
    .from(specimenType)
  const candidates = rows.map((row) => row.name)

  return names.map((raw) => {
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      const match = findByExactOrCaseInsensitive(rows, (row) => row.name, trimmed)
      if (match) return match
    }
    throw new UnknownNameError('specimen_type', raw, findClosestMatches(trimmed, candidates))
  })
}

/**
 * Resolve a single storage type by name (case-insensitive, trimmed).
 * Throws UnknownNameError with closest storage type names when not found.
 */
export async function resolveStorageTypeByName(
  db: Database,
  name: string,
): Promise<ResolvedStorageType> {
  const trimmed = name.trim()
  const rows = await db
    .select({ id: storageType.id, name: storageType.name })
    .from(storageType)

  if (trimmed.length > 0) {
    const match = findByExactOrCaseInsensitive(rows, (row) => row.name, trimmed)
    if (match) return match
  }

  const closest = findClosestMatches(
    trimmed,
    rows.map((row) => row.name),
  )
  throw new UnknownNameError('storage_type', name, closest)
}

/**
 * Resolve a single Tag by name (case-insensitive, trimmed).
 * Throws UnknownNameError with closest Tag names when not found.
 */
export async function resolveTagByName(db: Database, name: string): Promise<ResolvedTag> {
  const [resolved] = await resolveTagsByName(db, [name])
  return resolved
}

/**
 * Resolve one or more Tags by name in a single query.
 * Throws UnknownNameError on the first unknown name with closest matches.
 */
export async function resolveTagsByName(
  db: Database,
  names: readonly string[],
): Promise<ResolvedTag[]> {
  if (names.length === 0) return []

  const rows = await db.select({ id: tag.id, name: tag.name }).from(tag)
  const candidates = rows.map((row) => row.name)

  return names.map((raw) => {
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      const match = findByExactOrCaseInsensitive(rows, (row) => row.name, trimmed)
      if (match) return match
    }
    throw new UnknownNameError('tag', raw, findClosestMatches(trimmed, candidates))
  })
}

/**
 * Resolve a Location by full path (accepts `→`, `->`, `/`, or `>` separators, case-insensitive).
 * Throws UnknownNameError with canonical `→` Location paths when not found.
 */
export async function resolveLocationByPath(
  db: Database,
  locationPath: string,
): Promise<ResolvedLocation> {
  const rows = await db
    .select({
      id: location.id,
      name: location.name,
      path: location.path,
      parentId: location.parentId,
      canContainCollections: location.canContainCollections,
    })
    .from(location)

  const entries: ResolvedLocation[] = rows.map((row) => ({
    id: row.id,
    name: row.name,
    path: row.path ?? row.name,
    parentId: row.parentId ?? null,
    canContainCollections: row.canContainCollections,
  }))

  const trimmed = locationPath.trim()
  if (trimmed.length > 0) {
    // 1. Exact or case-insensitive match on canonical path
    const direct = findByExactOrCaseInsensitive(entries, (entry) => entry.path, trimmed)
    if (direct) return direct

    // 2. Separator-normalized match (`->`, `/`, `>` treated as `→`)
    const normalizedInput = normalizeLocationPath(trimmed).toLowerCase()
    const normalizedMatch = entries.find(
      (entry) => normalizeLocationPath(entry.path).toLowerCase() === normalizedInput,
    )
    if (normalizedMatch) return normalizedMatch
  }

  const closest = findClosestMatches(
    trimmed,
    entries.map((entry) => entry.path),
  )
  throw new UnknownNameError('location', locationPath, closest)
}

export interface ResolvedPerson {
  name: string
  userIds: number[]
}

/**
 * Resolve a person by display name (case-insensitive, trimmed), covering active and
 * deactivated users as well as historical actor_name snapshots on public Activity events.
 * Never exposes emails. Throws UnknownNameError with closest names when not found.
 */
export async function resolvePersonByName(
  db: Database,
  name: string,
): Promise<ResolvedPerson> {
  const trimmed = name.trim()
  const [userRows, snapshotRows] = await Promise.all([
    db.select({ id: users.id, name: users.name }).from(users),
    db
      .selectDistinct({ actorName: activityEvents.actorName })
      .from(activityEvents)
      .where(
        and(
          inArray(activityEvents.category, [...PUBLIC_ACTIVITY_CATEGORIES]),
          isNotNull(activityEvents.actorName),
        ),
      ),
  ])

  if (trimmed.length > 0) {
    const lowered = trimmed.toLowerCase()
    const matchingUsers = userRows.filter((u) => u.name.toLowerCase() === lowered)
    const matchingSnapshot = snapshotRows.find(
      (r) => r.actorName && r.actorName.toLowerCase() === lowered,
    )
    if (matchingUsers.length > 0 || matchingSnapshot) {
      const resolvedName =
        matchingUsers.length > 0
          ? matchingUsers[0].name
          : (matchingSnapshot?.actorName ?? trimmed)
      return {
        name: resolvedName,
        userIds: matchingUsers.map((u) => u.id),
      }
    }
  }

  const candidateNames = new Set<string>()
  for (const row of userRows) candidateNames.add(row.name)
  for (const row of snapshotRows) {
    if (row.actorName) candidateNames.add(row.actorName)
  }

  throw new UnknownNameError('person', name, findClosestMatches(trimmed, [...candidateNames]))
}

export type ResolvableCollectionType =
  | 'micronix_plate'
  | 'cryovial_box'
  | 'box'
  | 'bag'
  | 'sheet'

export interface ResolvedCollectionTarget {
  type: ResolvableCollectionType
  id: number
  name: string
}

export type ResolvedCollectionsForActivity =
  | { kind: 'live'; collections: ResolvedCollectionTarget[] }
  | {
      kind: 'historical'
      name: string
      targets: Array<{ entityType: ResolvableCollectionType; entityId: string }>
      entityTypes: readonly ResolvableCollectionType[]
    }

/**
 * Resolve one or more Collections matching `name` (case-insensitive, trimmed), optionally
 * constrained to a single Collection type. Falls back to matching historical public
 * Activity event target labels so deleted Collections remain queryable. Throws
 * UnknownNameError with closest live and historical matches.
 */
export async function resolveCollectionsByName(
  db: Database,
  name: string,
  collectionType?: ResolvableCollectionType,
): Promise<ResolvedCollectionsForActivity> {
  const trimmed = name.trim()
  const typesToSearch: readonly ResolvableCollectionType[] = collectionType
    ? [collectionType]
    : ['micronix_plate', 'cryovial_box', 'box', 'bag', 'sheet']

  const allCollections: ResolvedCollectionTarget[] = []

  const queries: Array<Promise<void>> = []
  if (typesToSearch.includes('micronix_plate')) {
    queries.push(
      db
        .select({ id: micronixPlate.id, name: micronixPlate.name })
        .from(micronixPlate)
        .then((rows) => {
          for (const r of rows) allCollections.push({ type: 'micronix_plate', id: r.id, name: r.name })
        }),
    )
  }
  if (typesToSearch.includes('cryovial_box')) {
    queries.push(
      db
        .select({ id: cryovialBox.id, name: cryovialBox.name })
        .from(cryovialBox)
        .then((rows) => {
          for (const r of rows) allCollections.push({ type: 'cryovial_box', id: r.id, name: r.name })
        }),
    )
  }
  if (typesToSearch.includes('box')) {
    queries.push(
      db
        .select({ id: box.id, name: box.name })
        .from(box)
        .then((rows) => {
          for (const r of rows) allCollections.push({ type: 'box', id: r.id, name: r.name })
        }),
    )
  }
  if (typesToSearch.includes('bag')) {
    queries.push(
      db
        .select({ id: bag.id, name: bag.name })
        .from(bag)
        .then((rows) => {
          for (const r of rows) allCollections.push({ type: 'bag', id: r.id, name: r.name })
        }),
    )
  }
  if (typesToSearch.includes('sheet')) {
    queries.push(
      db
        .select({ id: sheet.id, name: sheet.name })
        .from(sheet)
        .then((rows) => {
          for (const r of rows) allCollections.push({ type: 'sheet', id: r.id, name: r.name })
        }),
    )
  }
  await Promise.all(queries)

  if (trimmed.length > 0) {
    const exactMatches = allCollections.filter((c) => c.name === trimmed)
    if (exactMatches.length > 0) return { kind: 'live', collections: exactMatches }

    const lowered = trimmed.toLowerCase()
    const ciMatches = allCollections.filter((c) => c.name.toLowerCase() === lowered)
    if (ciMatches.length > 0) return { kind: 'live', collections: ciMatches }

    const historicalRows = await db
      .selectDistinct({
        targetType: activityEvents.targetType,
        targetId: activityEvents.targetId,
        targetLabel: activityEvents.targetLabel,
      })
      .from(activityEvents)
      .where(
        and(
          inArray(activityEvents.category, [...PUBLIC_ACTIVITY_CATEGORIES]),
          inArray(activityEvents.targetType, [...typesToSearch]),
          sql`LOWER(COALESCE(${activityEvents.targetLabel}, '')) = ${lowered}`,
        ),
      )

    if (historicalRows.length > 0) {
      const seenTargets = new Set<string>()
      const targets: Array<{ entityType: ResolvableCollectionType; entityId: string }> = []
      for (const row of historicalRows) {
        if (!row.targetType || !row.targetId) continue
        const key = `${row.targetType}:${row.targetId}`
        if (seenTargets.has(key)) continue
        seenTargets.add(key)
        targets.push({
          entityType: row.targetType as ResolvableCollectionType,
          entityId: row.targetId,
        })
      }
      const resolvedLabel =
        historicalRows.find((r) => r.targetLabel)?.targetLabel ?? trimmed
      return {
        kind: 'historical',
        name: resolvedLabel,
        targets,
        entityTypes: typesToSearch,
      }
    }
  }

  const historicalLabels = await db
    .selectDistinct({ targetLabel: activityEvents.targetLabel })
    .from(activityEvents)
    .where(
      and(
        inArray(activityEvents.category, [...PUBLIC_ACTIVITY_CATEGORIES]),
        inArray(activityEvents.targetType, [...typesToSearch]),
        isNotNull(activityEvents.targetLabel),
      ),
    )

  const candidateNames = new Set<string>(allCollections.map((c) => c.name))
  for (const row of historicalLabels) {
    if (row.targetLabel) candidateNames.add(row.targetLabel)
  }

  throw new UnknownNameError('collection', name, findClosestMatches(trimmed, [...candidateNames]))
}

export type ResolvedContainerBarcode =
  | { kind: 'live'; containerIds: number[]; barcode: string }
  | { kind: 'historical'; barcode: string }

/**
 * Resolve a Container by micronix or cryovial barcode (case-insensitive, trimmed).
 * Falls back to matching historical `target_label` snapshots on public Container events
 * so deleted Containers remain queryable. Throws UnknownNameError with closest matches.
 */
export async function resolveContainerByBarcode(
  db: Database,
  barcode: string,
): Promise<ResolvedContainerBarcode> {
  const trimmed = barcode.trim()
  const lowered = trimmed.toLowerCase()

  if (trimmed.length > 0) {
    const [micronixMatches, cryovialMatches] = await Promise.all([
      db
        .select({ id: micronixTube.id, barcode: micronixTube.barcode })
        .from(micronixTube)
        .where(sql`LOWER(${micronixTube.barcode}) = ${lowered}`),
      db
        .select({ id: cryovialTube.id, barcode: cryovialTube.barcode })
        .from(cryovialTube)
        .where(sql`LOWER(COALESCE(${cryovialTube.barcode}, '')) = ${lowered}`),
    ])

    const matchedIds = [...micronixMatches.map((r) => r.id), ...cryovialMatches.map((r) => r.id)]
    if (matchedIds.length > 0) {
      const resolvedBarcode =
        micronixMatches.length > 0
          ? micronixMatches[0].barcode
          : (cryovialMatches[0].barcode ?? trimmed)
      return {
        kind: 'live',
        containerIds: matchedIds,
        barcode: resolvedBarcode,
      }
    }

    const historicalMatch = await db
      .select({ targetLabel: activityEvents.targetLabel })
      .from(activityEvents)
      .where(
        and(
          inArray(activityEvents.category, [...PUBLIC_ACTIVITY_CATEGORIES]),
          eq(activityEvents.targetType, 'container'),
          sql`LOWER(COALESCE(${activityEvents.targetLabel}, '')) = ${lowered}`,
        ),
      )
      .get()

    if (historicalMatch?.targetLabel) {
      return {
        kind: 'historical',
        barcode: historicalMatch.targetLabel,
      }
    }
  }

  // Only load barcode candidates on a miss so happy-path lookups stay indexed and fast.
  const [allMicronix, allCryovial, historicalLabels] = await Promise.all([
    db.select({ barcode: micronixTube.barcode }).from(micronixTube),
    db
      .select({ barcode: cryovialTube.barcode })
      .from(cryovialTube)
      .where(isNotNull(cryovialTube.barcode)),
    db
      .selectDistinct({ targetLabel: activityEvents.targetLabel })
      .from(activityEvents)
      .where(
        and(
          inArray(activityEvents.category, [...PUBLIC_ACTIVITY_CATEGORIES]),
          eq(activityEvents.targetType, 'container'),
          isNotNull(activityEvents.targetLabel),
        ),
      ),
  ])

  const candidates = new Set<string>()
  for (const r of allMicronix) candidates.add(r.barcode)
  for (const r of allCryovial) {
    if (r.barcode) candidates.add(r.barcode)
  }
  for (const r of historicalLabels) {
    if (r.targetLabel) candidates.add(r.targetLabel)
  }

  throw new UnknownNameError('container_barcode', barcode, findClosestMatches(trimmed, [...candidates]))
}

const PUBLIC_CATEGORY_SET = new Set<string>(PUBLIC_ACTIVITY_CATEGORIES)

/**
 * Resolve an Activity action against the non-admin subset of the action registry.
 * Admin-only actions (`security`, `settings`, `connected_app`) are treated as unknown
 * and never suggested in closestMatches.
 */
export function resolvePublicActivityAction(action: string): string {
  const trimmed = action.trim()
  const publicActions = Object.entries(ACTIVITY_ACTION_REGISTRY)
    .filter(([, def]) => PUBLIC_CATEGORY_SET.has(def.category))
    .map(([key]) => key)

  if (trimmed.length > 0) {
    const match = findByExactOrCaseInsensitive(publicActions, (a) => a, trimmed)
    if (match) return match
  }

  throw new UnknownNameError('activity_action', action, findClosestMatches(trimmed, publicActions))
}

export interface ResolvedLiveCollection {
  type: ResolvableCollectionType
  id: number
  name: string
  barcode?: string
  locationPath?: string
}

/**
 * Resolve a single live Collection by name and/or barcode (optionally narrowed by collectionType).
 * Throws UnknownNameError with closest matches when not found, or ValidationError when ambiguous
 * across Collection types (or sheets with the same name).
 */
export async function resolveLiveCollection(
  db: Database,
  input: {
    name?: string
    barcode?: string
    collectionType?: ResolvableCollectionType
  },
): Promise<ResolvedLiveCollection> {
  const trimmedName = input.name?.trim() || undefined
  const trimmedBarcode = input.barcode?.trim() || undefined
  if (!trimmedName && !trimmedBarcode) {
    throw new ValidationError('Specify at least a Collection name or barcode.')
  }

  const typesToSearch: readonly ResolvableCollectionType[] = input.collectionType
    ? [input.collectionType]
    : ['micronix_plate', 'cryovial_box', 'box', 'bag', 'sheet']

  type Candidate = ResolvedLiveCollection & { parentLabel?: string }
  const all: Candidate[] = []
  const queries: Array<Promise<void>> = []

  if (typesToSearch.includes('micronix_plate')) {
    queries.push(
      db
        .select({
          id: micronixPlate.id,
          name: micronixPlate.name,
          barcode: micronixPlate.barcode,
          locationPath: location.path,
          locationName: location.name,
        })
        .from(micronixPlate)
        .leftJoin(location, eq(micronixPlate.locationId, location.id))
        .then((rows) => {
          for (const r of rows) {
            all.push({
              type: 'micronix_plate',
              id: r.id,
              name: r.name,
              ...(r.barcode ? { barcode: r.barcode } : {}),
              ...(r.locationPath ?? r.locationName
                ? { locationPath: r.locationPath ?? r.locationName ?? undefined }
                : {}),
            })
          }
        }),
    )
  }
  if (typesToSearch.includes('cryovial_box')) {
    queries.push(
      db
        .select({
          id: cryovialBox.id,
          name: cryovialBox.name,
          barcode: cryovialBox.barcode,
          locationPath: location.path,
          locationName: location.name,
        })
        .from(cryovialBox)
        .leftJoin(location, eq(cryovialBox.locationId, location.id))
        .then((rows) => {
          for (const r of rows) {
            all.push({
              type: 'cryovial_box',
              id: r.id,
              name: r.name,
              ...(r.barcode ? { barcode: r.barcode } : {}),
              ...(r.locationPath ?? r.locationName
                ? { locationPath: r.locationPath ?? r.locationName ?? undefined }
                : {}),
            })
          }
        }),
    )
  }
  if (typesToSearch.includes('box') && !trimmedBarcode) {
    queries.push(
      db
        .select({
          id: box.id,
          name: box.name,
          locationPath: location.path,
          locationName: location.name,
        })
        .from(box)
        .leftJoin(location, eq(box.locationId, location.id))
        .then((rows) => {
          for (const r of rows) {
            all.push({
              type: 'box',
              id: r.id,
              name: r.name,
              ...(r.locationPath ?? r.locationName
                ? { locationPath: r.locationPath ?? r.locationName ?? undefined }
                : {}),
            })
          }
        }),
    )
  }
  if (typesToSearch.includes('bag') && !trimmedBarcode) {
    queries.push(
      db
        .select({
          id: bag.id,
          name: bag.name,
          locationPath: location.path,
          locationName: location.name,
        })
        .from(bag)
        .leftJoin(location, eq(bag.locationId, location.id))
        .then((rows) => {
          for (const r of rows) {
            all.push({
              type: 'bag',
              id: r.id,
              name: r.name,
              ...(r.locationPath ?? r.locationName
                ? { locationPath: r.locationPath ?? r.locationName ?? undefined }
                : {}),
            })
          }
        }),
    )
  }
  if (typesToSearch.includes('sheet') && !trimmedBarcode) {
    queries.push(
      db
        .select({
          id: sheet.id,
          name: sheet.name,
          boxName: box.name,
          bagName: bag.name,
          boxLocationPath: location.path,
        })
        .from(sheet)
        .leftJoin(box, eq(sheet.boxId, box.id))
        .leftJoin(bag, eq(sheet.bagId, bag.id))
        .leftJoin(location, eq(sql`COALESCE(${box.locationId}, ${bag.locationId})`, location.id))
        .then((rows) => {
          for (const r of rows) {
            all.push({
              type: 'sheet',
              id: r.id,
              name: r.name,
              ...(r.boxLocationPath ? { locationPath: r.boxLocationPath } : {}),
              ...(r.boxName ? { parentLabel: `box "${r.boxName}"` } : r.bagName ? { parentLabel: `bag "${r.bagName}"` } : {}),
            })
          }
        }),
    )
  }

  await Promise.all(queries)

  const matchesExact = all.filter((c) => {
    const nameOk = !trimmedName || c.name === trimmedName
    const barcodeOk = !trimmedBarcode || c.barcode === trimmedBarcode
    return nameOk && barcodeOk
  })

  const loweredName = trimmedName?.toLowerCase()
  const loweredBarcode = trimmedBarcode?.toLowerCase()
  const matches =
    matchesExact.length > 0
      ? matchesExact
      : all.filter((c) => {
          const nameOk = !loweredName || c.name.toLowerCase() === loweredName
          const barcodeOk = !loweredBarcode || (c.barcode?.toLowerCase() ?? '') === loweredBarcode
          return nameOk && barcodeOk
        })

  if (matches.length === 1) {
    const { parentLabel: _unused, ...resolved } = matches[0]
    return resolved
  }

  if (matches.length > 1) {
    const descriptions = matches.map((m) =>
      m.parentLabel ? `${m.type} "${m.name}" (in ${m.parentLabel})` : `${m.type} "${m.name}"`,
    )
    throw new ValidationError(
      `Multiple Collections match "${trimmedName ?? trimmedBarcode}": ${descriptions.join(', ')}. Specify collectionType to disambiguate.`,
    )
  }

  const queryLabel = trimmedName ?? trimmedBarcode!
  const candidates = new Set<string>()
  for (const c of all) {
    if (trimmedName) candidates.add(c.name)
    if (trimmedBarcode && c.barcode) candidates.add(c.barcode)
  }
  throw new UnknownNameError('collection', queryLabel, findClosestMatches(queryLabel, [...candidates]))
}

export interface ResolvedControlBatch {
  id: number
  name: string
  controlDefinitionId: number
  definitionName?: string
  controlType?: string
  productionDate: string | null
}

/**
 * Resolve one or more Control batches by name (case-insensitive, trimmed).
 * Throws UnknownNameError with closest Control batch names when not found.
 */
export async function resolveControlBatchesByName(
  db: Database,
  names: readonly string[],
): Promise<ResolvedControlBatch[]> {
  if (names.length === 0) return []
  const rows = await db
    .select({
      id: controlBatch.id,
      name: controlBatch.name,
      controlDefinitionId: controlBatch.controlDefinitionId,
      productionDate: controlBatch.productionDate,
      definitionName: controlDefinition.name,
      controlType: controlDefinition.controlType,
    })
    .from(controlBatch)
    .leftJoin(controlDefinition, eq(controlBatch.controlDefinitionId, controlDefinition.id))

  const candidates = rows.map((r) => r.name)
  return names.map((raw) => {
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      const match = findByExactOrCaseInsensitive(rows, (r) => r.name, trimmed)
      if (match) {
        return {
          id: match.id,
          name: match.name,
          controlDefinitionId: match.controlDefinitionId,
          ...(match.definitionName ? { definitionName: match.definitionName } : {}),
          ...(match.controlType ? { controlType: match.controlType } : {}),
          productionDate: match.productionDate ?? null,
        }
      }
    }
    throw new UnknownNameError('control_batch', raw, findClosestMatches(trimmed, candidates))
  })
}

export async function resolveControlBatchByName(
  db: Database,
  name: string,
): Promise<ResolvedControlBatch> {
  const [resolved] = await resolveControlBatchesByName(db, [name])
  return resolved
}

export interface ResolvedControlDefinition {
  id: number
  name: string
  controlType: string
  properties: unknown
}

/**
 * Resolve one or more Control definitions by name (case-insensitive, trimmed).
 * Throws UnknownNameError with closest Control definition names when not found.
 */
export async function resolveControlDefinitionsByName(
  db: Database,
  names: readonly string[],
): Promise<ResolvedControlDefinition[]> {
  if (names.length === 0) return []
  const rows = await db
    .select({
      id: controlDefinition.id,
      name: controlDefinition.name,
      controlType: controlDefinition.controlType,
      properties: controlDefinition.properties,
    })
    .from(controlDefinition)

  const candidates = rows.map((r) => r.name)
  return names.map((raw) => {
    const trimmed = raw.trim()
    if (trimmed.length > 0) {
      const match = findByExactOrCaseInsensitive(rows, (r) => r.name, trimmed)
      if (match) return match
    }
    throw new UnknownNameError('control_definition', raw, findClosestMatches(trimmed, candidates))
  })
}

export async function resolveControlDefinitionByName(
  db: Database,
  name: string,
): Promise<ResolvedControlDefinition> {
  const [resolved] = await resolveControlDefinitionsByName(db, [name])
  return resolved
}
