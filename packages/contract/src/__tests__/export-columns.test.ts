import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  DEFAULT_EXPORT_COLUMN_KEYS,
  DEFAULT_TABLE_VIEW_COLUMN_KEYS,
  EXPORT_ENTRY_COLUMNS,
  OPT_IN_EXPORT_COLUMN_KEYS,
  formatExportCellValue,
  getExportColumnKind,
} from '../export-columns'

describe('export column catalog', () => {
  it('assigns expected kinds to container export columns', () => {
    expect(getExportColumnKind('barcode')).toBe('identifier')
    expect(getExportColumnKind('target_density')).toBe('numeric')
    expect(getExportColumnKind('collection_date')).toBe('date')
    expect(getExportColumnKind('created')).toBe('timestamp')
    expect(getExportColumnKind('specimen_type')).toBe('text')
  })

  it('assigns expected kinds to simple export columns', () => {
    expect(getExportColumnKind('id')).toBe('identifier')
    expect(getExportColumnKind('count')).toBe('numeric')
    expect(getExportColumnKind('source_type')).toBe('text')
  })

  it('defaults unknown columns to text without digit heuristics', () => {
    expect(getExportColumnKind('custom_code')).toBe('text')
    expect(formatExportCellValue('custom_code', '00123')).toBe('00123')
  })

  it('registers created_by and updated_by as opt-in text columns outside defaults', () => {
    const keys = EXPORT_ENTRY_COLUMNS.map((c) => c.key)
    expect(keys).toContain('created_by')
    expect(keys).toContain('updated_by')
    expect(getExportColumnKind('created_by')).toBe('text')
    expect(getExportColumnKind('updated_by')).toBe('text')
    expect(OPT_IN_EXPORT_COLUMN_KEYS.has('created_by')).toBe(true)
    expect(OPT_IN_EXPORT_COLUMN_KEYS.has('updated_by')).toBe(true)
    expect(DEFAULT_EXPORT_COLUMN_KEYS).not.toContain('created_by')
    expect(DEFAULT_EXPORT_COLUMN_KEYS).not.toContain('updated_by')
    expect(DEFAULT_TABLE_VIEW_COLUMN_KEYS).not.toContain('created_by')
    expect(DEFAULT_TABLE_VIEW_COLUMN_KEYS).not.toContain('updated_by')
  })

  it('registers the six archive columns as opt-in, outside default exports and table views (ADR 0015)', () => {
    const expectedKinds = {
      custody_status: 'text',
      archived_at: 'timestamp',
      archive_reason: 'text',
      archived_by: 'text',
      last_collection_name: 'identifier',
      last_position: 'identifier',
    } as const
    const keys = EXPORT_ENTRY_COLUMNS.map((c) => c.key)
    for (const [key, kind] of Object.entries(expectedKinds)) {
      expect(keys).toContain(key)
      expect(getExportColumnKind(key)).toBe(kind)
      expect(OPT_IN_EXPORT_COLUMN_KEYS.has(key)).toBe(true)
      expect(DEFAULT_EXPORT_COLUMN_KEYS).not.toContain(key)
      expect(DEFAULT_TABLE_VIEW_COLUMN_KEYS).not.toContain(key)
    }
    expect(formatExportCellValue('archived_at', '2026-03-04 05:06:07')).toBe('2026-03-04T05:06:07.000Z')
    expect(formatExportCellValue('last_position', '01')).toBe('01')
  })
})

describe('formatExportCellValue', () => {
  it('exports identifiers as plain strings without Excel formulas', () => {
    expect(formatExportCellValue('barcode', '00123')).toBe('00123')
    expect(formatExportCellValue('subject_id', 12345)).toBe('12345')
  })

  it('keeps numeric columns as numbers', () => {
    expect(formatExportCellValue('count', 42)).toBe(42)
    expect(formatExportCellValue('target_density', 1.5)).toBe(1.5)
  })

  it('formats collection_date as date-only', () => {
    expect(formatExportCellValue('collection_date', '2024-01-15T10:30:00Z')).toBe('2024-01-15')
  })

  it('formats created as ISO timestamp', () => {
    const result = formatExportCellValue('created', new Date('2024-01-15T10:30:00Z'))
    expect(result).toContain('2024-01-15T10:30:00')
  })
})

