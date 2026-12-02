import { and, eq, inArray, sql } from 'drizzle-orm'
import { parseGridPosition } from '@sampledb/contract'
import {
  MAX_RESOLVE_CANDIDATES,
  controlTypeWireSchema,
  type ContainersResolveRequest,
  type ContainersResolveResponse,
  type IntegrationContainerWire,
  type IntegrationSpecimenSummaryWire,
  type LatestQpcrWire,
  type QpcrWellResultWire,
  type ResolveIdentifier,
  type ResolveIssue,
  type ResolveRowResult,
  type ResolvedContainerWire,
  type SpecimenSourceWire,
} from '@sampledb/contract/integrations'
import type { Database } from '../../db/client'
import {
  cryovialBox,
  cryovialTube,
  micronixPlate,
  micronixTube,
  paper,
  qpcrExperimentWell,
  qpcrRun,
  qpcrWellResult,
  specimen,
  specimenType,
  staticWell,
  storageContainer,
  study,
  studySubject,
} from '../../db/schema'
import { toEnrichedContainerApi } from '../container-api-enrichment'
import { loadContainerReadViewsByIds, type ContainerReadView } from '../container-read-view'
import { mapEnrichedContainerToWire } from '../container-wire-mapper'
import { parseStoredTimestamp } from '../datetime'
import { AmbiguousBarcodeError, resolveContainerByBarcode } from '../identifier-resolution'
import type { SpecimenSource } from '../specimens/provenance'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../sql-helpers'

type RowLookupResult = {
  containerIds: number[]
  invalidPositionError?: string
}

/**
 * Strip `null`s from a `SpecimenSource` into the omit-on-wire `SpecimenSourceWire` shape.
 */
export function toSpecimenSourceWire(source: SpecimenSource | null): SpecimenSourceWire | undefined {
  if (!source) return undefined
  if (source.type === 'subject') {
    return {
      type: 'subject',
      id: source.id,
      name: source.name,
      study: {
        id: source.study.id,
        title: source.study.title,
        code: source.study.code,
        ...(source.study.leadPerson ? { leadPerson: source.study.leadPerson } : {}),
      },
    }
  }
  const parsedControlType = controlTypeWireSchema.safeParse(source.controlType)
  if (!parsedControlType.success) {
    // Orphan control batch with missing/invalid control_definition; omit broken source (matches loadSubjectSources).
    return undefined
  }
  const wireStrains =
    source.strains.length > 0
      ? source.strains.map((s) => ({
          strainId: s.strainId,
          name: s.name,
          ...(s.percentage != null ? { percentage: s.percentage } : {}),
        }))
      : undefined
  return {
    type: 'control',
    id: source.id,
    name: source.name,
    controlType: parsedControlType.data,
    ...(source.productionDate != null ? { productionDate: source.productionDate } : {}),
    ...(source.definitionName != null ? { definitionName: source.definitionName } : {}),
    ...(source.definition != null ? { definition: source.definition } : {}),
    ...(source.targetDensity != null ? { targetDensity: source.targetDensity } : {}),
    ...(source.targetDensityUnit != null ? { targetDensityUnit: source.targetDensityUnit } : {}),
    ...(source.targetDensityUnitId != null ? { targetDensityUnitId: source.targetDensityUnitId } : {}),
    ...(source.strainComposition != null ? { strainComposition: source.strainComposition } : {}),
    ...(wireStrains ? { strains: wireStrains } : {}),
    ...(source.propertiesError ? { propertiesError: source.propertiesError } : {}),
  }
}

/**
 * Map a `ContainerReadView` to the omit-on-wire `IntegrationContainerWire` + `IntegrationSpecimenSummaryWire`
 * + `SpecimenSourceWire` bundle. Returns `null` when a legacy orphan Container has no Specimen.
 */
export function mapContainerReadViewToIntegration(
  view: ContainerReadView,
  latestQpcr?: LatestQpcrWire,
): ResolvedContainerWire | null {
  if (!view.specimen) {
    return null
  }
  const wireContainer = mapEnrichedContainerToWire(toEnrichedContainerApi(view)) as IntegrationContainerWire
  const spec = view.specimen
  const specimenWire: IntegrationSpecimenSummaryWire = {
    id: spec.id,
    ...(spec.studySubjectId != null ? { studySubjectId: spec.studySubjectId } : {}),
    ...(spec.controlBatchId != null ? { controlBatchId: spec.controlBatchId } : {}),
    specimenTypeId: spec.specimenTypeId,
    ...(spec.collectionDate != null ? { collectionDate: spec.collectionDate } : {}),
    created: spec.created,
    lastUpdated: spec.lastUpdated,
    ...(spec.createdByUser ? { createdByUser: spec.createdByUser } : {}),
    ...(spec.updatedByUser ? { updatedByUser: spec.updatedByUser } : {}),
    ...(spec.specimenType != null ? { specimenType: spec.specimenType } : {}),
  }
  const sourceWire = toSpecimenSourceWire(view.source)
  return {
    container: wireContainer,
    specimen: specimenWire,
    ...(sourceWire ? { source: sourceWire } : {}),
    ...(latestQpcr ? { latestQpcr } : {}),
  }
}

