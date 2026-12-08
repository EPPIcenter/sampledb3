import {
  addSubjectDates,
  DEFAULT_EXPORT_COLUMN_KEYS,
  gridCellKeys,
  gridPositionKey,
  serializeCsv,
  subjectDateSelections,
  type ContainerExportData,
  type SubjectDateFilter,
  type SubjectDateSelection,
} from '@sampledb/contract'
import { eq, inArray } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { controlBatch, cryovialTube, location, micronixTube, staticWell } from '../../db/schema'
import {
  containerTypesFilter,
  selectContainers,
  type ContainerSelection,
  type CustodyStatus,
  type ContainerSelectionFilters,
  type SubjectSelectionEntry,
} from '../container-selection'
import { ExpectedNotFoundError, RouteError } from '../error-handler'
import { getDefaultExportConfiguration } from '../settings'
import { filterContainerExportColumns, resolveExportColumnKeys } from './columns'
import { enrichContainerData } from './enrich'
import { formatAsCSV, formatAsExcel, formatAsJSON } from './format'
import { resolveMicronixBarcodesToContainers } from './query'
import { buildExportSummary, validateStudyCodes } from './validate'
import {
  resolveStudyRecordByShortCode,
  resolveSubjectNamesByStudy,
  resolveSubjectsByStudyGrouped,
} from '../identifier-resolution'
import type {
  BarcodeExportSummary,
  ContainerExportSelection,
  ContainerExportSelectionFilters,
  ContainerExportSelectionSummary,
  CSVExportOptions,
  ExportFilters,
  ExportSummary,
  MultiStudyExportEntry,
  MultiStudyExportSummary,
  StudyExportSummary,
  StudyRecord,
} from './types'
import type { SelectedContainer, SelectedSpecimen } from '../container-selection'

export type ContainerExportFormat = 'csv' | 'xlsx' | 'json'

export function parseCSVExportOptions(params: {
  csv_delimiter?: ',' | ';' | '\t'
  csv_bom?: boolean | string
  csv_line_ending?: 'LF' | 'CRLF'
}): CSVExportOptions {
  return {
    delimiter: params.csv_delimiter ?? ',',
    bom: params.csv_bom !== false && params.csv_bom !== 'false',
    lineEnding: params.csv_line_ending === 'LF' ? 'lf' : 'crlf',
  }
}

export function formatExportTimestamp(date: Date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  const seconds = String(date.getSeconds()).padStart(2, '0')
  return `${year}-${month}-${day}_${hours}-${minutes}-${seconds}`
}

export interface PostExportEnvelope {
  summary: unknown
  data: unknown
  format: ContainerExportFormat
  filename: string
}

export function buildPostExportEnvelope(params: {
  format: ContainerExportFormat
  filenameBase: string
  summary: unknown
  jsonData?: ContainerExportData[]
  csv?: string
  xlsx?: Buffer
}): PostExportEnvelope {
  const { format, filenameBase, summary, jsonData, csv, xlsx } = params

  if (format === 'json') {
    return {
      summary,
      data: jsonData ?? [],
      format: 'json',
      filename: `${filenameBase}.json`,
    }
  }

  if (format === 'csv') {
    return {
      summary,
      data: Buffer.from(csv ?? '').toString('base64'),
      format: 'csv',
      filename: `${filenameBase}.csv`,
    }
  }

  return {
    summary,
    data: (xlsx ?? Buffer.from('')).toString('base64'),
    format: 'xlsx',
    filename: `${filenameBase}.xlsx`,
  }
}

/** Refuse an unknown Location id with 404 so an export never answers a bad Location with an empty file. */
async function requireLocationExists(database: Database, locationId: number | undefined): Promise<void> {
  if (locationId === undefined) return
  const found = await database
    .select({ id: location.id })
    .from(location)
    .where(eq(location.id, locationId))
    .get()
  if (!found) {
    throw new ExpectedNotFoundError(`Location with id ${locationId} not found`)
  }
}

/** Custody status a Study or subject-list export selects when the request names none (ADR 0011). */
export const DEFAULT_EXPORT_CUSTODY: readonly CustodyStatus[] = ['on_site']

/**
 * Container selection filters for an export request (ADR 0011). Export's
 * `created_from`/`created_to` mean Container created; `specimen_created_from`/`specimen_created_to`
 * mean Specimen created. Omitted `custody` exports on-site Containers only (ADR 0015).
 */
