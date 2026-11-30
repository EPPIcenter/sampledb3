import { SERIES_COLOR_COUNT } from '@eppicenter/ui/react'

/** The most slices a pie chart shows; StatChart draws a pie with more as a bar chart. */
export const PIE_MAX_SLICES = 6

/**
 * Specimen source types in a fixed order, so each keeps its chart colour. 'unknown' is what the
 * statistics API reports for a Specimen with neither a Subject nor a control batch.
 */
export const SOURCE_TYPE_ORDER = ['subject', 'control', 'reagent', 'cell_line', 'plasmid', 'standard', 'unknown'] as const

/** Specimen type names in the order of their IDs, a fixed order for colouring them in a Study's charts. */
export function specimenTypeOrder(types: ReadonlyArray<{ id: number; name: string }>): string[] {
  return [...types].sort((a, b) => a.id - b.id).map((type) => type.name)
}

/**
 * Which series colour (0-based; 8 and above mean "Other") each key takes, so a thing keeps its colour
 * when a chart is sorted or filtered. `order` lists every possible key in a fixed order, such as a
 * reference list or an enum.
 *
 * When `order` fits in the eight series colours, a key takes its place in `order`: always the same
 * colour, whatever else is on the chart. When it does not, the keys on the chart take the colours in
 * `order`'s order, so no two of them share a colour; a key keeps its colour unless one before it
 * leaves the chart. Keys missing from `order` come after the rest, alphabetically.
 */
export function seriesIndexes(keys: readonly string[], order: readonly string[]): Map<string, number> {
  const position = new Map(order.map((key, i) => [key, i]))
  const unique = [...new Set(keys)]
  if (order.length <= SERIES_COLOR_COUNT && unique.every((key) => position.has(key))) {
    return new Map(unique.map((key) => [key, position.get(key)!]))
  }
  const ranked = unique.sort((a, b) => {
    const pa = position.get(a) ?? Infinity
    const pb = position.get(b) ?? Infinity
    return pa === pb ? a.localeCompare(b) : pa - pb
  })
  return new Map(ranked.map((key, i) => [key, i]))
}
