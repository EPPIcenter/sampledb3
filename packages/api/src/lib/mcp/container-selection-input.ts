import {
  BULK_IMPORT_NEW_SUBJECTS_CAP,
  type CustodyStatus,
  EXPORT_ENTRY_COLUMNS,
  MissingExportFilterColumnError,
  parseBarcodeExportFilterCsv,
  parseMultiStudyExportFilterCsv,
  parseSingleStudyExportFilterCsv,
} from '@sampledb/contract'
import { z } from 'zod'
import type { Database } from '../../db/client'
import { ValidationError } from '../error-handler'
import { DEFAULT_EXPORT_CUSTODY } from '../export/container-export'
import type {
  ContainerExportSelection,
  ContainerExportSelectionFilters,
  ContainerExportSelectionSummary,
  MultiStudyExportEntry,
} from '../export/types'
import { createDownloadTransfer, readOwnedUploadTransfer } from '../transfers/transfer-service'
import type { McpConnectionContext } from './types'
import { findClosestMatches } from '../closest-matches'
import {
  resolveControlBatchesByName,
  resolveControlDefinitionsByName,
  resolveLiveCollection,
  resolveLocationByPath,
  resolveSpecimenTypesByName,
  resolveStudyByShortCode,
  resolveTagsByName,
  UnknownNameError,
} from './name-resolvers'
import { listEffectiveExportConfigurations } from '../settings'

export const MAX_INLINE_SELECTION_ENTRIES = 500

export const mcpContainerTypeFilterSchema = z.enum([
  'micronix_tube',
  'cryovial_tube',
  'paper',
  'static_well',
])

/** Custody statuses a Connected app may filter Containers by (ADR 0015, #185). */
export const MCP_CUSTODY_STATUSES = ['on_site', 'off_site', 'archived'] as const satisfies readonly CustodyStatus[]

export const mcpCustodyStatusSchema = z.enum(MCP_CUSTODY_STATUSES)

/** Custody behaviour shared by the count, preview, and export Container tool descriptions. */
export const MCP_CONTAINER_CUSTODY_NOTE =
  'Study, Subject list, Control batch, and Control definition selections include on-site Containers only unless filters.custody lists "off_site" or "archived". Collection selections include active Containers on that Collection (on-site or off-site) and also include Archived containers whose last Collection was that Collection when includeArchived=true (or filters.custody includes "archived"). Location selections include on-site and off-site Containers under that Location (covering both Study and Control Specimens). A micronix barcode list includes off-site and Archived containers and reports Archived ones in summary.archivedCount.'

export const containerSelectionFiltersInputSchema = z
  .strictObject({
    custody: z
      .array(mcpCustodyStatusSchema)
      .min(1)
      .optional()
      .describe(
        'Custody statuses to include: on_site (in a Collection in on-site storage), off_site (in a Collection under an External Location, such as a plate shipped to a collaborator), and/or archived (Archived containers: left storage, record kept, no Collection). Omitted means ["on_site"], so off-site and Archived containers are excluded unless listed.',
      ),
    specimenTypes: z
      .array(z.string().min(1))
      .optional()
      .describe(
        'Specimen type names (resolved case-insensitively; fails with closest matches if unknown).',
      ),
    collectionDateFrom: z
      .string()
      .optional()
      .describe(
        'Inclusive collection date lower bound (YYYY-MM-DD). Ignored for Subjects with per-Subject dates.',
      ),
    collectionDateTo: z
      .string()
      .optional()
      .describe(
        'Inclusive collection date upper bound (YYYY-MM-DD). Ignored for Subjects with per-Subject dates.',
      ),
    containerTypes: z
      .array(mcpContainerTypeFilterSchema)
      .optional()
      .describe('Container types to include (micronix_tube, cryovial_tube, paper, static_well).'),
    tags: z
      .array(z.string().min(1))
      .optional()
      .describe('Tag names; matching Containers must carry every listed Tag (AND semantics).'),
    specimenCreatedFrom: z
      .string()
      .optional()
      .describe('Inclusive Specimen created lower bound (YYYY-MM-DD or ISO-8601 timestamp).'),
    specimenCreatedTo: z
      .string()
      .optional()
      .describe('Inclusive Specimen created upper bound (YYYY-MM-DD or ISO-8601 timestamp).'),
    containerCreatedFrom: z
      .string()
      .optional()
      .describe('Inclusive Container created lower bound (YYYY-MM-DD or ISO-8601 timestamp).'),
    containerCreatedTo: z
      .string()
      .optional()
      .describe('Inclusive Container created upper bound (YYYY-MM-DD or ISO-8601 timestamp).'),
    locationPath: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Full Location path (e.g. "Freezer 1 → Shelf A"; also accepts "->", "/", ">"). Matches Containers in that Location or any descendant Location.',
      ),
  })
  .describe('Optional Container selection filters.')