function exportSelectionFilters(filters: Omit<ExportFilters, 'study'>): ContainerSelectionFilters {
  return {
    custody: filters.custody ?? DEFAULT_EXPORT_CUSTODY,
    specimenTypeIds: filters.specimen_type_ids,
    collectionDate: { from: filters.date_from, to: filters.date_to },
    specimenCreated: { from: filters.specimen_created_from, to: filters.specimen_created_to },
    containerCreated: { from: filters.created_from, to: filters.created_to },
    containerTypes: containerTypesFilter(filters.container_types),
    tagIds: filters.tag_ids,
    locationId: filters.location_id,
  }
}

/** A Subject's dates for a subject-list selection; undefined when it selects all of them. */
function subjectDateFilters(selection: SubjectDateSelection): SubjectDateFilter[] | undefined {
  return selection.kind === 'dates' ? selection.filters : undefined
}

/** Subject names by Subject id, inverting a name to id map. */
function subjectNamesById(subjectIdsByName: ReadonlyMap<string, number>): Map<number, string> {
  return new Map([...subjectIdsByName].map(([name, id]) => [id, name]))
}

/** Placeholder study for export metadata when an export spans Studies or has none (ADR 0011). */
const MULTI_STUDY_RECORD: StudyRecord = {
  id: 0,
  shortCode: 'MULTI',
  title: 'Multi-Study Export',
  description: null,
  leadPerson: '',
  isLongitudinal: false,
  created: '',
  lastUpdated: '',
  createdBy: null,
  updatedBy: null,
}

/** The filters and Study a JSON export records in its metadata. */
interface JsonExportMetadata {
  filters: ExportFilters
  study: StudyRecord
}

/** JSON export metadata for an export that spans Studies or has none. */
const MULTI_STUDY_METADATA: JsonExportMetadata = { filters: { study: 'MULTI' }, study: MULTI_STUDY_RECORD }

type FormattedContainerExport =
  | { kind: 'json'; json: Awaited<ReturnType<typeof formatAsJSON>> }
  | { kind: 'csv'; csv: string }
  | { kind: 'xlsx'; xlsx: Buffer }

async function formatContainerExport(
  database: Database,
  data: ContainerExportData[],
  params: {
    format: ContainerExportFormat
    columns: string[] | undefined
    csvOptions: CSVExportOptions | undefined
    userId: number | null | undefined
    /** Defaults to the multi-study placeholder. */
    metadata?: JsonExportMetadata
  }
): Promise<FormattedContainerExport> {
  const { format, columns, csvOptions, userId, metadata = MULTI_STUDY_METADATA } = params
  if (format === 'json') {
    const json = await formatAsJSON(database, data, metadata.filters, metadata.study, columns, userId)
    return { kind: 'json', json }
  }

  if (format === 'csv') {
    return { kind: 'csv', csv: await formatAsCSV(database, data, columns, csvOptions, userId) }
  }

  return { kind: 'xlsx', xlsx: await formatAsExcel(database, data, columns, userId) }
}

/** A formatted export's data, as `buildPostExportEnvelope` takes it. */
function postEnvelopeData(
  formatted: FormattedContainerExport,
): { jsonData?: ContainerExportData[]; csv?: string; xlsx?: Buffer } {
  switch (formatted.kind) {
    case 'json':
      return { jsonData: formatted.json.containers }
    case 'csv':
      return { csv: formatted.csv }
    case 'xlsx':
      return { xlsx: formatted.xlsx }
  }
}

export async function runSingleStudyContainerExportGet(
  database: Database,
  params: {
    filters: ExportFilters
    format?: ContainerExportFormat
    columns?: string[]
    csvOptions?: CSVExportOptions
    userId?: number | null
    countOnly?: boolean
  }
): Promise<{ kind: 'count'; count: number } | (FormattedContainerExport & { filename: string })> {
  const { filters, format, columns, csvOptions, userId, countOnly } = params
  let studyRecord: StudyRecord
  let containers: SelectedContainer[]

  if (filters.subject_ids?.length) {
    const found = await resolveStudyRecordByShortCode(database, filters.study)
    if (!found) {
      throw new ExpectedNotFoundError(`Study with short code '${filters.study}' not found`)
    }
    await requireLocationExists(database, filters.location_id)
    studyRecord = found
    const selection: ContainerSelection = {
      kind: 'subjects',
      subjects: filters.subject_ids.map((subjectId) => ({ studyId: studyRecord.id, subjectId })),
      filters: exportSelectionFilters(filters),
    }
    containers = (await selectContainers(database, selection)).containers
  } else {
    const selected = await selectStudyForExport(database, {
      studyCode: filters.study,
      filters,
    })
    studyRecord = selected.studyRecord
    containers = selected.containers
  }

  if (countOnly) {
    return { kind: 'count', count: containers.length }
  }

  if (containers.length === 0) {
    throw new ExpectedNotFoundError('No containers found for this study')
  }

  const validFormats: ContainerExportFormat[] = ['csv', 'xlsx', 'json']
  if (!format || !validFormats.includes(format)) {
    throw new RouteError(400, { error: 'Invalid format. Use csv, xlsx, or json.' })
  }

  const enrichedData = await enrichContainerData(database, containers)
  const formatted = await formatContainerExport(database, enrichedData, {
    format,
    columns,
    csvOptions,
    userId,
    metadata: { filters, study: studyRecord },
  })
  const filenameBase = `study_${studyRecord.shortCode}_export_${formatExportTimestamp()}`
  return { ...formatted, filename: `${filenameBase}.${formatted.kind}` }
}

