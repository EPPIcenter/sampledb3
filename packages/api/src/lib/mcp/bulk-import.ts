import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  bulkImportColumnNameSchema,
  bulkImportProblemKindSchema,
  getBulkImportRowCollectionRef,
  parseBulkImportTemplateCsv,
  type BulkImportCollectionOverride,
  type BulkImportCollectionRef,
  type BulkImportCollectionType,
  type BulkImportColumnName,
  type BulkImportContainerType,
  type BulkImportProblemKind,
} from '@sampledb/contract'
import type { Database } from '../../db/client'
import { ValidationError } from '../error-handler'
import { getLocationPath } from '../locations/location-path'
import { resolveLocationByPath, UnknownNameError } from './name-resolvers'

export const DEFAULT_PROBLEMS_PER_GROUP = 5
export const DEFAULT_SINGLE_KIND_LIMIT = 25
export const MAX_PROBLEMS_LIMIT = 50

export const bulkImportContainerTypeSchema = z.enum([
  'micronix_tube',
  'cryovial_tube',
  'paper',
  'static_well',
  'none',
])

export const bulkImportAtomicModeSchema = z.enum(['full_file', 'per_subject'])

export const failedSubjectSchema = z.object({
  subjectName: z.string(),
  studyShortCode: z.string().optional(),
  rows: z.array(z.number().int()),
  reason: z.string(),
})

export type FailedSubjectEntry = z.infer<typeof failedSubjectSchema>

export const bulkImportCollectionTypeSchema = z.enum([
  'micronix_plate',
  'cryovial_box',
  'box',
  'bag',
])

export const collectionLocationInputSchema = z
  .object({
    type: bulkImportCollectionTypeSchema.describe(
      'Collection type: micronix_plate, cryovial_box, box, or bag.',
    ),
    name: z
      .string()
      .min(1)
      .optional()
      .describe('Collection name as it appears in the CSV (plate_name, box_name, or bag_name).'),
    barcode: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Optional Collection barcode (for micronix_plate or cryovial_box, matching collection_barcode or setting a barcode on a new Collection).',
      ),
    locationPath: z
      .string()
      .min(1)
      .describe(
        'Full Location path where this Collection should be created (e.g. "Freezer 1 → Shelf A"). The Location must exist and have canContainCollections=true.',
      ),
  })
  .refine((val) => Boolean(val.name?.trim() || val.barcode?.trim()), {
    message: 'Each collectionLocations entry must provide at least a name or barcode.',
  })

export type CollectionLocationInput = z.infer<typeof collectionLocationInputSchema>

export const validationProblemItemSchema = z.object({
  row: z.number().int().optional(),
  column: bulkImportColumnNameSchema.optional(),
  value: z.string().optional(),
  suggestions: z.array(z.string()).optional(),
  message: z.string(),
})

export type ValidationProblemItem = z.infer<typeof validationProblemItemSchema>

export const validationProblemGroupSchema = z.object({
  kind: bulkImportProblemKindSchema,
  count: z.number().int(),
  offset: z.number().int(),
  returned: z.number().int(),
  hasMore: z.boolean(),
  problems: z.array(validationProblemItemSchema),
})

export type ValidationProblemGroup = z.infer<typeof validationProblemGroupSchema>

export const missingCollectionOutputSchema = z.object({
  type: bulkImportCollectionTypeSchema,
  name: z.string().optional(),
  barcode: z.string().optional(),
  locationPath: z.string().optional(),
})

export type MissingCollectionOutput = z.infer<typeof missingCollectionOutputSchema>

export interface ValidatedCollectionLocationEntry {
  locationId: number
  barcode?: string
}

export interface StagedBulkImportMetadata {
  containerType: BulkImportContainerType
  atomicMode: 'full_file' | 'per_subject'
  defaultStudyShortCode?: string
  validatedByUserId?: number
  validatedCollectionLocations?: Record<string, ValidatedCollectionLocationEntry>
}

const validatedCollectionLocationEntrySchema = z.object({
  locationId: z.number().int(),
  barcode: z.string().optional(),
})

const stagedBulkImportMetadataSchema = z.object({
  containerType: bulkImportContainerTypeSchema,
  atomicMode: bulkImportAtomicModeSchema,
  defaultStudyShortCode: z.string().min(1).optional(),
  validatedByUserId: z.number().int().optional(),
  validatedCollectionLocations: z.record(z.string(), validatedCollectionLocationEntrySchema).optional(),
})