export const subjectSelectionEntryInputSchema = z.strictObject({
  studyShortCode: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Study short code for this Subject. Required unless top-level studyShortCode is set on the selection.',
    ),
  subjectName: z.string().min(1).describe('Subject name within the Study.'),
  collectionDate: z
    .string()
    .optional()
    .describe('Optional exact per-Subject collection date (YYYY-MM-DD), widened by dateTolerance.'),
  dateFrom: z
    .string()
    .optional()
    .describe(
      'Optional per-Subject collection date range start (YYYY-MM-DD). Cannot be combined with collectionDate.',
    ),
  dateTo: z
    .string()
    .optional()
    .describe(
      'Optional per-Subject collection date range end (YYYY-MM-DD). Cannot be combined with collectionDate.',
    ),
})

export const mcpCollectionTypeSchema = z.enum([
  'micronix_plate',
  'cryovial_box',
  'box',
  'bag',
  'sheet',
])

/**
 * Shared MCP Container selection input schema (reused by count_containers, preview_containers,
 * and export_containers).
 */
export const containerSelectionInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('study'),
    studyShortCode: z.string().min(1).describe('Study short code (resolved case-insensitively).'),
    filters: containerSelectionFiltersInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('subjects'),
    studyShortCode: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Optional default Study short code for inline entries or a single-study Export filter file (subject_name column without study_short_code).',
      ),
    subjects: z
      .array(subjectSelectionEntryInputSchema)
      .optional()
      .describe(
        `Inline Subject list (1 to ${MAX_INLINE_SELECTION_ENTRIES} entries; list a Subject multiple times for multiple visits). Mutually exclusive with filterFileRef. For larger lists, upload an Export filter file with upload_filter_file.`,
      ),
    filterFileRef: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Reference returned by upload_filter_file after uploading a Subject Export filter CSV (mutually exclusive with subjects; no 500-entry cap).',
      ),
    dateTolerance: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Days either side of each exact per-Subject collectionDate (default 0; ranges are not widened).',
      ),
    filters: containerSelectionFiltersInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('micronix_barcodes'),
    barcodes: z
      .array(z.string().min(1))
      .optional()
      .describe(
        `Inline micronix tube barcode list (1 to ${MAX_INLINE_SELECTION_ENTRIES} entries). Takes no filters and no custody filter: listed Archived containers are always included and counted in summary.archivedCount. Mutually exclusive with filterFileRef. For larger lists, upload an Export filter file with upload_filter_file.`,
      ),
    filterFileRef: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Reference returned by upload_filter_file after uploading a barcode Export filter CSV (mutually exclusive with barcodes; takes no filters; no 500-entry cap).',
      ),
  }),
  z.strictObject({
    kind: z.literal('collection'),
    name: z
      .string()
      .min(1)
      .optional()
      .describe('Collection name (resolved case-insensitively). Provide name, barcode, or both.'),
    barcode: z
      .string()
      .min(1)
      .optional()
      .describe('Collection barcode (micronix_plate or cryovial_box). Provide name, barcode, or both.'),
    collectionType: mcpCollectionTypeSchema
      .optional()
      .describe('Optional Collection type to disambiguate when two Collection types share a name.'),
    includeArchived: z
      .boolean()
      .optional()
      .describe(
        'When true, also include Archived containers whose last-known Collection snapshot is this Collection.',
      ),
    includeEmptyPositions: z
      .boolean()
      .optional()
      .describe(
        'When true on a grid Collection (micronix_plate A01–H12 or cryovial_box A01–J10), return unoccupied Grid positions in summary.emptyPositions.',
      ),
    filters: containerSelectionFiltersInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('location'),
    locationPath: z
      .string()
      .min(1)
      .describe(
        'Full Location path (e.g. "Ruth → Shelf 3 → Controls"; also accepts "->", "/", ">"). Matches Study and Control Containers in that Location or any descendant Location.',
      ),
    filters: containerSelectionFiltersInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('control_batch'),
    names: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_INLINE_SELECTION_ENTRIES)
      .describe('One or more Control batch names (resolved case-insensitively; fails with closest matches if unknown).'),
    filters: containerSelectionFiltersInputSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('control_definition'),
    names: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_INLINE_SELECTION_ENTRIES)
      .describe(
        'One or more Control definition names (resolved case-insensitively; fails with closest matches if unknown).',
      ),
    filters: containerSelectionFiltersInputSchema.optional(),
  }),
])