export async function runSingleStudyContainerExportPost(
  database: Database,
  params: {
    studyCode: string
    subjectNames: string[]
    filters: Omit<ExportFilters, 'study' | 'subject_ids' | 'subject_dates'>
    format: ContainerExportFormat
    columns?: string[]
    csvOptions?: CSVExportOptions
    userId?: number | null
    countOnly?: boolean
    /** Per-Subject collection dates, keyed by subject name. A null entry means undated. */
    subjectDates?: Record<string, SubjectDateFilter | SubjectDateFilter[] | null>
    dateTolerance?: number
  }
): Promise<PostExportEnvelope | { count: number; summary: ExportSummary }> {
  const {
    studyCode,
    subjectNames,
    filters,
    format,
    columns,
    csvOptions,
    userId,
    countOnly,
    subjectDates,
    dateTolerance = 0,
  } = params

  const studyRecord = await resolveStudyRecordByShortCode(database, studyCode)
  if (!studyRecord) {
    throw new ExpectedNotFoundError('Study not found')
  }
  await requireLocationExists(database, filters.location_id)

  const subjectNameToId = await resolveSubjectNamesByStudy(database, subjectNames, studyRecord.id)
  const subjectIdToName = subjectNamesById(subjectNameToId)

  if (subjectNameToId.size === 0) {
    const summary: ExportSummary = {
      total_containers: 0,
      subjects_with_results: [],
      subjects_no_results: [],
      subjects_not_found: subjectNames,
      errors: [],
    }

    if (countOnly) {
      return { count: 0, summary }
    }

    return buildPostExportEnvelope({
      format,
      filenameBase: `study_${studyCode}_export_${formatExportTimestamp()}`,
      summary,
      jsonData: [],
      csv: '',
      xlsx: Buffer.from(''),
    })
  }

  const subjects: SubjectSelectionEntry[] = [...subjectNameToId].map(([name, subjectId]) => ({
    studyId: studyRecord.id,
    subjectId,
    dates: subjectDateFilters(addSubjectDates(undefined, subjectDates?.[name])),
  }))
  const result = await selectContainers(database, {
    kind: 'subjects',
    subjects,
    dateTolerance,
    filters: exportSelectionFilters(filters),
  })

  if (countOnly) {
    const summary: ExportSummary = {
      total_containers: result.containers.length,
      subjects_with_results: [],
      subjects_no_results: [],
      subjects_not_found: subjectNames.filter((name) => !subjectNameToId.has(name)),
      errors: [],
    }

    return { count: result.containers.length, summary }
  }

  const enrichedData = await enrichContainerData(database, result.containers)

  const summary = await buildExportSummary(
    enrichedData,
    subjectNames,
    subjectNameToId,
    subjectIdToName
  )

  const formatted = await formatContainerExport(database, enrichedData, {
    format,
    columns,
    csvOptions,
    userId,
    metadata: { filters: { ...filters, study: studyCode, date_tolerance: dateTolerance }, study: studyRecord },
  })

  return buildPostExportEnvelope({
    format,
    filenameBase: `study_${studyRecord.shortCode}_export_${formatExportTimestamp()}`,
    summary,
    ...postEnvelopeData(formatted),
  })
}

/**
 * Build a Study's Export summary counts directly from Container selection rows,
 * avoiding full read-view enrichment when only counts or a preview slice are needed.
 */
