import { useMemo, useCallback, useEffect, useRef, useState } from 'react'
// @ts-ignore - d3 modules don't have perfect types
import { scaleLinear, scaleTime } from 'd3-scale'
// @ts-ignore
import { axisBottom, axisLeft } from 'd3-axis'
// @ts-ignore
import { select } from 'd3-selection'
import { useNavigate } from 'react-router-dom'
import type { StudyTimelineData } from '../lib/api/studies';
import { useDateFilter } from '../contexts/DateFilterContext'
import { useTheme } from '../contexts/ThemeContext'
import { SCATTER_SERIES_COUNT, SERIES_COLOR_COUNT } from '@eppicenter/ui/react'
import { getAppAxisColors, getAppSeriesColors } from '../lib/chart-colors'
import { specimenTypeOrder } from '../lib/chart-series'
import { MARKER_SHAPES, markerSvgPath, traceMarker, type MarkerShape } from '../lib/chart-markers'
import DateFilterControls from './DateFilterControls'
import { formatDate, parseDisplayDate } from '../lib/date-utils'

interface StudyTimelineProps {
  data: StudyTimelineData
}

/** Key of the series that gathers the specimen types past the eighth series colour. */
const OTHER_SERIES_KEY = '__other__'
/** Marker radius in CSS pixels: an 8 px mark. */
const MARKER_RADIUS = 4
/** Opacity of the text-coloured outline on the grey Other marks. */
const OTHER_OUTLINE_ALPHA = 0.45

const YEAR_TICK = new Intl.DateTimeFormat('en-US', { year: 'numeric' })
const MONTH_TICK = new Intl.DateTimeFormat('en-US', { month: 'short' })
const DAY_TICK = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
const HOUR_TICK = new Intl.DateTimeFormat('en-US', { hour: 'numeric' })

/**
 * A date-axis label in the style of d3's multi-scale format, with short month names so the rotated
 * labels stay clear of the axis title: the year on 1 January, the month on the 1st, the day at
 * midnight and the hour otherwise. Ticks fall on local boundaries, as d3's time scale places them.
 */
export function formatTimelineTick(date: Date): string {
  if (date.getHours() !== 0) return HOUR_TICK.format(date)
  if (date.getDate() !== 1) return DAY_TICK.format(date)
  if (date.getMonth() !== 0) return MONTH_TICK.format(date)
  return YEAR_TICK.format(date)
}

/** How one specimen type is drawn: its series (shared by the types folded into Other), colour and shape. */
interface SpecimenTypeStyle {
  seriesKey: string
  order: number
  color: string
  shape: MarkerShape
}

interface TimelineSeries {
  key: string
  label: string
  /** The specimen types drawn in this series: one, or several for Other. */
  typeNames: string[]
  color: string
  shape: MarkerShape
  points: ScatterDataPoint[]
}

function MarkerSwatch({ shape, color }: { shape: MarkerShape; color: string }) {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true" className="flex-shrink-0">
      <path d={markerSvgPath(shape, 7, 7, 4.5)} fill={color} />
    </svg>
  )
}

interface ScatterDataPoint {
  x: number // timestamp
  y: number // subject index
  subjectId: number
  subjectName: string
  specimenId: number
  specimenTypeName: string
  collectionDate: string
}

