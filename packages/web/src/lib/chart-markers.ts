/**
 * Marker shapes for scatter plots. Past three series, colour alone cannot keep every pair apart
 * (SCATTER_SERIES_COUNT in @eppicenter/ui), so each series also takes its own shape, in this order.
 */
export const MARKER_SHAPES = [
  'circle',
  'square',
  'triangle',
  'diamond',
  'triangle-down',
  'pentagon',
  'hexagon',
  'star',
] as const

export type MarkerShape = (typeof MARKER_SHAPES)[number]

/** A regular polygon's corners around (x, y), the first at `startDeg` (0° points right, 90° points down). */
function polygon(sides: number, x: number, y: number, r: number, startDeg: number): Array<[number, number]> {
  return Array.from({ length: sides }, (_, i) => {
    const angle = ((startDeg + (360 / sides) * i) * Math.PI) / 180
    return [x + r * Math.cos(angle), y + r * Math.sin(angle)]
  })
}

/**
 * The outline of a marker of radius `r` centred on (x, y): null for a circle, otherwise its corners.
 * Shapes with corners are drawn slightly larger, so each covers about as much area as the circle.
 */
export function markerCorners(shape: MarkerShape, x: number, y: number, r: number): Array<[number, number]> | null {
  switch (shape) {
    case 'circle':
      return null
    case 'square':
      return polygon(4, x, y, r * 1.2, 45)
    case 'triangle':
      return polygon(3, x, y, r * 1.45, -90)
    case 'diamond':
      return polygon(4, x, y, r * 1.3, -90)
    case 'triangle-down':
      return polygon(3, x, y, r * 1.45, 90)
    case 'pentagon':
      return polygon(5, x, y, r * 1.15, -90)
    case 'hexagon':
      return polygon(6, x, y, r * 1.1, 0)
    case 'star':
      return Array.from({ length: 10 }, (_, i) => {
        const radius = i % 2 === 0 ? r * 1.5 : r * 0.7
        const angle = ((-90 + 36 * i) * Math.PI) / 180
        return [x + radius * Math.cos(angle), y + radius * Math.sin(angle)] as [number, number]
      })
  }
}

/** Adds a marker to the current canvas path. */
export function traceMarker(ctx: CanvasRenderingContext2D, shape: MarkerShape, x: number, y: number, r: number): void {
  const corners = markerCorners(shape, x, y, r)
  if (!corners) {
    ctx.moveTo(x + r, y)
    ctx.arc(x, y, r, 0, 2 * Math.PI)
    return
  }
  ctx.moveTo(corners[0][0], corners[0][1])
  for (const [cx, cy] of corners.slice(1)) ctx.lineTo(cx, cy)
  ctx.closePath()
}

/** The same marker as an SVG path, for a legend swatch. */
export function markerSvgPath(shape: MarkerShape, x: number, y: number, r: number): string {
  const corners = markerCorners(shape, x, y, r)
  if (!corners) return `M${x - r},${y}a${r},${r} 0 1,0 ${2 * r},0a${r},${r} 0 1,0 ${-2 * r},0Z`
  return `M${corners.map(([cx, cy]) => `${cx.toFixed(2)},${cy.toFixed(2)}`).join('L')}Z`
}
