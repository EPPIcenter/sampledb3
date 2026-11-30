import type { CSSProperties } from 'react'
import type { Theme } from '../contexts/theme-types'

/**
 * Read token values for `theme` from a hidden probe element carrying that theme, not from the
 * document root: a component rendering for a newly chosen theme runs before ThemeProvider applies
 * it to the root. Returns null outside a browser.
 */
function readThemeTokens(theme: Theme, names: readonly string[]): string[] | null {
  if (typeof document === 'undefined') return null
  const probe = document.createElement('div')
  probe.dataset.theme = theme
  probe.hidden = true
  document.body.appendChild(probe)
  try {
    const style = getComputedStyle(probe)
    return names.map((name) => style.getPropertyValue(name).trim())
  } finally {
    probe.remove()
  }
}

function parseTokenRgb(value: string, fallback: string): string {
  const parts = value.trim().split(/\s+/)
  if (parts.length !== 3) return fallback
  const [r, g, b] = parts.map((part) => Math.max(0, Math.min(255, parseInt(part, 10) || 0)))
  return `rgb(${r}, ${g}, ${b})`
}

/** The @eppicenter/ui chart series tokens, in their fixed order, then the grey for "Other". */
const SERIES_TOKEN_NAMES = [
  '--app-series-1',
  '--app-series-2',
  '--app-series-3',
  '--app-series-4',
  '--app-series-5',
  '--app-series-6',
  '--app-series-7',
  '--app-series-8',
  '--app-series-other',
] as const

/** The light theme's values, for rendering outside a browser. */
const SERIES_FALLBACK = [
  'rgb(37, 125, 224)',
  'rgb(244, 114, 48)',
  'rgb(0, 184, 148)',
  'rgb(242, 166, 0)',
  'rgb(238, 127, 172)',
  'rgb(0, 138, 23)',
  'rgb(106, 76, 226)',
  'rgb(236, 70, 71)',
  'rgb(192, 196, 204)',
]

export interface AppSeriesColors {
  /** The eight series colours, checked by the toolkit for colour-blind readers in every theme. */
  series: string[]
  /** The grey for the entry that gathers everything past the eighth series. */
  other: string
}

/**
 * The toolkit's chart series colours for `theme`, as rgb() strings rather than var() references,
 * so a canvas can draw with them too. Pick a colour with seriesIndexes() (lib/chart-series), never by rank.
 */
export function getAppSeriesColors(theme: Theme): AppSeriesColors {
  const tokens = readThemeTokens(theme, SERIES_TOKEN_NAMES)
  const colors = SERIES_FALLBACK.map((fallback, i) => (tokens?.[i] ? parseTokenRgb(tokens[i], fallback) : fallback))
  return { series: colors.slice(0, 8), other: colors[8] }
}

const TOOLTIP_TOKEN_NAMES = {
  card: '--app-card',
  text: '--app-text',
  border: '--app-border',
} as const

export interface AppTooltipStyles {
  contentStyle: CSSProperties
  labelStyle: CSSProperties
}

const AXIS_TOKEN_NAMES = ['--app-text', '--app-border', '--app-card'] as const

export interface AppAxisColors {
  text: string
  border: string
  /** The card behind the chart, for the ring that separates overlapping marks. */
  card: string
}

/** Theme-aware colors for chart axes, grid lines, labels and mark outlines (e.g. StudyTimeline). */
export function getAppAxisColors(theme: Theme): AppAxisColors {
  const tokens = readThemeTokens(theme, AXIS_TOKEN_NAMES)
  const fallback = { text: 'rgb(30, 41, 59)', border: 'rgb(226, 232, 240)', card: 'rgb(255, 255, 255)' }
  if (!tokens) return fallback
  const [text, border, card] = tokens
  return {
    text: text ? parseTokenRgb(text, fallback.text) : fallback.text,
    border: border ? parseTokenRgb(border, fallback.border) : fallback.border,
    card: card ? parseTokenRgb(card, fallback.card) : fallback.card,
  }
}

/** Theme-aware styles for Recharts (and other) chart tooltips. */
export function getAppTooltipStyles(theme: Theme): AppTooltipStyles {
  const tokens = readThemeTokens(theme, [TOOLTIP_TOKEN_NAMES.card, TOOLTIP_TOKEN_NAMES.text, TOOLTIP_TOKEN_NAMES.border])
  if (!tokens) {
    return {
      contentStyle: {
        margin: 0,
        padding: 10,
        backgroundColor: 'rgb(255, 255, 255)',
        border: '1px solid rgb(226, 232, 240)',
        borderRadius: 6,
        color: 'rgb(30, 41, 59)',
        whiteSpace: 'nowrap' as const,
      },
      labelStyle: { color: 'rgb(30, 41, 59)' },
    }
  }
  const [card, text, border] = tokens
  const bg = card ? `rgb(${card})` : 'rgb(255, 255, 255)'
  const textColor = text ? `rgb(${text})` : 'rgb(30, 41, 59)'
  const borderColor = border ? `rgb(${border})` : 'rgb(226, 232, 240)'
  return {
    contentStyle: {
      margin: 0,
      padding: 10,
      backgroundColor: bg,
      border: `1px solid ${borderColor}`,
      borderRadius: 6,
      color: textColor,
      whiteSpace: 'nowrap',
    },
    labelStyle: { color: textColor },
  }
}
