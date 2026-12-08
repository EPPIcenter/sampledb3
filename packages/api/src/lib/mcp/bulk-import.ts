import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  BULK_IMPORT_NEW_SUBJECTS_CAP,
  bulkCombinedImportSummarySchema,
  bulkCombinedValidateSummarySchema,
  bulkImportColumnNameSchema,
  bulkImportProblemKindSchema,
  getBulkImportRowCollectionRef,
  mapBulkImportTemplateCsv,
  parseBulkImportTemplateCsv,
  serializeCsv,
  type BulkImportCollectionOverride,
  type BulkImportCollectionRef,
  type BulkImportCollectionType,
  type BulkImportColumnName,
  type BulkImportContainerType,
  type BulkImportProblemKind,
} from '@sampledb/contract'
import type { Database } from '../../db/client'
import { withWriteTransaction } from '../../db/write-transaction'
import {
  emptyBulkCombinedValidateSummary,
  executeBulkCombinedImport,
  resolveSubjectStudyShortCode,
  validateBulkCombinedRequest,
} from '../bulk-combined-import'
import { findMissingBulkImportCollections } from '../collections/collection-resolve'
import { ConflictError, ValidationError } from '../error-handler'
import { formatExportTimestamp } from '../export/container-export'
import { getLocationPath } from '../locations/location-path'
import {
  claimValidatedUploadTransfer,
  createDownloadTransfer,
  createUploadTransfer,
  deleteStagedTransferFile,
  readOwnedUploadTransfer,
  recordUploadTransferValidation,
} from '../transfers/transfer-service'
import {
  resolveLocationByPath,
  resolveStudyByShortCode,
  UnknownNameError,
} from './name-resolvers'
import { requireTransferPublicOrigin } from './origin'
import type { McpConnectionContext } from './types'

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
  lastValidationContentSha256?: string
  lastCollectionLocationInputs?: CollectionLocationInput[]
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
  lastValidationContentSha256: z.string().min(1).optional(),
  lastCollectionLocationInputs: z.array(collectionLocationInputSchema).optional(),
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
    ...(meta.lastValidationContentSha256 !== undefined
      ? { lastValidationContentSha256: meta.lastValidationContentSha256 }
      : {}),
    ...(meta.lastCollectionLocationInputs !== undefined
      ? { lastCollectionLocationInputs: meta.lastCollectionLocationInputs }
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

/**
 * Shared Subject failure entry assembly for both `validate_import` (`skippedSubjects`)
 * and `import` (`failedSubjects`).
 */
export function buildFailedSubjectEntry(
  request: {
    studyShortCode?: string
    subjects: ReadonlyArray<{
      subjectName: string
      studyShortCode?: string
      specimens: ReadonlyArray<{ rowIndex?: number }>
    }>
    controlBatches?: ReadonlyArray<{
      controlBatchName: string
      specimens: ReadonlyArray<{ rowIndex?: number }>
    }>
  },
  subjectIndex: number,
  reason: string,
): FailedSubjectEntry {
  const subj = request.subjects.at(subjectIndex)
  if (subj) {
    const studyShortCode = resolveSubjectStudyShortCode(request.studyShortCode, subj)
    const rows = subj.specimens
      .map((spec) => spec.rowIndex)
      .filter((row): row is number => row !== undefined)
    return {
      subjectName: subj.subjectName,
      ...(studyShortCode !== undefined ? { studyShortCode } : {}),
      rows,
      reason,
    }
  }
  const cb = request.controlBatches?.at(subjectIndex - request.subjects.length)
  if (cb) {
    const rows = cb.specimens
      .map((spec) => spec.rowIndex)
      .filter((row): row is number => row !== undefined)
    return {
      subjectName: `Control batch: ${cb.controlBatchName}`,
      rows,
      reason,
    }
  }
  return {
    subjectName: `Subject #${subjectIndex + 1}`,
    rows: [],
    reason,
  }
}

export interface StartStagedImportInput {
  containerType: BulkImportContainerType
  atomicMode: 'full_file' | 'per_subject'
  defaultStudyShortCode?: string
  fileName?: string
}

export interface StartStagedImportResult {
  importId: string
  uploadUrl: string
  method: 'PUT'
  containerType: BulkImportContainerType
  atomicMode: 'full_file' | 'per_subject'
  defaultStudyShortCode?: string
  maxUploadBytes: number
  expiresAt: string
  expiresInSeconds: number
}

/**
 * Start a staged bulk import by resolving any default Study short code and issuing
 * a 30-minute upload Transfer link.
 */
export async function startStagedImport(
  ctx: McpConnectionContext,
  input: StartStagedImportInput,
): Promise<StartStagedImportResult> {
  const publicOrigin = requireTransferPublicOrigin(ctx.publicOrigin)

  let resolvedDefaultStudyShortCode: string | undefined
  if (input.defaultStudyShortCode !== undefined) {
    const study = await resolveStudyByShortCode(ctx.db, input.defaultStudyShortCode)
    resolvedDefaultStudyShortCode = study.shortCode
  }

  const transfer = await createUploadTransfer(ctx.db, {
    publicOrigin,
    userId: ctx.user.id,
    connectedAppId: ctx.connection.id,
    purpose: 'bulk_import',
    fileName: input.fileName ?? 'bulk-import.csv',
    contentType: 'text/csv; charset=utf-8',
    metadata: serializeStagedBulkImportMetadata({
      containerType: input.containerType,
      atomicMode: input.atomicMode,
      ...(resolvedDefaultStudyShortCode !== undefined
        ? { defaultStudyShortCode: resolvedDefaultStudyShortCode }
        : {}),
    }),
    now: ctx.now(),
    requestId: ctx.requestId,
  })

  return {
    importId: transfer.id,
    uploadUrl: transfer.url,
    method: 'PUT',
    containerType: input.containerType,
    atomicMode: input.atomicMode,
    ...(resolvedDefaultStudyShortCode !== undefined
      ? { defaultStudyShortCode: resolvedDefaultStudyShortCode }
      : {}),
    maxUploadBytes: ctx.maxUploadBytes,
    expiresAt: transfer.expiresAt,
    expiresInSeconds: transfer.expiresInSeconds,
  }
}

export interface ValidateStagedImportInput {
  importId: string
  collectionLocations?: CollectionLocationInput[]
  problemKind?: BulkImportProblemKind
  offset?: number
  limit?: number
  skippedSubjectsOffset?: number
}

export interface ValidateStagedImportResult {
  importId: string
  valid: boolean
  canImport: boolean
  atomicMode: 'full_file' | 'per_subject'
  containerType: BulkImportContainerType
  contentSha256: string
  rowCount: number
  totalProblems: number
  problemGroups: ValidationProblemGroup[]
  skippedSubjects: FailedSubjectEntry[]
  skippedSubjectsCount: number
  skippedSubjectsTruncated: boolean
  missingCollections: MissingCollectionOutput[]
  summary: z.infer<typeof bulkCombinedValidateSummarySchema>
}

/**
 * Validate a staged bulk import CSV without writing operational records.
 *
 * State-machine rules:
 * - A call is "paging" only when it asks for one `problemKind` or a later page (`offset > 0`).
 *   Passing `limit` alone (or `offset: 0`) is a full validation call with a custom page size.
 * - Any call whose result has `canImport: true` leaves the file importable (records the validation
 *   stamp if not already validated for this user and content hash).
 * - Paging through problems never clears or modifies an existing passed validation stamp.
 * - Paging without repeating `collectionLocations` reuses the `collectionLocations` from the last
 *   full validation of the same file (whether that call passed or failed).
 */
export async function validateStagedImport(
  ctx: McpConnectionContext,
  input: ValidateStagedImportInput,
): Promise<ValidateStagedImportResult> {
  const now = ctx.now()
  const { transfer, content } = await readOwnedUploadTransfer(ctx.db, {
    id: input.importId.trim(),
    userId: ctx.user.id,
    connectedAppId: ctx.connection.id,
    purpose: 'bulk_import',
    stagingDir: ctx.stagingDir,
    now,
    requestId: ctx.requestId,
  })

  const actualSha256 = computeSha256Hex(content)
  if (!transfer.contentSha256 || transfer.contentSha256 !== actualSha256) {
    throw new ValidationError(
      'Uploaded import file changed during validation. Re-upload or run validate_import again.',
    )
  }

  const stagedMeta = parseStagedBulkImportMetadata(transfer.metadata)
  const csvText = decodeUtf8ImportCsv(content)
  const skippedSubjectsOffset = Math.max(0, input.skippedSubjectsOffset ?? 0)
  const isPagingCall =
    input.problemKind !== undefined ||
    (input.offset !== undefined && input.offset > 0) ||
    skippedSubjectsOffset > 0

  const firstRowByKey = indexFirstRowByCollectionKey(csvText, stagedMeta.containerType)

  let effectiveCollectionLocations = input.collectionLocations
  let resolvedLocations: ResolvedCollectionLocationsResult
  if (isPagingCall && input.collectionLocations === undefined) {
    if (
      stagedMeta.lastValidationContentSha256 === actualSha256 &&
      stagedMeta.lastCollectionLocationInputs !== undefined
    ) {
      effectiveCollectionLocations = stagedMeta.lastCollectionLocationInputs
      resolvedLocations = await resolveCollectionLocationInputs(
        ctx.db,
        stagedMeta.lastCollectionLocationInputs,
        { mode: 'collect_problems', firstRowByKey },
      )
    } else if (
      transfer.validatedContentSha256 === actualSha256 &&
      stagedMeta.validatedCollectionLocations !== undefined
    ) {
      resolvedLocations = resolveStoredCollectionLocations(
        ctx.db,
        stagedMeta.validatedCollectionLocations,
      )
    } else {
      resolvedLocations = await resolveCollectionLocationInputs(ctx.db, undefined, {
        mode: 'collect_problems',
        firstRowByKey,
      })
    }
  } else {
    resolvedLocations = await resolveCollectionLocationInputs(ctx.db, input.collectionLocations, {
      mode: 'collect_problems',
      firstRowByKey,
    })
  }

  const mapped = mapBulkImportTemplateCsv(csvText, {
    containerType: stagedMeta.containerType,
    defaultStudyShortCode: stagedMeta.defaultStudyShortCode,
    atomicMode: stagedMeta.atomicMode,
    collections: resolvedLocations.overrides,
  })

  const missingRefs =
    stagedMeta.containerType === 'none' || mapped.collections.length === 0
      ? []
      : await findMissingBulkImportCollections(ctx.db, mapped.collections)
  const missingCollections = formatMissingCollectionsOutput(
    missingRefs,
    resolvedLocations.resolvedPathByKey,
  )

  const allProblems: RawValidationProblem[] = [...resolvedLocations.locationNotFoundProblems]
  const skippedSubjects: FailedSubjectEntry[] = []
  let summary = emptyBulkCombinedValidateSummary()

  if (!mapped.ok) {
    for (const err of mapped.errors) {
      allProblems.push({
        kind: err.kind,
        ...(err.rowIndex !== undefined ? { row: err.rowIndex } : {}),
        ...(err.column !== undefined ? { column: err.column } : {}),
        ...(err.value !== undefined ? { value: err.value } : {}),
        message: err.message,
      })
    }
  }

  const validateRequest = mapped.ok ? mapped.validateRequest : mapped.partialValidateRequest
  if (
    validateRequest &&
    (validateRequest.subjects.length > 0 || (validateRequest.controlBatches?.length ?? 0) > 0)
  ) {
    const serverResult = await validateBulkCombinedRequest(ctx.db, validateRequest)
    if (mapped.ok) {
      summary = serverResult.summary
    }

    const reasonsBySubjectIndex = new Map<number, string[]>()
    for (const err of serverResult.errors) {
      if (
        isMissingCollectionAlreadyMissingLocation(
          stagedMeta.containerType,
          err,
          resolvedLocations.locationNotFoundKeys,
        )
      ) {
        continue
      }
      allProblems.push({
        kind: err.kind,
        ...(err.rowIndex !== undefined ? { row: err.rowIndex } : {}),
        ...(err.column !== undefined ? { column: err.column } : {}),
        ...(err.value !== undefined ? { value: err.value } : {}),
        ...(err.suggestions && err.suggestions.length > 0 ? { suggestions: err.suggestions } : {}),
        message: err.message,
      })

      if (stagedMeta.atomicMode === 'per_subject' && mapped.ok) {
        let reasons = reasonsBySubjectIndex.get(err.subjectIndex)
        if (!reasons) {
          reasons = []
          reasonsBySubjectIndex.set(err.subjectIndex, reasons)
        }
        if (!reasons.includes(err.message)) {
          reasons.push(err.message)
        }
      }
    }

    if (stagedMeta.atomicMode === 'per_subject' && mapped.ok && reasonsBySubjectIndex.size > 0) {
      const sortedIndices = [...reasonsBySubjectIndex.keys()].sort((a, b) => a - b)
      for (const subjectIndex of sortedIndices) {
        skippedSubjects.push(
          buildFailedSubjectEntry(
            validateRequest,
            subjectIndex,
            reasonsBySubjectIndex.get(subjectIndex)!.join('; '),
          ),
        )
      }
    }
  }

  const valid = allProblems.length === 0
  const passingUnitsCount =
    summary.subjectsCreated + summary.subjectsUpdated + (summary.controlBatchesImportedInto ?? 0)
  const canImport =
    stagedMeta.atomicMode === 'full_file'
      ? valid
      : mapped.ok &&
        resolvedLocations.locationNotFoundProblems.length === 0 &&
        passingUnitsCount > 0

  const alreadyValidated =
    transfer.validatedContentSha256 === actualSha256 &&
    stagedMeta.validatedByUserId === ctx.user.id

  // Record the validation state:
  // - Full calls always record pass/fail and persist lastCollectionLocationInputs for later paging.
  // - Paging calls never clear or alter a recorded passed validation, but if the file wasn't
  //   validated yet and this call returns canImport: true, record the pass so it is importable.
  const shouldRecordValidation = !isPagingCall || (!alreadyValidated && canImport)
  if (shouldRecordValidation) {
    const nextMeta = canImport
      ? serializeStagedBulkImportMetadata({
          containerType: stagedMeta.containerType,
          atomicMode: stagedMeta.atomicMode,
          defaultStudyShortCode: stagedMeta.defaultStudyShortCode,
          validatedByUserId: ctx.user.id,
          validatedCollectionLocations: resolvedLocations.fingerprint,
          lastValidationContentSha256: actualSha256,
          lastCollectionLocationInputs: effectiveCollectionLocations ?? [],
        })
      : serializeStagedBulkImportMetadata({
          containerType: stagedMeta.containerType,
          atomicMode: stagedMeta.atomicMode,
          defaultStudyShortCode: stagedMeta.defaultStudyShortCode,
          lastValidationContentSha256: actualSha256,
          lastCollectionLocationInputs: effectiveCollectionLocations ?? [],
        })

    const stamped = await recordUploadTransferValidation(ctx.db, {
      id: transfer.id,
      expectedContentSha256: actualSha256,
      validatedContentSha256: canImport ? actualSha256 : null,
      metadata: nextMeta,
    })

    if (!stamped) {
      throw new ValidationError(
        'Uploaded import file was replaced or consumed while validating. Run validate_import again.',
      )
    }
  }

  const { totalProblems, problemGroups } = groupValidationProblems(allProblems, {
    problemKind: input.problemKind,
    offset: input.offset,
    limit: input.limit,
  })

  const pagedSkippedSubjects = skippedSubjects.slice(
    skippedSubjectsOffset,
    skippedSubjectsOffset + BULK_IMPORT_NEW_SUBJECTS_CAP,
  )

  return {
    importId: transfer.id,
    valid,
    canImport,
    atomicMode: stagedMeta.atomicMode,
    containerType: stagedMeta.containerType,
    contentSha256: actualSha256,
    rowCount: mapped.fileRows.length,
    totalProblems,
    problemGroups,
    skippedSubjects: pagedSkippedSubjects,
    skippedSubjectsCount: skippedSubjects.length,
    skippedSubjectsTruncated:
      skippedSubjectsOffset + pagedSkippedSubjects.length < skippedSubjects.length,
    missingCollections,
    summary,
  }
}

export interface ExecuteStagedImportInput {
  importId: string
  collectionLocations?: CollectionLocationInput[]
}

export interface ExecuteStagedImportResult {
  importId: string
  atomicMode: 'full_file' | 'per_subject'
  containerType: BulkImportContainerType
  summary: z.infer<typeof bulkCombinedImportSummarySchema>
  failedSubjects: FailedSubjectEntry[]
  failedSubjectsCount: number
  failedSubjectsTruncated: boolean
  failedSubjectsReportUrl?: string
  failedSubjectsReportFileName?: string
  fileDeleted: boolean
}

function throwClaimFailure(status: 'already_consumed' | 'changed'): never {
  if (status === 'already_consumed') {
    throw new ConflictError(
      'This import has already been completed or is currently in progress.',
    )
  }
  throw new ValidationError(
    'This import file was replaced, expired, or invalidated before import started. Run validate_import again.',
  )
}

/**
 * Execute a previously validated staged bulk import, atomically claiming the transfer so two
 * concurrent `import` calls can never duplicate records.
 *
 * - In `full_file` mode, the guarded claim and `executeBulkCombinedImport` run inside one
 *   `withWriteTransaction`: if the import fails, the claim rolls back so the user can retry.
 * - In `per_subject` mode, the transfer is claimed in a `withWriteTransaction` before the
 *   per-Subject loop starts so no second caller can race into the same file.
 */
export async function executeStagedImport(
  ctx: McpConnectionContext,
  input: ExecuteStagedImportInput,
): Promise<ExecuteStagedImportResult> {
  const now = ctx.now()
  const { transfer, content } = await readOwnedUploadTransfer(ctx.db, {
    id: input.importId.trim(),
    userId: ctx.user.id,
    connectedAppId: ctx.connection.id,
    purpose: 'bulk_import',
    stagingDir: ctx.stagingDir,
    now,
    requestId: ctx.requestId,
  })

  const actualSha256 = computeSha256Hex(content)
  if (!transfer.validatedContentSha256) {
    throw new ValidationError(
      'This import file has not passed validation. Run validate_import before calling import.',
    )
  }
  if (
    transfer.validatedContentSha256 !== actualSha256 ||
    transfer.contentSha256 !== actualSha256
  ) {
    throw new ValidationError(
      'This import file was replaced or modified after validation. Run validate_import again before calling import.',
    )
  }

  const stagedMeta = parseStagedBulkImportMetadata(transfer.metadata)
  if (stagedMeta.validatedByUserId !== ctx.user.id) {
    throw new ValidationError(
      'This import file was not validated by your user account. Run validate_import before calling import.',
    )
  }

  const resolvedLocations = await resolveCollectionLocationInputs(
    ctx.db,
    input.collectionLocations,
    { mode: 'throw' },
  )
  if (
    !collectionLocationsMatch(
      stagedMeta.validatedCollectionLocations,
      resolvedLocations.fingerprint,
    )
  ) {
    throw new ValidationError(
      'Collection locations do not match the last passed validation. Pass the validated collectionLocations or run validate_import again.',
    )
  }

  const csvText = decodeUtf8ImportCsv(content)
  const mapped = mapBulkImportTemplateCsv(csvText, {
    containerType: stagedMeta.containerType,
    defaultStudyShortCode: stagedMeta.defaultStudyShortCode,
    atomicMode: stagedMeta.atomicMode,
    collections: resolvedLocations.overrides,
  })
  if (!mapped.ok) {
    throw new ValidationError(
      mapped.errors[0]?.message ?? 'Uploaded CSV could not be mapped for import.',
    )
  }

  const claimInput = {
    id: transfer.id,
    expectedContentSha256: actualSha256,
    expectedValidatedContentSha256: actualSha256,
    now,
  }

  const importActivityOptions = {
    fileName: transfer.fileName,
    transferId: transfer.id,
    containerType: stagedMeta.containerType,
  }

  let result: Awaited<ReturnType<typeof executeBulkCombinedImport>>
  let storageKey: string

  if (stagedMeta.atomicMode === 'full_file') {
    const committed = await withWriteTransaction(ctx.db, async (tx) => {
      const claim = await claimValidatedUploadTransfer(tx, claimInput)
      if (claim.status !== 'claimed') {
        throwClaimFailure(claim.status)
      }
      const importResult = await executeBulkCombinedImport(
        tx,
        mapped.importRequest,
        ctx.user.id,
        importActivityOptions,
      )
      return { importResult, storageKey: claim.storageKey }
    })
    result = committed.importResult
    storageKey = committed.storageKey
  } else {
    const claim = await claimValidatedUploadTransfer(ctx.db, claimInput)
    if (claim.status !== 'claimed') {
      throwClaimFailure(claim.status)
    }
    storageKey = claim.storageKey
    result = await executeBulkCombinedImport(
      ctx.db,
      mapped.importRequest,
      ctx.user.id,
      importActivityOptions,
    )
  }

  const fileDeleted = await deleteStagedTransferFile(ctx.stagingDir, storageKey)

  const allFailedSubjects = (result.errors ?? []).map((err) =>
    buildFailedSubjectEntry(mapped.validateRequest, err.index, err.error),
  )
  const failedSubjects = allFailedSubjects.slice(0, BULK_IMPORT_NEW_SUBJECTS_CAP)
  const failedSubjectsTruncated = allFailedSubjects.length > BULK_IMPORT_NEW_SUBJECTS_CAP

  let failedSubjectsReportUrl: string | undefined
  let failedSubjectsReportFileName: string | undefined
  if (failedSubjectsTruncated && ctx.publicOrigin) {
    const csv = serializeCsv(
      ['study_short_code', 'subject_name', 'rows', 'reason'],
      allFailedSubjects.map((entry) => [
        entry.studyShortCode ?? '',
        entry.subjectName,
        entry.rows.join(';'),
        entry.reason,
      ]),
      { delimiter: ',', bom: true, lineEnding: 'crlf', neutralizeFormulas: true },
    )
    const reportTransfer = await createDownloadTransfer(ctx.db, {
      stagingDir: ctx.stagingDir,
      publicOrigin: ctx.publicOrigin,
      userId: ctx.user.id,
      connectedAppId: ctx.connection.id,
      purpose: 'bulk_import_failed_subjects',
      fileName: `failed_subjects_${formatExportTimestamp(now)}.csv`,
      contentType: 'text/csv; charset=utf-8',
      content: csv,
      now,
      requestId: ctx.requestId,
    })
    failedSubjectsReportUrl = reportTransfer.url
    failedSubjectsReportFileName = reportTransfer.fileName
  }

  return {
    importId: transfer.id,
    atomicMode: stagedMeta.atomicMode,
    containerType: stagedMeta.containerType,
    summary: result.summary,
    failedSubjects,
    failedSubjectsCount: allFailedSubjects.length,
    failedSubjectsTruncated,
    ...(failedSubjectsReportUrl !== undefined ? { failedSubjectsReportUrl } : {}),
    ...(failedSubjectsReportFileName !== undefined ? { failedSubjectsReportFileName } : {}),
    fileDeleted,
  }
}
