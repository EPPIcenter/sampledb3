import { describe, expect, it } from 'bun:test'
import {
  MissingExportFilterColumnError,
  addSubjectDates,
  parseBarcodeExportFilterCsv,
  parseMultiStudyExportFilterCsv,
  parseSingleStudyExportFilterCsv,
  subjectDateSelections,
} from '../export-filter-parse'

describe('parseMultiStudyExportFilterCsv', () => {
  it('parses required columns from simple CSV', () => {
    const rows = parseMultiStudyExportFilterCsv('study_short_code,subject_name\nST1,Alice\nST2,Bob')
    expect(rows).toEqual([
      { study_short_code: 'ST1', subject_name: 'Alice' },
      { study_short_code: 'ST2', subject_name: 'Bob' },
    ])
  })

  it('accepts header aliases case-insensitively', () => {
    const rows = parseMultiStudyExportFilterCsv('Study Short Code,Subject Name\nST1,Alice')
    expect(rows[0]).toEqual({ study_short_code: 'ST1', subject_name: 'Alice' })
  })

  it('handles quoted commas and CRLF line endings', () => {
    const csv = 'study_short_code,subject_name,comment\r\nST1,"Smith, Jane"\r\n'
    expect(parseMultiStudyExportFilterCsv(csv)).toEqual([
      { study_short_code: 'ST1', subject_name: 'Smith, Jane' },
    ])
  })

  it('throws MissingExportFilterColumnError when study_short_code column is missing', () => {
    let caught: unknown
    try {
      parseMultiStudyExportFilterCsv('subject_name\nAlice')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(MissingExportFilterColumnError)
    expect((caught as MissingExportFilterColumnError).columnKey).toBe('study_short_code')
    expect((caught as MissingExportFilterColumnError).canonicalHeader).toBe('study_short_code')
    expect((caught as Error).message).toMatch(/study_short_code/)
  })
})

describe('parseSingleStudyExportFilterCsv', () => {
  it('parses subject_name and optional date columns', () => {
    const rows = parseSingleStudyExportFilterCsv(
      'subject_name,collection_date\nAlice,2024-01-15'
    )
    expect(rows).toEqual([{ subject_name: 'Alice', collection_date: '2024-01-15' }])
  })

  it('throws when subject_name column is missing', () => {
    expect(() => parseSingleStudyExportFilterCsv('study_short_code\nST1')).toThrow(/subject_name/)
  })
})

describe('parseBarcodeExportFilterCsv', () => {
  it('parses barcode column values', () => {
    expect(parseBarcodeExportFilterCsv('barcode\nMTX-001\nMTX-002')).toEqual(['MTX-001', 'MTX-002'])
  })

  it('handles escaped quotes and CRLF', () => {
    const csv = 'barcode\r\n"MTX-""001"""\r\n'
    expect(parseBarcodeExportFilterCsv(csv)).toEqual(['MTX-"001"'])
  })

  it('throws when barcode column is missing', () => {
    expect(() => parseBarcodeExportFilterCsv('position\nA01')).toThrow(/barcode/)
  })
})

describe('addSubjectDates', () => {
  it('reads a single date filter, a list, or no dates', () => {
    expect(addSubjectDates(undefined, { exact: '2024-01-01' })).toEqual({ kind: 'dates', filters: [{ exact: '2024-01-01' }] })
    expect(addSubjectDates(undefined, [{ exact: '2024-01-01' }, { from: '2024-02-01' }])).toEqual({
      kind: 'dates',
      filters: [{ exact: '2024-01-01' }, { from: '2024-02-01' }],
    })
    expect(addSubjectDates(undefined, null)).toEqual({ kind: 'all' })
    expect(addSubjectDates(undefined, undefined)).toEqual({ kind: 'all' })
    expect(addSubjectDates(undefined, [])).toEqual({ kind: 'all' })
  })

  it('keeps the dates of every dated listing as alternatives', () => {
    const first = addSubjectDates(undefined, { exact: '2024-01-01' })
    expect(addSubjectDates(first, [{ exact: '2024-03-01' }])).toEqual({
      kind: 'dates',
      filters: [{ exact: '2024-01-01' }, { exact: '2024-03-01' }],
    })
  })

  it('lets an undated listing win, in either order', () => {
    expect(addSubjectDates(addSubjectDates(undefined, { exact: '2024-01-01' }), null)).toEqual({ kind: 'all' })
    expect(addSubjectDates(addSubjectDates(undefined, null), { exact: '2024-01-01' })).toEqual({ kind: 'all' })
  })
})

describe('subjectDateSelections', () => {
  it('keeps every date for a subject listed once per visit', () => {
    const selections = subjectDateSelections([
      { subject_name: 'A', collection_date: '2024-01-01' },
      { subject_name: 'A', date_from: '2024-02-01', date_to: '2024-02-28' },
    ])
    expect(selections.get('A')).toEqual({
      kind: 'dates',
      filters: [{ exact: '2024-01-01' }, { from: '2024-02-01', to: '2024-02-28' }],
    })
  })

  it('selects all dates when any row for the subject has no date, in either order', () => {
    const selections = subjectDateSelections([
      { subject_name: 'A', collection_date: '2024-01-01' },
      { subject_name: 'A' },
      { subject_name: 'B' },
      { subject_name: 'B', collection_date: '2024-01-01' },
    ])
    expect(selections.get('A')).toEqual({ kind: 'all' })
    expect(selections.get('B')).toEqual({ kind: 'all' })
  })
})

