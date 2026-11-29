import type { z } from 'zod'
import {
  BULK_IMPORT_BASE_TEMPLATE_COLUMNS,
  BULK_IMPORT_CONTAINER_TEMPLATES,
  getBulkImportCollectionNameColumn,
  type BulkImportCollectionType,
  type BulkImportColumnName,
  type BulkImportProblemKind,
} from '@sampledb/contract'

const [STUDY_COLUMN, SUBJECT_COLUMN, SPECIMEN_TYPE_COLUMN, COLLECTION_DATE_COLUMN] =
  BULK_IMPORT_BASE_TEMPLATE_COLUMNS
const COLLECTION_BARCODE_COLUMN = BULK_IMPORT_CONTAINER_TEMPLATES.micronix_tube.acceptedExtraColumns[0]

function formatFieldMessage(pathRest: ReadonlyArray<PropertyKey>, message: string): string {
  const field = pathRest.map(String).join('.')
  return field ? `${field}: ${message}` : message
}

function readPathValue(root: unknown, path: ReadonlyArray<PropertyKey>): unknown {
  let current: unknown = root
  for (const segment of path) {
    if (current == null || typeof current !== 'object') return undefined
    current = (current as Record<PropertyKey, unknown>)[segment]
  }
  return current
}

function isCollectionType(value: unknown): value is BulkImportCollectionType | 'sheet' {
  return (
    value === 'micronix_plate' ||
    value === 'cryovial_box' ||
    value === 'box' ||
    value === 'bag' ||
    value === 'sheet'
  )
}

function resolveTemplateColumn(
  rawBody: unknown,
  issuePath: ReadonlyArray<PropertyKey>,
  pathRest: ReadonlyArray<PropertyKey>,
): BulkImportColumnName | undefined {
  const key = pathRest.map(String).join('.')
  switch (key) {
    case 'studyShortCode':
      return STUDY_COLUMN
    case 'subjectName':
      return SUBJECT_COLUMN
    case 'specimenTypeName':
      return SPECIMEN_TYPE_COLUMN
    case 'collectionDate':
      return COLLECTION_DATE_COLUMN
    case 'container.barcode':
      return 'barcode'
    case 'container.sublabel':
      return 'sublabel'
    case 'container.comment':
      return 'comment'
    case 'container.collection.position':
      return 'position'
    case 'container.collection.barcode':
      return COLLECTION_BARCODE_COLUMN
    case 'container.collection.name': {
      const collectionType = readPathValue(rawBody, [...issuePath.slice(0, -1), 'type'])
      return isCollectionType(collectionType) ? getBulkImportCollectionNameColumn(collectionType) : undefined
    }
    case 'container.collection.parent.name': {
      const parentType = readPathValue(rawBody, [...issuePath.slice(0, -1), 'type'])
      return isCollectionType(parentType) ? getBulkImportCollectionNameColumn(parentType) : undefined
    }
    default:
      return undefined
  }
}

function classifyZodIssue(
  issue: z.core.$ZodIssue,
  rawValue: unknown,
): { kind: BulkImportProblemKind; value?: string } {
  const isMissing =
    rawValue === undefined ||
    rawValue === null ||
    (typeof rawValue === 'string' && rawValue.trim() === '')
  if (isMissing) {
    const looksRequired =
      issue.code === 'too_small' ||
      issue.code === 'invalid_type' ||
      /required/i.test(issue.message)
    return { kind: looksRequired ? 'missing_required_value' : 'invalid_field_value' }
  }
  const value =
    typeof rawValue === 'string' || typeof rawValue === 'number' || typeof rawValue === 'boolean'
      ? String(rawValue)
      : undefined
  return {
    kind: 'invalid_field_value',
    ...(value !== undefined ? { value } : {}),
  }
}

/**
 * Map Zod issues whose paths all point into `body[arrayKey][N]` to row-level validate errors
 * (`{ index: N, message }`). Returns null if any issue is outside row paths (stays a 400).
 */
export function mapIndexedZodRowIssues(
  error: z.ZodError,
  arrayKey: string,
): Array<{ index: number; message: string }> | null {
  if (error.issues.length === 0) return null
  const errors: Array<{ index: number; message: string }> = []
  for (const issue of error.issues) {
    if (issue.path[0] !== arrayKey || typeof issue.path[1] !== 'number') {
      return null
    }
    errors.push({
      index: issue.path[1],
      message: formatFieldMessage(issue.path.slice(2), issue.message),
    })
  }
  return errors
}

function readRowIndex(rawBody: unknown, subjectIndex: number, specimenIndex?: number): number | undefined {
  if (!rawBody || typeof rawBody !== 'object') return undefined
  const subjects = (rawBody as { subjects?: unknown }).subjects
  if (!Array.isArray(subjects)) return undefined
  const subject = subjects[subjectIndex]
  if (!subject || typeof subject !== 'object') return undefined
  const specimens = (subject as { specimens?: unknown }).specimens
  if (!Array.isArray(specimens)) return undefined
  const target = specimenIndex !== undefined ? specimens[specimenIndex] : specimens[0]
  if (!target || typeof target !== 'object') return undefined
  const rowIndex = (target as { rowIndex?: unknown }).rowIndex
  return typeof rowIndex === 'number' && Number.isInteger(rowIndex) ? rowIndex : undefined
}

export interface MappedBulkCombinedZodError {
  subjectIndex: number
  specimenIndex?: number
  rowIndex?: number
  kind: BulkImportProblemKind
  column?: BulkImportColumnName
  value?: string
  message: string
}

/**
 * Map Zod issues whose paths all point into `body.subjects[S]` (or `body.subjects[S].specimens[K]`)
 * to bulk-combined validate errors. Returns null if any issue is outside row paths (stays a 400).
 */
export function mapBulkCombinedZodRowIssues(
  error: z.ZodError,
  rawBody: unknown,
): MappedBulkCombinedZodError[] | null {
  if (error.issues.length === 0) return null
  const errors: MappedBulkCombinedZodError[] = []
  for (const issue of error.issues) {
    if (issue.path[0] !== 'subjects' || typeof issue.path[1] !== 'number') {
      return null
    }
    const subjectIndex = issue.path[1]
    const rawValue = readPathValue(rawBody, issue.path)
    const { kind, value } = classifyZodIssue(issue, rawValue)
    if (issue.path[2] === 'specimens' && typeof issue.path[3] === 'number') {
      const specimenIndex = issue.path[3]
      const pathRest = issue.path.slice(4)
      const rowIndex = readRowIndex(rawBody, subjectIndex, specimenIndex)
      const column = resolveTemplateColumn(rawBody, issue.path, pathRest)
      errors.push({
        subjectIndex,
        specimenIndex,
        ...(rowIndex !== undefined ? { rowIndex } : {}),
        kind,
        ...(column !== undefined ? { column } : {}),
        ...(value !== undefined ? { value } : {}),
        message: formatFieldMessage(pathRest, issue.message),
      })
    } else {
      const pathRest = issue.path.slice(2)
      const rowIndex = readRowIndex(rawBody, subjectIndex)
      const column = resolveTemplateColumn(rawBody, issue.path, pathRest)
      errors.push({
        subjectIndex,
        ...(rowIndex !== undefined ? { rowIndex } : {}),
        kind,
        ...(column !== undefined ? { column } : {}),
        ...(value !== undefined ? { value } : {}),
        message: formatFieldMessage(pathRest, issue.message),
      })
    }
  }
  return errors
}