export function serializeStagedBulkImportMetadata(
  meta: StagedBulkImportMetadata,
): Record<string, unknown> {
  return {
    containerType: meta.containerType,
    atomicMode: meta.atomicMode,
    ...(meta.defaultStudyShortCode !== undefined
      ? { defaultStudyShortCode: meta.defaultStudyShortCode }
      : {}),
    ...(meta.validatedByUserId !== undefined ? { validatedByUserId: meta.validatedByUserId } : {}),
    ...(meta.validatedCollectionLocations !== undefined
      ? { validatedCollectionLocations: meta.validatedCollectionLocations }
      : {}),
  }
}

export function parseStagedBulkImportMetadata(raw: unknown): StagedBulkImportMetadata {
  const parsed = stagedBulkImportMetadataSchema.safeParse(raw)
  if (!parsed.success) {
    throw new ValidationError('Staged import metadata is missing or invalid.')
  }
  return parsed.data
}

export function computeSha256Hex(content: Buffer | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex')
}

export function decodeUtf8ImportCsv(content: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    throw new ValidationError('Uploaded import file must be valid UTF-8 CSV text.')
  }
}

export function collectionKey(
  type: BulkImportCollectionType,
  identifierKind: 'name' | 'barcode',
  value: string,
): string {
  return `${type}:${identifierKind}:${value.trim()}`
}

export function primaryCollectionKey(ref: {
  type: BulkImportCollectionType
  name?: string
  barcode?: string
}): string | null {
  const name = ref.name?.trim()
  if (name) return collectionKey(ref.type, 'name', name)
  const barcode = ref.barcode?.trim()
  if (barcode) return collectionKey(ref.type, 'barcode', barcode)
  return null
}

/**
 * Find the first 1-based spreadsheet row referencing each physical Collection in the CSV.
 * Used to anchor location_not_found problems to a spreadsheet row when applicable.
 */
export function indexFirstRowByCollectionKey(
  csvText: string,
  containerType: BulkImportContainerType,
): Map<string, number> {
  const map = new Map<string, number>()
  if (containerType === 'none') return map
  let parsed: ReturnType<typeof parseBulkImportTemplateCsv>
  try {
    parsed = parseBulkImportTemplateCsv(csvText)
  } catch {
    return map
  }
  for (const { row, fileRow } of parsed.rows) {
    const ref = getBulkImportRowCollectionRef(row, containerType)
    if (!ref) continue
    if (ref.name) {
      const k = collectionKey(ref.type, 'name', ref.name)
      if (!map.has(k)) map.set(k, fileRow)
    }
    if (ref.barcode) {
      const k = collectionKey(ref.type, 'barcode', ref.barcode)
      if (!map.has(k)) map.set(k, fileRow)
    }
  }
  return map
}

export interface ResolvedCollectionLocationsResult {
  overrides: BulkImportCollectionOverride[]
  fingerprint: Record<string, ValidatedCollectionLocationEntry>
  resolvedPathByKey: Map<string, string>
  locationNotFoundProblems: Array<ValidationProblemItem & { kind: 'location_not_found' }>
  locationNotFoundKeys: Set<string>
}

/**
 * Resolve caller-supplied `collectionLocations` paths to Location IDs.
 * When `mode === 'collect_problems'` (for `validate_import`), unknown Location paths become
 * structured `location_not_found` problems naming the missing path with closest matches.
 * When `mode === 'throw'` (for `import`), unknown Location paths throw `UnknownNameError`.
 */
