import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { parseStoredTimestamp } from '../stored-timestamp'

const ZONES = ['America/Los_Angeles', 'Pacific/Auckland', 'Asia/Kolkata']

describe('parseStoredTimestamp', () => {
  const originalTz = process.env.TZ
  afterAll(() => {
    if (originalTz === undefined) delete process.env.TZ
    else process.env.TZ = originalTz
  })

  for (const tz of ZONES) {
    describe(`in ${tz}`, () => {
      beforeAll(() => {
        process.env.TZ = tz
      })

      it('reads zoneless text as UTC', () => {
        expect(parseStoredTimestamp('2026-11-29 16:46:31')?.toISOString()).toBe('2026-11-29T16:46:31.000Z')
        expect(parseStoredTimestamp('2026-11-29T16:46:31')?.toISOString()).toBe('2026-11-29T16:46:31.000Z')
        expect(parseStoredTimestamp('2026-11-29t16:46:31')?.toISOString()).toBe('2026-11-29T16:46:31.000Z')
        expect(parseStoredTimestamp('2026-11-29 16:46')?.toISOString()).toBe('2026-11-29T16:46:00.000Z')
        expect(parseStoredTimestamp('2026-11-29 16:46:31.25')?.toISOString()).toBe('2026-11-29T16:46:31.250Z')
        expect(parseStoredTimestamp('2026-11-29')?.toISOString()).toBe('2026-11-29T00:00:00.000Z')
        expect(parseStoredTimestamp(' 2026-11-29 16:46:31 ')?.toISOString()).toBe('2026-11-29T16:46:31.000Z')
      })

      it('reads a time that falls in a local DST gap or overlap as UTC', () => {
        expect(parseStoredTimestamp('2026-03-08 02:30:00')?.toISOString()).toBe('2026-03-08T02:30:00.000Z')
        expect(parseStoredTimestamp('2026-11-01 01:30:00')?.toISOString()).toBe('2026-11-01T01:30:00.000Z')
      })

      it('keeps the zone of text that names one', () => {
        expect(parseStoredTimestamp('2026-11-29T16:46:31Z')?.toISOString()).toBe('2026-11-29T16:46:31.000Z')
        expect(parseStoredTimestamp('2026-11-29T16:46:31+02:00')?.toISOString()).toBe('2026-11-29T14:46:31.000Z')
      })

      it('returns null for text that is not a date', () => {
        expect(parseStoredTimestamp('not a date')).toBeNull()
        expect(parseStoredTimestamp('')).toBeNull()
      })
    })
  }
})
