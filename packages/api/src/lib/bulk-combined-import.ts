/**
 * Bulk combined import (subjects + specimens + containers) with configurable atomicity.
 * Used by POST /imports/bulk-combined (and its validate route) and POST /subjects/with-specimens.
 * Subjects are found or created here; Specimens and Containers go through Specimen registration.
 * Validation is the import itself, rolled back (ADR 0010).
 */
import type { Database } from '../db/client'
import {
  containerTypeUnit,
  controlBatch,
  sheet,
  specimenType,
  study as studyTable,
  studySubject,
  unit,
  type specimen,
} from '../db/schema'
import { and, eq, inArray, sql } from 'drizzle-orm'
import {
  BULK_IMPORT_BASE_TEMPLATE_COLUMNS,
  BULK_IMPORT_NEW_SUBJECTS_CAP,
  bulkCombinedRequestSchema,
  bulkCombinedValidateRequestSchema,
  type BulkCombinedCreatedCollection,
  type BulkCombinedNewSubjectsSummary,
  type BulkImportColumnName,
  type BulkImportProblemKind,
  type ContainerWriteType,
} from '@sampledb/contract'
import { mapBulkCombinedZodRowIssues } from './bulk-validate-zod'
import { validateStudyShortCode, validateSubjectName } from './validation'
import { utcNow } from './datetime'
import { resolveSpecimenTypeByName } from './identifier-resolution'
import { getLocationPath } from './locations/location-path'
import {
  GRID_COLLECTION_TABLES,
  PARENT_COLLECTION_TABLES,
  PHYSICAL_COLLECTION_TABLES,
  type GridCollectionType,
} from './specimen-registration/tables'
import { DEFAULT_CLOSEST_MATCHES_LIMIT, findClosestMatches } from './closest-matches'
import { ConflictError, sqliteConstraintConflict, ValidationError } from './error-handler'
import { withRolledBackTransaction, withWriteTransaction } from '../db/write-transaction'
import {
  capCollectionRefs,
  capStringList,
  extractBaseFileName,
  withActivityScope,
  type ActivityEntityType,
} from './activity'
import { chunkArray, SQL_IN_CHUNK_SIZE } from './sql-helpers'
import {
  RefusedWithErrors,
  registerSpecimens,
  SpecimenRegistrationError,
  type CreatedCollection,
  type RegistrationContainer,
  type RegistrationEntry,
  type RegistrationResult,
  type RegistrationSuggestionSource,
} from './specimen-registration'

export { normalizePosition } from './normalize-position'

export interface BulkCombinedSpecimenInput {
  specimenTypeName: string
  collectionDate?: string
  container?: RegistrationContainer
  /** CSV row, echoed back on errors. */
  rowIndex?: number
}

export interface BulkCombinedSubjectInput {
  /** Overrides the payload-level study. */
  studyShortCode?: string
  subjectName: string
  specimens: BulkCombinedSpecimenInput[]
}

export interface BulkCombinedControlBatchInput {
  controlBatchName: string
  specimens: BulkCombinedSpecimenInput[]
}

export interface OneControlBatchResult {
  controlBatch: typeof controlBatch.$inferSelect
  specimens: Array<{
    specimen: typeof specimen.$inferSelect
    containerCreated: boolean
    containerId?: number
    specimenCreated: boolean
  }>
  summary: {
    specimensCreated: number
    specimensReused: number
    containersCreated: number
  }
}

export interface WithSpecimensPayload {
  studyShortCode: string
  subjectName: string
  /** Refuse a subject name the study already has (409) instead of adding to that subject. */
  newSubjectOnly?: boolean
  specimens: BulkCombinedSpecimenInput[]
}

export interface OneSubjectResult {
  subject: typeof studySubject.$inferSelect
  subjectCreated: boolean
  specimens: Array<{
    specimen: typeof specimen.$inferSelect
    containerCreated: boolean
    containerId?: number
    specimenCreated: boolean
  }>
  summary: BulkCombinedSummary
}

export interface BulkCombinedSummary {
  subjectsCreated: number
  subjectsUpdated: number
  controlBatchesImportedInto?: number
  specimensCreated: number
  specimensReused: number
  containersCreated: number
  collectionsCreated: BulkCombinedCreatedCollection[]
}

export interface BulkCombinedValidateSummary extends BulkCombinedSummary {
  newSubjects: BulkCombinedNewSubjectsSummary
}

export function emptyBulkCombinedValidateSummary(): BulkCombinedValidateSummary {
  return {
    subjectsCreated: 0,
    subjectsUpdated: 0,
    specimensCreated: 0,
    specimensReused: 0,
    containersCreated: 0,
    collectionsCreated: [],
    newSubjects: { names: [], total: 0, truncated: false },
  }
}

export interface BulkCombinedError {
  subjectIndex: number
  specimenIndex?: number
  rowIndex?: number
  kind: BulkImportProblemKind
  column?: BulkImportColumnName
  value?: string
  suggestions?: string[]
  message: string
}

const [STUDY_COLUMN, SUBJECT_COLUMN, SPECIMEN_TYPE_COLUMN] = BULK_IMPORT_BASE_TEMPLATE_COLUMNS

/** The subjects could not all be registered; nothing was written. */
class BulkCombinedRejected extends RefusedWithErrors<BulkCombinedError> {}

function buildProblem(
  base: { subjectIndex: number; specimenIndex?: number; rowIndex?: number },
  details: {
    kind: BulkImportProblemKind
    column?: BulkImportColumnName
    value?: string
    suggestions?: string[]
    message: string
  },
): BulkCombinedError {
  return {
    subjectIndex: base.subjectIndex,
    ...(base.specimenIndex !== undefined ? { specimenIndex: base.specimenIndex } : {}),
    ...(base.rowIndex !== undefined ? { rowIndex: base.rowIndex } : {}),
    kind: details.kind,
    ...(details.column !== undefined ? { column: details.column } : {}),
    ...(details.value !== undefined ? { value: details.value } : {}),
    ...(details.suggestions && details.suggestions.length > 0 ? { suggestions: details.suggestions } : {}),
    message: details.message,
  }
}

