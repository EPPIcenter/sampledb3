import type { CsvCellValue } from './csv'
import { parseStoredTimestamp } from './stored-timestamp'

export type ExportColumnKind = 'identifier' | 'numeric' | 'date' | 'timestamp' | 'text'

export interface ExportColumnDefinition {
  key: string
  label: string
  kind: ExportColumnKind
}

/** Container export and collection table column catalog. */
export const EXPORT_ENTRY_COLUMNS: ExportColumnDefinition[] = [
  { key: 'container_id', label: 'Container ID', kind: 'identifier' },
  { key: 'container_type', label: 'Container Type', kind: 'text' },
  { key: 'barcode', label: 'Barcode', kind: 'identifier' },
  { key: 'sublabel', label: 'Sublabel', kind: 'identifier' },
  { key: 'sheet_name', label: 'Sheet Name', kind: 'identifier' },
  { key: 'position', label: 'Position', kind: 'identifier' },
  { key: 'collection_name', label: 'Collection Name', kind: 'identifier' },
  { key: 'status', label: 'Status', kind: 'text' },
  { key: 'tags', label: 'Tags', kind: 'text' },
  { key: 'comment', label: 'Comment', kind: 'text' },
  { key: 'specimen_id', label: 'Specimen ID', kind: 'identifier' },
  { key: 'specimen_type', label: 'Specimen Type', kind: 'text' },
  { key: 'collection_date', label: 'Collection Date', kind: 'date' },
  { key: 'subject_id', label: 'Subject ID', kind: 'identifier' },
  { key: 'subject_name', label: 'Subject Name', kind: 'identifier' },
  { key: 'control_batch_id', label: 'Control Batch ID', kind: 'identifier' },
  { key: 'control_batch_name', label: 'Control Batch Name', kind: 'identifier' },
  { key: 'control_definition_name', label: 'Control Definition Name', kind: 'identifier' },
  { key: 'control_type', label: 'Control Type', kind: 'text' },
  { key: 'target_density', label: 'Target Density', kind: 'numeric' },
  { key: 'target_density_unit', label: 'Target Density Unit', kind: 'text' },
  { key: 'strain_composition', label: 'Strain Composition', kind: 'text' },
  { key: 'study_id', label: 'Study ID', kind: 'identifier' },
  { key: 'study_code', label: 'Study Code', kind: 'identifier' },
  { key: 'study_title', label: 'Study Title', kind: 'text' },
  { key: 'study_lead_person', label: 'Study Lead Person', kind: 'text' },
  { key: 'location_path', label: 'Location Path', kind: 'identifier' },
  { key: 'created', label: 'Created', kind: 'timestamp' },
  { key: 'last_updated', label: 'Last Updated', kind: 'timestamp' },
  { key: 'created_by', label: 'Created By', kind: 'text' },
  { key: 'updated_by', label: 'Updated By', kind: 'text' },
  { key: 'custody_status', label: 'Custody Status', kind: 'text' },
  { key: 'archived_at', label: 'Archived At', kind: 'timestamp' },
  { key: 'archive_reason', label: 'Archive Reason', kind: 'text' },
  { key: 'archived_by', label: 'Archived By', kind: 'text' },
  { key: 'last_collection_name', label: 'Last Collection Name', kind: 'identifier' },
  { key: 'last_position', label: 'Last Position', kind: 'identifier' },
]

/** Specimen, inventory, and other lightweight server CSV exports. */
export const SIMPLE_EXPORT_COLUMNS: ExportColumnDefinition[] = [
  { key: 'id', label: 'ID', kind: 'identifier' },
  { key: 'source_type', label: 'Source Type', kind: 'text' },
  { key: 'count', label: 'Count', kind: 'numeric' },
]

const COLUMN_KIND_BY_KEY = new Map<string, ExportColumnKind>(
  [...EXPORT_ENTRY_COLUMNS, ...SIMPLE_EXPORT_COLUMNS].map((col) => [col.key, col.kind])
)