export type ContainerSelectionInput = z.infer<typeof containerSelectionInputSchema>
export type McpCustodyStatus = z.infer<typeof mcpCustodyStatusSchema>
export type ContainerSelectionFiltersInput = z.infer<typeof containerSelectionFiltersInputSchema>

export const mcpExportSummarySchema = z.object({
  totalContainers: z.number(),
  custody: z
    .array(mcpCustodyStatusSchema)
    .optional()
    .describe('Custody statuses a Study or Subject list selection included; absent for a barcode list.'),
  archivedCount: z
    .number()
    .int()
    .optional()
    .describe('Matched Archived containers in a barcode list selection.'),
  study: z
    .object({
      shortCode: z.string(),
      title: z.string(),
      leadPerson: z.string(),
    })
    .optional(),
  studies: z
    .array(
      z.object({
        studyShortCode: z.string(),
        studyTitle: z.string(),
        studyLeadPerson: z.string(),
        containers: z.number(),
        subjectsWithResults: z.array(
          z.object({
            name: z.string(),
            count: z.number(),
          }),
        ),
        subjectsWithResultsCount: z.number().int(),
        subjectsWithResultsTruncated: z.boolean(),
        subjectsNoResults: z.array(z.string()),
        subjectsNoResultsCount: z.number().int(),
        subjectsNoResultsTruncated: z.boolean(),
        subjectsNotFound: z.array(z.string()),
        subjectsNotFoundCount: z.number().int(),
        subjectsNotFoundTruncated: z.boolean(),
      }),
    )
    .optional(),
  barcodesFound: z.array(z.string()).optional(),
  barcodesFoundCount: z.number().int().optional(),
  barcodesFoundTruncated: z.boolean().optional(),
  barcodesNotFound: z.array(z.string()).optional(),
  barcodesNotFoundCount: z.number().int().optional(),
  barcodesNotFoundTruncated: z.boolean().optional(),
  collection: z
    .object({
      type: mcpCollectionTypeSchema,
      name: z.string(),
      barcode: z.string().optional(),
      locationPath: z.string().optional(),
    })
    .optional(),
  emptyPositions: z.array(z.string()).optional(),
  emptyPositionCount: z.number().int().optional(),
  locationPath: z.string().optional(),
  controlBatches: z
    .array(
      z.object({
        name: z.string(),
        definitionName: z.string().optional(),
        containers: z.number().int(),
      }),
    )
    .optional(),
  controlDefinitions: z
    .array(
      z.object({
        name: z.string(),
        containers: z.number().int(),
      }),
    )
    .optional(),
  summaryDownloadUrl: z
    .string()
    .optional()
    .describe(
      'Short-lived Transfer link to download the full untruncated JSON summary (complete barcodesFound/barcodesNotFound or Subject lists) whenever inline summary lists are truncated.',
    ),
  summaryFileName: z.string().optional(),
  summaryExpiresAt: z.string().optional(),
})

export type McpExportSummary = z.infer<typeof mcpExportSummarySchema>

function capSummaryList<T>(items: readonly T[]): {
  items: T[]
  count: number
  truncated: boolean
} {
  return {
    items: items.slice(0, BULK_IMPORT_NEW_SUBJECTS_CAP),
    count: items.length,
    truncated: items.length > BULK_IMPORT_NEW_SUBJECTS_CAP,
  }
}

/** The custody statuses a resolved selection includes, in canonical order; none for a barcode list. */
function selectionCustody(selection: ContainerExportSelection): McpCustodyStatus[] | undefined {
  if (selection.kind === 'micronix_barcodes') return undefined
  const custody = selection.filters.custody ?? DEFAULT_EXPORT_CUSTODY
  return MCP_CUSTODY_STATUSES.filter((status) => custody.includes(status))
}