/**
 * The Source given to registration for a subject that could not be found or created. No Subject
 * has this id, so registration refuses the entries, after checking their containers.
 */
const UNREGISTERED_SUBJECT_ID = -1

/** A subject's own study wins over the payload-level default. */
export function resolveSubjectStudyShortCode(
  payloadStudyShortCode: string | undefined,
  subject: { studyShortCode?: string }
): string | undefined {
  return subject.studyShortCode ?? payloadStudyShortCode
}

interface RegisterSubjectsBatchResult {
  results: OneSubjectResult[]
  controlBatchResults: OneControlBatchResult[]
  collectionsCreated: BulkCombinedCreatedCollection[]
  createdCollectionRefs: CreatedCollection[]
}

function resolveCreatedCollectionsWithPaths(
  database: Database,
  collections: readonly CreatedCollection[],
): BulkCombinedCreatedCollection[] {
  const pathCache = new Map<number, string>()
  const lookupLocationPath = (locationId: number | null | undefined): string => {
    if (locationId == null) return ''
    const cached = pathCache.get(locationId)
    if (cached !== undefined) return cached
    const resolved = getLocationPath(database, locationId) ?? ''
    pathCache.set(locationId, resolved)
    return resolved
  }

  return collections.map((col) => {
    let locationId: number | null | undefined
    if (col.type === 'sheet') {
      const sheetRow = database
        .select({ boxId: sheet.boxId, bagId: sheet.bagId })
        .from(sheet)
        .where(eq(sheet.id, col.id))
        .get()
      if (sheetRow?.boxId != null) {
        locationId = database
          .select({ locationId: PARENT_COLLECTION_TABLES.box.locationId })
          .from(PARENT_COLLECTION_TABLES.box)
          .where(eq(PARENT_COLLECTION_TABLES.box.id, sheetRow.boxId))
          .get()?.locationId
      } else if (sheetRow?.bagId != null) {
        locationId = database
          .select({ locationId: PARENT_COLLECTION_TABLES.bag.locationId })
          .from(PARENT_COLLECTION_TABLES.bag)
          .where(eq(PARENT_COLLECTION_TABLES.bag.id, sheetRow.bagId))
          .get()?.locationId
      }
    } else {
      const table = PHYSICAL_COLLECTION_TABLES[col.type]
      locationId = database
        .select({ locationId: table.locationId })
        .from(table)
        .where(eq(table.id, col.id))
        .get()?.locationId
    }
    return {
      type: col.type,
      name: col.name,
      locationPath: lookupLocationPath(locationId),
    }
  })
}

/**
 * Find or create each subject, then register all their specimens in one call. Runs inside the
 * caller's transaction and throws BulkCombinedRejected with every problem found.
 */
