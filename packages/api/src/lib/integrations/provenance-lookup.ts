import { eq, inArray } from 'drizzle-orm'
import type {
  ProvenanceContainer,
  ProvenanceLookupRequest,
  ProvenanceLookupResponse,
  ProvenanceSpecimen,
  ProvenanceStudy,
  ProvenanceStudySubject,
} from '@sampledb/contract/integrations'
import type { Database } from '../../db/client'
import { specimen, specimenType, storageContainer, study, studySubject } from '../../db/schema'
import { loadContainerReadViewsByIds, type ContainerReadView } from '../container-read-view'
import { resolveSpecimenSources, type SpecimenSource } from '../specimens/provenance'
import { chunkArray, SQL_IN_CHUNK_SIZE } from '../sql-helpers'
import { mapContainerReadViewToIntegration, toSpecimenSourceWire } from './containers-resolve'

function uniqueSortedIds(ids: readonly number[] | undefined): number[] {
  if (!ids || ids.length === 0) return []
  return [...new Set(ids)].sort((a, b) => a - b)
}

/**
 * Batch-lookup Studies, Subjects, Specimens, and Containers by id with their parents,
 * current names, full Specimen Sources (ADR 0007), and current Container ids for
 * Subjects and Specimens (ADR 0014). Missing ids are omitted, never an error.
 */
export async function lookupIntegrationProvenance(
  database: Database,
  request: ProvenanceLookupRequest,
): Promise<ProvenanceLookupResponse> {
  const studyIds = uniqueSortedIds(request.studyIds)
  const studySubjectIds = uniqueSortedIds(request.studySubjectIds)
  const specimenIds = uniqueSortedIds(request.specimenIds)
  const containerIds = uniqueSortedIds(request.containerIds)

  const [studies, studySubjects, specimens, containers] = await Promise.all([
    loadProvenanceStudies(database, studyIds),
    loadProvenanceStudySubjects(database, studySubjectIds),
    loadProvenanceSpecimens(database, specimenIds),
    loadProvenanceContainers(database, containerIds),
  ])

  return {
    studies,
    studySubjects,
    specimens,
    containers,
  }
}

async function loadProvenanceStudies(
  database: Database,
  studyIds: number[],
): Promise<ProvenanceStudy[]> {
  if (studyIds.length === 0) return []
  const rows: Array<{
    id: number
    shortCode: string
    title: string
    leadPerson: string
  }> = []
  for (const chunk of chunkArray(studyIds, SQL_IN_CHUNK_SIZE)) {
    rows.push(
      ...(await database
        .select({
          id: study.id,
          shortCode: study.shortCode,
          title: study.title,
          leadPerson: study.leadPerson,
        })
        .from(study)
        .where(inArray(study.id, chunk))),
    )
  }
  return rows
    .sort((a, b) => a.id - b.id)
    .map((row) => ({
      id: row.id,
      shortCode: row.shortCode,
      title: row.title,
      ...(row.leadPerson ? { leadPerson: row.leadPerson } : {}),
    }))
}

async function loadProvenanceStudySubjects(
  database: Database,
  studySubjectIds: number[],
): Promise<ProvenanceStudySubject[]> {
  if (studySubjectIds.length === 0) return []

  const subjectRows: Array<{
    id: number
    studyId: number
    name: string
    studyShortCode: string
    studyTitle: string
  }> = []
  for (const chunk of chunkArray(studySubjectIds, SQL_IN_CHUNK_SIZE)) {
    subjectRows.push(
      ...(await database
        .select({
          id: studySubject.id,
          studyId: studySubject.studyId,
          name: studySubject.name,
          studyShortCode: study.shortCode,
          studyTitle: study.title,
        })
        .from(studySubject)
        .innerJoin(study, eq(studySubject.studyId, study.id))
        .where(inArray(studySubject.id, chunk))),
    )
  }
  const validSubjectRows = subjectRows.filter((row) => row.studyShortCode.length > 0)
  if (validSubjectRows.length === 0) return []

  const foundSubjectIds = validSubjectRows.map((s) => s.id)
  const containerIdsBySubject = new Map<number, number[]>()
  for (const chunk of chunkArray(foundSubjectIds, SQL_IN_CHUNK_SIZE)) {
    const links = await database
      .select({
        subjectId: specimen.studySubjectId,
        containerId: storageContainer.id,
      })
      .from(storageContainer)
      .innerJoin(specimen, eq(storageContainer.specimenId, specimen.id))
      .where(inArray(specimen.studySubjectId, chunk))

    for (const link of links) {
      if (link.subjectId == null) continue
      const list = containerIdsBySubject.get(link.subjectId) ?? []
      list.push(link.containerId)
      containerIdsBySubject.set(link.subjectId, list)
    }
  }

  return validSubjectRows
    .sort((a, b) => a.id - b.id)
    .map((row) => ({
      id: row.id,
      studyId: row.studyId,
      studyShortCode: row.studyShortCode,
      studyTitle: row.studyTitle,
      name: row.name,
      containerIds: [...new Set(containerIdsBySubject.get(row.id) ?? [])].sort((a, b) => a - b),
    }))
}