function summarizeStudySelection(
  containers: readonly SelectedContainer[],
  specimensById: ReadonlyMap<number, SelectedSpecimen>,
  requestedSubjectNames: readonly string[],
  subjectNameToId: ReadonlyMap<string, number>,
  subjectIdToName: ReadonlyMap<number, string>,
): {
  containers: number
  subjects_with_results: Array<{ name: string; count: number }>
  subjects_no_results: string[]
  subjects_not_found: string[]
} {
  const subjectCounts = new Map<number, number>()
  let studyContainerCount = 0

  for (const container of containers) {
    const subjectId = specimensById.get(container.specimenId)?.studySubjectId
    if (subjectId != null && subjectIdToName.has(subjectId)) {
      subjectCounts.set(subjectId, (subjectCounts.get(subjectId) ?? 0) + 1)
      studyContainerCount += 1
    }
  }

  const subjects_with_results: Array<{ name: string; count: number }> = []
  for (const [subjectId, count] of subjectCounts.entries()) {
    const name = subjectIdToName.get(subjectId)
    if (name) {
      subjects_with_results.push({ name, count })
    }
  }

  const uniqueRequestedNames = [...new Set(requestedSubjectNames)]
  const subjects_not_found: string[] = []
  const subjects_no_results: string[] = []
  for (const subjectName of uniqueRequestedNames) {
    const subjectId = subjectNameToId.get(subjectName)
    if (subjectId === undefined) {
      subjects_not_found.push(subjectName)
    } else if (!subjectCounts.has(subjectId)) {
      subjects_no_results.push(subjectName)
    }
  }

  return {
    containers: studyContainerCount,
    subjects_with_results,
    subjects_no_results,
    subjects_not_found,
  }
}

async function selectStudyForExport(
  database: Database,
  params: {
    studyCode: string
    filters: ContainerExportSelectionFilters
  },
): Promise<{
  studyRecord: StudyRecord
  containers: SelectedContainer[]
  summary: StudyExportSummary
}> {
  const studyRecord = await resolveStudyRecordByShortCode(database, params.studyCode)
  if (!studyRecord) {
    throw new ExpectedNotFoundError(`Study with short code '${params.studyCode}' not found`)
  }
  await requireLocationExists(database, params.filters.location_id)

  const result = await selectContainers(database, {
    kind: 'study',
    studyId: studyRecord.id,
    filters: exportSelectionFilters(params.filters),
  })

  return {
    studyRecord,
    containers: result.containers,
    summary: {
      total_containers: result.containers.length,
      study_code: studyRecord.shortCode,
      study_title: studyRecord.title,
      study_lead_person: studyRecord.leadPerson,
    },
  }
}

async function selectSubjectsForExport(
  database: Database,
  params: {
    entries: MultiStudyExportEntry[]
    filters: ContainerExportSelectionFilters
    dateTolerance?: number
  },
): Promise<{
  containers: SelectedContainer[]
  summary: MultiStudyExportSummary
  invalidStudyCodes: boolean
}> {
  const { entries, filters, dateTolerance = 0 } = params
  await requireLocationExists(database, filters.location_id)

  const validation = await validateStudyCodes(
    database,
    entries.map((entry) => entry.study_short_code),
  )
  if (validation.invalid.length > 0) {
    return {
      containers: [],
      invalidStudyCodes: true,
      summary: {
        total_containers: 0,
        studies: [],
        invalid_study_codes: validation.invalid,
        errors: [`Invalid study codes: ${validation.invalid.join(', ')}`],
      },
    }
  }

  const entriesByStudy = new Map<number, MultiStudyExportEntry[]>()
  for (const entry of entries) {
    const studyId = validation.valid.get(entry.study_short_code)!
    const studyEntries = entriesByStudy.get(studyId)
    if (studyEntries) studyEntries.push(entry)
    else entriesByStudy.set(studyId, [entry])
  }
  const subjectsByStudy = await resolveSubjectsByStudyGrouped(
    database,
    entries.map((entry) => ({
      studyId: validation.valid.get(entry.study_short_code)!,
      subjectName: entry.subject_name,
    })),
  )

  // The whole upload is one subject-list selection. A Subject listed without a date matches
  // every collection date.
  const subjects: SubjectSelectionEntry[] = []
  for (const [studyId, studyEntries] of entriesByStudy) {
    const subjectIds = subjectsByStudy.get(studyId) ?? new Map<string, number>()
    for (const [subjectName, selection] of subjectDateSelections(studyEntries)) {
      const subjectId = subjectIds.get(subjectName)
      if (subjectId === undefined) continue
      subjects.push({ studyId, subjectId, dates: subjectDateFilters(selection) })
    }
  }

  const selected =
    subjects.length > 0
      ? await selectContainers(database, {
          kind: 'subjects',
          subjects,
          dateTolerance,
          filters: exportSelectionFilters(filters),
        })
      : { containers: [] as SelectedContainer[], specimens: [] as SelectedSpecimen[] }

  const specimensById = new Map(selected.specimens.map((s) => [s.id, s]))

  // The Export summary groups the one selection by Study.
  const studySummaries: MultiStudyExportSummary['studies'] = []
  for (const [studyId, studyEntries] of entriesByStudy) {
    const studyRecord = validation.studies.get(studyId)!
    const subjectNameToId = subjectsByStudy.get(studyId) ?? new Map<string, number>()
    const subjectIdToName = subjectNamesById(subjectNameToId)
    const studySummary = summarizeStudySelection(
      selected.containers,
      specimensById,
      studyEntries.map((entry) => entry.subject_name),
      subjectNameToId,
      subjectIdToName,
    )
    studySummaries.push({
      study_code: studyRecord.shortCode,
      study_title: studyRecord.title,
      study_lead_person: studyRecord.leadPerson,
      containers: studySummary.containers,
      subjects_with_results: studySummary.subjects_with_results,
      subjects_no_results: studySummary.subjects_no_results,
      subjects_not_found: studySummary.subjects_not_found,
    })
  }

  return {
    containers: selected.containers,
    invalidStudyCodes: false,
    summary: {
      total_containers: selected.containers.length,
      studies: studySummaries,
      invalid_study_codes: [],
    },
  }
}