async function registerSubjects(
  database: Database,
  payloadStudyShortCode: string | undefined,
  subjects: BulkCombinedSubjectInput[],
  userId: number | undefined,
  inputName?: string,
  controlBatches: BulkCombinedControlBatchInput[] = [],
): Promise<RegisterSubjectsBatchResult> {
  const now = utcNow()
  const errors: BulkCombinedError[] = []
  const entries: RegistrationEntry[] = []
  const entryRefs: Array<{
    kind: 'subject' | 'control_batch'
    subjectIndex: number
    batchIndex?: number
    specimenIndex: number
    rowIndex?: number
  }> = []
  const registered: Array<{ subject: typeof studySubject.$inferSelect; created: boolean } | null> = []
  const registeredBatches: Array<typeof controlBatch.$inferSelect | null> = []
  const studyIds = new Map<string, Awaited<ReturnType<typeof validateStudyShortCode>>>()
  const specimenTypeIds = new Map<string, number | null>()
  let allStudyShortCodes: string[] | null = null
  let allSpecimenTypeNames: string[] | null = null
  let allControlBatches: Array<typeof controlBatch.$inferSelect> | null = null

  const getStudyShortCodes = (): string[] => {
    allStudyShortCodes ??= database.select({ shortCode: studyTable.shortCode }).from(studyTable).all().map((r) => r.shortCode)
    return allStudyShortCodes
  }

  const getSpecimenTypeNames = (): string[] => {
    allSpecimenTypeNames ??= database.select({ name: specimenType.name }).from(specimenType).all().map((r) => r.name)
    return allSpecimenTypeNames
  }

  const getAllControlBatches = (): Array<typeof controlBatch.$inferSelect> => {
    allControlBatches ??= database.select().from(controlBatch).all()
    return allControlBatches
  }

  const collectionCandidatesCache = new Map<string, string[]>()
  const allowedUnitsCache = new Map<ContainerWriteType, string[]>()

  const resolveSuggestions = (source: RegistrationSuggestionSource | undefined): string[] | undefined => {
    if (!source) return undefined
    if (source.type === 'unit') {
      let symbols = allowedUnitsCache.get(source.containerType)
      if (!symbols) {
        symbols = database
          .select({ symbol: unit.symbol })
          .from(containerTypeUnit)
          .innerJoin(unit, eq(containerTypeUnit.unitId, unit.id))
          .where(eq(containerTypeUnit.containerType, source.containerType))
          .all()
          .map((r) => r.symbol)
          .sort((a, b) => a.localeCompare(b))
          .slice(0, DEFAULT_CLOSEST_MATCHES_LIMIT)
        allowedUnitsCache.set(source.containerType, symbols)
      }
      return symbols.length > 0 ? symbols : undefined
    }
    const cacheKey = `${source.collectionType}:${source.by}`
    let candidates = collectionCandidatesCache.get(cacheKey)
    if (!candidates) {
      if (source.by === 'barcode' && source.collectionType in GRID_COLLECTION_TABLES) {
        const table = GRID_COLLECTION_TABLES[source.collectionType as GridCollectionType]
        candidates = database
          .select({ v: table.barcode })
          .from(table)
          .all()
          .map((r) => r.v)
          .filter((v): v is string => !!v)
      } else {
        const table = PHYSICAL_COLLECTION_TABLES[source.collectionType]
        candidates = database.select({ v: table.name }).from(table).all().map((r) => r.v)
      }
      collectionCandidatesCache.set(cacheKey, candidates)
    }
    const matches = findClosestMatches(source.query, candidates)
    return matches.length > 0 ? matches : undefined
  }

  type SubjectLookupError = {
    kind: BulkImportProblemKind
    column?: BulkImportColumnName
    value?: string
    suggestions?: string[]
    message: string
  }

  /** The subject's record, found or just created, or why there is none. */
  const findOrCreateSubject = async (
    subj: BulkCombinedSubjectInput,
  ): Promise<
    | { subject: typeof studySubject.$inferSelect; created: boolean }
    | { error: SubjectLookupError }
    | { conflict: SubjectLookupError }
  > => {
    const code = resolveSubjectStudyShortCode(payloadStudyShortCode, subj)
    if (!code) {
      return {
        error: {
          kind: 'missing_required_value',
          column: STUDY_COLUMN,
          message: 'Study short code is required',
        },
      }
    }
    let study = studyIds.get(code)
    if (!study) {
      study = await validateStudyShortCode(database, code)
      studyIds.set(code, study)
    }
    if (!study.valid || !study.studyId) {
      return {
        error: {
          kind: 'unknown_study',
          column: STUDY_COLUMN,
          value: code,
          suggestions: findClosestMatches(code, getStudyShortCodes()),
          message: study.error ?? 'Invalid study',
        },
      }
    }
    const studyId = study.studyId

    // Names are unique per study: a subject named again (in the database or earlier in this
    // file) is reused.
    const name = subj.subjectName.trim()
    const existing = database
      .select()
      .from(studySubject)
      .where(and(eq(studySubject.studyId, studyId), eq(studySubject.name, name)))
      .get()
    if (existing) return { subject: existing, created: false }

    const nameValidation = await validateSubjectName(database, studyId, name)
    if (!nameValidation.valid) {
      const msg = nameValidation.error ?? 'Invalid subject name'
      if (name.length === 0) {
        return {
          error: {
            kind: 'missing_required_value',
            column: SUBJECT_COLUMN,
            ...(subj.subjectName.length > 0 ? { value: subj.subjectName } : {}),
            message: msg,
          },
        }
      }
      const isConflict = msg.includes('already exists') || msg.includes('differs only by case')
      return {
        error: {
          kind: isConflict ? 'subject_name_conflict' : 'invalid_subject_name',
          column: SUBJECT_COLUMN,
          value: name,
          message: msg,
        },
      }
    }
    try {
      const subject = database
        .insert(studySubject)
        .values({ studyId, name, created: now, lastUpdated: now, createdBy: userId, updatedBy: userId })
        .returning()
        .get()
      return { subject, created: true }
    } catch (error) {
      const conflict = error instanceof Error ? sqliteConstraintConflict(error) : null
      if (conflict === null) throw error
      const constraintCode = (error as { code?: unknown }).code
      if (constraintCode === 'SQLITE_CONSTRAINT_UNIQUE' || constraintCode === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
        return {
          conflict: {
            kind: 'subject_name_conflict',
            column: SUBJECT_COLUMN,
            value: name,
            message: `Subject '${name}' already exists in Study '${code}'.`,
          },
        }
      }
      return {
        conflict: {
          kind: 'conflict',
          column: SUBJECT_COLUMN,
          value: name,
          message: conflict,
        },
      }
    }
  }

  let hasValidationError = false

  for (let subjectIndex = 0; subjectIndex < subjects.length; subjectIndex++) {
    const subj = subjects[subjectIndex]
    const subjectError = { subjectIndex, specimenIndex: 0, rowIndex: subj.specimens[0]?.rowIndex }

    const found = await findOrCreateSubject(subj)
    // A subject with no record still has its specimens and containers checked, so one pass
    // reports every problem in its rows.
    let subjectId = UNREGISTERED_SUBJECT_ID
    if ('conflict' in found) {
      errors.push(buildProblem(subjectError, found.conflict))
      registered.push(null)
    } else if ('error' in found) {
      hasValidationError = true
      errors.push(buildProblem(subjectError, found.error))
      registered.push(null)
    } else {
      registered.push(found)
      subjectId = found.subject.id
    }

    for (let specimenIndex = 0; specimenIndex < subj.specimens.length; specimenIndex++) {
      const spec = subj.specimens[specimenIndex]
      let specimenTypeId = specimenTypeIds.get(spec.specimenTypeName)
      if (specimenTypeId === undefined) {
        specimenTypeId = await resolveSpecimenTypeByName(database, spec.specimenTypeName)
        specimenTypeIds.set(spec.specimenTypeName, specimenTypeId)
      }
      if (!specimenTypeId) {
        hasValidationError = true
        errors.push(
          buildProblem(
            { subjectIndex, specimenIndex, rowIndex: spec.rowIndex },
            {
              kind: 'unknown_specimen_type',
              column: SPECIMEN_TYPE_COLUMN,
              value: spec.specimenTypeName,
              suggestions: findClosestMatches(spec.specimenTypeName, getSpecimenTypeNames()),
              message: `Specimen type '${spec.specimenTypeName}' not found`,
            },
          ),
        )
        continue
      }
      entries.push({
        source: { subjectId },
        specimenTypeId,
        collectionDate: spec.collectionDate,
        containers: spec.container ? [spec.container] : [],
      })
      entryRefs.push({ kind: 'subject', subjectIndex, specimenIndex, rowIndex: spec.rowIndex })
    }
  }

  for (let batchIndex = 0; batchIndex < controlBatches.length; batchIndex++) {
    const cb = controlBatches[batchIndex]
    const virtualSubjectIndex = subjects.length + batchIndex
    const trimmedName = cb.controlBatchName.trim()
    const batchRow =
      trimmedName.length > 0
        ? database
            .select()
            .from(controlBatch)
            .where(sql`lower(trim(${controlBatch.name})) = ${trimmedName.toLowerCase()}`)
            .get()
        : undefined

    let controlBatchId = UNREGISTERED_SUBJECT_ID
    if (!batchRow) {
      hasValidationError = true
      errors.push(
        buildProblem(
          { subjectIndex: virtualSubjectIndex, specimenIndex: 0, rowIndex: cb.specimens[0]?.rowIndex },
          {
            kind: 'unknown_control_batch',
            column: 'control_batch_name',
            value: cb.controlBatchName,
            suggestions: findClosestMatches(
              trimmedName,
              getAllControlBatches().map((b) => b.name),
            ),
            message: `Control batch '${cb.controlBatchName}' not found`,
          },
        ),
      )
      registeredBatches.push(null)
    } else {
      registeredBatches.push(batchRow)
      controlBatchId = batchRow.id
    }

    for (let specimenIndex = 0; specimenIndex < cb.specimens.length; specimenIndex++) {
      const spec = cb.specimens[specimenIndex]
      let specimenTypeId = specimenTypeIds.get(spec.specimenTypeName)
      if (specimenTypeId === undefined) {
        specimenTypeId = await resolveSpecimenTypeByName(database, spec.specimenTypeName)
        specimenTypeIds.set(spec.specimenTypeName, specimenTypeId)
      }
      if (!specimenTypeId) {
        hasValidationError = true
        errors.push(
          buildProblem(
            { subjectIndex: virtualSubjectIndex, specimenIndex, rowIndex: spec.rowIndex },
            {
              kind: 'unknown_specimen_type',
              column: SPECIMEN_TYPE_COLUMN,
              value: spec.specimenTypeName,
              suggestions: findClosestMatches(spec.specimenTypeName, getSpecimenTypeNames()),
              message: `Specimen type '${spec.specimenTypeName}' not found`,
            },
          ),
        )
        continue
      }
      entries.push({
        source: { controlBatchId },
        specimenTypeId,
        collectionDate: spec.collectionDate,
        containers: spec.container ? [spec.container] : [],
      })
      entryRefs.push({
        kind: 'control_batch',
        subjectIndex: virtualSubjectIndex,
        batchIndex,
        specimenIndex,
        rowIndex: spec.rowIndex,
      })
    }
  }

  let registration: RegistrationResult | null = null
  try {
    registration = await registerSpecimens(database, entries, {
      userId,
      inputName,
      skipSubjectTargets: true,
    })
  } catch (error) {
    if (!(error instanceof SpecimenRegistrationError)) throw error
    const mapped = error.errors
      // A subject or control batch with no record has its own error already; registration repeats it as a missing Source.
      .filter((e) => {
        if (e.field !== 'source') return true
        const ref = entryRefs[e.entryIndex]
        if (ref.kind === 'subject') return registered[ref.subjectIndex] !== null
        return registeredBatches[ref.batchIndex ?? -1] !== null
      })
      .map((e) =>
        buildProblem(entryRefs[e.entryIndex], {
          kind: e.kind ?? (error.status === 409 ? 'conflict' : 'invalid_field_value'),
          column: e.column,
          value: e.value,
          suggestions: resolveSuggestions(e.suggestionSource),
          message: e.message,
        }),
      )
    if (error.status === 400 && mapped.length > 0) hasValidationError = true
    errors.push(...mapped)
  }
  if (errors.length > 0 || !registration) {
    errors.sort((a, b) => a.subjectIndex - b.subjectIndex || (a.specimenIndex ?? 0) - (b.specimenIndex ?? 0))
    // A constraint hit is a 409 only when it is all that is wrong; any validation problem makes
    // the request a 400 listing every error (as registerBulkSpecimenRows does).
    throw new BulkCombinedRejected(hasValidationError ? 400 : 409, errors)
  }

  const collectionsCreated = resolveCreatedCollectionsWithPaths(database, registration.collectionsCreated)

  const results: OneSubjectResult[] = registered.map((r) => {
    if (!r) throw new Error('Subject missing after a registration without errors')
    return {
      subject: r.subject,
      subjectCreated: r.created,
      specimens: [],
      summary: {
        subjectsCreated: r.created ? 1 : 0,
        subjectsUpdated: r.created ? 0 : 1,
        specimensCreated: 0,
        specimensReused: 0,
        containersCreated: 0,
        collectionsCreated: [],
      },
    }
  })
  const controlBatchResults: OneControlBatchResult[] = registeredBatches.map((b) => {
    if (!b) throw new Error('Control batch missing after a registration without errors')
    return {
      controlBatch: b,
      specimens: [],
      summary: {
        specimensCreated: 0,
        specimensReused: 0,
        containersCreated: 0,
      },
    }
  })
  const createdSpecimenIdsBySubject = results.map(() => new Set<number>())
  const reusedSpecimenIdsBySubject = results.map(() => new Set<number>())
  const createdSpecimenIdsByBatch = controlBatchResults.map(() => new Set<number>())
  const reusedSpecimenIdsByBatch = controlBatchResults.map(() => new Set<number>())

  registration.entries.forEach((entry, i) => {
    const ref = entryRefs[i]
    const containerId = entry.containerIds.at(0)
    if (ref.kind === 'subject') {
      const subjectIndex = ref.subjectIndex
      const result = results[subjectIndex]
      result.specimens.push({
        specimen: entry.specimen,
        specimenCreated: !entry.reused,
        containerCreated: containerId !== undefined,
        containerId,
      })
      if (!entry.reused) {
        createdSpecimenIdsBySubject[subjectIndex].add(entry.specimen.id)
      } else if (!createdSpecimenIdsBySubject[subjectIndex].has(entry.specimen.id)) {
        reusedSpecimenIdsBySubject[subjectIndex].add(entry.specimen.id)
      }
      if (containerId !== undefined) result.summary.containersCreated += 1
    } else {
      const bIdx = ref.batchIndex!
      const batchResult = controlBatchResults[bIdx]
      batchResult.specimens.push({
        specimen: entry.specimen,
        specimenCreated: !entry.reused,
        containerCreated: containerId !== undefined,
        containerId,
      })
      if (!entry.reused) {
        createdSpecimenIdsByBatch[bIdx].add(entry.specimen.id)
      } else if (!createdSpecimenIdsByBatch[bIdx].has(entry.specimen.id)) {
        reusedSpecimenIdsByBatch[bIdx].add(entry.specimen.id)
      }
      if (containerId !== undefined) batchResult.summary.containersCreated += 1
    }
  })
  results.forEach((result, idx) => {
    result.summary.specimensCreated = createdSpecimenIdsBySubject[idx].size
    result.summary.specimensReused = reusedSpecimenIdsBySubject[idx].size
  })
  controlBatchResults.forEach((batchResult, idx) => {
    batchResult.summary.specimensCreated = createdSpecimenIdsByBatch[idx].size
    batchResult.summary.specimensReused = reusedSpecimenIdsByBatch[idx].size
  })
  if (results.length === 1 && controlBatchResults.length === 0) {
    results[0].summary.collectionsCreated = collectionsCreated
  }
  return {
    results,
    controlBatchResults,
    collectionsCreated,
    createdCollectionRefs: registration.collectionsCreated,
  }
}