describe('formatExportCellValue in a non-UTC process time zone', () => {
  const originalTz = process.env.TZ
  beforeAll(() => {
    process.env.TZ = 'America/Los_Angeles'
  })
  afterAll(() => {
    if (originalTz === undefined) delete process.env.TZ
    else process.env.TZ = originalTz
  })

  it('reads a zoneless stored timestamp as UTC', () => {
    expect(formatExportCellValue('created', '2026-11-29 16:46:31')).toBe('2026-11-29T16:46:31.000Z')
    expect(formatExportCellValue('last_updated', '2026-11-29T16:46:31')).toBe('2026-11-29T16:46:31.000Z')
  })

  it('keeps the zone of a timestamp that names one', () => {
    expect(formatExportCellValue('created', '2026-11-29T16:46:31Z')).toBe('2026-11-29T16:46:31.000Z')
    expect(formatExportCellValue('created', '2026-11-29T16:46:31+02:00')).toBe('2026-11-29T14:46:31.000Z')
  })

  it('keeps the calendar day of a stored collection date', () => {
    expect(formatExportCellValue('collection_date', '2026-11-29')).toBe('2026-11-29')
    expect(formatExportCellValue('collection_date', '2026-11-29 23:30:00')).toBe('2026-11-29')
  })

  it('reads a zoneless timestamp with a lowercase t as UTC', () => {
    expect(formatExportCellValue('created', '2026-11-29t16:46:31')).toBe('2026-11-29T16:46:31.000Z')
  })

  it('keeps a timestamp in a local DST gap on its UTC instant', () => {
    expect(formatExportCellValue('created', '2026-03-08 02:30:00')).toBe('2026-03-08T02:30:00.000Z')
  })

  it('leaves text that is not a timestamp as it is', () => {
    expect(formatExportCellValue('created', 'not a date')).toBe('not a date')
  })

  it('reads a padded collection date', () => {
    expect(formatExportCellValue('collection_date', ' 2026-11-29T00:00:00Z ')).toBe('2026-11-29')
  })

  // [process time zone, stored text, the day it names]
  const dateForms: Array<[string, string, string]> = [
    // JavaScript reads these as local time.
    ['America/Los_Angeles', '11/29/2026', '2026-11-29'],
    ['Pacific/Auckland', '11/29/2026', '2026-11-29'],
    ['Pacific/Auckland', 'Nov 29 2026', '2026-11-29'],
    ['America/Los_Angeles', '11/29/2026 23:30:00', '2026-11-29'],
    ['Asia/Tokyo', '11/29/2026 01:00:00', '2026-11-29'],
    // Days on which DST skips local midnight, east and west of UTC.
    ['Asia/Beirut', '03/29/2026', '2026-03-29'],
    ['Asia/Beirut', 'Mar 29 2026', '2026-03-29'],
    ['Africa/Cairo', '4/24/2026', '2026-04-24'],
    ['America/Havana', '03/08/2026', '2026-03-08'],
    // Partial ISO dates, which JavaScript reads as UTC.
    ['America/Los_Angeles', '2026-11', '2026-11-01'],
    ['America/Los_Angeles', '2026', '2026-01-01'],
    ['Pacific/Auckland', '2026-11', '2026-11-01'],
    // Text that names a zone keeps its UTC day.
    ['America/Los_Angeles', 'Sun, 29 Nov 2026 00:00:00 GMT', '2026-11-29'],
    ['Asia/Tokyo', 'Sat, 28 Nov 2026 15:00:00 GMT', '2026-11-28'],
    ['Asia/Kolkata', 'Sat, 28 Nov 2026 18:30:00 GMT', '2026-11-28'],
    ['Pacific/Auckland', 'Sat, 28 Nov 2026 11:00:00 GMT', '2026-11-28'],
    ['America/Los_Angeles', '11/29/2026 10:00:00 +09:00', '2026-11-29'],
    ['Asia/Tokyo', '11/29/2026 20:00 -0800', '2026-11-30'],
  ]

  for (const [tz, text, day] of dateForms) {
    it(`reads collection date ${JSON.stringify(text)} as ${day} in ${tz}`, () => {
      process.env.TZ = tz
      try {
        expect(formatExportCellValue('collection_date', text)).toBe(day)
      } finally {
        process.env.TZ = 'America/Los_Angeles'
      }
    })
  }

  it('leaves a partial ISO date with no such month as it is', () => {
    expect(formatExportCellValue('collection_date', '2026-13')).toBe('2026-13')
  })
})
