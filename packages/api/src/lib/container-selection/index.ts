/**
 * Container selection (CONTEXT.md, ADR 0011): the Containers, with their Specimens, that a
 * selection and its filters match. Every filter is defined once, here. The module selects
 * only; callers enrich with `loadContainerReadViews` (ADR 0009).
 */
import { and, eq, getTableColumns, inArray, type SQL } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { specimen, storageContainer, studySubject } from '../../db/schema'
import { CONTAINER_SUBTYPES, type ContainerSubtype } from '../container-placement'
import { collectionDateFilter, timestampFilter } from '../date-filters'
import {
  containerFilterConditions,
  containerHasCustody,
  collectionDateConditions,
  containerTypeSql,
  sourceTypeCondition,
  specimenFilterConditions,
} from './conditions'
import {
  collectionScope,
  controlBatchScopes,
  controlDefinitionScopes,
  micronixBarcodeScopes,
  subjectListScopes,
  type SelectionScope,
} from './scopes'
import type {
  ContainerSelection,
  ContainerSelectionFilters,
  ContainerSelectionResult,
  ContainerSelectionTypes,
  SelectedContainer,
  SelectedSpecimen,
} from './types'

export * from './types'
export { containerAtLocation, containerHasAllTags, containerHasCustody, containerOffSite, containerOnSite } from './conditions'
export {
  containerTypesFilter,
  isCustodyStatus,
  parseCustodyQueryParam,
  readCustodyQueryParams,
  specimenSourceType,
  type QueryParamsReader,
} from './filters'

/** Select the Containers and Specimens a selection matches, with each Container's type. */
export async function selectContainers(
  database: Database,
  selection: ContainerSelection,
): Promise<ContainerSelectionResult> {
  const { scopes, containerConditions, custodyCondition } = await selectionScopes(database, selection)
  return runScopes(database, scopes, containerConditions, custodyCondition)
}

/**
 * The specimen types and container types a selection matches, without loading its rows.
 * Specimen types follow the same rule as `selectContainers`' Specimens: with a Container-level
 * filter, only Specimens with a matching Container count. Custody narrows Containers only and
 * does not drop Specimen types on its own.
 */
export async function selectContainerSelectionTypes(
  database: Database,
  selection: ContainerSelection,
): Promise<ContainerSelectionTypes> {
  const { scopes, containerConditions, custodyCondition } = await selectionScopes(database, selection)
  const hasContainerLevelFilter = containerConditions.length > 0
  const specimenTypeIds = new Set<number>()
  const containerTypes = new Set<ContainerSubtype>()
  for (const scope of scopes) {
    const rows = await database
      .selectDistinct({ specimenTypeId: specimen.specimenTypeId, containerType: containerTypeSql })
      .from(storageContainer)
      .innerJoin(specimen, eq(storageContainer.specimenId, specimen.id))
      .where(and(scope.specimens, scope.containers, ...containerConditions, custodyCondition))
    for (const row of rows) {
      containerTypes.add(row.containerType)
      if (hasContainerLevelFilter) specimenTypeIds.add(row.specimenTypeId)
    }
    if (!hasContainerLevelFilter) {
      const specimenRows = await database
        .selectDistinct({ specimenTypeId: specimen.specimenTypeId })
        .from(specimen)
        .where(scope.specimens)
      for (const row of specimenRows) specimenTypeIds.add(row.specimenTypeId)
    }
  }
  return {
    specimenTypeIds: [...specimenTypeIds].sort((a, b) => a - b),
    containerTypes: CONTAINER_SUBTYPES.filter((type) => containerTypes.has(type)),
  }
}

/**
 * The bounded scopes a selection runs, the Container-level conditions every scope shares, and
 * the optional custody condition (which narrows Containers without setting
 * `hasContainerLevelFilter`).
 */