function summarizeBatches(
  results: OneSubjectResult[],
  collectionsCreated: BulkCombinedCreatedCollection[],
  controlBatchResults: OneControlBatchResult[] = [],
): BulkCombinedSummary {
  const createdSpecimenIds = new Set<number>()
  const reusedSpecimenIds = new Set<number>()
  let subjectsCreated = 0
  let subjectsUpdated = 0
  let containersCreated = 0

  for (const r of results) {
    subjectsCreated += r.summary.subjectsCreated
    subjectsUpdated += r.summary.subjectsUpdated
    containersCreated += r.summary.containersCreated
    for (const s of r.specimens) {
      if (s.specimenCreated) {
        createdSpecimenIds.add(s.specimen.id)
      } else if (!createdSpecimenIds.has(s.specimen.id)) {
        reusedSpecimenIds.add(s.specimen.id)
      }
    }
  }

  for (const cb of controlBatchResults) {
    containersCreated += cb.summary.containersCreated
    for (const s of cb.specimens) {
      if (s.specimenCreated) {
        createdSpecimenIds.add(s.specimen.id)
      } else if (!createdSpecimenIds.has(s.specimen.id)) {
        reusedSpecimenIds.add(s.specimen.id)
      }
    }
  }

  return {
    subjectsCreated,
    subjectsUpdated,
    ...(controlBatchResults.length > 0 ? { controlBatchesImportedInto: controlBatchResults.length } : {}),
    specimensCreated: createdSpecimenIds.size,
    specimensReused: reusedSpecimenIds.size,
    containersCreated,
    collectionsCreated,
  }
}

