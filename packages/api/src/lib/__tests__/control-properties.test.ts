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

  it('treats JSON "null" as empty properties and rejects malformed shapes', () => {
    expect(parseControlProperties('null')).toEqual({
      strains: [],
      targetDensity: undefined,
      unitSymbol: undefined,
      targetDensityUnitId: undefined,
    })
    expect(() => parseControlProperties('[]')).toThrow('Invalid control properties JSON')
    expect(() => parseControlProperties('123')).toThrow('Invalid control properties JSON')
    expect(() => parseControlProperties({ strains: 'not-an-array' })).toThrow('strains must be an array')
    expect(() => parseControlProperties({ strains: [0] })).toThrow('positive integer')
    expect(() => parseControlProperties({ strains: [{ id: 1, percentage: 150 }] })).toThrow('between 0 and 100')
    expect(() => parseControlProperties({ targetDensity: 'not-a-number' })).toThrow('finite number')
    expect(() => parseControlProperties({ targetDensityUnitId: 'abc' })).toThrow('positive integer')
  })
})