async function resolveIdentifierToContainerIds(
  database: Database,
  identifier: ResolveIdentifier,
): Promise<RowLookupResult> {
  switch (identifier.type) {
    case 'barcode': {
      // Reuse SampleDB's canonical barcode lookup (findContainersByBarcode / AmbiguousBarcodeError).
      try {
        const match = await resolveContainerByBarcode(database, identifier.barcode)
        return { containerIds: match ? [match.containerId] : [] }
      } catch (error) {
        if (error instanceof AmbiguousBarcodeError) {
          return { containerIds: error.candidates.map((c) => c.containerId) }
        }
        throw error
      }
    }

    case 'paper': {
      const conditions = [eq(paper.sheetId, identifier.sheetId)]
      if (identifier.sublabel !== undefined) {
        conditions.push(eq(paper.sublabel, identifier.sublabel))
      }
      const rows = await database
        .select({ id: paper.id })
        .from(paper)
        .where(and(...conditions))
      return {
        containerIds: rows.map((r) => r.id).sort((a, b) => a - b),
      }
    }

    case 'position': {
      const checkPlate =
        identifier.collectionType === undefined || identifier.collectionType === 'micronix_plate'
      const checkBox =
        identifier.collectionType === undefined || identifier.collectionType === 'cryovial_box'

      const platePos = checkPlate
        ? parseGridPosition(identifier.position, 'micronix_plate')
        : null
      const boxPos = checkBox ? parseGridPosition(identifier.position, 'cryovial_box') : null

      const anyValidPos = (platePos?.ok ?? false) || (boxPos?.ok ?? false)
      if (!anyValidPos) {
        const errorMsg =
          identifier.collectionType !== undefined
            ? (platePos && !platePos.ok ? platePos.error : undefined) ??
              (boxPos && !boxPos.ok ? boxPos.error : undefined) ??
              `Invalid grid position "${identifier.position}"`
            : `Position "${identifier.position}" is not a valid grid position (micronix plate A01–H12 or cryovial box A01–J10)`
        return { containerIds: [], invalidPositionError: errorMsg }
      }

      const matched = new Set<number>()

      if (platePos?.ok) {
        const plate = await database
          .select({ id: micronixPlate.id })
          .from(micronixPlate)
          .where(eq(micronixPlate.name, identifier.collectionName))
          .get()
        if (plate) {
          const [tubes, wells] = await Promise.all([
            database
              .select({ id: micronixTube.id })
              .from(micronixTube)
              .where(
                and(
                  eq(micronixTube.collectionId, plate.id),
                  eq(micronixTube.position, platePos.position),
                ),
              ),
            database
              .select({ id: staticWell.id })
              .from(staticWell)
              .where(
                and(
                  eq(staticWell.collectionId, plate.id),
                  eq(staticWell.position, platePos.position),
                ),
              ),
          ])
          for (const row of tubes) matched.add(row.id)
          for (const row of wells) matched.add(row.id)
        }
      }

      if (boxPos?.ok) {
        const box = await database
          .select({ id: cryovialBox.id })
          .from(cryovialBox)
          .where(eq(cryovialBox.name, identifier.collectionName))
          .get()
        if (box) {
          const tubes = await database
            .select({ id: cryovialTube.id })
            .from(cryovialTube)
            .where(
              and(
                eq(cryovialTube.collectionId, box.id),
                eq(cryovialTube.position, boxPos.position),
              ),
            )
          for (const row of tubes) matched.add(row.id)
        }
      }

      return { containerIds: [...matched].sort((a, b) => a - b) }
    }

    case 'container_id': {
      const row = await database
        .select({ id: storageContainer.id })
        .from(storageContainer)
        .where(eq(storageContainer.id, identifier.containerId))
        .get()
      return { containerIds: row ? [row.id] : [] }
    }

    case 'subject': {
      const studyRow = await database
        .select({ id: study.id })
        .from(study)
        .where(eq(study.shortCode, identifier.studyShortCode))
        .get()
      if (!studyRow) return { containerIds: [] }

      // Subject names compare ignoring ASCII case (CONTEXT.md).
      const subjects = await database
        .select({ id: studySubject.id })
        .from(studySubject)
        .where(
          and(
            eq(studySubject.studyId, studyRow.id),
            sql`lower(${studySubject.name}) = lower(${identifier.subjectName})`,
          ),
        )
      if (subjects.length === 0) return { containerIds: [] }

      let specimenTypeIdFilter: number | undefined
      if (identifier.specimenTypeName !== undefined) {
        const stRow = await database
          .select({ id: specimenType.id })
          .from(specimenType)
          .where(eq(specimenType.name, identifier.specimenTypeName))
          .get()
        if (!stRow) return { containerIds: [] }
        specimenTypeIdFilter = stRow.id
      }

      const subjectIds = subjects.map((s) => s.id)
      const specConditions = [inArray(specimen.studySubjectId, subjectIds)]
      if (specimenTypeIdFilter !== undefined) {
        specConditions.push(eq(specimen.specimenTypeId, specimenTypeIdFilter))
      }
      if (identifier.collectionDate !== undefined) {
        specConditions.push(eq(specimen.collectionDate, identifier.collectionDate))
      }

      const specimens = await database
        .select({ id: specimen.id })
        .from(specimen)
        .where(and(...specConditions))
      if (specimens.length === 0) return { containerIds: [] }

      const containerRows: Array<{ id: number }> = []
      for (const chunk of chunkArray(
        specimens.map((s) => s.id),
        SQL_IN_CHUNK_SIZE,
      )) {
        containerRows.push(
          ...(await database
            .select({ id: storageContainer.id })
            .from(storageContainer)
            .where(inArray(storageContainer.specimenId, chunk))),
        )
      }

      return {
        containerIds: containerRows.map((c) => c.id).sort((a, b) => a - b),
      }
    }
  }
}