async function selectionScopes(
  database: Database,
  selection: ContainerSelection,
): Promise<{ scopes: SelectionScope[]; containerConditions: SQL[]; custodyCondition?: SQL }> {
  if (selection.kind === 'micronixBarcodes') {
    return { scopes: micronixBarcodeScopes(database, selection.barcodes), containerConditions: [] }
  }

  const filters = checkedDateFilters(selection.filters ?? {})
  if (selection.kind === 'subjects') checkSubjectDates(selection)
  const collectionDate = collectionDateConditions(filters.collectionDate)
  let scopes: SelectionScope[]
  switch (selection.kind) {
    case 'study': {
      const studySubjectIds = database
        .select({ id: studySubject.id })
        .from(studySubject)
        .where(eq(studySubject.studyId, selection.studyId))
      scopes = [{ specimens: and(inArray(specimen.studySubjectId, studySubjectIds), ...collectionDate) }]
      break
    }
    case 'subjects':
      scopes = await subjectListScopes(database, selection.subjects, {
        collectionDate,
        dateTolerance: selection.dateTolerance ?? 0,
      })
      break
    case 'collection':
      scopes = [
        collectionScope(database, selection.collectionType, selection.collectionId, {
          includeArchived:
            selection.includeArchived === true ||
            (filters.custody !== undefined && filters.custody.includes('archived')),
          collectionDate,
        }),
      ]
      break
    case 'controlBatches':
      scopes = controlBatchScopes(selection.controlBatchIds, collectionDate)
      break
    case 'controlDefinitions':
      scopes = controlDefinitionScopes(database, selection.controlDefinitionIds, collectionDate)
      break
    case 'database':
      scopes = [{ specimens: and(sourceTypeCondition(selection.sourceType), ...collectionDate) }]
      break
  }
  const specimenConditions = specimenFilterConditions(filters)
  return {
    scopes: scopes.map((scope) => ({ ...scope, specimens: and(scope.specimens, ...specimenConditions) })),
    containerConditions: containerFilterConditions(filters),
    custodyCondition: containerHasCustody(filters.custody),
  }
}

/**
 * The filters with each date bound checked: a malformed bound throws a `ValidationError` (400)
 * rather than matching everything or nothing as a string comparison would (issue #104).
 */
function checkedDateFilters(filters: ContainerSelectionFilters): ContainerSelectionFilters {
  return {
    ...filters,
    collectionDate: {
      from: collectionDateFilter('collection date from', filters.collectionDate?.from),
      to: collectionDateFilter('collection date to', filters.collectionDate?.to),
    },
    specimenCreated: {
      from: timestampFilter('Specimen created from', filters.specimenCreated?.from),
      to: timestampFilter('Specimen created to', filters.specimenCreated?.to),
    },
    containerCreated: {
      from: timestampFilter('Container created from', filters.containerCreated?.from),
      to: timestampFilter('Container created to', filters.containerCreated?.to),
    },
  }
}

/** Check every per-Subject collection date of a subject-list selection; see `checkedDateFilters`. */
function checkSubjectDates(selection: Extract<ContainerSelection, { kind: 'subjects' }>): void {
  for (const entry of selection.subjects) {
    for (const date of entry.dates ?? []) {
      if ('exact' in date) collectionDateFilter('collection date', date.exact)
      else {
        collectionDateFilter('collection date from', date.from)
        collectionDateFilter('collection date to', date.to)
      }
    }
  }
}

/**
 * Run each scope (one per chunk of a listed selection) and collect its Specimens and the
 * Containers that also pass the Container-level conditions. Scopes may overlap, so rows are
 * collected by id. With any Container-level condition, only Specimens with a matching
 * Container are kept, and only those are loaded.
 */
async function runScopes(
  database: Database,
  scopes: SelectionScope[],
  containerConditions: SQL[],
  custodyCondition?: SQL,
): Promise<ContainerSelectionResult> {
  const specimensById = new Map<number, SelectedSpecimen>()
  const containersById = new Map<number, SelectedContainer>()
  const containerTypes = new Map<number, ContainerSubtype>()
  const hasContainerLevelFilter = containerConditions.length > 0
  const containerFields = { container: getTableColumns(storageContainer), containerType: containerTypeSql }
  const addContainer = (row: { container: SelectedContainer; containerType: ContainerSubtype }) => {
    containersById.set(row.container.id, row.container)
    containerTypes.set(row.container.id, row.containerType)
  }
  for (const scope of scopes) {
    const matchingContainers = and(scope.specimens, scope.containers, ...containerConditions, custodyCondition)
    if (hasContainerLevelFilter) {
      // The kept Specimens are the ones joined to a matching Container, so one query returns
      // both and the scope's other Specimens are never loaded.
      const rows = await database
        .select({ ...containerFields, specimen: getTableColumns(specimen) })
        .from(storageContainer)
        .innerJoin(specimen, eq(storageContainer.specimenId, specimen.id))
        .where(matchingContainers)
      for (const row of rows) {
        addContainer(row)
        specimensById.set(row.specimen.id, row.specimen)
      }
    } else {
      for (const row of await database.select().from(specimen).where(scope.specimens)) specimensById.set(row.id, row)
      const rows = await database
        .select(containerFields)
        .from(storageContainer)
        .innerJoin(specimen, eq(storageContainer.specimenId, specimen.id))
        .where(matchingContainers)
      for (const row of rows) addContainer(row)
    }
  }
  const byId = (a: { id: number }, b: { id: number }) => a.id - b.id
  return {
    containers: [...containersById.values()].sort(byId),
    specimens: [...specimensById.values()].sort(byId),
    containerTypes,
    hasContainerLevelFilter,
  }
}
