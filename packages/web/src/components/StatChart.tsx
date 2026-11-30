import { useMemo, useState } from 'react'
import { BarChart, Bar, PieChart, Pie, Cell, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer } from 'recharts'
import { getAppAxisColors, getAppSeriesColors, getAppTooltipStyles } from '../lib/chart-colors'
import { PIE_MAX_SLICES } from '../lib/chart-series'
import { useTheme } from '../contexts/ThemeContext'

interface ChartData {
  name: string
  value: number
  /**
   * A pie slice's series colour, from seriesIndexes() in lib/chart-series, so a thing keeps its colour
   * when the chart is filtered. Without it, slices take the colours in data order.
   */
  seriesIndex?: number
  [key: string]: string | number | undefined
}

const CHART_HEIGHT = 300
/** Height of one bar's row when bars lie on their side. */
const CATEGORY_ROW_HEIGHT = 28
/** The widest a category name may make its axis; longer names are cut short (the tooltip has them whole). */
const CATEGORY_LABEL_MAX_WIDTH = 220
/** On a narrow chart the names take at most this share of its width, so the bars keep the rest. */
const CATEGORY_LABEL_MAX_SHARE = 0.4
const CATEGORY_LABEL_MAX_CHARS = 30
/** Rough width of one label character at the axis font size, and the room beside the tick. */
const CATEGORY_CHAR_WIDTH = 8
const CATEGORY_LABEL_PADDING = 16

function categoryLabel(name: string, maxChars = CATEGORY_LABEL_MAX_CHARS): string {
  return name.length > maxChars ? `${name.slice(0, Math.max(1, maxChars - 1))}…` : name
}

interface StatChartProps {
  type: 'bar' | 'pie' | 'line'
  data: ChartData[]
  title?: string
  dataKey?: string
  xKey?: string
  yKey?: string
  dateKey?: string // Optional key for date-based x-axis (timestamp in milliseconds)
  showPercentageList?: boolean // Show percentage list for pie charts
  /**
   * Which way bars run. Bars over categories default to horizontal, so every name fits on the axis;
   * bars over time (dates as names, without dateKey) pass 'vertical' so time reads left to right.
   */
  orientation?: 'horizontal' | 'vertical'
  /** Optional class for the card wrapper (e.g. dashboard-card p-6 for dashboard theme) */
  cardClassName?: string
}

