import { gridPositionKey } from '@sampledb/contract'

type Positioned = { position: string | null }

/**
 * Split a micronix plate's Containers into grid cells and Unplaced containers. A Container whose
 * position is missing or not a cell of the plate grid is Unplaced, and so is a second Container
 * normalizing to a cell already taken, so that no Container drops out. Pass tubes before static wells.
 */
export function partitionPlateContainers<T extends Positioned>(
  entries: readonly T[],
): { byCell: Record<string, T>; unplaced: T[] } {
  const byCell: Record<string, T> = {}
  const unplaced: T[] = []
  for (const entry of entries) {
    const key = gridPositionKey(entry.position, 'micronix_plate')
    if (key != null && !(key in byCell)) byCell[key] = entry
    else unplaced.push(entry)
  }
  return { byCell, unplaced }
}

/**
 * Split a cryovial box's Containers into grid cells and Unplaced containers. A Container whose
 * position is missing or not a cell of the box grid is Unplaced; a cell may list several Containers.
 */
export function partitionCryovialBoxContainers<T extends Positioned>(
  entries: readonly T[],
): { byCell: Record<string, T[]>; unplaced: T[] } {
  const byCell: Record<string, T[]> = {}
  const unplaced: T[] = []
  for (const entry of entries) {
    const key = gridPositionKey(entry.position, 'cryovial_box')
    if (key == null) unplaced.push(entry)
    else (byCell[key] ??= []).push(entry)
  }
  return { byCell, unplaced }
}
