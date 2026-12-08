import type { InferSelectModel } from 'drizzle-orm'
import { study } from '../../db/schema'

export type { ContainerExportData, ExportFilters, CSVExportOptions } from '@sampledb/contract'

export type StudyRecord = InferSelectModel<typeof study>

export interface ExportSummary {
  total_containers: number
  subjects_with_results: Array<{ name: string; count: number }>
  subjects_no_results: string[]  // Subject names with no matching containers
  subjects_not_found: string[]  // Subject names not found in study
  errors?: string[]  // Any other errors
}

// Multi-study container query builder
export interface MultiStudyExportEntry {
  study_short_code: string
  subject_name: string
  collection_date?: string
  date_from?: string
  date_to?: string
}

export interface MultiStudyExportSummary {
  total_containers: number
  studies: Array<{
    study_code: string
    study_title: string
    study_lead_person: string
    containers: number
    subjects_with_results: Array<{ name: string; count: number }>
    subjects_no_results: string[]
    subjects_not_found: string[]
  }>
  invalid_study_codes: string[]
  errors?: string[]
}

export interface StudyExportSummary {
  total_containers: number
  study_code: string
  study_title: string
  study_lead_person: string
}

export interface BarcodeExportSummary {
  total_containers: number
  /** Matched Containers that are Archived; a barcode export includes them whatever their custody. */
  archived_count: number
  barcodes_found: string[]
  barcodes_not_found: string[]
}

export interface CollectionExportSummary {
  total_containers: number
  archived_count: number
  collection_type: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet'
  collection_name: string
  collection_barcode?: string
  location_path?: string
  empty_positions?: string[]
  empty_position_count?: number
}

export interface LocationExportSummary {
  total_containers: number
  location_path: string
}

export interface ControlBatchExportSummary {
  total_containers: number
  control_batches: Array<{ name: string; definition_name?: string; containers: number }>
}

export interface ControlDefinitionExportSummary {
  total_containers: number
  control_definitions: Array<{ name: string; containers: number }>
}

export type ContainerExportSelectionFilters = Omit<
  import('@sampledb/contract').ExportFilters,
  'study' | 'subject_ids' | 'subject_dates'
>

export type ContainerExportSelection =
  | {
      kind: 'study'
      studyCode: string
      filters: ContainerExportSelectionFilters
    }
  | {
      kind: 'subjects'
      entries: MultiStudyExportEntry[]
      filters: ContainerExportSelectionFilters
      dateTolerance?: number
    }
  | {
      kind: 'micronix_barcodes'
      barcodes: string[]
    }
  | {
      kind: 'collection'
      collectionType: 'micronix_plate' | 'cryovial_box' | 'box' | 'bag' | 'sheet'
      collectionId: number
      collectionName: string
      collectionBarcode?: string
      locationPath?: string
      includeArchived?: boolean
      includeEmptyPositions?: boolean
      filters: ContainerExportSelectionFilters
    }
  | {
      kind: 'location'
      locationId: number
      locationPath: string
      filters: ContainerExportSelectionFilters
    }
  | {
      kind: 'control_batch'
      batches: Array<{ id: number; name: string; definitionName?: string }>
      filters: ContainerExportSelectionFilters
    }
  | {
      kind: 'control_definition'
      definitions: Array<{ id: number; name: string }>
      filters: ContainerExportSelectionFilters
    }

export type ContainerExportSelectionSummary =
  | ({ kind: 'study' } & StudyExportSummary)
  | ({ kind: 'subjects' } & MultiStudyExportSummary)
  | ({ kind: 'micronix_barcodes' } & BarcodeExportSummary)
  | ({ kind: 'collection' } & CollectionExportSummary)
  | ({ kind: 'location' } & LocationExportSummary)
  | ({ kind: 'control_batch' } & ControlBatchExportSummary)
  | ({ kind: 'control_definition' } & ControlDefinitionExportSummary)