function buildValidateSummary(
  results: OneSubjectResult[],
  collectionsCreated: BulkCombinedCreatedCollection[],
  controlBatchResults: OneControlBatchResult[] = [],
): BulkCombinedValidateSummary {
  const base = summarizeBatches(results, collectionsCreated, controlBatchResults)
  const newSubjectNames = results.filter((r) => r.subjectCreated).map((r) => r.subject.name)
  return {
    ...base,
    newSubjects: {
      names: newSubjectNames.slice(0, BULK_IMPORT_NEW_SUBJECTS_CAP),
      total: newSubjectNames.length,
      truncated: newSubjectNames.length > BULK_IMPORT_NEW_SUBJECTS_CAP,
    },
  }
}

function inferImportContainerType(
  subjects: readonly BulkCombinedSubjectInput[],
  explicit?: string,
  controlBatches: readonly BulkCombinedControlBatchInput[] = [],
): string {
  if (explicit) return explicit
  const types = new Set<string>()
  for (const subj of subjects) {
    for (const spec of subj.specimens) {
      if (spec.container?.containerType) {
        types.add(spec.container.containerType)
      }
    }
  }
  for (const cb of controlBatches) {
    for (const spec of cb.specimens) {
      if (spec.container?.containerType) {
        types.add(spec.container.containerType)
      }
    }
  }
  if (types.size === 0) return 'none'
  if (types.size === 1) return [...types][0]!
  return 'mixed'
}

function loadCommittedStudies(
  database: Database,
  results: readonly OneSubjectResult[],
): Map<number, string> {
  const studyIds = [...new Set(results.map((r) => r.subject.studyId))]
  const map = new Map<number, string>()
  if (studyIds.length === 0) return map
  for (const idChunk of chunkArray(studyIds, SQL_IN_CHUNK_SIZE)) {
    const rows = database
      .select({ id: studyTable.id, shortCode: studyTable.shortCode })
      .from(studyTable)
      .where(inArray(studyTable.id, idChunk))
      .all()
    for (const row of rows) {
      map.set(row.id, row.shortCode)
    }
  }
  return map
}