/**
 * A micronix barcode list takes no custody filter: Archived containers stay exportable by barcode,
 * and the summary counts them (ADR 0015).
 */
async function selectBarcodesForExport(
  database: Database,
  barcodes: string[],
): Promise<{
  containers: SelectedContainer[]
  summary: BarcodeExportSummary
}> {
  // Selected Containers carry no barcode, so found and not found come from the tubes.
  const barcodeToContainerId = await resolveMicronixBarcodesToContainers(database, barcodes)
  const foundBarcodes = Array.from(barcodeToContainerId.keys())

  const selected = await selectContainers(database, { kind: 'micronixBarcodes', barcodes: foundBarcodes })
  const barcodesNotFound = [...new Set(barcodes)].filter((barcode) => !barcodeToContainerId.has(barcode))

  return {
    containers: selected.containers,
    summary: {
      total_containers: selected.containers.length,
      archived_count: selected.containers.filter((container) => container.archivedAt != null).length,
      barcodes_found: foundBarcodes,
      barcodes_not_found: barcodesNotFound,
    },
  }
}

async function executeContainerExportSelection(
  database: Database,
  selection: ContainerExportSelection,
): Promise<{
  containers: SelectedContainer[]
  summary: ContainerExportSelectionSummary
  studyRecord?: StudyRecord
}> {
  switch (selection.kind) {
    case 'study': {
      const selected = await selectStudyForExport(database, {
        studyCode: selection.studyCode,
        filters: selection.filters,
      })
      return {
        containers: selected.containers,
        summary: { kind: 'study', ...selected.summary },
        studyRecord: selected.studyRecord,
      }
    }
    case 'subjects': {
      const selected = await selectSubjectsForExport(database, {
        entries: selection.entries,
        filters: selection.filters,
        dateTolerance: selection.dateTolerance,
      })
      return {
        containers: selected.containers,
        summary: { kind: 'subjects', ...selected.summary },
      }
    }
    case 'micronix_barcodes': {
      const selected = await selectBarcodesForExport(database, selection.barcodes)
      return {
        containers: selected.containers,
        summary: { kind: 'micronix_barcodes', ...selected.summary },
      }
    }
    case 'collection': {
      await requireLocationExists(database, selection.filters.location_id)
      const includeArchived =
        selection.includeArchived === true ||
        (selection.filters.custody !== undefined && selection.filters.custody.includes('archived'))
      const defaultCustody: readonly CustodyStatus[] = includeArchived
        ? ['on_site', 'off_site', 'archived']
        : ['on_site', 'off_site']
      const selected = await selectContainers(database, {
        kind: 'collection',
        collectionType: selection.collectionType,
        collectionId: selection.collectionId,
        includeArchived,
        filters: {
          ...exportSelectionFilters(selection.filters),
          custody: selection.filters.custody ?? defaultCustody,
        },
      })

      let emptyPositions: string[] | undefined
      if (
        selection.includeEmptyPositions &&
        (selection.collectionType === 'micronix_plate' || selection.collectionType === 'cryovial_box')
      ) {
        const occupied = new Set<string>()
        if (selection.collectionType === 'micronix_plate') {
          const [tubes, wells] = await Promise.all([
            database
              .select({ position: micronixTube.position })
              .from(micronixTube)
              .where(eq(micronixTube.collectionId, selection.collectionId)),
            database
              .select({ position: staticWell.position })
              .from(staticWell)
              .where(eq(staticWell.collectionId, selection.collectionId)),
          ])
          for (const row of [...tubes, ...wells]) {
            const key = gridPositionKey(row.position, 'micronix_plate')
            if (key) occupied.add(key)
          }
          emptyPositions = gridCellKeys('micronix_plate').filter((cell) => !occupied.has(cell))
        } else {
          const tubes = await database
            .select({ position: cryovialTube.position })
            .from(cryovialTube)
            .where(eq(cryovialTube.collectionId, selection.collectionId))
          for (const row of tubes) {
            const key = gridPositionKey(row.position, 'cryovial_box')
            if (key) occupied.add(key)
          }
          emptyPositions = gridCellKeys('cryovial_box').filter((cell) => !occupied.has(cell))
        }
      }

      return {
        containers: selected.containers,
        summary: {
          kind: 'collection',
          total_containers: selected.containers.length,
          archived_count: selected.containers.filter((c) => c.archivedAt != null).length,
          collection_type: selection.collectionType,
          collection_name: selection.collectionName,
          ...(selection.collectionBarcode ? { collection_barcode: selection.collectionBarcode } : {}),
          ...(selection.locationPath ? { location_path: selection.locationPath } : {}),
          ...(emptyPositions !== undefined
            ? { empty_positions: emptyPositions, empty_position_count: emptyPositions.length }
            : {}),
        },
      }
    }
    case 'location': {
      await requireLocationExists(database, selection.locationId)
      const selected = await selectContainers(database, {
        kind: 'database',
        filters: {
          ...exportSelectionFilters({
            ...selection.filters,
            location_id: selection.locationId,
          }),
          custody: selection.filters.custody ?? ['on_site', 'off_site'],
        },
      })
      return {
        containers: selected.containers,
        summary: {
          kind: 'location',
          total_containers: selected.containers.length,
          location_path: selection.locationPath,
        },
      }
    }
    case 'control_batch': {
      await requireLocationExists(database, selection.filters.location_id)
      const batchIds = selection.batches.map((b) => b.id)
      const selected = await selectContainers(database, {
        kind: 'controlBatches',
        controlBatchIds: batchIds,
        filters: exportSelectionFilters(selection.filters),
      })
      const specimensById = new Map(selected.specimens.map((s) => [s.id, s]))
      const countByBatchId = new Map<number, number>()
      for (const c of selected.containers) {
        const batchId = specimensById.get(c.specimenId)?.controlBatchId
        if (batchId != null) {
          countByBatchId.set(batchId, (countByBatchId.get(batchId) ?? 0) + 1)
        }
      }
      return {
        containers: selected.containers,
        summary: {
          kind: 'control_batch',
          total_containers: selected.containers.length,
          control_batches: selection.batches.map((b) => ({
            name: b.name,
            ...(b.definitionName ? { definition_name: b.definitionName } : {}),
            containers: countByBatchId.get(b.id) ?? 0,
          })),
        },
      }
    }
    case 'control_definition': {
      await requireLocationExists(database, selection.filters.location_id)
      const defIds = selection.definitions.map((d) => d.id)
      const selected = await selectContainers(database, {
        kind: 'controlDefinitions',
        controlDefinitionIds: defIds,
        filters: exportSelectionFilters(selection.filters),
      })
      const batches =
        defIds.length > 0
          ? await database
              .select({ id: controlBatch.id, definitionId: controlBatch.controlDefinitionId })
              .from(controlBatch)
              .where(inArray(controlBatch.controlDefinitionId, defIds))
          : []
      const defIdByBatchId = new Map(batches.map((b) => [b.id, b.definitionId]))
      const specimensById = new Map(selected.specimens.map((s) => [s.id, s]))
      const countByDefId = new Map<number, number>()
      for (const c of selected.containers) {
        const batchId = specimensById.get(c.specimenId)?.controlBatchId
        const defId = batchId != null ? defIdByBatchId.get(batchId) : undefined
        if (defId != null) {
          countByDefId.set(defId, (countByDefId.get(defId) ?? 0) + 1)
        }
      }
      return {
        containers: selected.containers,
        summary: {
          kind: 'control_definition',
          total_containers: selected.containers.length,
          control_definitions: selection.definitions.map((d) => ({
            name: d.name,
            containers: countByDefId.get(d.id) ?? 0,
          })),
        },
      }
    }
  }
}

