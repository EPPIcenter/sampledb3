/**
 * Types and helpers for the Collections browse page (client-side filtering).
 */

export type CollectionListType = 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'

export function getCollectionKindLabel(type: CollectionListType | 'sheet'): string {
  switch (type) {
    case 'micronix_plate':
      return 'Micronix plate'
    case 'cryovial_box':
      return 'Cryovial box'
    case 'box':
      return 'Box'
    case 'bag':
      return 'Bag'
    case 'sheet':
      return 'Sheet'
  }
}

export interface CollectionListItem {
  id: number
  name: string
  type: CollectionListType
  barcode: string | null
  locationId: number | null
  itemCount: number
  location: { id: number; path: string | null } | null
}

export type CollectionTypeFilter = 'all' | CollectionListType

/**
 * Rank a collection against the search query:
 *   0 = exact name match, 1 = name starts with, 2 = name contains, 3 = barcode/path only
 */
function searchRank(c: CollectionListItem, q: string): number {
  const nl = c.name.toLowerCase()
  if (nl === q) return 0
  if (nl.startsWith(q)) return 1
  if (nl.includes(q)) return 2
  return 3
}

export interface FilterCollectionsOptions {
  emptyOnly?: boolean
}

/**
 * Filter collections by type, optional empty-only toggle, and optional search query (name, barcode, location path).
 * Case-insensitive; empty/whitespace search is ignored.
 * When searching, results are sorted by relevance: exact name > prefix > contains > barcode/path.
 */
export function filterCollections(
  collections: CollectionListItem[],
  search: string,
  typeFilter: CollectionTypeFilter,
  options: FilterCollectionsOptions = {},
): CollectionListItem[] {
  const trimmed = search.trim().toLowerCase()
  const byType =
    typeFilter === 'all'
      ? collections
      : collections.filter((c) => c.type === typeFilter)
  const filtered = options.emptyOnly ? byType.filter((c) => c.itemCount === 0) : byType
  if (trimmed === '') return filtered
  const matches = filtered.filter((c) => {
    const nameMatch = c.name.toLowerCase().includes(trimmed)
    const barcodeMatch = (c.barcode?.toLowerCase().includes(trimmed)) ?? false
    const pathMatch = (c.location?.path?.toLowerCase().includes(trimmed)) ?? false
    return nameMatch || barcodeMatch || pathMatch
  })
  matches.sort((a, b) => {
    const ra = searchRank(a, trimmed)
    const rb = searchRank(b, trimmed)
    return ra - rb || a.name.toLowerCase().localeCompare(b.name.toLowerCase())
  })
  return matches
}