export async function runOneSubjectWithSpecimens(
  database: Database,
  payload: WithSpecimensPayload,
  userId: number | undefined
): Promise<OneSubjectResult> {
  try {
    const [result] = await withWriteTransaction(database, (tx) =>
      withActivityScope(tx, { action: 'import.subjects_with_specimens' }, async (scope) => {
        const subjectInput: BulkCombinedSubjectInput = {
          subjectName: payload.subjectName,
          specimens: payload.specimens,
        }
        const { results, createdCollectionRefs } = await registerSubjects(
          tx,
          payload.studyShortCode,
          [subjectInput],
          userId,
        )
        const one = results[0]!
        // Throwing here rolls the transaction back, so the specimens aren't added to the existing subject.
        if (payload.newSubjectOnly && !one.subjectCreated) {
          throw new ConflictError(`Subject name '${payload.subjectName.trim()}' already exists in this study`)
        }

        scope.addTarget({
          entityType: 'subject',
          entityId: one.subject.id,
          relation: one.subjectCreated ? 'created' : 'subject',
        })
        scope.addTarget({
          entityType: 'study',
          entityId: one.subject.studyId,
          relation: 'study',
        })

        const studyMap = loadCommittedStudies(tx, results)
        const canonicalShortCode = studyMap.get(one.subject.studyId) ?? payload.studyShortCode
        const cappedCollections = capCollectionRefs(
          createdCollectionRefs.map((col) => ({
            type: col.type,
            id: col.id,
            name: col.name,
          })),
        )

        scope.setTarget({
          targetType: 'subject',
          targetId: one.subject.id,
          targetLabel: one.subject.name,
        })
        scope.setSummary({
          studyShortCodes: [canonicalShortCode],
          containerType: inferImportContainerType([subjectInput]),
          subjectsCreated: one.subjectCreated ? 1 : 0,
          subjectsReused: one.subjectCreated ? 0 : 1,
          specimensCreated: one.summary.specimensCreated,
          specimensReused: one.summary.specimensReused,
          containersCreated: one.summary.containersCreated,
          ...(cappedCollections.items.length > 0
            ? { collectionsCreated: cappedCollections.items }
            : {}),
          ...(cappedCollections.truncated
            ? {
                collectionsCreatedTotal: cappedCollections.totalCount,
                collectionsCreatedTruncated: true,
              }
            : {}),
        })

        return results
      }),
    )
    return result
  } catch (error) {
    if (!(error instanceof BulkCombinedRejected)) throw error
    const details = { specimenIndex: error.errors[0]?.specimenIndex, errors: error.errors }
    if (error.status === 409) throw new ConflictError(error.message, details)
    throw new ValidationError(error.message, details)
  }
}

/** The bulk combined routes take a CSV import, so a value repeated in it is "used more than once in your file". */
const CSV_INPUT_NAME = 'your file'

export interface BulkCombinedPayload {
  /** Default study for subjects that do not set their own studyShortCode. */
  studyShortCode?: string
  atomicMode: 'full_file' | 'per_subject'
  /** Optional uploaded CSV file name for Activity event summaries. */
  fileName?: string
  subjects: BulkCombinedSubjectInput[]
  controlBatches?: BulkCombinedControlBatchInput[]
}

export interface BulkCombinedImportOptions {
  fileName?: string
  transferId?: string
  containerType?: string
}

export interface BulkCombinedResult {
  summary: BulkCombinedSummary
  results: OneSubjectResult[]
  errors?: Array<{ index: number; error: string }>
}

function finalizeBulkCombinedActivityScope(
  database: Database,
  scope: Parameters<Parameters<typeof withActivityScope>[2]>[0],
  params: {
    payload: BulkCombinedPayload
    options?: BulkCombinedImportOptions
    results: OneSubjectResult[]
    controlBatchResults?: OneControlBatchResult[]
    summary: BulkCombinedSummary
    createdCollectionRefs: CreatedCollection[]
    failedSubjectsCount: number
  },
): void {
  const {
    payload,
    options,
    results,
    controlBatchResults = [],
    summary,
    createdCollectionRefs,
    failedSubjectsCount,
  } = params
  const studyMap = loadCommittedStudies(database, results)
  const sortedStudyShortCodes = [...studyMap.values()].sort((a, b) => a.localeCompare(b))
  const cappedStudyCodes = capStringList(sortedStudyShortCodes)
  const fileName = extractBaseFileName(options?.fileName ?? payload.fileName)
  const transferId = options?.transferId?.trim() || undefined
  const containerType = inferImportContainerType(
    payload.subjects,
    options?.containerType,
    payload.controlBatches,
  )
  const cappedCollections = capCollectionRefs(
    createdCollectionRefs.map((col) => ({
      type: col.type,
      id: col.id,
      name: col.name,
    })),
  )

  let targetType: ActivityEntityType | null = null
  let targetId: number | null = null
  let targetLabel: string | null = fileName ?? null

  if (studyMap.size === 1 && controlBatchResults.length === 0) {
    const [onlyStudyId, onlyShortCode] = [...studyMap.entries()][0]!
    targetType = 'study'
    targetId = onlyStudyId
    targetLabel = onlyShortCode
  } else if (studyMap.size === 0 && controlBatchResults.length === 1) {
    const onlyBatch = controlBatchResults[0]!.controlBatch
    targetType = 'control_batch'
    targetId = onlyBatch.id
    targetLabel = onlyBatch.name
  } else if (studyMap.size > 1) {
    targetLabel =
      fileName ??
      (cappedStudyCodes.truncated
        ? `${cappedStudyCodes.items.slice(0, 3).join(', ')} (+${cappedStudyCodes.totalCount - Math.min(3, cappedStudyCodes.items.length)} more)`
        : cappedStudyCodes.items.join(', '))
  } else if (!targetLabel && payload.studyShortCode) {
    targetLabel = payload.studyShortCode
  }

  const totalSucceededUnits = results.length + controlBatchResults.length
  scope.setOutcome(
    failedSubjectsCount === 0 ? 'succeeded' : totalSucceededUnits > 0 ? 'partial' : 'failed',
  )
  scope.setTarget({ targetType, targetId, targetLabel })
  scope.setSummary({
    atomicMode: payload.atomicMode,
    containerType,
    ...(cappedStudyCodes.items.length > 0 ? { studyShortCodes: cappedStudyCodes.items } : {}),
    ...(cappedStudyCodes.truncated
      ? {
          studyShortCodesTotal: cappedStudyCodes.totalCount,
          studyShortCodesTruncated: true,
        }
      : {}),
    subjectsCreated: summary.subjectsCreated,
    subjectsReused: summary.subjectsUpdated,
    specimensCreated: summary.specimensCreated,
    specimensReused: summary.specimensReused,
    containersCreated: summary.containersCreated,
    ...(cappedCollections.items.length > 0
      ? { collectionsCreated: cappedCollections.items }
      : {}),
    ...(cappedCollections.truncated
      ? {
          collectionsCreatedTotal: cappedCollections.totalCount,
          collectionsCreatedTruncated: true,
        }
      : {}),
    ...(failedSubjectsCount > 0 ? { failedSubjectsCount } : {}),
    ...(fileName !== undefined ? { fileName } : {}),
    ...(transferId !== undefined ? { transferId } : {}),
  })
}