/**
 * Count Containers and return the Export summary for any of the three Container export
 * selection kinds (study, subjects, micronix_barcodes), without loading read views or rows.
 */
export async function runContainerExportCount(
  database: Database,
  selection: ContainerExportSelection,
): Promise<{ count: number; summary: ContainerExportSelectionSummary }> {
  const { containers, summary } = await executeContainerExportSelection(database, selection)
  return { count: containers.length, summary }
}

async function resolveExportColumnKeysWithFallback(
  database: Database,
  enrichedData: ContainerExportData[],
  columns?: string[],
  userId?: number | null,
): Promise<string[]> {
  if (enrichedData.length > 0) {
    return resolveExportColumnKeys(database, enrichedData, columns, userId)
  }
  if (columns && columns.length > 0) {
    return [...columns]
  }
  return (await getDefaultExportConfiguration(database, userId))?.columns ?? [
    ...DEFAULT_EXPORT_COLUMN_KEYS,
  ]
}

/**
 * Preview the first `limit` rows of a Container export for any of the three selection kinds,
 * enriching only the preview slice while returning the full count and Export summary.
 */
export async function runContainerExportPreview(
  database: Database,
  params: {
    selection: ContainerExportSelection
    limit: number
    columns?: string[]
    userId?: number | null
  },
): Promise<{
  count: number
  columns: string[]
  rows: ContainerExportData[]
  summary: ContainerExportSelectionSummary
}> {
  const { selection, limit, columns, userId } = params
  const { containers, summary } = await executeContainerExportSelection(database, selection)
  const previewContainers = containers.slice(0, limit)
  const enrichedData =
    previewContainers.length > 0 ? await enrichContainerData(database, previewContainers) : []

  const columnKeys = await resolveExportColumnKeysWithFallback(
    database,
    enrichedData,
    columns,
    userId,
  )

  const rows = filterContainerExportColumns(enrichedData, columnKeys)

  return {
    count: containers.length,
    columns: columnKeys,
    rows,
    summary,
  }
}