export function formatMcpExportSummary(
  summary: ContainerExportSelectionSummary,
  selection: ContainerExportSelection,
): McpExportSummary {
  const custody = selectionCustody(selection)
  const custodyField = custody ? { custody } : {}
  switch (summary.kind) {
    case 'study':
      return {
        totalContainers: summary.total_containers,
        ...custodyField,
        study: {
          shortCode: summary.study_code,
          title: summary.study_title,
          leadPerson: summary.study_lead_person,
        },
      }
    case 'subjects':
      return {
        totalContainers: summary.total_containers,
        ...custodyField,
        studies: summary.studies.map((s) => {
          const withResults = capSummaryList(s.subjects_with_results)
          const noResults = capSummaryList(s.subjects_no_results)
          const notFound = capSummaryList(s.subjects_not_found)
          return {
            studyShortCode: s.study_code,
            studyTitle: s.study_title,
            studyLeadPerson: s.study_lead_person,
            containers: s.containers,
            subjectsWithResults: withResults.items,
            subjectsWithResultsCount: withResults.count,
            subjectsWithResultsTruncated: withResults.truncated,
            subjectsNoResults: noResults.items,
            subjectsNoResultsCount: noResults.count,
            subjectsNoResultsTruncated: noResults.truncated,
            subjectsNotFound: notFound.items,
            subjectsNotFoundCount: notFound.count,
            subjectsNotFoundTruncated: notFound.truncated,
          }
        }),
      }
    case 'micronix_barcodes': {
      const found = capSummaryList(summary.barcodes_found)
      const notFound = capSummaryList(summary.barcodes_not_found)
      return {
        totalContainers: summary.total_containers,
        archivedCount: summary.archived_count,
        barcodesFound: found.items,
        barcodesFoundCount: found.count,
        barcodesFoundTruncated: found.truncated,
        barcodesNotFound: notFound.items,
        barcodesNotFoundCount: notFound.count,
        barcodesNotFoundTruncated: notFound.truncated,
      }
    }
    case 'collection':
      return {
        totalContainers: summary.total_containers,
        ...custodyField,
        archivedCount: summary.archived_count,
        collection: {
          type: summary.collection_type,
          name: summary.collection_name,
          ...(summary.collection_barcode ? { barcode: summary.collection_barcode } : {}),
          ...(summary.location_path ? { locationPath: summary.location_path } : {}),
        },
        ...(summary.empty_positions !== undefined
          ? {
              emptyPositions: summary.empty_positions,
              emptyPositionCount: summary.empty_position_count ?? summary.empty_positions.length,
            }
          : {}),
      }
    case 'location':
      return {
        totalContainers: summary.total_containers,
        ...custodyField,
        locationPath: summary.location_path,
      }
    case 'control_batch':
      return {
        totalContainers: summary.total_containers,
        ...custodyField,
        controlBatches: summary.control_batches.map((b) => ({
          name: b.name,
          ...(b.definition_name ? { definitionName: b.definition_name } : {}),
          containers: b.containers,
        })),
      }
    case 'control_definition':
      return {
        totalContainers: summary.total_containers,
        ...custodyField,
        controlDefinitions: summary.control_definitions.map((d) => ({
          name: d.name,
          containers: d.containers,
        })),
      }
  }
}

function hasTruncatedSummaryLists(formatted: McpExportSummary): boolean {
  if (formatted.barcodesFoundTruncated || formatted.barcodesNotFoundTruncated) {
    return true
  }
  if (formatted.studies) {
    return formatted.studies.some(
      (s) =>
        s.subjectsWithResultsTruncated ||
        s.subjectsNoResultsTruncated ||
        s.subjectsNotFoundTruncated,
    )
  }
  return false
}

/**
 * Format an Export summary for MCP and, when inline barcode or Subject lists are truncated
 * and a publicOrigin is configured, attach a short-lived Transfer link containing the full
 * untruncated lists.
 */
