/**
 * Shared export row and filter types for container export (API + web client).
 * Types-only — runtime validation remains server-side in export routes.
 */

import type { CustodyStatus } from './container-custody'

export interface ExportFilters {
  study: string
  specimen_type_ids?: number[]
  container_types?: string[]
  date_from?: string
  date_to?: string
  specimen_created_from?: string
  specimen_created_to?: string
  created_from?: string
  created_to?: string
  /** Containers must have every selected tag (AND semantics). */
  tag_ids?: number[]
  /** Containers stored in this Location or any Location under it. */
  location_id?: number
  /**
   * Custody statuses to export (ADR 0011, ADR 0015). Study and subject-list exports default to
   * `['on_site']` when omitted; a micronix barcode export ignores it.
   */
  custody?: CustodyStatus[]
  subject_ids?: number[]
  /** Global tolerance for exact subject collection dates (defaults to 0). */
  date_tolerance?: number
  /**
   * Per-subject collection date filters. A subject may list several (one per visit);
   * listed subjects without an entry match all their dates.
   */
  subject_dates?: {
    [subjectId: number]: SubjectDateFilter | SubjectDateFilter[]
  }
}

export type SubjectDateFilter = { exact: string } | { from?: string; to?: string }

/** Which collection dates to export for one subject: all of them, or those matching any filter. */
export type SubjectDateSelection = { kind: 'all' } | { kind: 'dates'; filters: SubjectDateFilter[] }

export interface ContainerExportData {
  container_id: number
  container_type: string
  barcode?: string
  sublabel?: string
  sheet_name?: string
  position?: string
  collection_name?: string
  /** Comma-separated tag names, sorted alphabetically. */
  tags: string
  status: string
  comment?: string
  specimen_id: number
  specimen_type: string
  collection_date?: string
  subject_id?: number
  subject_name?: string
  control_batch_id?: number
  control_batch_name?: string
  control_definition_name?: string
  control_type?: string
  target_density?: number
  target_density_unit?: string
  strain_composition?: string
  /** Omitted for control-batch specimens (provenance via control columns). */
  study_id?: number
  study_title?: string
  study_code?: string
  study_lead_person?: string
  location_path?: string
  location_id?: number
  location_name?: string
  created: string
  last_updated: string
  created_by?: string
  updated_by?: string
  /** `On-site`, `Off-site` (under an External Location) or `Archived` (ADR 0015). */
  custody_status?: string
  /** Archived container only. */
  archived_at?: string
  /** Archive reason code (`consumed`, `discarded`, ...); Archived container only. */
  archive_reason?: string
  /** Display name of the user who archived the Container, when recorded. */
  archived_by?: string
  /** Last-known Collection name before archiving. */
  last_collection_name?: string
  /** Last-known Grid position before archiving. */
  last_position?: string
}