function identifierCacheKey(identifier: ResolveIdentifier): string {
  return JSON.stringify(identifier)
}

async function loadContainerReadViewsChunked(
  database: Database,
  containerIds: number[],
): Promise<Map<number, ContainerReadView>> {
  const result = new Map<number, ContainerReadView>()
  const uniqueIds = [...new Set(containerIds)]
  for (const chunk of chunkArray(uniqueIds, SQL_IN_CHUNK_SIZE)) {
    const chunkMap = await loadContainerReadViewsByIds(database, chunk)
    for (const [id, view] of chunkMap) {
      result.set(id, view)
    }
  }
  return result
}

function compareStoredTimestamps(a: string, b: string): number {
  const parsedA = parseStoredTimestamp(a)
  const parsedB = parseStoredTimestamp(b)
  if (parsedA !== null && parsedB !== null) {
    const diff = parsedA.getTime() - parsedB.getTime()
    if (diff !== 0) return diff
  }
  return a < b ? -1 : a > b ? 1 : 0
}

function compareStringsCodePoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

async function loadLatestQpcrByContainer(
  database: Database,
  views: ContainerReadView[],
): Promise<Map<number, LatestQpcrWire>> {
  const result = new Map<number, LatestQpcrWire>()
  if (views.length === 0) return result

  const containerIds = [...new Set(views.map((v) => v.container.id))]
  const specimenIds = [...new Set(views.map((v) => v.container.specimenId))]

  type WellRow = {
    qpcrExperimentId: number
    wellPosition: string
    storageContainerId: number | null
    specimenId: number | null
  }
  const wells: WellRow[] = []

  // Fetch wells matching any container or any specimen in chunks.
  const seenWellKeys = new Set<string>()
  const pushWells = (rows: WellRow[]) => {
    for (const row of rows) {
      const key = `${row.qpcrExperimentId}\t${row.wellPosition}`
      if (!seenWellKeys.has(key)) {
        seenWellKeys.add(key)
        wells.push(row)
      }
    }
  }

  for (const chunk of chunkArray(containerIds, SQL_IN_CHUNK_SIZE)) {
    pushWells(
      await database
        .select({
          qpcrExperimentId: qpcrExperimentWell.qpcrExperimentId,
          wellPosition: qpcrExperimentWell.wellPosition,
          storageContainerId: qpcrExperimentWell.storageContainerId,
          specimenId: qpcrExperimentWell.specimenId,
        })
        .from(qpcrExperimentWell)
        .where(inArray(qpcrExperimentWell.storageContainerId, chunk)),
    )
  }
  for (const chunk of chunkArray(specimenIds, SQL_IN_CHUNK_SIZE)) {
    pushWells(
      await database
        .select({
          qpcrExperimentId: qpcrExperimentWell.qpcrExperimentId,
          wellPosition: qpcrExperimentWell.wellPosition,
          storageContainerId: qpcrExperimentWell.storageContainerId,
          specimenId: qpcrExperimentWell.specimenId,
        })
        .from(qpcrExperimentWell)
        .where(inArray(qpcrExperimentWell.specimenId, chunk)),
    )
  }

  if (wells.length === 0) return result

  const experimentIds = [...new Set(wells.map((w) => w.qpcrExperimentId))]
  const runs: Array<{ id: number; qpcrExperimentId: number; created: string }> = []
  for (const chunk of chunkArray(experimentIds, SQL_IN_CHUNK_SIZE)) {
    runs.push(
      ...(await database
        .select({
          id: qpcrRun.id,
          qpcrExperimentId: qpcrRun.qpcrExperimentId,
          created: qpcrRun.created,
        })
        .from(qpcrRun)
        .where(inArray(qpcrRun.qpcrExperimentId, chunk))),
    )
  }
  if (runs.length === 0) return result

  const runIds = runs.map((r) => r.id)
  const wellResultRows: Array<{
    qpcrRunId: number
    wellPosition: string
    targetName: string | null
    cq: number | null
    quantity: number | null
    ampStatus: string | null
  }> = []
  for (const chunk of chunkArray(runIds, SQL_IN_CHUNK_SIZE)) {
    wellResultRows.push(
      ...(await database
        .select({
          qpcrRunId: qpcrWellResult.qpcrRunId,
          wellPosition: qpcrWellResult.wellPosition,
          targetName: qpcrWellResult.targetName,
          cq: qpcrWellResult.cq,
          quantity: qpcrWellResult.quantity,
          ampStatus: qpcrWellResult.ampStatus,
        })
        .from(qpcrWellResult)
        .where(
          and(
            inArray(qpcrWellResult.qpcrRunId, chunk),
            sql`${qpcrWellResult.targetName} IS NOT NULL AND ${qpcrWellResult.targetName} != ''`,
          ),
        )),
    )
  }

  // Group results by (runId, wellPosition) and sort deterministically by targetName
  const resultsByRunWell = new Map<string, QpcrWellResultWire[]>()
  for (const wr of wellResultRows) {
    if (!wr.targetName) continue
    const key = `${wr.qpcrRunId}\t${wr.wellPosition}`
    const list = resultsByRunWell.get(key) ?? []
    list.push({
      targetName: wr.targetName,
      ...(wr.cq != null ? { cq: wr.cq } : {}),
      ...(wr.quantity != null ? { quantity: wr.quantity } : {}),
      ...(wr.ampStatus ? { ampStatus: wr.ampStatus } : {}),
    })
    resultsByRunWell.set(key, list)
  }
  for (const list of resultsByRunWell.values()) {
    list.sort((a, b) => compareStringsCodePoint(a.targetName, b.targetName))
  }

  // Group runs by experimentId, sorted newest first (created DESC, id DESC)
  const runsByExp = new Map<number, Array<{ id: number; qpcrExperimentId: number; created: string }>>()
  for (const run of runs) {
    const list = runsByExp.get(run.qpcrExperimentId) ?? []
    list.push(run)
    runsByExp.set(run.qpcrExperimentId, list)
  }
  for (const list of runsByExp.values()) {
    list.sort((a, b) => {
      const cmp = compareStoredTimestamps(b.created, a.created)
      return cmp !== 0 ? cmp : b.id - a.id
    })
  }

  const wellsByContainer = new Map<number, WellRow[]>()
  const wellsBySpecimen = new Map<number, WellRow[]>()
  for (const w of wells) {
    if (w.storageContainerId != null) {
      const list = wellsByContainer.get(w.storageContainerId) ?? []
      list.push(w)
      wellsByContainer.set(w.storageContainerId, list)
    }
    if (w.specimenId != null) {
      const list = wellsBySpecimen.get(w.specimenId) ?? []
      list.push(w)
      wellsBySpecimen.set(w.specimenId, list)
    }
  }

  const pickBest = (
    candidateWells: WellRow[] | undefined,
    matchedBy: 'container' | 'specimen',
  ): LatestQpcrWire | undefined => {
    if (!candidateWells || candidateWells.length === 0) return undefined
    let best: LatestQpcrWire | undefined
    for (const w of candidateWells) {
      const expRuns = runsByExp.get(w.qpcrExperimentId)
      if (!expRuns) continue
      for (const run of expRuns) {
        const wellResults = resultsByRunWell.get(`${run.id}\t${w.wellPosition}`)
        if (!wellResults || wellResults.length === 0) continue
        const candidate: LatestQpcrWire = {
          matchedBy,
          qpcrExperimentId: w.qpcrExperimentId,
          qpcrRunId: run.id,
          qpcrRunCreated: run.created,
          wellPosition: w.wellPosition,
          results: wellResults,
        }
        if (
          !best ||
          compareStoredTimestamps(candidate.qpcrRunCreated, best.qpcrRunCreated) > 0 ||
          (compareStoredTimestamps(candidate.qpcrRunCreated, best.qpcrRunCreated) === 0 &&
            (candidate.qpcrRunId > best.qpcrRunId ||
              (candidate.qpcrRunId === best.qpcrRunId &&
                compareStringsCodePoint(candidate.wellPosition, best.wellPosition) < 0)))
        ) {
          best = candidate
        }
        // expRuns is newest-first for this experiment, so the first hit for this well wins for this experiment.
        break
      }
    }
    return best
  }

  for (const view of views) {
    const byContainer = pickBest(wellsByContainer.get(view.container.id), 'container')
    if (byContainer) {
      result.set(view.container.id, byContainer)
      continue
    }
    const bySpecimen = pickBest(wellsBySpecimen.get(view.container.specimenId), 'specimen')
    if (bySpecimen) {
      result.set(view.container.id, bySpecimen)
    }
  }

  return result
}