export async function formatMcpExportSummaryWithDownload(
  summary: ContainerExportSelectionSummary,
  selection: ContainerExportSelection,
  ctx: McpConnectionContext,
): Promise<McpExportSummary> {
  const formatted = formatMcpExportSummary(summary, selection)
  if (!hasTruncatedSummaryLists(formatted) || !ctx.publicOrigin) {
    return formatted
  }

  let fullPayload: Record<string, unknown>
  let fileName: string
  if (summary.kind === 'micronix_barcodes') {
    fullPayload = {
      kind: 'micronix_barcodes',
      totalContainers: summary.total_containers,
      archivedCount: summary.archived_count,
      barcodesFound: summary.barcodes_found,
      barcodesNotFound: summary.barcodes_not_found,
    }
    fileName = 'barcode-summary.json'
  } else if (summary.kind === 'subjects') {
    fullPayload = {
      kind: 'subjects',
      totalContainers: summary.total_containers,
      studies: summary.studies.map((s) => ({
        studyShortCode: s.study_code,
        studyTitle: s.study_title,
        studyLeadPerson: s.study_lead_person,
        containers: s.containers,
        subjectsWithResults: s.subjects_with_results,
        subjectsNoResults: s.subjects_no_results,
        subjectsNotFound: s.subjects_not_found,
      })),
    }
    fileName = 'subject-summary.json'
  } else {
    return formatted
  }

  const transfer = await createDownloadTransfer(ctx.db, {
    stagingDir: ctx.stagingDir,
    publicOrigin: ctx.publicOrigin,
    userId: ctx.user.id,
    connectedAppId: ctx.connection.id,
    purpose: 'export_summary',
    fileName,
    contentType: 'application/json; charset=utf-8',
    content: JSON.stringify(fullPayload, null, 2),
    now: ctx.now(),
    requestId: ctx.requestId,
  })

  return {
    ...formatted,
    summaryDownloadUrl: transfer.url,
    summaryFileName: transfer.fileName,
    summaryExpiresAt: transfer.expiresAt,
  }
}

async function resolveMcpSelectionFilters(
  db: Database,
  filters: ContainerSelectionFiltersInput | undefined,
  defaultCustody: readonly CustodyStatus[] = DEFAULT_EXPORT_CUSTODY,
): Promise<ContainerExportSelectionFilters> {
  // Naming the default keeps the custody a selection applied visible to its summary.
  const resolved: ContainerExportSelectionFilters = {
    custody: [...new Set(filters?.custody ?? defaultCustody)],
  }
  if (!filters) return resolved

  if (filters.specimenTypes && filters.specimenTypes.length > 0) {
    const types = await resolveSpecimenTypesByName(db, filters.specimenTypes)
    resolved.specimen_type_ids = types.map((t) => t.id)
  }

  if (filters.containerTypes && filters.containerTypes.length > 0) {
    resolved.container_types = [...filters.containerTypes]
  }

  if (filters.tags && filters.tags.length > 0) {
    const tags = await resolveTagsByName(db, filters.tags)
    resolved.tag_ids = tags.map((t) => t.id)
  }

  if (filters.locationPath !== undefined) {
    const loc = await resolveLocationByPath(db, filters.locationPath)
    resolved.location_id = loc.id
  }

  if (filters.collectionDateFrom !== undefined) {
    resolved.date_from = filters.collectionDateFrom
  }
  if (filters.collectionDateTo !== undefined) {
    resolved.date_to = filters.collectionDateTo
  }
  if (filters.specimenCreatedFrom !== undefined) {
    resolved.specimen_created_from = filters.specimenCreatedFrom
  }
  if (filters.specimenCreatedTo !== undefined) {
    resolved.specimen_created_to = filters.specimenCreatedTo
  }
  if (filters.containerCreatedFrom !== undefined) {
    resolved.created_from = filters.containerCreatedFrom
  }
  if (filters.containerCreatedTo !== undefined) {
    resolved.created_to = filters.containerCreatedTo
  }

  return resolved
}

export interface ResolveMcpSelectionTransferContext {
  userId: number
  connectedAppId: string
  stagingDir: string
  now?: Date
  requestId?: string
}

function decodeUtf8Csv(content: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch {
    throw new ValidationError('Export filter file must be valid UTF-8 CSV text.')
  }
}

async function readExportFilterCsvText(
  db: Database,
  filterFileRef: string,
  transferCtx: ResolveMcpSelectionTransferContext | undefined,
): Promise<string> {
  if (!transferCtx) {
    throw new ValidationError('Transfer context is unavailable; cannot resolve filterFileRef.')
  }
  const { content } = await readOwnedUploadTransfer(db, {
    id: filterFileRef.trim(),
    userId: transferCtx.userId,
    connectedAppId: transferCtx.connectedAppId,
    purpose: 'export_filter',
    stagingDir: transferCtx.stagingDir,
    now: transferCtx.now,
    requestId: transferCtx.requestId,
  })
  return decodeUtf8Csv(content)
}