async function loadProvenanceSpecimens(
  database: Database,
  specimenIds: number[],
): Promise<ProvenanceSpecimen[]> {
  if (specimenIds.length === 0) return []

  const specimenRows: Array<{
    id: number
    studySubjectId: number | null
    controlBatchId: number | null
    specimenTypeId: number
    specimenTypeName: string | null
    collectionDate: string | null
  }> = []
  for (const chunk of chunkArray(specimenIds, SQL_IN_CHUNK_SIZE)) {
    specimenRows.push(
      ...(await database
        .select({
          id: specimen.id,
          studySubjectId: specimen.studySubjectId,
          controlBatchId: specimen.controlBatchId,
          specimenTypeId: specimen.specimenTypeId,
          specimenTypeName: specimenType.name,
          collectionDate: specimen.collectionDate,
        })
        .from(specimen)
        .leftJoin(specimenType, eq(specimen.specimenTypeId, specimenType.id))
        .where(inArray(specimen.id, chunk))),
    )
  }
  if (specimenRows.length === 0) return []

  const foundIds = specimenRows.map((s) => s.id)
  const sourceBySpecimenId = new Map<number, SpecimenSource | null>()
  const containerIdsBySpecimen = new Map<number, number[]>()

  for (const chunk of chunkArray(foundIds, SQL_IN_CHUNK_SIZE)) {
    const [sources, containerRows] = await Promise.all([
      resolveSpecimenSources(database, chunk),
      database
        .select({
          specimenId: storageContainer.specimenId,
          containerId: storageContainer.id,
        })
        .from(storageContainer)
        .where(inArray(storageContainer.specimenId, chunk)),
    ])
    for (const [id, src] of sources) {
      sourceBySpecimenId.set(id, src)
    }
    for (const row of containerRows) {
      const list = containerIdsBySpecimen.get(row.specimenId) ?? []
      list.push(row.containerId)
      containerIdsBySpecimen.set(row.specimenId, list)
    }
  }

  return specimenRows
    .sort((a, b) => a.id - b.id)
    .map((row) => {
      const source = sourceBySpecimenId.get(row.id) ?? null
      const sourceWire = toSpecimenSourceWire(source)
      const studyId = source?.type === 'subject' ? source.study.id : undefined
      return {
        id: row.id,
        specimenTypeId: row.specimenTypeId,
        specimenTypeName: row.specimenTypeName ?? '',
        ...(row.collectionDate != null ? { collectionDate: row.collectionDate } : {}),
        ...(row.studySubjectId != null ? { studySubjectId: row.studySubjectId } : {}),
        ...(studyId != null ? { studyId } : {}),
        ...(row.controlBatchId != null ? { controlBatchId: row.controlBatchId } : {}),
        ...(sourceWire ? { source: sourceWire } : {}),
        containerIds: [...new Set(containerIdsBySpecimen.get(row.id) ?? [])].sort((a, b) => a - b),
      }
    })
}

async function loadProvenanceContainers(
  database: Database,
  containerIds: number[],
): Promise<ProvenanceContainer[]> {
  if (containerIds.length === 0) return []

  const viewById = new Map<number, ContainerReadView>()
  for (const chunk of chunkArray(containerIds, SQL_IN_CHUNK_SIZE)) {
    const chunkMap = await loadContainerReadViewsByIds(database, chunk)
    for (const [id, view] of chunkMap) {
      viewById.set(id, view)
    }
  }

  const results: ProvenanceContainer[] = []
  for (const view of [...viewById.values()].sort((a, b) => a.container.id - b.container.id)) {
    const resolved = mapContainerReadViewToIntegration(view)
    if (!resolved) {
      // Skip legacy orphan Container with no Specimen instead of failing the whole batch.
      continue
    }
    const studyId = view.source?.type === 'subject' ? view.source.study.id : undefined
    results.push({
      id: view.container.id,
      specimenId: view.container.specimenId,
      ...(view.specimen?.studySubjectId != null
        ? { studySubjectId: view.specimen.studySubjectId }
        : {}),
      ...(studyId != null ? { studyId } : {}),
      ...(view.specimen?.controlBatchId != null
        ? { controlBatchId: view.specimen.controlBatchId }
        : {}),
      container: resolved.container,
      specimen: resolved.specimen,
      ...(resolved.source ? { source: resolved.source } : {}),
    })
  }
  return results
}