export async function resolveCollectionLocationInputs(
  db: Database,
  entries: readonly CollectionLocationInput[] | undefined,
  options: {
    mode: 'collect_problems' | 'throw'
    firstRowByKey?: ReadonlyMap<string, number>
  },
): Promise<ResolvedCollectionLocationsResult> {
  const overrides: BulkImportCollectionOverride[] = []
  const fingerprint: Record<string, ValidatedCollectionLocationEntry> = {}
  const resolvedPathByKey = new Map<string, string>()
  const locationNotFoundProblems: Array<ValidationProblemItem & { kind: 'location_not_found' }> = []
  const locationNotFoundKeys = new Set<string>()

  for (const entry of entries ?? []) {
    const name = entry.name?.trim() || undefined
    const barcode = entry.barcode?.trim() || undefined
    const pKey = primaryCollectionKey({ type: entry.type, name, barcode })
    if (!pKey) continue

    try {
      const resolved = await resolveLocationByPath(db, entry.locationPath)
      overrides.push({
        type: entry.type,
        ...(name ? { name } : {}),
        ...(barcode ? { barcode } : {}),
        locationId: resolved.id,
      })
      fingerprint[pKey] = {
        locationId: resolved.id,
        ...(barcode ? { barcode } : {}),
      }
      if (name) {
        resolvedPathByKey.set(collectionKey(entry.type, 'name', name), resolved.path)
      }
      if (barcode) {
        resolvedPathByKey.set(collectionKey(entry.type, 'barcode', barcode), resolved.path)
      }
    } catch (error) {
      if (error instanceof UnknownNameError && options.mode === 'collect_problems') {
        if (name) locationNotFoundKeys.add(collectionKey(entry.type, 'name', name))
        if (barcode) locationNotFoundKeys.add(collectionKey(entry.type, 'barcode', barcode))
        const label = name ?? barcode ?? ''
        const firstRow =
          (name ? options.firstRowByKey?.get(collectionKey(entry.type, 'name', name)) : undefined) ??
          (barcode
            ? options.firstRowByKey?.get(collectionKey(entry.type, 'barcode', barcode))
            : undefined)
        const suggestionSuffix =
          error.closestMatches.length > 0
            ? ` Closest matches: ${error.closestMatches.join(', ')}.`
            : ''
        locationNotFoundProblems.push({
          kind: 'location_not_found',
          ...(firstRow !== undefined ? { row: firstRow } : {}),
          value: entry.locationPath,
          ...(error.closestMatches.length > 0 ? { suggestions: error.closestMatches } : {}),
          message: `Location path "${entry.locationPath}" not found (for ${entry.type} "${label}").${suggestionSuffix}`,
        })
        continue
      }
      throw error
    }
  }

  return {
    overrides,
    fingerprint,
    resolvedPathByKey,
    locationNotFoundProblems,
    locationNotFoundKeys,
  }
}

/**
 * Rebuild collection-location overrides from the recorded validation fingerprint so paging calls
 * that omit `collectionLocations` evaluate against the same Locations without overwriting state.
 */
export function resolveStoredCollectionLocations(
  db: Database,
  fingerprint: Record<string, ValidatedCollectionLocationEntry>,
): ResolvedCollectionLocationsResult {
  const overrides: BulkImportCollectionOverride[] = []
  const resolvedPathByKey = new Map<string, string>()

  for (const [key, entry] of Object.entries(fingerprint)) {
    const firstColon = key.indexOf(':')
    const secondColon = firstColon >= 0 ? key.indexOf(':', firstColon + 1) : -1
    if (firstColon < 0 || secondColon < 0) continue

    const type = key.slice(0, firstColon) as BulkImportCollectionType
    const identifierKind = key.slice(firstColon + 1, secondColon)
    const value = key.slice(secondColon + 1)
    if (!value) continue

    const name = identifierKind === 'name' ? value : undefined
    const barcode = identifierKind === 'barcode' ? value : entry.barcode

    overrides.push({
      type,
      ...(name ? { name } : {}),
      ...(barcode ? { barcode } : {}),
      locationId: entry.locationId,
    })

    const resolvedPath = getLocationPath(db, entry.locationId)
    if (resolvedPath) {
      if (name) resolvedPathByKey.set(collectionKey(type, 'name', name), resolvedPath)
      if (barcode) resolvedPathByKey.set(collectionKey(type, 'barcode', barcode), resolvedPath)
    }
  }

  return {
    overrides,
    fingerprint,
    resolvedPathByKey,
    locationNotFoundProblems: [],
    locationNotFoundKeys: new Set(),
  }
}

export function collectionLocationsMatch(
  a: Record<string, ValidatedCollectionLocationEntry> | undefined,
  b: Record<string, ValidatedCollectionLocationEntry> | undefined,
): boolean {
  const left = a ?? {}
  const right = b ?? {}
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false
    const lv = left[key]
    const rv = right[key]
    if (lv.locationId !== rv.locationId) return false
    if ((lv.barcode ?? undefined) !== (rv.barcode ?? undefined)) return false
  }
  return true
}

/**
 * Determine whether a `missing_collection` problem from server validation refers to a Collection
 * whose `collectionLocations` entry already failed with `location_not_found`.
 */
