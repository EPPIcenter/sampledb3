import { describe, it, expect } from 'vitest'
import { parseControlProperties } from '../control-properties'

describe('parseControlProperties', () => {
  it('returns empty strains and undefined fields when properties is null', () => {
    expect(parseControlProperties(null)).toEqual({
      strains: [],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })
  })

  it('returns empty strains when properties is undefined', () => {
    expect(parseControlProperties(undefined)).toEqual({
      strains: [],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })
  })

  it('throws when properties is invalid JSON string', () => {
    expect(() => parseControlProperties('not json')).toThrow('Invalid control properties JSON')
  })

  it('parses valid properties with strains as objects', () => {
    const props = {
      strains: [{ id: 1, name: 'Strain A', percentage: 50 }, { id: 2, name: 'Strain B' }],
      targetDensity: 5.2,
      targetDensityUnitSymbol: 'OD',
    }
    expect(parseControlProperties(props)).toEqual({
      strains: [
        { id: 1, name: 'Strain A', percentage: 50 },
        { id: 2, name: 'Strain B', percentage: undefined },
      ],
      targetDensity: 5.2,
      unitSymbol: 'OD',
      targetDensityUnitId: undefined,
    })
  })

  it('resolves strain names from strainMap when strains are numeric ids', () => {
    const strainMap = new Map<number, { name: string }>([
      [1, { name: 'Mapped A' }],
      [2, { name: 'Mapped B' }],
    ])
    expect(parseControlProperties({ strains: [1, 2] }, strainMap)).toEqual({
      strains: [
        { id: 1, name: 'Mapped A' },
        { id: 2, name: 'Mapped B' },
      ],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })
  })

  it('falls back to "Strain N" when strainMap has no name for id', () => {
    expect(parseControlProperties({ strains: [99] })).toEqual({
      strains: [{ id: 99, name: 'Strain 99' }],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })
  })

  it('parses targetDensity from string', () => {
    expect(parseControlProperties({ targetDensity: '3.14' })).toMatchObject({
      targetDensity: 3.14,
      strains: [],
    })
  })

  it('extracts unit symbol from targetDensityUnit object', () => {
    expect(
      parseControlProperties({
        targetDensityUnit: { symbol: 'OD600' },
      })
    ).toMatchObject({ unitSymbol: 'OD600', strains: [] })
  })

  it('parses targetDensityUnitId from string', () => {
    expect(parseControlProperties({ targetDensityUnitId: '7' })).toMatchObject({
      targetDensityUnitId: 7,
      strains: [],
    })
  })

  it('prefers authoritative strainMap names over stale or missing names on object strain entries', () => {
    const strainMap = new Map<number, { name: string }>([
      [1, { name: '3D7-Renamed' }],
      [2, { name: 'Dd2' }],
    ])
    expect(
      parseControlProperties(
        {
          strains: [
            { id: 1, name: '3D7-Old', percentage: 60 },
            { id: 2, percentage: 40 },
            { id: 3, name: 'StoredOnly', percentage: 0 },
          ],
        },
        strainMap,
      ),
    ).toEqual({
      strains: [
        { id: 1, name: '3D7-Renamed', percentage: 60 },
        { id: 2, name: 'Dd2', percentage: 40 },
        { id: 3, name: 'StoredOnly', percentage: 0 },
      ],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })
  })

  it('extracts targetDensityUnitId from nested targetDensityUnit object when top-level id is absent', () => {
    expect(
      parseControlProperties({
        targetDensity: 5000,
        targetDensityUnit: { id: 4, symbol: 'p/uL' },
      }),
    ).toEqual({
      strains: [],
      targetDensity: 5000,
      unitSymbol: 'p/uL',
      targetDensityUnitId: 4,
    })
  })

  it('treats JSON "null" and whitespace strings as empty, unwraps double-encoded JSON, and prefers top-level targetDensityUnitSymbol', () => {
    expect(parseControlProperties('null')).toEqual({
      strains: [],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })
    expect(parseControlProperties('   ')).toEqual({
      strains: [],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })

    // Double-encoded legacy JSON object unwraps cleanly
    const doubleEncoded = JSON.stringify(
      JSON.stringify({
        strains: [{ id: 1, name: '  ', percentage: 0 }],
        targetDensity: 0,
        targetDensityUnit: { id: 2, symbol: 'old-unit' },
        targetDensityUnitId: 5,
        targetDensityUnitSymbol: 'p/uL',
      }),
    )
    expect(parseControlProperties(doubleEncoded, undefined, { strict: true })).toEqual({
      strains: [{ id: 1, name: 'Strain 1', percentage: 0 }],
      targetDensity: 0,
      unitSymbol: 'p/uL',
      targetDensityUnitId: 5,
    })

    // Empty strings for targetDensity / targetDensityUnitId are treated as unset
    expect(parseControlProperties({ targetDensity: '', targetDensityUnitId: '  ' }, undefined, { strict: true })).toEqual({
      strains: [],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })
  })

  it('rejects non-object JSON in all modes and malformed shapes in strict mode without breaking lenient callers', () => {
    expect(() => parseControlProperties('[]')).toThrow('Invalid control properties JSON')
    expect(() => parseControlProperties('123')).toThrow('Invalid control properties JSON')
    expect(() => parseControlProperties(0)).toThrow('Invalid control properties JSON')
    expect(() => parseControlProperties(false)).toThrow('Invalid control properties JSON')

    // Lenient mode (default) degrades gracefully instead of throwing on legacy shape quirks
    expect(
      parseControlProperties({
        strains: 'not-an-array',
        targetDensity: 'not-a-number',
        targetDensityUnitId: 'abc',
      }),
    ).toEqual({
      strains: [],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })

    // Strict mode throws explicit errors (caught as propertiesError in resolveSpecimenSources)
    expect(() => parseControlProperties({ strains: 'not-an-array' }, undefined, { strict: true })).toThrow(
      'strains must be an array',
    )
    expect(() => parseControlProperties({ strains: [0] }, undefined, { strict: true })).toThrow('positive integer')
    expect(() => parseControlProperties({ strains: [1e20] }, undefined, { strict: true })).toThrow('positive integer')
    expect(() =>
      parseControlProperties(
        { strains: [{ id: 1, percentage: 50 }, { id: 1, percentage: 50 }] },
        undefined,
        { strict: true },
      ),
    ).toThrow('duplicate strain id 1')
    expect(() => parseControlProperties({ strains: [{ id: 1, percentage: 150 }] }, undefined, { strict: true })).toThrow(
      'between 0 and 100',
    )
    expect(() => parseControlProperties({ strains: [{ id: 1, percentage: -1 }] }, undefined, { strict: true })).toThrow(
      'between 0 and 100',
    )
    expect(() => parseControlProperties({ targetDensity: 'not-a-number' }, undefined, { strict: true })).toThrow(
      'non-negative finite number',
    )
    expect(() => parseControlProperties({ targetDensity: -5 }, undefined, { strict: true })).toThrow(
      'non-negative finite number',
    )
    expect(() => parseControlProperties({ targetDensityUnitId: 'abc' }, undefined, { strict: true })).toThrow(
      'positive integer',
    )
    expect(() =>
      parseControlProperties({ targetDensityUnitId: '99999999999999999999' }, undefined, { strict: true }),
    ).toThrow('positive integer')
  })
})