// Keys exported outside the UI catalogs
COLUMN_KIND_BY_KEY.set('remaining_quantity', 'numeric')
COLUMN_KIND_BY_KEY.set('location_id', 'identifier')
COLUMN_KIND_BY_KEY.set('location_name', 'text')

/**
 * Opt-in catalog columns omitted from default exports and table views unless selected: Record
 * authorship and the archive columns of an Archived container (ADR 0015).
 */
export const OPT_IN_EXPORT_COLUMN_KEYS = new Set<string>([
  'created_by',
  'updated_by',
  'custody_status',
  'archived_at',
  'archive_reason',
  'archived_by',
  'last_collection_name',
  'last_position',
])

export const DEFAULT_EXPORT_COLUMN_KEYS = EXPORT_ENTRY_COLUMNS
  .filter((col) => !OPT_IN_EXPORT_COLUMN_KEYS.has(col.key))
  .map((col) => col.key)

export const DEFAULT_TABLE_VIEW_COLUMN_KEYS = [
  'position',
  'barcode',
  'subject_name',
  'study_code',
  'specimen_type',
  'collection_date',
  'comment',
  'status',
  'created',
  'last_updated',
]

export function getExportColumnLabel(key: string): string {
  return EXPORT_ENTRY_COLUMNS.find((col) => col.key === key)?.label ?? key
}

export function getExportColumnKind(key: string): ExportColumnKind {
  return COLUMN_KIND_BY_KEY.get(key) ?? 'text'
}

/** Text that names a time zone: GMT, UTC or a US zone abbreviation, or an offset after a time. */
const NAMES_ZONE = /\b(?:GMT|UTC|UT|[ECMP][SD]T)\b|\dZ$|\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*[+-]\d{2}:?\d{2}\b/i

function formatDateOnly(value: unknown): string {
  if (typeof value === 'string') {
    const text = value.trim()
    const isoDateMatch = text.match(/^(\d{4}-\d{2}-\d{2})([Tt\s]|$)/)
    if (isoDateMatch) {
      return isoDateMatch[1]
    }
    const isoPartial = /^(\d{4})(?:-(0[1-9]|1[0-2]))?$/.exec(text)
    if (isoPartial) {
      return `${isoPartial[1]}-${isoPartial[2] ?? '01'}-01`
    }
    // JavaScript reads text in other forms (`11/29/2026`, `Nov 29 2026 10:00`) as local time, so
    // its local day is the day it names, even on a day DST skips local midnight. Text that names
    // a zone keeps its UTC day.
    const date = new Date(text)
    if (!isNaN(date.getTime())) {
      return NAMES_ZONE.test(text) ? date.toISOString().split('T')[0] : localCalendarDay(date)
    }
  } else if (value instanceof Date) {
    return value.toISOString().split('T')[0]
  }
  return String(value)
}

function localCalendarDay(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

function formatTimestamp(value: unknown): string {
  if (typeof value === 'string') {
    const date = parseStoredTimestamp(value)
    if (date) {
      return date.toISOString()
    }
  } else if (value instanceof Date) {
    return value.toISOString()
  }
  return String(value)
}

/** Format one export cell for CSV/XLSX based on column catalog metadata. */
export function formatExportCellValue(columnKey: string, value: unknown): CsvCellValue {
  if (value === null || value === undefined || value === '') {
    return ''
  }

  switch (getExportColumnKind(columnKey)) {
    case 'date':
      return formatDateOnly(value)
    case 'timestamp':
      return formatTimestamp(value)
    case 'numeric':
      if (typeof value === 'number') return value
      {
        const parsed = Number(value)
        if (!Number.isNaN(parsed) && String(value).trim() !== '') return parsed
      }
      return String(value)
    case 'identifier':
    case 'text':
    default:
      return String(value)
  }
}