export function isMissingCollectionAlreadyMissingLocation(
  containerType: BulkImportContainerType,
  problem: { kind: BulkImportProblemKind; column?: BulkImportColumnName; value?: string },
  locationNotFoundKeys: ReadonlySet<string>,
): boolean {
  if (problem.kind !== 'missing_collection' || !problem.value || locationNotFoundKeys.size === 0) {
    return false
  }
  const value = problem.value.trim()
  if (problem.column === 'plate_name') {
    return locationNotFoundKeys.has(collectionKey('micronix_plate', 'name', value))
  }
  if (problem.column === 'box_name') {
    const colType: BulkImportCollectionType =
      containerType === 'cryovial_tube' ? 'cryovial_box' : 'box'
    return locationNotFoundKeys.has(collectionKey(colType, 'name', value))
  }
  if (problem.column === 'bag_name') {
    return locationNotFoundKeys.has(collectionKey('bag', 'name', value))
  }
  if (problem.column === 'collection_barcode') {
    const colType: BulkImportCollectionType =
      containerType === 'cryovial_tube' ? 'cryovial_box' : 'micronix_plate'
    return locationNotFoundKeys.has(collectionKey(colType, 'barcode', value))
  }
  return false
}

export interface RawValidationProblem extends ValidationProblemItem {
  kind: BulkImportProblemKind
}

export function groupValidationProblems(
  problems: readonly RawValidationProblem[],
  options: {
    problemKind?: BulkImportProblemKind
    offset?: number
    limit?: number
  } = {},
): { totalProblems: number; problemGroups: ValidationProblemGroup[] } {
  const byKind = new Map<BulkImportProblemKind, ValidationProblemItem[]>()
  for (const p of problems) {
    const item: ValidationProblemItem = {
      ...(p.row !== undefined ? { row: p.row } : {}),
      ...(p.column !== undefined ? { column: p.column } : {}),
      ...(p.value !== undefined ? { value: p.value } : {}),
      ...(p.suggestions && p.suggestions.length > 0 ? { suggestions: p.suggestions } : {}),
      message: p.message,
    }
    const list = byKind.get(p.kind)
    if (list) {
      list.push(item)
    } else {
      byKind.set(p.kind, [item])
    }
  }

  const offset = Math.max(0, options.offset ?? 0)
  const defaultLimit =
    options.problemKind !== undefined ? DEFAULT_SINGLE_KIND_LIMIT : DEFAULT_PROBLEMS_PER_GROUP
  const limit = Math.min(Math.max(1, options.limit ?? defaultLimit), MAX_PROBLEMS_LIMIT)

  const entries = Array.from(byKind.entries())
    .filter(([kind]) => options.problemKind === undefined || kind === options.problemKind)
    .map(([kind, list]) => {
      list.sort((a, b) => (a.row ?? 0) - (b.row ?? 0) || a.message.localeCompare(b.message))
      return { kind, list, firstRow: list[0]?.row ?? 0 }
    })

  entries.sort(
    (a, b) =>
      b.list.length - a.list.length || a.firstRow - b.firstRow || a.kind.localeCompare(b.kind),
  )

  const problemGroups: ValidationProblemGroup[] = entries.map(({ kind, list }) => {
    const slice = list.slice(offset, offset + limit)
    return {
      kind,
      count: list.length,
      offset,
      returned: slice.length,
      hasMore: offset + slice.length < list.length,
      problems: slice,
    }
  })

  return {
    totalProblems: problems.length,
    problemGroups,
  }
}

export function formatMissingCollectionsOutput(
  missingRefs: readonly BulkImportCollectionRef[],
  resolvedPathByKey: ReadonlyMap<string, string>,
): MissingCollectionOutput[] {
  return missingRefs.map((ref) => {
    const resolvedPath =
      (ref.name ? resolvedPathByKey.get(collectionKey(ref.type, 'name', ref.name)) : undefined) ??
      (ref.barcode
        ? resolvedPathByKey.get(collectionKey(ref.type, 'barcode', ref.barcode))
        : undefined)
    return {
      type: ref.type,
      ...(ref.name ? { name: ref.name } : {}),
      ...(ref.barcode ? { barcode: ref.barcode } : {}),
      ...(resolvedPath ? { locationPath: resolvedPath } : {}),
    }
  })
}
