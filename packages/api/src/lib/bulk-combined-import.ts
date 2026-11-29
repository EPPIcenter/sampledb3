/**
 * Bulk combined import (subjects + specimens + containers) with configurable atomicity.
 * Used by POST /imports/bulk-combined (and its validate route) and POST /subjects/with-specimens.
 * Subjects are found or created here; Specimens and Containers go through Specimen registration.
 * Validation is the import itself, rolled back (ADR 0010).
 */
import type { Database } from '../db/client'
import {
  bag,
  box,
  containerTypeUnit,
  cryovialBox,
  micronixPlate,
  sheet,
  specimenType,
  study as studyTable,
  studySubject,
  unit,
  type specimen,
} from '../db/schema'
import { and, eq } from 'drizzle-orm'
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
import { DEFAULT_CLOSEST_MATCHES_LIMIT, findClosestMatches } from './closest-matches'
import { ConflictError, sqliteConstraintConflict, ValidationError } from './error-handler'
import { withRolledBackTransaction, withWriteTransaction } from '../db/write-transaction'
import {
  getRegistrationErrorMeta,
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
  collectionsCreated: BulkCombinedCreatedCollection[]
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
    switch (col.type) {
      case 'micronix_plate':
        locationId = database.select({ locationId: micronixPlate.locationId }).from(micronixPlate).where(eq(micronixPlate.id, col.id)).get()?.locationId
        break
      case 'cryovial_box':
        locationId = database.select({ locationId: cryovialBox.locationId }).from(cryovialBox).where(eq(cryovialBox.id, col.id)).get()?.locationId
        break
      case 'box':
        locationId = database.select({ locationId: box.locationId }).from(box).where(eq(box.id, col.id)).get()?.locationId
        break
      case 'bag':
        locationId = database.select({ locationId: bag.locationId }).from(bag).where(eq(bag.id, col.id)).get()?.locationId
        break
      case 'sheet': {
        const sheetRow = database
          .select({ boxId: sheet.boxId, bagId: sheet.bagId })
          .from(sheet)
          .where(eq(sheet.id, col.id))
          .get()
        if (sheetRow?.boxId != null) {
          locationId = database.select({ locationId: box.locationId }).from(box).where(eq(box.id, sheetRow.boxId)).get()?.locationId
        } else if (sheetRow?.bagId != null) {
          locationId = database.select({ locationId: bag.locationId }).from(bag).where(eq(bag.id, sheetRow.bagId)).get()?.locationId
        }
        break
      }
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
): Promise<RegisterSubjectsBatchResult> {
  const now = utcNow()
  const errors: BulkCombinedError[] = []
  const entries: RegistrationEntry[] = []
  const entryRefs: Array<{ subjectIndex: number; specimenIndex: number; rowIndex?: number }> = []
  const registered: Array<{ subject: typeof studySubject.$inferSelect; created: boolean } | null> = []
  const studyIds = new Map<string, Awaited<ReturnType<typeof validateStudyShortCode>>>()
  const specimenTypeIds = new Map<string, number | null>()
  let allStudyShortCodes: string[] | null = null
  let allSpecimenTypeNames: string[] | null = null

  const getStudyShortCodes = (): string[] => {
    allStudyShortCodes ??= database.select({ shortCode: studyTable.shortCode }).from(studyTable).all().map((r) => r.shortCode)
    return allStudyShortCodes
  }

  const getSpecimenTypeNames = (): string[] => {
    allSpecimenTypeNames ??= database.select({ name: specimenType.name }).from(specimenType).all().map((r) => r.name)
    return allSpecimenTypeNames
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
      if (source.collectionType === 'micronix_plate') {
        candidates =
          source.by === 'barcode'
            ? database.select({ v: micronixPlate.barcode }).from(micronixPlate).all().map((r) => r.v).filter((v): v is string => !!v)
            : database.select({ v: micronixPlate.name }).from(micronixPlate).all().map((r) => r.v)
      } else if (source.collectionType === 'cryovial_box') {
        candidates =
          source.by === 'barcode'
            ? database.select({ v: cryovialBox.barcode }).from(cryovialBox).all().map((r) => r.v).filter((v): v is string => !!v)
            : database.select({ v: cryovialBox.name }).from(cryovialBox).all().map((r) => r.v)
      } else if (source.collectionType === 'box') {
        candidates = database.select({ v: box.name }).from(box).all().map((r) => r.v)
      } else {
        candidates = database.select({ v: bag.name }).from(bag).all().map((r) => r.v)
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
      entryRefs.push({ subjectIndex, specimenIndex, rowIndex: spec.rowIndex })
    }
  }

  let registration: RegistrationResult | null = null
  try {
    registration = await registerSpecimens(database, entries, { userId, inputName })
  } catch (error) {
    if (!(error instanceof SpecimenRegistrationError)) throw error
    const mapped = error.errors
      // A subject with no record has its own error already; registration repeats it as a missing Source.
      .filter((e) => !(e.field === 'source' && registered[entryRefs[e.entryIndex].subjectIndex] === null))
      .map((e) => {
        const meta = getRegistrationErrorMeta(e)
        return buildProblem(entryRefs[e.entryIndex], {
          kind: meta?.kind ?? (error.status === 409 ? 'conflict' : 'invalid_field_value'),
          column: meta?.column,
          value: meta?.value,
          suggestions: resolveSuggestions(meta?.suggestionSource),
          message: e.message,
        })
      })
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
  const createdSpecimenIdsBySubject = results.map(() => new Set<number>())
  const reusedSpecimenIdsBySubject = results.map(() => new Set<number>())

  registration.entries.forEach((entry, i) => {
    const subjectIndex = entryRefs[i].subjectIndex
    const result = results[subjectIndex]
    const containerId = entry.containerIds.at(0)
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
  })
  results.forEach((result, idx) => {
    result.summary.specimensCreated = createdSpecimenIdsBySubject[idx].size
    result.summary.specimensReused = reusedSpecimenIdsBySubject[idx].size
  })
  if (results.length === 1) {
    results[0].summary.collectionsCreated = collectionsCreated
  }
  return { results, collectionsCreated }
}

function summarizeBatches(
  results: OneSubjectResult[],
  collectionsCreated: BulkCombinedCreatedCollection[],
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

  return {
    subjectsCreated,
    subjectsUpdated,
    specimensCreated: createdSpecimenIds.size,
    specimensReused: reusedSpecimenIds.size,
    containersCreated,
    collectionsCreated,
  }
}

function buildValidateSummary(
  results: OneSubjectResult[],
  collectionsCreated: BulkCombinedCreatedCollection[],
): BulkCombinedValidateSummary {
  const base = summarizeBatches(results, collectionsCreated)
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

export async function runOneSubjectWithSpecimens(
  database: Database,
  payload: WithSpecimensPayload,
  userId: number | undefined
): Promise<OneSubjectResult> {
  try {
    const [result] = await withWriteTransaction(database, async (tx) => {
      const { results } = await registerSubjects(tx, payload.studyShortCode, [{ subjectName: payload.subjectName, specimens: payload.specimens }], userId)
      // Throwing here rolls the transaction back, so the specimens aren't added to the existing subject.
      if (payload.newSubjectOnly && !results[0].subjectCreated) {
        throw new ConflictError(`Subject name '${payload.subjectName.trim()}' already exists in this study`)
      }
      return results
    })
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
  subjects: BulkCombinedSubjectInput[]
}

export interface BulkCombinedResult {
  summary: BulkCombinedSummary
  results: OneSubjectResult[]
  errors?: Array<{ index: number; error: string }>
}

export async function runBulkCombinedImport(
  database: Database,
  payload: BulkCombinedPayload,
  userId: number | undefined
): Promise<BulkCombinedResult> {
  const { studyShortCode, atomicMode, subjects } = payload

  if (atomicMode === 'per_subject') {
    const results: OneSubjectResult[] = []
    const collectionsCreated: BulkCombinedCreatedCollection[] = []
    const errors: Array<{ index: number; error: string }> = []
    for (let i = 0; i < subjects.length; i++) {
      try {
        const batch = await withWriteTransaction(database, (tx) => registerSubjects(tx, studyShortCode, [subjects[i]], userId, CSV_INPUT_NAME))
        results.push(...batch.results)
        collectionsCreated.push(...batch.collectionsCreated)
      } catch (error) {
        if (!(error instanceof BulkCombinedRejected)) throw error
        errors.push({ index: i, error: `Subject '${subjects[i].subjectName}': ${error.errors.map((e) => e.message).join('; ')}` })
      }
    }
    return {
      summary: summarizeBatches(results, collectionsCreated),
      results,
      errors: errors.length > 0 ? errors : undefined,
    }
  }

  try {
    const batch = await withWriteTransaction(database, (tx) => registerSubjects(tx, studyShortCode, subjects, userId, CSV_INPUT_NAME))
    return { summary: summarizeBatches(batch.results, batch.collectionsCreated), results: batch.results }
  } catch (error) {
    if (!(error instanceof BulkCombinedRejected)) throw error
    const first = error.errors.at(0)
    const where = first ? `Subject '${subjects[first.subjectIndex].subjectName.trim()}' (index ${first.subjectIndex + 1}) failed: ` : ''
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
  return withRolledBackTransaction(database, async (tx) => {
    const errors: BulkCombinedError[] = []
    const results: OneSubjectResult[] = []
    const collectionsCreated: BulkCombinedCreatedCollection[] = []
    const batches = atomicMode === 'per_subject' ? subjects.map((subject, i) => ({ first: i, subjects: [subject] })) : [{ first: 0, subjects }]
    for (const batch of batches) {
      try {
        const succeeded = await withWriteTransaction(tx, (savepoint) => registerSubjects(savepoint, studyShortCode, batch.subjects, undefined, CSV_INPUT_NAME))
        results.push(...succeeded.results)
        collectionsCreated.push(...succeeded.collectionsCreated)
      } catch (error) {
        if (!(error instanceof BulkCombinedRejected)) throw error
        errors.push(...error.errors.map((e) => ({ ...e, subjectIndex: batch.first + e.subjectIndex })))
      }
    }
    return {
      valid: errors.length === 0,
      errors,
      summary: buildValidateSummary(results, collectionsCreated),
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
  if (data.subjects.length === 0) {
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
): Promise<BulkCombinedResult> {
  const data = bulkCombinedRequestSchema.parse(rawBody)
  if (data.subjects.length === 0) {
    throw new ValidationError('No subjects provided')
  }
  return runBulkCombinedImport(database, data, userId)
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
