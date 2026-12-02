import type { Database } from '../../db/client'
import type { StorageContainer } from '../../db/schema'
import {
  projectContainerIdentity,
  projectContainerPlacementFields,
} from '../container-projection'
import { loadContainerReadViews } from '../container-read-view'
import { formatUserAttributionName } from '../user-attribution'
import type { UserAttributionWire } from '@sampledb/contract/wire'
import type { ContainerExportData } from './types'

/**
 * The `status` column: `Archived` for an Archived container whatever its remaining quantity
 * (ADR 0015), otherwise its Container quantity status.
 */
function exportStatus(container: StorageContainer): string {
  if (container.archivedAt != null) return 'Archived'
  if (container.remainingQuantity == null) return 'Unknown'
  return container.remainingQuantity > 0 ? 'In Use' : 'Exhausted'
}

/**
 * The opt-in archive columns (ADR 0015). `custody_status` is set on every row: `Archived`,
 * `Off-site` for a Container under an External Location (#185), or `On-site`. The others are set
 * only on an Archived container, from its archive record and last-placement snapshot.
 */
function archiveColumns(
  container: StorageContainer,
  archivedByUser: UserAttributionWire | undefined,
  offSite: boolean,
): Pick<
  ContainerExportData,
  'custody_status' | 'archived_at' | 'archive_reason' | 'archived_by' | 'last_collection_name' | 'last_position'
> {
  // Every row carries every key: export column resolution reads the keys of the first row.
  if (container.archivedAt == null) {
    return {
      custody_status: offSite ? 'Off-site' : 'On-site',
      archived_at: undefined,
      archive_reason: undefined,
      archived_by: undefined,
      last_collection_name: undefined,
      last_position: undefined,
    }
  }
  return {
    custody_status: 'Archived',
    archived_at: container.archivedAt,
    archive_reason: container.archiveReason ?? undefined,
    archived_by: formatUserAttributionName(archivedByUser),
    last_collection_name: container.archivedFromCollectionName ?? undefined,
    last_position: container.archivedFromPosition ?? undefined,
  }
}

/**
 * Container export rows for the selected Containers. Study fields come from each
 * Specimen's Source (ADR 0007); a control row has none.
 */
export async function enrichContainerData(
  database: Database,
  containers: StorageContainer[]
): Promise<ContainerExportData[]> {
  const views = await loadContainerReadViews(database, containers)
  const enriched: ContainerExportData[] = []

  for (const view of views) {
    const container = view.container
    const spec = view.specimen
    if (!spec) continue

    const containerType = view.containerType
    const { position, collectionName } = projectContainerPlacementFields(view.placement)
    const identity = projectContainerIdentity(containerType, {
      micronix: view.micronixTube,
      cryovial: view.cryovialTube,
      paper: view.paper,
    })
    const barcode = containerType === 'paper' ? undefined : identity.barcode
    const sublabel = containerType === 'paper' ? identity.sublabel : undefined
    const sheet_name = containerType === 'paper' ? identity.sheetName : undefined

    const subjectId = spec.studySubjectId || undefined
    const controlBatchId = spec.controlBatchId || undefined
    const source = view.source
    const controlSource = source?.type === 'control' ? source : undefined
    const subjectStudy = source?.type === 'subject' ? source.study : undefined
    const subjectName = source?.name

    const tagNames = [...view.tags.map((t) => t.name)].sort((a, b) => a.localeCompare(b))

    enriched.push({
      container_id: container.id,
      container_type: containerType,
      barcode,
      sublabel,
      sheet_name,
      position,
      collection_name: collectionName,
      tags: tagNames.join(', '),
      status: exportStatus(container),
      comment: container.comment || undefined,
      specimen_id: spec.id,
      specimen_type: view.specimen?.specimenType?.name || '',
      collection_date: spec.collectionDate || undefined,
      subject_id: subjectId,
      subject_name: subjectName,
      control_batch_id: controlBatchId,
      control_batch_name: controlSource?.name,
      control_definition_name: controlSource?.definitionName ?? undefined,
      control_type: controlSource?.controlType,
      target_density: controlSource?.targetDensity ?? undefined,
      target_density_unit: controlSource?.targetDensityUnit ?? undefined,
      strain_composition: controlSource?.strainComposition ?? undefined,
      study_id: subjectStudy?.id,
      study_title: subjectStudy?.title,
      study_code: subjectStudy?.code,
      study_lead_person: subjectStudy?.leadPerson,
      location_path: view.placement.locationPath,
      location_id: view.placement.location?.id,
      location_name: view.placement.location?.name,
      created: container.created,
      last_updated: container.lastUpdated,
      created_by: formatUserAttributionName(view.createdByUser),
      updated_by: formatUserAttributionName(view.updatedByUser),
      ...archiveColumns(container, view.archivedByUser, view.location?.effectiveIsExternal === true),
    })
  }

  return enriched
}
