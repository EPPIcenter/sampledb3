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

export type ContainerExportSelectionSummary =
  | ({ kind: 'study' } & StudyExportSummary)
  | ({ kind: 'subjects' } & MultiStudyExportSummary)
  | ({ kind: 'micronix_barcodes' } & BarcodeExportSummary)
