import { describe, it, expect } from 'vitest'
import { MARKER_SHAPES, markerCorners, markerSvgPath } from '../chart-markers'

describe('chart markers', () => {
  it('gives every shape a distinct outline', () => {
    const paths = MARKER_SHAPES.map((shape) => markerSvgPath(shape, 7, 7, 4.5))
    expect(new Set(paths).size).toBe(MARKER_SHAPES.length)
    for (const path of paths) expect(path.endsWith('Z')).toBe(true)
  })

  it('fits every shape inside a 14 px legend swatch', () => {
    for (const shape of MARKER_SHAPES) {
      for (const [x, y] of markerCorners(shape, 7, 7, 4.5) ?? []) {
        expect(x).toBeGreaterThanOrEqual(0)
        expect(x).toBeLessThanOrEqual(14)
        expect(y).toBeGreaterThanOrEqual(0)
        expect(y).toBeLessThanOrEqual(14)
      }
    }
  })
})