/**
 * Batch-resolve plate-map identifiers to SampleDB Containers with their Specimen, Source,
 * and optional latest qPCR result (ADR 0014).
 */
export async function resolveIntegrationContainers(
  database: Database,
  request: ContainersResolveRequest,
): Promise<ContainersResolveResponse> {
  const includeQpcr = request.includeQpcr === true

  // 1. Resolve each unique identifier to matching Container ids.
  const lookupCache = new Map<string, RowLookupResult>()
  const rowLookups: RowLookupResult[] = []
  const containerIdsToLoad = new Set<number>()

  for (const row of request.rows) {
    const key = identifierCacheKey(row.identifier)
    let lookup = lookupCache.get(key)
    if (!lookup) {
      lookup = await resolveIdentifierToContainerIds(database, row.identifier)
      lookupCache.set(key, lookup)
    }
    rowLookups.push(lookup)
    if (lookup.containerIds.length === 1) {
      containerIdsToLoad.add(lookup.containerIds[0]!)
    } else if (lookup.containerIds.length > 1) {
      for (const id of lookup.containerIds.slice(0, MAX_RESOLVE_CANDIDATES)) {
        containerIdsToLoad.add(id)
      }
    }
  }

  // 2. Load full ContainerReadViews in batched queries (ADR 0009 + ADR 0007).
  const viewById = await loadContainerReadViewsChunked(database, [...containerIdsToLoad])

  // Keep only views that have a valid associated Specimen so orphan rows never violate the contract or 500 a batch.
  const validViewById = new Map<number, ContainerReadView>()
  for (const [id, view] of viewById) {
    if (view.specimen) {
      validViewById.set(id, view)
    }
  }

  // 3. Optionally load latest qPCR results for valid Containers.
  const latestQpcrByContainer = includeQpcr
    ? await loadLatestQpcrByContainer(database, [...validViewById.values()])
    : new Map<number, LatestQpcrWire>()

  // 4. Filter each row's matched Container ids against loaded valid views before branching so
  // `ambiguous` always has >= 2 valid candidates and counts stay consistent.
  const validIdsPerRow: Array<{ ids: number[]; totalCandidates: number }> = rowLookups.map(
    (lookup) => {
      if (lookup.containerIds.length === 0) {
        return { ids: [], totalCandidates: 0 }
      }
      const checkedPrefix = lookup.containerIds.slice(0, MAX_RESOLVE_CANDIDATES)
      const validPrefix = checkedPrefix.filter((id) => validViewById.has(id))
      const droppedInPrefix = checkedPrefix.length - validPrefix.length
      const totalCandidates = Math.max(
        validPrefix.length,
        lookup.containerIds.length - droppedInPrefix,
      )
      return { ids: validPrefix, totalCandidates }
    },
  )

  // Count how many resolved rows hit each Container id to flag duplicate_container warnings.
  const resolvedContainerCounts = new Map<number, number>()
  for (const entry of validIdsPerRow) {
    if (entry.ids.length === 1 && entry.totalCandidates === 1) {
      const id = entry.ids[0]!
      resolvedContainerCounts.set(id, (resolvedContainerCounts.get(id) ?? 0) + 1)
    }
  }

  // 5. Build per-row responses and summary counts.
  const rows: ResolveRowResult[] = []
  let resolved = 0
  let notFound = 0
  let ambiguous = 0
  let subjectSpecimens = 0
  let controlSpecimens = 0
  let warnings = 0

  for (let rowIndex = 0; rowIndex < request.rows.length; rowIndex++) {
    const row = request.rows[rowIndex]!
    const lookup = rowLookups[rowIndex]!
    const { ids: validIds, totalCandidates } = validIdsPerRow[rowIndex]!
    const issues: ResolveIssue[] = []

    if (validIds.length === 0) {
      notFound++
      if (lookup.invalidPositionError) {
        issues.push({
          code: 'invalid_position',
          message: lookup.invalidPositionError,
          rowIndex,
          field: 'position',
        })
      } else {
        issues.push({
          code: 'not_found',
          message: `No Container matched row "${row.rowKey}".`,
          rowIndex,
        })
      }
      rows.push({
        rowKey: row.rowKey,
        status: 'not_found',
        issues,
      })
      continue
    }

    if (validIds.length > 1) {
      ambiguous++
      const candidates: ResolvedContainerWire[] = []
      for (const id of validIds) {
        const view = validViewById.get(id)!
        const mapped = mapContainerReadViewToIntegration(view, latestQpcrByContainer.get(id))
        if (mapped) {
          candidates.push(mapped)
        }
      }
      const truncatedNote =
        totalCandidates > MAX_RESOLVE_CANDIDATES
          ? ` (showing first ${MAX_RESOLVE_CANDIDATES})`
          : ''
      issues.push({
        code: 'ambiguous',
        message: `Identifier for row "${row.rowKey}" matched ${totalCandidates} Containers${truncatedNote}.`,
        rowIndex,
      })
      rows.push({
        rowKey: row.rowKey,
        status: 'ambiguous',
        candidates,
        totalCandidates,
        issues,
      })
      continue
    }

    const containerId = validIds[0]!
    const view = validViewById.get(containerId)!
    const latestQpcr = latestQpcrByContainer.get(containerId)
    const match = mapContainerReadViewToIntegration(view, latestQpcr)
    if (!match) {
      notFound++
      issues.push({
        code: 'not_found',
        message: `No Container matched row "${row.rowKey}".`,
        rowIndex,
      })
      rows.push({
        rowKey: row.rowKey,
        status: 'not_found',
        issues,
      })
      continue
    }

    resolved++
    if (view.source?.type === 'subject') {
      subjectSpecimens++
    } else if (view.source?.type === 'control') {
      controlSpecimens++
    }

    if ((resolvedContainerCounts.get(containerId) ?? 0) > 1) {
      warnings++
      issues.push({
        code: 'duplicate_container',
        message: `Container ${containerId} was resolved by multiple rows in this batch.`,
        rowIndex,
        storageContainerId: containerId,
      })
    }

    if (view.container.remainingQuantity !== null && view.container.remainingQuantity <= 0) {
      warnings++
      issues.push({
        code: 'container_exhausted',
        message: `Container ${containerId} has no remaining quantity.`,
        rowIndex,
        storageContainerId: containerId,
      })
    }

    if (view.container.archivedAt !== null) {
      warnings++
      issues.push({
        code: 'container_archived',
        message: `Container ${containerId} is archived.`,
        rowIndex,
        storageContainerId: containerId,
      })
    }

    if (includeQpcr && !latestQpcr) {
      warnings++
      issues.push({
        code: 'no_qpcr_result',
        message: `No qPCR result found for Container ${containerId} or its Specimen.`,
        rowIndex,
        storageContainerId: containerId,
      })
    }

    rows.push({
      rowKey: row.rowKey,
      status: 'resolved',
      match,
      ...(issues.length > 0 ? { issues } : {}),
    })
  }

  return {
    valid: notFound === 0 && ambiguous === 0,
    rows,
    summary: {
      total: request.rows.length,
      resolved,
      notFound,
      ambiguous,
      subjectSpecimens,
      controlSpecimens,
      warnings,
    },
  }
}
