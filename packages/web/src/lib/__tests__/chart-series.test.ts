import { describe, it, expect } from 'vitest'
import { SOURCE_TYPE_ORDER, seriesIndexes, specimenTypeOrder } from '../chart-series'

describe('seriesIndexes', () => {
  it('gives each key its place in a short fixed order, whatever else is on the chart', () => {
    const order = ['subject', 'control', 'reagent', 'cell_line']
    expect(seriesIndexes(['reagent', 'subject'], order)).toEqual(new Map([['reagent', 2], ['subject', 0]]))
    // Filtering out subject does not repaint reagent.
    expect(seriesIndexes(['reagent'], order).get('reagent')).toBe(2)
  })

  it('numbers the keys on the chart in the fixed order when the order is longer than the eight colours', () => {
    const order = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
    expect(seriesIndexes(['j', 'c', 'i'], order)).toEqual(new Map([['c', 0], ['i', 1], ['j', 2]]))
  })

  it('puts keys missing from the order last, alphabetically, and never gives two keys one colour', () => {
    const indexes = seriesIndexes(['zeta', 'subject', 'alpha'], ['subject', 'control'])
    expect(indexes).toEqual(new Map([['subject', 0], ['alpha', 1], ['zeta', 2]]))
  })

  it("keeps a Specimen with no source ('unknown') in a fixed slot, so filtering repaints nothing", () => {
    expect(seriesIndexes(['control', 'unknown'], SOURCE_TYPE_ORDER)).toEqual(new Map([['control', 1], ['unknown', 6]]))
  })

  it('counts a repeated key once', () => {
    expect(seriesIndexes(['b', 'b', 'a'], ['a', 'b'])).toEqual(new Map([['b', 1], ['a', 0]]))
  })
})

describe('specimenTypeOrder', () => {
  it('lists specimen type names in the order of their IDs', () => {
    expect(specimenTypeOrder([{ id: 3, name: 'DBS' }, { id: 1, name: 'Whole Blood' }, { id: 2, name: 'Plasma' }])).toEqual([
      'Whole Blood',
      'Plasma',
      'DBS',
    ])
  })
})
