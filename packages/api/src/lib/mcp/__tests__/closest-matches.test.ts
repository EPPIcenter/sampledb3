import { describe, it, expect } from 'vitest'
import { findClosestMatches } from '../closest-matches'

describe('findClosestMatches', () => {
  it('returns an empty array when there are no candidates', () => {
    expect(findClosestMatches('Plasma', [])).toEqual([])
  })

  it('ranks single-character typos and adjacent transpositions first', () => {
    const candidates = ['Whole Blood', 'DBS', 'Plasma', 'PBMC', 'Serum']

    expect(findClosestMatches('Plasna', candidates)[0]).toBe('Plasma')
    expect(findClosestMatches('Palsma', candidates)[0]).toBe('Plasma')
    expect(findClosestMatches('Serm', candidates)[0]).toBe('Serum')
  })

  it('prefers prefix and substring matches while preserving original casing', () => {
    const studies = ['COVID-2024', 'MAL01', 'MAL02', 'FLU99']
    expect(findClosestMatches('mal', studies)).toEqual(['MAL01', 'MAL02'])

    const specimenTypes = ['Plasma', 'Whole Blood', 'Dried Blood Spot', 'Serum']
    const bloodMatches = findClosestMatches('blood', specimenTypes)
    expect(bloodMatches).toContain('Whole Blood')
    expect(bloodMatches).toContain('Dried Blood Spot')
    expect(bloodMatches).not.toContain('Plasma')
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

  it('deduplicates candidates and caps results at limit (default 5)', () => {
    const candidates = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A1']
    const defaultResult = findClosestMatches('A', candidates)
    expect(defaultResult).toHaveLength(5)
    expect(new Set(defaultResult).size).toBe(5)

    const customLimit = findClosestMatches('A', candidates, { limit: 3 })
    expect(customLimit).toHaveLength(3)
  })

  it('falls back to closest candidates when no strong match exists', () => {
    const candidates = ['MAL01', 'COV2', 'FLU3']
    const matches = findClosestMatches('ZZZZZZ', candidates, { limit: 2 })
    expect(matches).toHaveLength(2)
    expect(candidates).toEqual(expect.arrayContaining(matches))
  })
})