export async function runBulkCombinedImport(
  database: Database,
  payload: BulkCombinedPayload,
  userId: number | undefined,
  options?: BulkCombinedImportOptions,
): Promise<BulkCombinedResult> {
  const { studyShortCode, atomicMode, subjects } = payload
  const controlBatches = payload.controlBatches ?? []

  if (atomicMode === 'per_subject') {
    return withActivityScope(database, { action: 'import.bulk_combined' }, async (scope) => {
      const results: OneSubjectResult[] = []
      const controlBatchResults: OneControlBatchResult[] = []
      const collectionsCreated: BulkCombinedCreatedCollection[] = []
      const createdCollectionRefs: CreatedCollection[] = []
      const errors: Array<{ index: number; error: string }> = []

      for (let i = 0; i < subjects.length; i++) {
        try {
          const batch = await scope.runAtomicStep(() =>
            withWriteTransaction(database, (tx) =>
              registerSubjects(tx, studyShortCode, [subjects[i]], userId, CSV_INPUT_NAME),
            ),
          )
          results.push(...batch.results)
          collectionsCreated.push(...batch.collectionsCreated)
          createdCollectionRefs.push(...batch.createdCollectionRefs)
          for (const r of batch.results) {
            scope.addTarget({
              entityType: 'subject',
              entityId: r.subject.id,
              relation: r.subjectCreated ? 'created' : 'subject',
            })
            scope.addTarget({
              entityType: 'study',
              entityId: r.subject.studyId,
              relation: 'study',
            })
          }
        } catch (error) {
          if (!(error instanceof BulkCombinedRejected)) throw error
          errors.push({ index: i, error: `Subject '${subjects[i].subjectName}': ${error.errors.map((e) => e.message).join('; ')}` })
        }
      }

      for (let j = 0; j < controlBatches.length; j++) {
        try {
          const batch = await scope.runAtomicStep(() =>
            withWriteTransaction(database, (tx) =>
              registerSubjects(tx, studyShortCode, [], userId, CSV_INPUT_NAME, [controlBatches[j]]),
            ),
          )
          controlBatchResults.push(...batch.controlBatchResults)
          collectionsCreated.push(...batch.collectionsCreated)
          createdCollectionRefs.push(...batch.createdCollectionRefs)
          for (const cb of batch.controlBatchResults) {
            scope.addTarget({
              entityType: 'control_batch',
              entityId: cb.controlBatch.id,
              relation: 'affected',
            })
          }
        } catch (error) {
          if (!(error instanceof BulkCombinedRejected)) throw error
          errors.push({
            index: subjects.length + j,
            error: `Control batch '${controlBatches[j].controlBatchName}': ${error.errors.map((e) => e.message).join('; ')}`,
          })
        }
      }

      const summary = summarizeBatches(results, collectionsCreated, controlBatchResults)
      finalizeBulkCombinedActivityScope(database, scope, {
        payload,
        options,
        results,
        controlBatchResults,
        summary,
        createdCollectionRefs,
        failedSubjectsCount: errors.length,
      })

      return {
        summary,
        results,
        errors: errors.length > 0 ? errors : undefined,
      }
    })
  }

  try {
    return await withWriteTransaction(database, (tx) =>
      withActivityScope(tx, { action: 'import.bulk_combined' }, async (scope) => {
        const batch = await registerSubjects(
          tx,
          studyShortCode,
          subjects,
          userId,
          CSV_INPUT_NAME,
          controlBatches,
        )
        for (const r of batch.results) {
          scope.addTarget({
            entityType: 'subject',
            entityId: r.subject.id,
            relation: r.subjectCreated ? 'created' : 'subject',
          })
          scope.addTarget({
            entityType: 'study',
            entityId: r.subject.studyId,
            relation: 'study',
          })
        }
        for (const cb of batch.controlBatchResults) {
          scope.addTarget({
            entityType: 'control_batch',
            entityId: cb.controlBatch.id,
            relation: 'affected',
          })
        }
        const summary = summarizeBatches(
          batch.results,
          batch.collectionsCreated,
          batch.controlBatchResults,
        )
        finalizeBulkCombinedActivityScope(tx, scope, {
          payload,
          options,
          results: batch.results,
          controlBatchResults: batch.controlBatchResults,
          summary,
          createdCollectionRefs: batch.createdCollectionRefs,
          failedSubjectsCount: 0,
        })
        return { summary, results: batch.results }
      }),
    )
  } catch (error) {
    if (!(error instanceof BulkCombinedRejected)) throw error
    const first = error.errors.at(0)
    let where = ''
    if (first) {
      if (first.subjectIndex < subjects.length) {
        where = `Subject '${subjects[first.subjectIndex].subjectName.trim()}' (index ${first.subjectIndex + 1}) failed: `
      } else {
        const cb = controlBatches.at(first.subjectIndex - subjects.length)
        where = cb ? `Control batch '${cb.controlBatchName.trim()}' failed: ` : ''
      }
    }
    if (error.status === 409) throw new ConflictError(`${where}${error.message}`, { errors: error.errors })
    throw new ValidationError(`${where}${error.message}`, { errors: error.errors })
  }
}