export interface ContainerExportFileResult {
  format: ContainerExportFormat
  rowCount: number
  columns: string[]
  previewRows: ContainerExportData[]
  summary: ContainerExportSelectionSummary
  fileName: string
  contentType: string
  content: Buffer
}

/**
 * Run a full Container export for any of the three selection kinds, format it as CSV, XLSX,
 * or JSON using the shared web/API formatters (including CSV UTF-8 BOM, CRLF, and formula
 * neutralization), and return the file bytes alongside preview rows and Export summary.
 */
export async function runContainerExportFile(
  database: Database,
  params: {
    selection: ContainerExportSelection
    format: ContainerExportFormat
    columns?: string[]
    csvOptions?: CSVExportOptions
    userId?: number | null
    previewLimit?: number
    now?: Date
  },
): Promise<ContainerExportFileResult> {
  const {
    selection,
    format,
    columns,
    csvOptions,
    userId,
    previewLimit = 5,
    now = new Date(),
  } = params

  const { containers, summary, studyRecord } = await executeContainerExportSelection(
    database,
    selection,
  )
  const enrichedData =
    containers.length > 0 ? await enrichContainerData(database, containers) : []

  const columnKeys = await resolveExportColumnKeysWithFallback(
    database,
    enrichedData,
    columns,
    userId,
  )

  const previewRows =
    previewLimit > 0
      ? filterContainerExportColumns(enrichedData.slice(0, previewLimit), columnKeys)
      : []

  const timestamp = formatExportTimestamp(now)
  const sanitizeFilePart = (raw: string) => raw.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'export'
  const filenameBase =
    selection.kind === 'study'
      ? `study_${studyRecord?.shortCode ?? selection.studyCode}_export_${timestamp}`
      : selection.kind === 'subjects'
        ? `multi_study_export_${timestamp}`
        : selection.kind === 'collection'
          ? `collection_${sanitizeFilePart(selection.collectionName)}_export_${timestamp}`
          : selection.kind === 'location'
            ? `location_${sanitizeFilePart(selection.locationPath)}_export_${timestamp}`
            : selection.kind === 'control_batch'
              ? `control_batch_export_${timestamp}`
              : selection.kind === 'control_definition'
                ? `control_definition_export_${timestamp}`
                : `barcode_export_${timestamp}`

  const metadata: JsonExportMetadata =
    selection.kind === 'study' && studyRecord
      ? {
          filters: { ...selection.filters, study: studyRecord.shortCode },
          study: studyRecord,
        }
      : MULTI_STUDY_METADATA

  if (format === 'csv') {
    const csv =
      enrichedData.length > 0
        ? await formatAsCSV(database, enrichedData, columnKeys, csvOptions, userId)
        : serializeCsv(columnKeys, [], { ...csvOptions, neutralizeFormulas: true })
    return {
      format: 'csv',
      rowCount: enrichedData.length,
      columns: columnKeys,
      previewRows,
      summary,
      fileName: `${filenameBase}.csv`,
      contentType: 'text/csv; charset=utf-8',
      content: Buffer.from(csv, 'utf8'),
    }
  }

  if (format === 'xlsx') {
    const xlsx = await formatAsExcel(database, enrichedData, columnKeys, userId)
    return {
      format: 'xlsx',
      rowCount: enrichedData.length,
      columns: columnKeys,
      previewRows,
      summary,
      fileName: `${filenameBase}.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      content: xlsx,
    }
  }

  const jsonPayload = await formatAsJSON(
    database,
    enrichedData,
    metadata.filters,
    metadata.study,
    columnKeys,
    userId,
  )
  return {
    format: 'json',
    rowCount: enrichedData.length,
    columns: columnKeys,
    previewRows,
    summary,
    fileName: `${filenameBase}.json`,
    contentType: 'application/json; charset=utf-8',
    content: Buffer.from(JSON.stringify(jsonPayload, null, 2), 'utf8'),
  }
}

export async function runMultiStudyContainerExportPost(
  database: Database,
  params: {
    entries: MultiStudyExportEntry[]
    filters: Omit<ExportFilters, 'study' | 'subject_ids' | 'subject_dates'>
    format: ContainerExportFormat
    columns?: string[]
    csvOptions?: CSVExportOptions
    userId?: number | null
    countOnly?: boolean
    dateTolerance?: number
  }
): Promise<PostExportEnvelope | { count: number; summary: MultiStudyExportSummary }> {
  const { entries, filters, format, columns, csvOptions, userId, countOnly, dateTolerance = 0 } = params
  const filenameBase = `multi_study_export_${formatExportTimestamp()}`

  const { containers, summary, invalidStudyCodes } = await selectSubjectsForExport(database, {
    entries,
    filters,
    dateTolerance,
  })

  if (countOnly) {
    return { count: containers.length, summary }
  }

  const enrichedData = invalidStudyCodes ? [] : await enrichContainerData(database, containers)
  const formatted = await formatContainerExport(database, enrichedData, { format, columns, csvOptions, userId })

  return buildPostExportEnvelope({ format, filenameBase, summary, ...postEnvelopeData(formatted) })
}

export async function runBarcodeContainerExportPost(
  database: Database,
  params: {
    barcodes: string[]
    format: ContainerExportFormat
    columns?: string[]
    csvOptions?: CSVExportOptions
    userId?: number | null
  }
): Promise<PostExportEnvelope> {
  const { barcodes, format, columns, csvOptions, userId } = params
  const { containers, summary } = await selectBarcodesForExport(database, barcodes)
  const enrichedData = await enrichContainerData(database, containers)

  const formatted = await formatContainerExport(database, enrichedData, { format, columns, csvOptions, userId })

  return buildPostExportEnvelope({
    format,
    filenameBase: `barcode_export_${formatExportTimestamp()}`,
    summary,
    ...postEnvelopeData(formatted),
  })
}

export async function runValidateStudyCodesExport(
  database: Database,
  studyCodes: string[]
) {
  const validation = await validateStudyCodes(database, studyCodes)
  return {
    valid: Array.from(validation.valid.entries()).map(([code, id]) => ({
      code,
      id,
      title: validation.studies.get(id)?.title,
      lead_person: validation.studies.get(id)?.leadPerson,
    })),
    invalid: validation.invalid,
    total_unique: studyCodes.length,
    valid_count: validation.valid.size,
    invalid_count: validation.invalid.length,
  }
}
