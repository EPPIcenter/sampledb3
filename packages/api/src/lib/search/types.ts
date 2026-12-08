export type SearchResult = {
  type: string
  id: number
  title: string
  subtitle: string
  url: string
  name?: string
  barcode?: string | null
  locationId?: number | null
  locationPath?: string
  archived?: boolean
  data: unknown
}

export type UnifiedSearchResponse = {
  results: SearchResult[]
  query: string
  count: number
}

export type SearchFilters = {
  q?: string
  type?: string
}

/** Map collection-specific type filters to the collection search bucket. */
export function resolveSearchTypes(type?: string): string[] {
  const normalizedType =
    type === 'micronix_plate' ||
    type === 'cryovial_box' ||
    type === 'box' ||
    type === 'bag' ||
    type === 'control_batch'
      ? 'collection'
      : type

  return normalizedType ? [normalizedType] : ['specimen', 'container', 'study', 'subject']
}

/**
 * Parse a strictly positive integer ID query (e.g. "42").
 * Returns null for alphanumeric queries that happen to begin with digits (e.g. "1K_W2 2023-08-30"),
 * preventing `parseInt("1K_W2")` from matching record #1 as a placeholder result.
 */
export function parseNumericIdQuery(query: string): number | null {
  const trimmed = query.trim()
  if (!/^\d+$/.test(trimmed)) {
    return null
  }
  const num = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}
