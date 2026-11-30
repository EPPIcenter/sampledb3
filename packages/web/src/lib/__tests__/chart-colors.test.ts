import { describe, it, expect, afterEach } from 'vitest'
import { getAppAxisColors, getAppSeriesColors, getAppTooltipStyles } from '../chart-colors'

describe('chart colors', () => {
  let style: HTMLStyleElement | null = null

  afterEach(() => {
    style?.remove()
    style = null
    delete document.documentElement.dataset.theme
  })

  it('reads the tokens of the requested theme, not the theme the document shows yet', () => {
    style = document.createElement('style')
    style.textContent = `
      :root, [data-theme="light"] { --app-text: 10 20 30; --app-border: 40 50 60; --app-card: 1 1 1; --app-series-1: 7 8 9; }
      [data-theme="dark"] { --app-text: 200 210 220; --app-border: 90 90 90; --app-card: 2 2 2; --app-series-1: 4 5 6; }
    `
    document.head.appendChild(style)
    document.documentElement.dataset.theme = 'light'

    expect(getAppAxisColors('dark')).toEqual({ text: 'rgb(200, 210, 220)', border: 'rgb(90, 90, 90)', card: 'rgb(2, 2, 2)' })
    expect(getAppSeriesColors('dark').series[0]).toBe('rgb(4, 5, 6)')
    expect(getAppTooltipStyles('dark').contentStyle.backgroundColor).toBe('rgb(2 2 2)')
    expect(getAppAxisColors('light').text).toBe('rgb(10, 20, 30)')
  })

  it("gives the requested theme's eight series colours in order, then the grey for Other", () => {
    style = document.createElement('style')
    style.textContent = `
      [data-theme="dark"] {
        --app-series-1: 1 1 1; --app-series-2: 2 2 2; --app-series-3: 3 3 3; --app-series-4: 4 4 4;
        --app-series-5: 5 5 5; --app-series-6: 6 6 6; --app-series-7: 7 7 7; --app-series-8: 8 8 8;
        --app-series-other: 9 9 9;
      }
    `
    document.head.appendChild(style)

    const { series, other } = getAppSeriesColors('dark')
    expect(series).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `rgb(${n}, ${n}, ${n})`))
    expect(other).toBe('rgb(9, 9, 9)')
  })

  it('leaves no probe element behind', () => {
    const before = document.body.childElementCount
    getAppSeriesColors('light')
    expect(document.body.childElementCount).toBe(before)
  })
})
