import { and, eq, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm'
import { addSubjectDates, type SubjectDateFilter, type SubjectDateSelection } from '@sampledb/contract'
import type { Database } from '../../db/client'
import {
  controlBatch,
  cryovialTube,
  micronixTube,
  paper,
  sheet,
  specimen,
  staticWell,
  storageContainer,
  studySubject,
} from '../../db/schema'
import { shiftCalendarDate } from '../datetime'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../sql-helpers'
import { collectionDateConditions } from './conditions'
import type { SelectableCollectionType, SubjectSelectionEntry } from './types'

/**
 * One bounded query's worth of a selection: the Specimens it covers and, for a barcode list,
 * the Containers. A listed selection runs one scope per chunk, so no IN list grows with the
 * input.
 */
export interface SelectionScope {
  specimens: SQL | undefined
  containers?: SQL
}

/**
 * Per-Subject date conditions per query. Each binds at most three parameters, so a query
 * stays under a fixed bound however many dates a Subject lists.
 */
const SUBJECT_DATE_CONDITIONS_PER_QUERY = SQL_IN_CHUNK_SIZE

/** Exactly the micronix tubes with these barcodes, and their Specimens, whatever their Source. */
export function micronixBarcodeScopes(database: Database, barcodes: readonly string[]): SelectionScope[] {
  const unique = [...new Set(barcodes.filter((barcode) => barcode !== ''))]
  return chunkArray(unique, SQL_IN_CHUNK_SIZE).map((chunk) => {
    const tubes = database.select({ id: micronixTube.id }).from(micronixTube).where(inArray(micronixTube.barcode, chunk))
    const tubeSpecimens = database
      .select({ id: storageContainer.specimenId })
      .from(storageContainer)
      .where(inArray(storageContainer.id, tubes))
    return { specimens: inArray(specimen.id, tubeSpecimens), containers: inArray(storageContainer.id, tubes) }
  })
}

/**
 * The listed Subjects, a chunk at a time. A Subject listed under a Study it isn't in matches
 * nothing. A Subject with its own dates ignores the global collection-date range; one listed
 * undated, on any entry, gets the global range (`addSubjectDates`).
 */
export async function subjectListScopes(
  database: Database,
  entries: readonly SubjectSelectionEntry[],
  options: { collectionDate: SQL[]; dateTolerance: number },
): Promise<SelectionScope[]> {
  const datesBySubject = new Map<number, { studyId: number; dates: SubjectDateSelection | undefined }[]>()
  for (const entry of entries) {
    const listed = datesBySubject.get(entry.subjectId) ?? []
    let forStudy = listed.find((item) => item.studyId === entry.studyId)
    if (!forStudy) {
      forStudy = { studyId: entry.studyId, dates: undefined }
      listed.push(forStudy)
      datesBySubject.set(entry.subjectId, listed)
    }
    forStudy.dates = addSubjectDates(forStudy.dates, entry.dates)
  }

  const scopes: SelectionScope[] = []
  for (const subjectIds of chunkArray([...datesBySubject.keys()], SQL_IN_CHUNK_SIZE)) {
    const subjects = await database
      .select({ id: studySubject.id, studyId: studySubject.studyId })
      .from(studySubject)
      .where(inArray(studySubject.id, subjectIds))
    const undated: number[] = []
    // One condition per listed date of a dated Subject, so the OR grows with dates, not Subjects.
    const subjectDateConditions: SQL[] = []
    for (const subject of subjects) {
      const listed = datesBySubject.get(subject.id)?.find((item) => item.studyId === subject.studyId)
      if (!listed) continue
      const dateConditions =
        listed.dates?.kind !== 'dates'
          ? []
          : listed.dates.filters
              .map((dateFilter) => subjectDateCondition(dateFilter, options.dateTolerance))
              .filter((condition) => condition !== undefined)
      if (dateConditions.length === 0) undated.push(subject.id)
      for (const condition of dateConditions) {
        subjectDateConditions.push(and(eq(specimen.studySubjectId, subject.id), condition)!)
      }
    }
    if (undated.length > 0) {
      scopes.push({ specimens: and(inArray(specimen.studySubjectId, undated), ...options.collectionDate) })
    }
    for (const conditions of chunkArray(subjectDateConditions, SUBJECT_DATE_CONDITIONS_PER_QUERY)) {
      scopes.push({ specimens: or(...conditions) })
    }
  }
  return scopes
}

/** Collection scope: active Containers in the Collection plus optional Archived containers whose last Collection was it. */
export function collectionScope(
  database: Database,
  collectionType: SelectableCollectionType,
  collectionId: number,
  options: { includeArchived: boolean; collectionDate: SQL[] },
): SelectionScope {
  let activeCondition: SQL
  let archivedCondition: SQL

  switch (collectionType) {
    case 'micronix_plate': {
      activeCondition = sql`${storageContainer.id} IN (
        SELECT ${micronixTube.id} FROM ${micronixTube} WHERE ${micronixTube.collectionId} = ${collectionId}
        UNION ALL
        SELECT ${staticWell.id} FROM ${staticWell} WHERE ${staticWell.collectionId} = ${collectionId}
      )`
      archivedCondition = and(
        isNotNull(storageContainer.archivedAt),
        eq(storageContainer.archivedFromCollectionType, 'micronix_plate'),
        eq(storageContainer.archivedFromCollectionId, collectionId),
      )!
      break
    }
    case 'cryovial_box': {
      activeCondition = sql`${storageContainer.id} IN (
        SELECT ${cryovialTube.id} FROM ${cryovialTube} WHERE ${cryovialTube.collectionId} = ${collectionId}
      )`
      archivedCondition = and(
        isNotNull(storageContainer.archivedAt),
        eq(storageContainer.archivedFromCollectionType, 'cryovial_box'),
        eq(storageContainer.archivedFromCollectionId, collectionId),
      )!
      break
    }
    case 'sheet': {
      activeCondition = sql`${storageContainer.id} IN (
        SELECT ${paper.id} FROM ${paper} WHERE ${paper.sheetId} = ${collectionId}
      )`
      archivedCondition = and(
        isNotNull(storageContainer.archivedAt),
        eq(storageContainer.archivedFromCollectionType, 'sheet'),
        eq(storageContainer.archivedFromCollectionId, collectionId),
      )!
      break
    }
    case 'box': {
      activeCondition = sql`${storageContainer.id} IN (
        SELECT ${paper.id} FROM ${paper}
        JOIN ${sheet} ON ${sheet.id} = ${paper.sheetId}
        WHERE ${sheet.boxId} = ${collectionId}
      )`
      archivedCondition = and(
        isNotNull(storageContainer.archivedAt),
        eq(storageContainer.archivedFromCollectionType, 'sheet'),
        sql`${storageContainer.archivedFromCollectionId} IN (
          SELECT ${sheet.id} FROM ${sheet} WHERE ${sheet.boxId} = ${collectionId}
        )`,
      )!
      break
    }
    case 'bag': {
      activeCondition = sql`${storageContainer.id} IN (
        SELECT ${paper.id} FROM ${paper}
        JOIN ${sheet} ON ${sheet.id} = ${paper.sheetId}
        WHERE ${sheet.bagId} = ${collectionId}
      )`
      archivedCondition = and(
        isNotNull(storageContainer.archivedAt),
        eq(storageContainer.archivedFromCollectionType, 'sheet'),
        sql`${storageContainer.archivedFromCollectionId} IN (
          SELECT ${sheet.id} FROM ${sheet} WHERE ${sheet.bagId} = ${collectionId}
        )`,
      )!
      break
    }
  }

  const containersCondition = options.includeArchived
    ? or(activeCondition, archivedCondition)!
    : activeCondition
  const collectionSpecimens = database
    .select({ id: storageContainer.specimenId })
    .from(storageContainer)
    .where(containersCondition)

  return {
    specimens: and(inArray(specimen.id, collectionSpecimens), ...options.collectionDate),
    containers: containersCondition,
  }
}

/** Control batch scopes: Specimens belonging to any of the listed Control batch ids. */
export function controlBatchScopes(
  controlBatchIds: readonly number[],
  collectionDate: SQL[],
): SelectionScope[] {
  const unique = [...new Set(controlBatchIds)]
  return chunkArray(unique, SQL_IN_CHUNK_SIZE).map((chunk) => ({
    specimens: and(inArray(specimen.controlBatchId, chunk), ...collectionDate),
  }))
}

/** Control definition scopes: Specimens belonging to any Control batch under the listed Control definition ids. */
export function controlDefinitionScopes(
  database: Database,
  controlDefinitionIds: readonly number[],
  collectionDate: SQL[],
): SelectionScope[] {
  const unique = [...new Set(controlDefinitionIds)]
  return chunkArray(unique, SQL_IN_CHUNK_SIZE).map((chunk) => {
    const batchIds = database
      .select({ id: controlBatch.id })
      .from(controlBatch)
      .where(inArray(controlBatch.controlDefinitionId, chunk))
    return {
      specimens: and(inArray(specimen.controlBatchId, batchIds), ...collectionDate),
    }
  })
}

/** Collection date condition for one per-Subject date: an exact date widened by the tolerance, or a range. */
function subjectDateCondition(dateFilter: SubjectDateFilter, toleranceDays: number): SQL | undefined {
  if ('exact' in dateFilter) {
    const from = shiftCalendarDate(dateFilter.exact, -toleranceDays)
    const to = shiftCalendarDate(dateFilter.exact, toleranceDays)
    if (!from || !to) return eq(specimen.collectionDate, dateFilter.exact)
    return and(...collectionDateConditions({ from, to }))
  }
  const range = collectionDateConditions(dateFilter)
  return range.length > 0 ? and(...range) : undefined
}
