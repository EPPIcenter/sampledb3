import type { Tone } from '@eppicenter/ui/react'

/*
 * Which @eppicenter/ui category hue each kind of thing takes, so a Specimen or a Cryovial Box has the
 * same colour on every page. Categories sort without judging; anything that means good, bad or needs
 * attention takes a status tone instead.
 */

/** Search results, Dashboard metrics and anything else labelled by entity type. */
export const ENTITY_TYPE_TONES = {
  study: 'category-1',
  specimen: 'category-2',
  subject: 'category-3',
  control_batch: 'category-4',
  container: 'category-5',
  location: 'category-6',
} as const satisfies Record<string, Tone>

/** An entity type's hue; any other type, such as a collection type in search results, is neutral. */
export function getEntityTypeTone(type: string): Tone {
  return (ENTITY_TYPE_TONES as Record<string, Tone>)[type] ?? 'neutral'
}

/** Collection types: Cryovial Boxes, paper Boxes, Bags and Micronix Plates. */
export const COLLECTION_TYPE_TONES = {
  cryovial_box: 'category-1',
  box: 'category-2',
  bag: 'category-3',
  micronix_plate: 'category-5',
} as const satisfies Record<string, Tone>

export function getCollectionTypeTone(type: string): Tone {
  return (COLLECTION_TYPE_TONES as Record<string, Tone>)[type] ?? 'neutral'
}

/**
 * Fills for the parts of a strain composition bar, in order. Tailwind needs each class written out,
 * so they are listed rather than built from the index.
 */
export const STRAIN_FILL_CLASSES = [
  'bg-app-category-1',
  'bg-app-category-2',
  'bg-app-category-3',
  'bg-app-category-4',
  'bg-app-category-5',
  'bg-app-category-6',
] as const

export function getStrainFillClass(index: number): string {
  return STRAIN_FILL_CLASSES[index % STRAIN_FILL_CLASSES.length]
}