interface RawSubjectEntry {
  studyShortCode?: string
  subjectName: string
  collectionDate?: string
  dateFrom?: string
  dateTo?: string
}

function parseSubjectFilterCsvToRawEntries(
  csvText: string,
  hasDefaultStudyCode: boolean,
): RawSubjectEntry[] {
  try {
    const rows = parseMultiStudyExportFilterCsv(csvText)
    return rows.map((row) => ({
      studyShortCode: row.study_short_code,
      subjectName: row.subject_name,
      collectionDate: row.collection_date,
      dateFrom: row.date_from,
      dateTo: row.date_to,
    }))
  } catch (multiErr) {
    const message = multiErr instanceof Error ? multiErr.message : String(multiErr)
    const missingStudyCol =
      multiErr instanceof MissingExportFilterColumnError &&
      multiErr.columnKey === 'study_short_code'
    if (missingStudyCol && hasDefaultStudyCode) {
      try {
        const singleRows = parseSingleStudyExportFilterCsv(csvText)
        return singleRows.map((row) => ({
          subjectName: row.subject_name,
          collectionDate: row.collection_date,
          dateFrom: row.date_from,
          dateTo: row.date_to,
        }))
      } catch (singleErr) {
        const singleMsg = singleErr instanceof Error ? singleErr.message : String(singleErr)
        throw new ValidationError(`Invalid Export filter file: ${singleMsg}`)
      }
    }
    if (missingStudyCol) {
      throw new ValidationError(
        `Invalid Export filter file: ${message} (or provide studyShortCode on the selection).`,
      )
    }
    throw new ValidationError(`Invalid Export filter file: ${message}`)
  }
}

/**
 * Resolve an MCP `ContainerSelectionInput` (using Study short codes, specimen type names,
 * Tag names, Location paths, or an uploaded Export filter file reference) into a
 * `ContainerExportSelection` ready for the Container export runners. Fails with `UnknownNameError`
 * (with closest matches) on unknown names, or `ValidationError` on invalid list sizes,
 * invalid/expired/unowned references, or malformed CSV entries.
 */
