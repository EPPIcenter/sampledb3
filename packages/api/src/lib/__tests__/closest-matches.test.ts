import { describe, it, expect } from 'vitest'
import { DEFAULT_CLOSEST_MATCHES_LIMIT, findClosestMatches } from '../closest-matches'

describe('findClosestMatches', () => {
  const specimenTypes = ['Whole Blood', 'Dried Blood Spot', 'Plasma', 'Serum', 'DNA', 'RNA']

  it('returns empty array for blank query or empty candidates', () => {
    expect(findClosestMatches('', specimenTypes)).toEqual([])
    expect(findClosestMatches('   ', specimenTypes)).toEqual([])
    expect(findClosestMatches('Whole Blood', [])).toEqual([])
  })

  it('ranks case-insensitive and separator-normalized exact matches first', () => {
    expect(findClosestMatches('whole blood', specimenTypes)).toEqual(['Whole Blood'])
    expect(findClosestMatches('  WHOLE_BLOOD  ', specimenTypes)).toEqual(['Whole Blood'])
    expect(findClosestMatches('whole-blood', specimenTypes)).toEqual(['Whole Blood'])
  })

  it('matches single-edit typos and adjacent transpositions', () => {
    expect(findClosestMatches('Whol Blood', specimenTypes)).toEqual(['Whole Blood'])
    expect(findClosestMatches('Plamsa', specimenTypes)).toEqual(['Plasma'])
    expect(findClosestMatches('Seurm', specimenTypes)).toEqual(['Serum'])
    expect(findClosestMatches('DNB', specimenTypes)).toEqual(['DNA'])
  })

  it('ranks prefix matches before substring matches and shorter length deltas first', () => {
    expect(findClosestMatches('Blood', specimenTypes)).toEqual(['Whole Blood', 'Dried Blood Spot'])
    expect(findClosestMatches('Pla', ['BioPlasma', 'Plasma', 'Platelet'])).toEqual([
      'Plasma',
      'Platelet',
      'BioPlasma',
    ])
  })

  it('returns no suggestions for completely unrelated values', () => {
    expect(findClosestMatches('NOPE', ['DNA', 'Whole Blood'])).toEqual([])
    expect(findClosestMatches('ZZZZZ', specimenTypes)).toEqual([])
  })

  it('deduplicates candidates and caps results at DEFAULT_CLOSEST_MATCHES_LIMIT or custom limit', () => {
    const plates = ['Plate-10', 'Plate-10', 'Plate-11', 'Plate-12', 'Plate-13', 'Plate-14', 'Plate-15', 'Plate-16']
    const defaultResults = findClosestMatches('Plate-1', plates)
    expect(defaultResults).toHaveLength(DEFAULT_CLOSEST_MATCHES_LIMIT)
    expect(defaultResults).toEqual(['Plate-10', 'Plate-11', 'Plate-12', 'Plate-13', 'Plate-14'])

    expect(findClosestMatches('Plate-1', plates, { limit: 2 })).toEqual(['Plate-10', 'Plate-11'])
    expect(findClosestMatches('Plate-1', plates, { limit: 0 })).toEqual([])
  })

  it('matches short Study short codes with one-character typos', () => {
    expect(findClosestMatches('ST01', ['ST1', 'ST2', 'MALARIA'])).toEqual(['ST1', 'ST2'])
    expect(findClosestMatches('MAL-2024', ['MAL2024', 'MAL2025', 'STUDY1'])).toEqual(['MAL2024', 'MAL2025'])
  })

  it('ranks Location paths accurately even when arrow or slash separators differ', () => {
    const paths = [
      'Freezer 1',
      'Freezer 1 → Shelf A',
      'Freezer 1 → Shelf B',
      'Freezer 2 → Shelf A',
      'Room Temp → Cabinet 1',
    ]

    const matches = findClosestMatches('Freezer 1 -> Shelf C', paths)
    expect(matches[0]).toMatch(/^Freezer 1 → Shelf [AB]$/)
    expect(matches.slice(0, 2)).toEqual(
      expect.arrayContaining(['Freezer 1 → Shelf A', 'Freezer 1 → Shelf B']),
    )

    const slashMatches = findClosestMatches('Freezer 2 / Shelf A', paths)
    expect(slashMatches[0]).toBe('Freezer 2 → Shelf A')
  })

  it('handles single-character queries against two-character candidates', () => {
    const candidates = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A1']
    const defaultResult = findClosestMatches('A', candidates)
    expect(defaultResult).toHaveLength(5)
    expect(new Set(defaultResult).size).toBe(5)

    const customLimit = findClosestMatches('A', candidates, { limit: 3 })
    expect(customLimit).toHaveLength(3)
  })
})