/**
 * Check a bulk combined import by running it and rolling it back, in the payload's atomicMode,
 * and report every problem plus the summary of what the import would create and reuse.
 * Validate passes exactly when the import would succeed.
 *
 * per_subject runs each subject in its own savepoint, as the import does: a failed subject's
 * writes are rolled back before the next subject runs, so a subject that relies on a collection
 * a failed subject would have created is flagged too.
 */
export async function validateBulkCombinedPayload(
  database: Database,
  payload: BulkCombinedPayload
): Promise<{ valid: boolean; errors: BulkCombinedError[]; summary: BulkCombinedValidateSummary }> {
  const { studyShortCode, atomicMode, subjects } = payload
  const controlBatches = payload.controlBatches ?? []
  return withRolledBackTransaction(database, async (tx) => {
    const errors: BulkCombinedError[] = []
    const results: OneSubjectResult[] = []
    const controlBatchResults: OneControlBatchResult[] = []
    const collectionsCreated: BulkCombinedCreatedCollection[] = []
    if (atomicMode === 'per_subject') {
      for (let i = 0; i < subjects.length; i++) {
        try {
          const succeeded = await withWriteTransaction(tx, (savepoint) =>
            registerSubjects(savepoint, studyShortCode, [subjects[i]], undefined, CSV_INPUT_NAME),
          )
          results.push(...succeeded.results)
          collectionsCreated.push(...succeeded.collectionsCreated)
        } catch (error) {
          if (!(error instanceof BulkCombinedRejected)) throw error
          errors.push(...error.errors.map((e) => ({ ...e, subjectIndex: i + e.subjectIndex })))
        }
      }
      for (let j = 0; j < controlBatches.length; j++) {
        try {
          const succeeded = await withWriteTransaction(tx, (savepoint) =>
            registerSubjects(savepoint, studyShortCode, [], undefined, CSV_INPUT_NAME, [controlBatches[j]]),
          )
          controlBatchResults.push(...succeeded.controlBatchResults)
          collectionsCreated.push(...succeeded.collectionsCreated)
        } catch (error) {
          if (!(error instanceof BulkCombinedRejected)) throw error
          errors.push(
            ...error.errors.map((e) => ({ ...e, subjectIndex: subjects.length + j + e.subjectIndex })),
          )
        }
      }
    } else {
      try {
        const succeeded = await withWriteTransaction(tx, (savepoint) =>
          registerSubjects(savepoint, studyShortCode, subjects, undefined, CSV_INPUT_NAME, controlBatches),
        )
        results.push(...succeeded.results)
        controlBatchResults.push(...succeeded.controlBatchResults)
        collectionsCreated.push(...succeeded.collectionsCreated)
      } catch (error) {
        if (!(error instanceof BulkCombinedRejected)) throw error
        errors.push(...error.errors)
      }
    }
    return {
      valid: errors.length === 0,
      errors,
      summary: buildValidateSummary(results, collectionsCreated, controlBatchResults),
    }
  })
}

/**
 * Parse and validate an inbound bulk-combined request (shared by POST /imports/bulk-combined/validate
 * and the MCP validate_import tool). Row-level Zod issues are returned as structured validation errors
 * alongside a zeroed summary; non-row schema issues throw ZodError and empty subject lists throw
 * ValidationError.
 */
export async function validateBulkCombinedRequest(
  database: Database,
  rawBody: unknown,
): Promise<{ valid: boolean; errors: BulkCombinedError[]; summary: BulkCombinedValidateSummary }> {
  const parsed = bulkCombinedValidateRequestSchema.safeParse(rawBody)
  if (!parsed.success) {
    const rowErrors = mapBulkCombinedZodRowIssues(parsed.error, rawBody)
    if (rowErrors) {
      return {
        valid: false,
        errors: rowErrors,
        summary: emptyBulkCombinedValidateSummary(),
      }
    }
    throw parsed.error
  }
  const data = parsed.data
  if (data.subjects.length === 0 && (data.controlBatches?.length ?? 0) === 0) {
    throw new ValidationError('No subjects provided')
  }
  return validateBulkCombinedPayload(database, data)
}

/**
 * Parse and execute an inbound bulk-combined import request (shared by POST /imports/bulk-combined
 * and the MCP import tool).
 */
export async function executeBulkCombinedImport(
  database: Database,
  rawBody: unknown,
  userId: number | undefined,
  options?: BulkCombinedImportOptions,
): Promise<BulkCombinedResult> {
  const data = bulkCombinedRequestSchema.parse(rawBody)
  if (data.subjects.length === 0 && (data.controlBatches?.length ?? 0) === 0) {
    throw new ValidationError('No subjects provided')
  }
  return runBulkCombinedImport(database, data, userId, options)
}

/** HTTP response shape for POST /subjects/with-specimens */
export function formatOneSubjectWithSpecimensResponse(result: OneSubjectResult) {
  return {
    subject: result.subject,
    subjectCreated: result.subjectCreated,
    specimens: result.specimens.map((s) => ({
      ...s.specimen,
      containerCreated: s.containerCreated,
      containerId: s.containerId,
    })),
    summary: result.summary,
  }
}