export default function StudyTimeline({ data }: StudyTimelineProps) {
  const navigate = useNavigate()
  const { theme } = useTheme()
  const { settings, setMinDate, setMaxDate, reset } = useDateFilter()
  const { minDate, maxDate } = settings
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [tooltip, setTooltip] = useState<{
    point: ScatterDataPoint
    x: number
    y: number
  } | null>(null)

  /** The specimen type whose points the reader picked in the legend, drawn on top of the dimmed rest. */
  const [highlightedSeries, setHighlightedSeries] = useState<string | null>(null)

  // Each specimen type keeps one look, from its place in the Study's list, whatever the date range.
  // Colour alone keeps only the first three apart in a scatter plot, so past three each type also
  // takes a shape. Past the eighth colour, the remaining types share the grey Other series.
  const seriesColors = useMemo(() => getAppSeriesColors(theme), [theme])
  const specimenTypeStyles = useMemo(() => {
    const order = specimenTypeOrder(data.specimenTypes)
    const withShapes = order.length > SCATTER_SERIES_COUNT
    const map = new Map<string, SpecimenTypeStyle>()
    order.forEach((name, index) => {
      const folded = index >= SERIES_COLOR_COUNT
      map.set(name, {
        seriesKey: folded ? OTHER_SERIES_KEY : name,
        order: folded ? SERIES_COLOR_COUNT : index,
        color: folded ? seriesColors.other : seriesColors.series[index],
        shape: withShapes && !folded ? MARKER_SHAPES[index] : 'circle',
      })
    })
    return map
  }, [data.specimenTypes, seriesColors])

  // Pre-calculate timestamp boundaries once
  const timestampBounds = useMemo(() => {
    const minTimestamp = minDate ? parseDisplayDate(minDate).getTime() : 0
    const maxTimestamp = maxDate ? new Date(maxDate + 'T23:59:59').getTime() : Number.MAX_SAFE_INTEGER
    return { minTimestamp, maxTimestamp }
  }, [minDate, maxDate])

  // Process all points
  const { allPoints, filteredSubjects, dateRange, yAxisLabels, seriesData } = useMemo(() => {
    const points: ScatterDataPoint[] = []
    const { minTimestamp, maxTimestamp } = timestampBounds
    
    // First pass: filter and collect ALL points
    data.subjects.forEach((subject, subjectIndex) => {
      subject.specimens.forEach((specimen) => {
        if (!specimen.collectionDate) return
        
        const timestamp = parseDisplayDate(specimen.collectionDate).getTime()
        if (timestamp >= minTimestamp && timestamp <= maxTimestamp) {
          points.push({
            x: timestamp,
            y: subjectIndex, // Will be remapped below
            subjectId: subject.id,
            subjectName: subject.name,
            specimenId: specimen.id,
            specimenTypeName: specimen.specimenTypeName,
            collectionDate: specimen.collectionDate,
          })
        }
      })
    })

    // Get unique subject IDs from filtered points
    const subjectIdsWithData = new Set(points.map(p => p.subjectId))
    const filtered = data.subjects.filter(s => subjectIdsWithData.has(s.id))
    
    // Create subject index map for remapping
    const indexMap = new Map<number, number>()
    filtered.forEach((subject, index) => {
      indexMap.set(subject.id, index)
    })

    // Remap y-axis indices for all points
    const remappedPoints = points.map(point => ({
      ...point,
      y: indexMap.get(point.subjectId) ?? 0,
    }))

    // Group by series: one per specimen type, with the types past the eighth colour together in Other
    const otherStyle: SpecimenTypeStyle = {
      seriesKey: OTHER_SERIES_KEY,
      order: SERIES_COLOR_COUNT,
      color: seriesColors.other,
      shape: 'circle',
    }
    const seriesMap = new Map<string, TimelineSeries & { order: number }>()
    remappedPoints.forEach((point) => {
      const typeName = point.specimenTypeName
      const style = specimenTypeStyles.get(typeName) ?? otherStyle
      let entry = seriesMap.get(style.seriesKey)
      if (!entry) {
        entry = { key: style.seriesKey, label: typeName, typeNames: [], color: style.color, shape: style.shape, points: [], order: style.order }
        seriesMap.set(style.seriesKey, entry)
      }
      if (!entry.typeNames.includes(typeName)) entry.typeNames.push(typeName)
      entry.points.push(point)
    })

    const series: TimelineSeries[] = Array.from(seriesMap.values())
      .sort((a, b) => a.order - b.order)
      .map(({ order: _order, ...entry }) =>
        entry.key === OTHER_SERIES_KEY
          ? { ...entry, label: `Other (${entry.typeNames.length} ${entry.typeNames.length === 1 ? 'type' : 'types'})` }
          : entry,
      )

    // Calculate date range from all points. Specimens all on one day get a day either side, so the
    // axis has a span to draw and the hit-test a non-zero radius.
    const DAY_MS = 24 * 60 * 60 * 1000
    const minX = remappedPoints.length > 0 ? Math.min(...remappedPoints.map((p) => p.x)) : 0
    const maxX = remappedPoints.length > 0 ? Math.max(...remappedPoints.map((p) => p.x)) : 0
    const range = remappedPoints.length === 0
      ? null
      : minX === maxX
        ? { min: minX - DAY_MS, max: maxX + DAY_MS }
        : { min: minX, max: maxX }

    // Prepare Y-axis labels
    const labels = filtered.map((s) => s.name)

    return {
      allPoints: remappedPoints,
      filteredSubjects: filtered,
      dateRange: range,
      yAxisLabels: labels,
      seriesData: series,
    }
  }, [data.subjects, timestampBounds, specimenTypeStyles, seriesColors])

  // Ignore a highlight whose specimen type has been filtered out of the current date range, so the
  // remaining legend entries and marks stay un-dimmed.
  const activeHighlightedSeries = seriesData.some((series) => series.key === highlightedSeries)
    ? highlightedSeries
    : null

  // Get max date from original data for the date input
  const maxAvailableDate = useMemo(() => {
    if (data.dateRange && data.dateRange.latest) {
      return data.dateRange.latest.split('T')[0]
    }
    // Find max date from all specimens
    let max = ''
    data.subjects.forEach(subject => {
      subject.specimens.forEach(specimen => {
        if (specimen.collectionDate) {
          const dateStr = specimen.collectionDate.split('T')[0]
          if (dateStr > max) {
            max = dateStr
          }
        }
      })
    })
    return max
  }, [data])

  // Create spatial index for fast hit-testing (simple grid-based approach)
  const spatialIndex = useMemo(() => {
    if (allPoints.length === 0) return new Map<string, ScatterDataPoint[]>()
    
    const index = new Map<string, ScatterDataPoint[]>()
    const cellSize = 1000000000 // 1 billion ms = ~11.5 days
    
    allPoints.forEach(point => {
      const cellX = Math.floor(point.x / cellSize)
      const cellY = Math.floor(point.y)
      const key = `${cellX},${cellY}`
      
      if (!index.has(key)) {
        index.set(key, [])
      }
      index.get(key)!.push(point)
    })
    
    return index
  }, [allPoints])

  // Draw chart on canvas
  const drawChart = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas || !dateRange || allPoints.length === 0) return

    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const dpr = window.devicePixelRatio || 1
    const margin = { top: 10, right: 20, bottom: 140, left: 120 } // Increased bottom margin for legend
    const width = (canvas.width / dpr) - margin.left - margin.right
    const height = (canvas.height / dpr) - margin.top - margin.bottom

    // Clear canvas
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.save()
    ctx.translate(margin.left, margin.top)

    const axisColors = getAppAxisColors(theme)

    // Create scales. A time scale puts the ticks on calendar boundaries and labels each at its own
    // grain (year, month or day), so a one-year Study does not read "2024" at every tick.
    const xScale = scaleTime()
      .domain([new Date(dateRange.min), new Date(dateRange.max)])
      .range([0, width])

    const yScale = scaleLinear()
      .domain([-0.5, Math.max(0, filteredSubjects.length - 0.5)])
      .range([height, 0])

    // Draw grid (theme-aware)
    ctx.strokeStyle = axisColors.border
    ctx.lineWidth = 1
    ctx.setLineDash([3, 3])
    
    // Vertical grid lines
    const xTicks = xScale.ticks(10)
    xTicks.forEach((tick: Date) => {
      const x = xScale(tick)
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, height)
      ctx.stroke()
    })

    // Horizontal grid lines
    const yTicks = yScale.ticks(filteredSubjects.length)
    yTicks.forEach((tick: number) => {
      const y = yScale(tick)
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(width, y)
      ctx.stroke()
    })

    ctx.setLineDash([])

    // Draw points, each outlined in the card colour so overlapping marks stay apart. The grey Other
    // group is outlined in a faint text colour instead, so it doesn't fade into the card. A highlighted
    // series is drawn last, over the others dimmed.
    const highlighted = seriesData.find((series) => series.key === activeHighlightedSeries)
    const drawOrder = highlighted ? [...seriesData.filter((series) => series !== highlighted), highlighted] : seriesData
    ctx.lineWidth = 1
    drawOrder.forEach(series => {
      const alpha = highlighted && series !== highlighted ? 0.15 : 1
      const isOther = series.key === OTHER_SERIES_KEY
      ctx.globalAlpha = alpha
      ctx.fillStyle = series.color
      ctx.beginPath()
      series.points.forEach(point => {
        traceMarker(ctx, series.shape, xScale(point.x), yScale(point.y), MARKER_RADIUS)
      })
      ctx.fill()
      ctx.strokeStyle = isOther ? axisColors.text : axisColors.card
      ctx.globalAlpha = isOther ? alpha * OTHER_OUTLINE_ALPHA : alpha
      ctx.stroke()
    })
    ctx.globalAlpha = 1

    ctx.restore()

    // Draw axes using D3 (on SVG overlay for crisp text)
    const container = canvas.parentElement
    if (!container) return

    // Remove existing SVG if any
    select(container).select('svg.axis-overlay').remove()

    const axisSvg = select(container)
      .append('svg')
      .attr('class', 'axis-overlay')
      .style('position', 'absolute')
      .style('top', '0')
      .style('left', '0')
      .style('pointer-events', 'none')
      .style('z-index', '1')

    const axisDpr = window.devicePixelRatio || 1
    axisSvg.attr('width', canvas.width / axisDpr).attr('height', canvas.height / axisDpr)

      // X-axis
      // The canvas draws the gridlines beneath the marks; the axes draw only short ticks, so no
      // line crosses a mark.
      const xAxis = axisBottom(xScale)
        .ticks(10)
        .tickFormat((value: Date | { valueOf(): number }) => formatTimelineTick(new Date(value.valueOf())))
        .tickSize(4)
        .tickSizeOuter(0)

    const xAxisG = axisSvg.append('g')
      .attr('class', 'x-axis')
      .attr('transform', `translate(${margin.left},${height + margin.top})`)
      .call(xAxis)

    xAxisG.selectAll('text')
      .style('fill', axisColors.text)
      .style('font-size', '12px')
      .attr('transform', 'rotate(-45)')
      .attr('text-anchor', 'end')
      .attr('dx', '-0.5em')
      .attr('dy', '0.5em')

    xAxisG.selectAll('line, path')
      .style('stroke', axisColors.border)
      .style('stroke-width', '1')

    xAxisG.append('text')
      .attr('x', width / 2)
      .attr('y', 62)
      .attr('fill', axisColors.text)
      .style('font-size', '14px')
      .style('text-anchor', 'middle')
      .text('Collection Date')

      // Y-axis
      const yAxis = axisLeft(yScale)
        .tickValues(filteredSubjects.map((_, i) => i))
        .tickFormat((_d: any, i: number) => yAxisLabels[i] || '')
        .tickSize(4)
        .tickSizeOuter(0)

    const yAxisG = axisSvg.append('g')
      .attr('class', 'y-axis')
      .attr('transform', `translate(${margin.left},${margin.top})`)
      .call(yAxis)

    yAxisG.selectAll('text')
      .style('fill', axisColors.text)
      .style('font-size', '12px')

    yAxisG.selectAll('line, path')
      .style('stroke', axisColors.border)
      .style('stroke-width', '1')

    yAxisG.append('text')
      .attr('transform', 'rotate(-90)')
      .attr('y', -80)
      .attr('x', -height / 2)
      .attr('fill', axisColors.text)
      .style('font-size', '14px')
      .style('text-anchor', 'middle')
      .text('Subject')
  }, [theme, allPoints, dateRange, filteredSubjects, yAxisLabels, seriesData, activeHighlightedSeries])

  // The specimen under the pointer, or null. A highlighted type's marks are drawn over the dimmed
  // ones, so where marks overlap the highlighted one is picked.
  const findPointAt = useCallback((event: MouseEvent): ScatterDataPoint | null => {
    const canvas = canvasRef.current
    if (!canvas || !dateRange || allPoints.length === 0) return null

    const rect = canvas.getBoundingClientRect()
    const mouseX = event.clientX - rect.left
    const mouseY = event.clientY - rect.top

    const dpr = window.devicePixelRatio || 1
    const margin = { top: 10, right: 20, bottom: 140, left: 120 } // Increased bottom margin for legend
    const canvasWidth = canvas.width / dpr
    const canvasHeight = canvas.height / dpr
    const width = canvasWidth - margin.left - margin.right
    const height = canvasHeight - margin.top - margin.bottom

    if (mouseX < margin.left || mouseX > canvasWidth - margin.right ||
        mouseY < margin.top || mouseY > canvasHeight - margin.bottom) {
      return null
    }

    // Transform to data coordinates
    const xScale = scaleLinear()
      .domain([dateRange.min, dateRange.max])
      .range([0, width])
    const yScale = scaleLinear()
      .domain([-0.5, Math.max(0, filteredSubjects.length - 0.5)])
      .range([height, 0])

    const dataX = xScale.invert(mouseX - margin.left)
    const dataY = yScale.invert(mouseY - margin.top)

    const hitRadiusX = ((dateRange.max - dateRange.min) / width) * 10
    const hitRadiusY = ((filteredSubjects.length) / height) * 10

    let nearestPoint: ScatterDataPoint | null = null
    let bestScore = Infinity

    // Search nearby cells in spatial index
    const cellX = Math.floor(dataX / 1000000000)
    const cellY = Math.floor(dataY)

    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const points = spatialIndex.get(`${cellX + dx},${cellY + dy}`) || []
        points.forEach((point: ScatterDataPoint) => {
          const normalizedDist = Math.sqrt(
            ((point.x - dataX) / hitRadiusX) ** 2 + ((point.y - dataY) / hitRadiusY) ** 2
          )
          if (normalizedDist >= 1) return
          const seriesKey = specimenTypeStyles.get(point.specimenTypeName)?.seriesKey ?? OTHER_SERIES_KEY
          const dimmed = activeHighlightedSeries !== null && seriesKey !== activeHighlightedSeries
          const score = normalizedDist + (dimmed ? 1 : 0)
          if (score < bestScore) {
            bestScore = score
            nearestPoint = point
          }
        })
      }
    }
    return nearestPoint
  }, [allPoints.length, dateRange, filteredSubjects, spatialIndex, specimenTypeStyles, activeHighlightedSeries])

  // Handle mouse move for tooltip
  const handleMouseMove = useCallback((event: MouseEvent) => {
    const point = findPointAt(event)
    setTooltip(point ? { point, x: event.clientX, y: event.clientY } : null)
  }, [findPointAt])

  // Handle click
  const handleClick = useCallback((event: MouseEvent) => {
    const point = findPointAt(event)
    if (point) navigate(`/specimens/${point.specimenId}`)
  }, [findPointAt, navigate])

  // Set up canvas and event listeners
  useEffect(() => {
    const canvas = canvasRef.current
    const container = containerRef.current
    if (!canvas || !container) return

    const updateCanvasSize = () => {
      const rect = container.getBoundingClientRect()
      const dpr = window.devicePixelRatio || 1
      const height = Math.max(400, filteredSubjects.length * 10 + 100)
      canvas.width = rect.width * dpr
      canvas.height = height * dpr
      canvas.style.width = `${rect.width}px`
      canvas.style.height = `${height}px`
      
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.scale(dpr, dpr)
      }
      
      drawChart()
    }

    updateCanvasSize()
    const resizeObserver = new ResizeObserver(updateCanvasSize)
    resizeObserver.observe(container)
    
    const handleMouseLeave = () => setTooltip(null)
    canvas.addEventListener('mousemove', handleMouseMove)
    canvas.addEventListener('mouseleave', handleMouseLeave)
    canvas.addEventListener('click', handleClick)

    return () => {
      resizeObserver.disconnect()
      canvas.removeEventListener('mousemove', handleMouseMove)
      canvas.removeEventListener('mouseleave', handleMouseLeave)
      canvas.removeEventListener('click', handleClick)
      // Clean up SVG overlay
      select(container).select('svg.axis-overlay').remove()
    }
  }, [drawChart, handleMouseMove, handleClick, filteredSubjects.length])

  if (allPoints.length === 0) {
    return (
      <div className="bg-app-card rounded-lg shadow p-6">
        <div className="mb-4">
          <h3 className="text-lg font-semibold text-app-text">Collection Timeline</h3>
          <p className="text-sm text-app-text-muted mt-1">
            Each dot represents a specimen. Click to view details.
          </p>
        </div>
        <div className="mb-4 flex gap-4 items-end">
          <div>
            <label className="block text-sm font-medium text-app-text mb-1">
              From Date
            </label>
            <input
              type="date"
              value={minDate}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setMinDate(e.target.value)}
              className="px-3 py-2 border border-app-border rounded-lg focus:ring-2 focus:ring-app-accent focus:border-app-accent"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-app-text mb-1">
              To Date
            </label>
            <input
              type="date"
              value={maxDate}
              max={maxAvailableDate}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) => setMaxDate(e.target.value)}
              className="px-3 py-2 border border-app-border rounded-lg focus:ring-2 focus:ring-app-accent focus:border-app-accent"
            />
          </div>
          <button
            onClick={reset}
            className="px-4 py-2 text-sm text-app-text bg-app-surface rounded-lg hover:bg-app-surface/80 transition-colors"
          >
            Reset
          </button>
        </div>
        <div className="flex items-center justify-center h-64 text-app-text-muted">
          No collection data available in the selected date range
        </div>
      </div>
    )
  }

  return (
    <div className="bg-app-card rounded-lg shadow p-6">
      <div className="mb-4">
        <h3 className="text-lg font-semibold text-app-text">Collection Timeline</h3>
        <p className="text-sm text-app-text-muted mt-1">
          Each mark is a specimen; click one to view it. Pick a specimen type in the legend to highlight it.
        </p>
      </div>

      {/* Date Filter Controls */}
      <DateFilterControls
        maxAvailableDate={maxAvailableDate}
        showCount={true}
        filteredCount={allPoints.length}
        totalCount={data.subjects.reduce((sum, s) => sum + s.specimens.length, 0)}
      />

      <div 
        ref={containerRef}
        className="overflow-x-auto relative"
        style={{ position: 'relative' }}
      >
        <canvas
          ref={canvasRef}
          style={{ 
            display: 'block',
            cursor: 'pointer',
          }}
        />
        {/* Legend: picking a specimen type highlights its points */}
        <div
          role="group"
          aria-label="Highlight a specimen type"
          className="absolute flex flex-wrap gap-x-3 gap-y-1 justify-center"
          style={{
            // Spans the plot area, inside the canvas's left and right margins
            bottom: '10px',
            left: '120px',
            right: '20px',
          }}
        >
          {seriesData.map(series => (
            <button
              key={series.key}
              type="button"
              aria-pressed={activeHighlightedSeries === series.key}
              title={series.key === OTHER_SERIES_KEY ? series.typeNames.join(', ') : undefined}
              onClick={() => setHighlightedSeries(activeHighlightedSeries === series.key ? null : series.key)}
              className={`flex items-center gap-1.5 rounded px-1.5 py-0.5 text-xs hover:bg-app-surface focus:outline-none focus-visible:ring-2 focus-visible:ring-app-accent ${
                activeHighlightedSeries === series.key
                  ? 'bg-app-accent-muted text-app-accent-on-tint'
                  : activeHighlightedSeries !== null
                    ? 'text-app-text-muted opacity-50'
                    : 'text-app-text-muted'
              }`}
            >
              <MarkerSwatch shape={series.shape} color={series.color} />
              <span>{series.label}</span>
            </button>
          ))}
        </div>
        {/* Tooltip */}
        {tooltip && (
          <div
            className="bg-app-card p-3 border border-app-border rounded-lg shadow-lg pointer-events-none z-50 fixed"
            style={{
              left: `${tooltip.x}px`,
              top: `${tooltip.y}px`,
              transform: 'translate(-50%, -100%)',
              marginTop: '-8px',
              maxWidth: '200px',
            }}
          >
            <p className="font-semibold text-app-text">{tooltip.point.subjectName}</p>
            <p className="text-sm text-app-text-muted">{tooltip.point.specimenTypeName}</p>
            <p className="text-xs text-app-text-muted">
              {formatDate(tooltip.point.collectionDate)}
            </p>
            <p className="text-xs text-app-text-muted mt-1">Click to view specimen</p>
          </div>
        )}
      </div>
    </div>
  )
}