export default function StatChart({
  type,
  data,
  title,
  dataKey = 'value',
  xKey = 'name',
  yKey = 'value',
  dateKey,
  showPercentageList = false,
  orientation,
  cardClassName = 'bg-app-card rounded-lg shadow p-6',
}: StatChartProps) {
  const { theme } = useTheme()
  const tooltipStyles = useMemo(() => getAppTooltipStyles(theme), [theme])
  const seriesColors = useMemo(() => getAppSeriesColors(theme), [theme])
  /** A single-series bar or line takes the first series colour. */
  const singleColor = seriesColors.series[0]
  // A pie with too many slices cannot give each its own colour and reads poorly; a bar chart shows them all.
  const pieAsBar = type === 'pie' && data.length > PIE_MAX_SLICES
  const chartType = pieAsBar ? 'bar' : type
  // Bars over categories lie on their side, so every name fits on the axis; a pie drawn as bars puts
  // the largest first, as its slices would read.
  const categoryBars = chartType === 'bar' && !dateKey && (pieAsBar || orientation !== 'vertical')
  const barData = useMemo(
    () => (pieAsBar ? [...data].sort((a, b) => (b[dataKey] as number) - (a[dataKey] as number)) : data),
    [data, pieAsBar, dataKey],
  )
  const axisColors = useMemo(() => getAppAxisColors(theme), [theme])
  /** The chart's drawn width, once ResponsiveContainer has measured it. */
  const [chartWidth, setChartWidth] = useState<number | null>(null)
  const categoryAxisWidth = Math.min(
    CATEGORY_LABEL_MAX_WIDTH,
    chartWidth ? Math.max(48, Math.floor(chartWidth * CATEGORY_LABEL_MAX_SHARE)) : CATEGORY_LABEL_MAX_WIDTH,
    Math.max(
      48,
      ...barData.map(
        (entry) => categoryLabel(String(entry[xKey] ?? '')).length * CATEGORY_CHAR_WIDTH + CATEGORY_LABEL_PADDING,
      ),
    ),
  )
  const categoryLabelChars = Math.min(
    CATEGORY_LABEL_MAX_CHARS,
    Math.floor((categoryAxisWidth - CATEGORY_LABEL_PADDING) / CATEGORY_CHAR_WIDTH),
  )
  const chartHeight = categoryBars ? Math.max(CHART_HEIGHT, barData.length * CATEGORY_ROW_HEIGHT + 40) : CHART_HEIGHT
  /** The band behind a hovered bar: recharts' default light grey glares on a dark card. */
  const hoverBand = { fill: axisColors.border, fillOpacity: 0.7 }
  /** Gridlines in the border colour; high contrast's black border would cross the chart in heavy dashes. */
  const gridOpacity = theme === 'high-contrast' ? 0.3 : 1
  /** Slices are outlined in the card colour, so neighbours stay apart. */
  const cardColor = axisColors.card
  const sliceColor = (entry: ChartData, index: number) =>
    seriesColors.series[entry.seriesIndex ?? index] ?? seriesColors.other

  // Calculate total for percentage calculations
  const total = data.reduce((sum, entry) => sum + (entry[dataKey] as number), 0)

  // Calculate percentages for pie chart
  const pieDataWithPercentages = chartType === 'pie'
    ? data.map((entry, index) => ({
      ...entry,
      percentage: total > 0 ? ((entry[dataKey] as number) / total) * 100 : 0,
      color: sliceColor(entry, index),
    }))
    : []

  // Create a map of date values to formatted names for efficient lookup
  const dateValueToNameMap = useMemo(() => {
    if (!dateKey) return new Map<number, string>()
    const map = new Map<number, string>()
    data.forEach(entry => {
      const dateValue = entry[dateKey] as number
      map.set(dateValue, entry.name)
    })
    return map
  }, [data, dateKey])

  // Get custom ticks for date-based axes (use actual data point positions)
  // Limit to reasonable number of ticks to avoid overcrowding
  const dateTicks = useMemo(() => {
    if (!dateKey) return undefined
    // Filter for defined values; entry[dateKey] can be missing at runtime
    const allTicks = data.map(entry => entry[dateKey] as number | undefined).filter((val): val is number => val != null)  
    if (allTicks.length === 0) return undefined

    // Limit to max 8 ticks for better readability
    if (allTicks.length <= 8) {
      return allTicks
    }

    // Show subset: first, last, and evenly spaced in between
    const maxTicks = 8
    const step = Math.ceil(allTicks.length / (maxTicks - 1))
    const selectedTicks: number[] = []

    // Always include first tick
    selectedTicks.push(allTicks[0])

    // Add evenly spaced ticks in the middle
    for (let i = step; i < allTicks.length - 1; i += step) {
      if (selectedTicks.length < maxTicks - 1) {
        selectedTicks.push(allTicks[i])
      }
    }

    // Always include last tick if not already included
    if (selectedTicks[selectedTicks.length - 1] !== allTicks[allTicks.length - 1]) {
      selectedTicks.push(allTicks[allTicks.length - 1])
    }

    return selectedTicks
  }, [data, dateKey])

  // Calculate domain with padding for date-based axes
  const dateDomain = useMemo(() => {
    if (!dateKey) return undefined
    const dateValues = data.map(entry => entry[dateKey] as number | undefined).filter((val): val is number => val != null)  
    if (dateValues.length === 0) return undefined

    const min = Math.min(...dateValues)
    const max = Math.max(...dateValues)
    const range = max - min

    // Add 5% padding on each side, but at least 1 day worth of milliseconds
    const padding = Math.max(range * 0.05, 24 * 60 * 60 * 1000) // 1 day in milliseconds

    return [min - padding, max + padding]
  }, [data, dateKey])

  if (data.length === 0) {
    return (
      <div className={cardClassName}>
        {title && <h3 className="stat-chart-title text-lg font-semibold mb-4 text-app-text">{title}</h3>}
        <div className="stat-chart-empty flex items-center justify-center h-64 text-app-text-muted">
          No data available
        </div>
      </div>
    )
  }

  // Format date ticks for display
  const formatDateTick = (tickItem: number) => {
    if (!dateKey) return String(tickItem)
    // Try to find exact match first
    const name = dateValueToNameMap.get(tickItem)
    if (name) return name
    // If no exact match, find the closest data point
    const sortedDates = Array.from(dateValueToNameMap.keys()).sort((a, b) => a - b)
    const closest = sortedDates.reduce((prev, curr) =>
      Math.abs(curr - tickItem) < Math.abs(prev - tickItem) ? curr : prev
    )
    return dateValueToNameMap.get(closest) || new Date(tickItem).toLocaleDateString()
  }

  const chartContent = (
    <ResponsiveContainer width="100%" height={chartHeight} onResize={(width) => setChartWidth(width)}>
      {categoryBars && (
        <BarChart data={barData} layout="vertical" margin={{ left: 8, right: 16 }}>
          <CartesianGrid strokeDasharray="3 3" stroke={axisColors.border} strokeOpacity={gridOpacity} horizontal={false} />
          <XAxis type="number" allowDecimals={false} tick={{ fill: axisColors.text }} />
          <YAxis
            type="category"
            dataKey={xKey}
            width={categoryAxisWidth}
            interval={0}
            tick={{ fill: axisColors.text }}
            tickFormatter={(name: string) => categoryLabel(String(name), categoryLabelChars)}
          />
          <Tooltip
            contentStyle={tooltipStyles.contentStyle}
            labelStyle={tooltipStyles.labelStyle}
            cursor={hoverBand}
            // The count alone; a pie drawn as bars also gives each bar's share, as its slice did.
            formatter={(value: any) =>
              [pieAsBar && total > 0 ? `${value} (${((value / total) * 100).toFixed(1)}%)` : value] as [string | number]
            }
          />
          <Bar dataKey={pieAsBar ? dataKey : yKey} fill={singleColor} maxBarSize={CATEGORY_ROW_HEIGHT - 6} />
        </BarChart>
      )}
      {chartType === 'bar' && !categoryBars && (
        <BarChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke={axisColors.border} strokeOpacity={gridOpacity} />
          <XAxis
            dataKey={dateKey || xKey}
            type={dateKey ? 'number' : 'category'}
            tick={{ fill: axisColors.text }}
            domain={dateKey ? dateDomain : undefined}
            ticks={dateKey ? dateTicks : undefined}
            tickFormatter={dateKey ? formatDateTick : undefined}
            angle={dateKey ? -45 : undefined}
            textAnchor={dateKey ? 'end' : undefined}
            height={dateKey ? 80 : undefined}
          />
          <YAxis tick={{ fill: axisColors.text }} />
          <Tooltip
            cursor={hoverBand}
            contentStyle={tooltipStyles.contentStyle}
            labelStyle={tooltipStyles.labelStyle}
            // The count alone, without recharts' "value" series name in front
            formatter={(value: any) => [value] as [number]}
            labelFormatter={dateKey ? (label: any) => {
              const name = dateValueToNameMap.get(label as number)
              return name || new Date(label as number).toLocaleDateString()
            } : undefined}
          />
          <Bar dataKey={yKey} fill={singleColor} />
        </BarChart>
      )}
      {chartType === 'pie' && (
        <PieChart>
          <Pie
            data={data}
            cx="50%"
            cy="50%"
            labelLine={false}
            label={false}
            outerRadius={100}
            fill={singleColor}
            dataKey={dataKey}
            stroke={cardColor}
            strokeWidth={2}
          >
            {data.map((entry, index) => (
              <Cell key={`cell-${index}`} fill={sliceColor(entry, index)} />
            ))}
          </Pie>
          <Tooltip
            contentStyle={tooltipStyles.contentStyle}
            labelStyle={tooltipStyles.labelStyle}
            formatter={(value: any, name: any) => {
              const percentage = total > 0 ? (value / total) * 100 : 0
              return [`${value} (${percentage.toFixed(1)}%)`, name]
            }}
          />
          {/* Name every slice; the percentage list does it instead when shown. Names wear text colour, not the slice's. */}
          {!showPercentageList && (
            <Legend formatter={(value: string) => <span className="text-app-text-muted">{value}</span>} />
          )}
        </PieChart>
      )}
      {chartType === 'line' && (
        <LineChart data={data}>
          <CartesianGrid strokeDasharray="3 3" stroke={axisColors.border} strokeOpacity={gridOpacity} />
          <XAxis
            dataKey={dateKey || xKey}
            type={dateKey ? 'number' : 'category'}
            tick={{ fill: axisColors.text }}
            domain={dateKey ? dateDomain : undefined}
            ticks={dateKey ? dateTicks : undefined}
            tickFormatter={dateKey ? formatDateTick : undefined}
            angle={dateKey ? -45 : undefined}
            textAnchor={dateKey ? 'end' : undefined}
            height={dateKey ? 80 : undefined}
          />
          <YAxis tick={{ fill: axisColors.text }} />
          <Tooltip
            contentStyle={tooltipStyles.contentStyle}
            labelStyle={tooltipStyles.labelStyle}
            // The count alone, without recharts' "value" series name in front
            formatter={(value: any) => [value] as [number]}
            labelFormatter={dateKey ? (label: any) => {
              const name = dateValueToNameMap.get(label as number)
              return name || new Date(label as number).toLocaleDateString()
            } : undefined}
          />
          <Line type="monotone" dataKey={yKey} stroke={singleColor} strokeWidth={2} />
        </LineChart>
      )}
    </ResponsiveContainer>
  )

  return (
    <div className={cardClassName}>
      {title && <h3 className="stat-chart-title text-lg font-semibold mb-4 text-app-text">{title}</h3>}
      <div className={showPercentageList && chartType === 'pie' ? 'flex gap-6 items-start' : ''}>
        {chartContent}
        {showPercentageList && chartType === 'pie' && (
          <div className="flex-shrink-0 min-w-[200px]">
            <h4 className="text-sm font-medium text-app-text mb-2">Percentages</h4>
            <div className="space-y-1">
              {pieDataWithPercentages
                .sort((a, b) => b.percentage - a.percentage)
                .map((entry, index) => (
                  <div key={index} className="flex items-center gap-2 text-sm">
                    <div
                      className="w-3 h-3 rounded-full flex-shrink-0"
                      style={{ backgroundColor: entry.color }}
                    />
                    <span className="text-app-text-muted flex-1">{entry.name}</span>
                    <span className="text-app-text font-medium">
                      {entry.percentage.toFixed(1)}%
                    </span>
                  </div>
                ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