export async function resolveMcpContainerSelection(
  db: Database,
  input: ContainerSelectionInput,
  transferCtx?: ResolveMcpSelectionTransferContext,
): Promise<ContainerExportSelection> {
  switch (input.kind) {
    case 'study': {
      const resolvedStudy = await resolveStudyByShortCode(db, input.studyShortCode)
      const filters = await resolveMcpSelectionFilters(db, input.filters)
      return {
        kind: 'study',
        studyCode: resolvedStudy.shortCode,
        filters,
      }
    }

    case 'subjects': {
      const hasInline = input.subjects !== undefined
      const hasFile = input.filterFileRef !== undefined
      if (hasInline && hasFile) {
        throw new ValidationError('Specify either subjects or filterFileRef, not both.')
      }
      if (!hasInline && !hasFile) {
        throw new ValidationError('Specify either subjects or filterFileRef.')
      }

      let rawEntries: RawSubjectEntry[]
      if (hasFile) {
        const csvText = await readExportFilterCsvText(db, input.filterFileRef!, transferCtx)
        rawEntries = parseSubjectFilterCsvToRawEntries(csvText, input.studyShortCode !== undefined)
      } else {
        const inlineSubjects = input.subjects!
        if (inlineSubjects.length === 0) {
          throw new ValidationError('subjects must contain at least one Subject entry.')
        }
        if (inlineSubjects.length > MAX_INLINE_SELECTION_ENTRIES) {
          throw new ValidationError(
            `Inline subject lists are limited to ${MAX_INLINE_SELECTION_ENTRIES} entries (received ${inlineSubjects.length}). Upload an Export filter file with upload_filter_file for larger lists.`,
          )
        }
        rawEntries = inlineSubjects
      }

      const studyCodeCache = new Map<string, string>()
      const resolveStudyCode = async (rawCode: string): Promise<string> => {
        const key = rawCode.trim().toLowerCase()
        const cached = studyCodeCache.get(key)
        if (cached !== undefined) return cached
        const resolved = await resolveStudyByShortCode(db, rawCode)
        studyCodeCache.set(key, resolved.shortCode)
        return resolved.shortCode
      }

      const defaultStudyCode =
        input.studyShortCode !== undefined ? await resolveStudyCode(input.studyShortCode) : undefined

      const entries: MultiStudyExportEntry[] = []
      for (const item of rawEntries) {
        const subjectName = item.subjectName.trim()
        if (subjectName.length === 0) {
          throw new ValidationError('Each Subject entry must have a non-empty subjectName.')
        }

        const rawStudyCode = item.studyShortCode ?? defaultStudyCode
        if (!rawStudyCode) {
          throw new ValidationError(
            `Subject "${subjectName}" is missing studyShortCode (provide it on each entry or at the selection level).`,
          )
        }
        const canonicalStudyCode =
          item.studyShortCode !== undefined ? await resolveStudyCode(item.studyShortCode) : rawStudyCode

        const collectionDate = item.collectionDate?.trim() || undefined
        const dateFrom = item.dateFrom?.trim() || undefined
        const dateTo = item.dateTo?.trim() || undefined

        if (collectionDate !== undefined && (dateFrom !== undefined || dateTo !== undefined)) {
          throw new ValidationError(
            `Subject "${subjectName}" cannot combine collectionDate with dateFrom/dateTo.`,
          )
        }

        entries.push({
          study_short_code: canonicalStudyCode,
          subject_name: subjectName,
          ...(collectionDate !== undefined ? { collection_date: collectionDate } : {}),
          ...(dateFrom !== undefined ? { date_from: dateFrom } : {}),
          ...(dateTo !== undefined ? { date_to: dateTo } : {}),
        })
      }

      const filters = await resolveMcpSelectionFilters(db, input.filters)
      return {
        kind: 'subjects',
        entries,
        filters,
        dateTolerance: input.dateTolerance ?? 0,
      }
    }

    case 'micronix_barcodes': {
      const hasInline = input.barcodes !== undefined
      const hasFile = input.filterFileRef !== undefined
      if (hasInline && hasFile) {
        throw new ValidationError('Specify either barcodes or filterFileRef, not both.')
      }
      if (!hasInline && !hasFile) {
        throw new ValidationError('Specify either barcodes or filterFileRef.')
      }

      let barcodes: string[]
      if (hasFile) {
        const csvText = await readExportFilterCsvText(db, input.filterFileRef!, transferCtx)
        try {
          barcodes = parseBarcodeExportFilterCsv(csvText)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          throw new ValidationError(`Invalid Export filter file: ${message}`)
        }
      } else {
        const inlineBarcodes = input.barcodes!
        if (inlineBarcodes.length === 0) {
          throw new ValidationError('barcodes must contain at least one micronix barcode.')
        }
        if (inlineBarcodes.length > MAX_INLINE_SELECTION_ENTRIES) {
          throw new ValidationError(
            `Inline barcode lists are limited to ${MAX_INLINE_SELECTION_ENTRIES} entries (received ${inlineBarcodes.length}). Upload an Export filter file with upload_filter_file for larger lists.`,
          )
        }

        barcodes = inlineBarcodes.map((raw) => raw.trim())
        if (barcodes.some((b) => b.length === 0)) {
          throw new ValidationError('barcodes must not contain blank entries.')
        }
      }

      return {
        kind: 'micronix_barcodes',
        barcodes,
      }
    }

    case 'collection': {
      const resolved = await resolveLiveCollection(db, {
        name: input.name,
        barcode: input.barcode,
        collectionType: input.collectionType,
      })
      const includeArchived =
        input.includeArchived === true ||
        (input.filters?.custody !== undefined && input.filters.custody.includes('archived'))
      const defaultCustody: readonly CustodyStatus[] = includeArchived
        ? ['on_site', 'off_site', 'archived']
        : ['on_site', 'off_site']
      const filters = await resolveMcpSelectionFilters(db, input.filters, defaultCustody)
      if (input.includeArchived === true && filters.custody && !filters.custody.includes('archived')) {
        filters.custody = [...filters.custody, 'archived']
      }
      return {
        kind: 'collection',
        collectionType: resolved.type,
        collectionId: resolved.id,
        collectionName: resolved.name,
        ...(resolved.barcode ? { collectionBarcode: resolved.barcode } : {}),
        ...(resolved.locationPath ? { locationPath: resolved.locationPath } : {}),
        includeArchived,
        ...(input.includeEmptyPositions ? { includeEmptyPositions: true } : {}),
        filters,
      }
    }

    case 'location': {
      const resolved = await resolveLocationByPath(db, input.locationPath)
      const filters = await resolveMcpSelectionFilters(db, input.filters, ['on_site', 'off_site'])
      return {
        kind: 'location',
        locationId: resolved.id,
        locationPath: resolved.path,
        filters,
      }
    }

    case 'control_batch': {
      const resolvedBatches = await resolveControlBatchesByName(db, input.names)
      const uniqueBatches = [
        ...new Map(resolvedBatches.map((b) => [b.id, b])).values(),
      ]
      const filters = await resolveMcpSelectionFilters(db, input.filters)
      return {
        kind: 'control_batch',
        batches: uniqueBatches.map((b) => ({
          id: b.id,
          name: b.name,
          ...(b.definitionName ? { definitionName: b.definitionName } : {}),
        })),
        filters,
      }
    }

    case 'control_definition': {
      const resolvedDefs = await resolveControlDefinitionsByName(db, input.names)
      const uniqueDefs = [
        ...new Map(resolvedDefs.map((d) => [d.id, d])).values(),
      ]
      const filters = await resolveMcpSelectionFilters(db, input.filters)
      return {
        kind: 'control_definition',
        definitions: uniqueDefs.map((d) => ({ id: d.id, name: d.name })),
        filters,
      }
    }
  }
}

export interface ResolvedMcpExportColumns {
  columns: string[] | undefined
  configurationName?: string
  source: 'configuration' | 'explicit' | 'default_configuration' | 'all'
}

const VALID_EXPORT_COLUMN_KEYS = EXPORT_ENTRY_COLUMNS.map((c) => c.key)

/**
 * Resolve Container export columns for an MCP tool call:
 * - Named Export configuration (personal takes priority over shared, matching the web app)
 * - Explicit list of Export column keys (validated against EXPORT_ENTRY_COLUMNS)
 * - Neither -> user's default Export configuration (personal default overrides shared default),
 *   or all Export columns when no default configuration is set.
 */
export async function resolveMcpExportColumns(
  db: Database,
  userId: number,
  options: { configurationName?: string; columns?: readonly string[] },
): Promise<ResolvedMcpExportColumns> {
  if (options.configurationName !== undefined && options.columns !== undefined) {
    throw new ValidationError('Specify either configurationName or columns, not both.')
  }

  if (options.configurationName !== undefined) {
    const { configurations } = await listEffectiveExportConfigurations(db, userId)
    const trimmed = options.configurationName.trim()

    // Personal takes precedence over shared, matching getExportConfigurationByName
    const personal = configurations.filter((c) => c.scope === 'personal')
    const shared = configurations.filter((c) => c.scope === 'shared')
    const ordered = [...personal, ...shared]

    const exact = ordered.find((c) => c.name === trimmed)
    const lowered = trimmed.toLowerCase()
    const matched = exact ?? ordered.find((c) => c.name.toLowerCase() === lowered)

    if (!matched) {
      const uniqueNames = [...new Set(configurations.map((c) => c.name))]
      throw new UnknownNameError(
        'export_configuration',
        options.configurationName,
        findClosestMatches(trimmed, uniqueNames),
      )
    }

    return {
      columns: matched.columns,
      configurationName: matched.name,
      source: 'configuration',
    }
  }

  if (options.columns !== undefined) {
    if (options.columns.length === 0) {
      throw new ValidationError('columns must contain at least one Export column key.')
    }

    const resolvedKeys = options.columns.map((raw) => {
      const trimmed = raw.trim()
      const exact = VALID_EXPORT_COLUMN_KEYS.find((k) => k === trimmed)
      if (exact) return exact
      const lowered = trimmed.toLowerCase()
      const ci = VALID_EXPORT_COLUMN_KEYS.find((k) => k.toLowerCase() === lowered)
      if (ci) return ci
      throw new UnknownNameError(
        'export_column',
        raw,
        findClosestMatches(trimmed, VALID_EXPORT_COLUMN_KEYS),
      )
    })

    return {
      columns: resolvedKeys,
      source: 'explicit',
    }
  }

  const { configurations } = await listEffectiveExportConfigurations(db, userId)
  const defaultConfig = configurations.find((c) => c.isDefault)
  if (defaultConfig) {
    return {
      columns: defaultConfig.columns,
      configurationName: defaultConfig.name,
      source: 'default_configuration',
    }
  }

  return {
    columns: undefined,
    source: 'all',
  }
}
