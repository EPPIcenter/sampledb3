import { useState, useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { FilterChip, SegmentedControl } from '@eppicenter/ui/react'
import type { StatisticsData } from '../lib/api/statistics'
import {
  CUSTODY_FILTER_OPTIONS,
  custodyFilterChipValue,
  custodyFilterToMode,
  custodyModeToFilter,
  type CustodyFilterMode,
} from '../lib/custody'
import StatisticsFilter, { type StatisticsFilters } from '../components/StatisticsFilter'
import StatCard from '../components/StatCard'
import StatChart from '../components/StatChart'
import { CONTAINER_TYPES } from '../lib/container-types'
import { SOURCE_TYPE_ORDER, seriesIndexes } from '../lib/chart-series'
import { SkeletonCard } from '../ui'
import { useStatistics } from '../hooks/useStatistics'
import { PageError, fromQuery, getQueryErrorMessage } from '../ui'
import '../styles/statistics.css'
import { toLocalDateString, parseDisplayDate, displayDateTime } from '../lib/date-utils'

type BinSize = 'day' | 'week' | 'month' | 'quarter' | 'year'

/** Time-range presets for histogram minimum date (client-side). */
const TIME_PRESETS = [
  { label: 'Last 30 days', getMinDate: () => formatDateOffset(30) },
  { label: 'Last 6 months', getMinDate: () => formatDateOffset(180) },
  { label: 'This year', getMinDate: () => {
    const d = new Date()
    return `${d.getFullYear()}-01-01`
  }},
  { label: 'All time', getMinDate: () => '2000-01-01' },
] as const

function formatDateOffset(daysAgo: number): string {
  const d = new Date()
  d.setDate(d.getDate() - daysAgo)
  return toLocalDateString(d)
}

interface FilterChipItem {
  key: keyof StatisticsFilters
  label: string
  value: string
}

/** One chip per applied filter: the filter's name and what it is set to. */
function buildFilterChips(f: StatisticsFilters): FilterChipItem[] {
  const chips: FilterChipItem[] = []
  if (f.study) chips.push({ key: 'study', label: 'Study', value: f.study })
  if (f.sourceType) {
    const label = { subject: 'Subject', control: 'Control', reagent: 'Reagent', cell_line: 'Cell Line', plasmid: 'Plasmid', standard: 'Standard' }[f.sourceType] ?? f.sourceType
    chips.push({ key: 'sourceType', label: 'Source', value: label })
  }
  if (f.specimenTypeId) chips.push({ key: 'specimenTypeId', label: 'Specimen type', value: f.specimenTypeId })
  if (f.containerType) {
    const label = { micronix_tube: 'Micronix Tube', cryovial_tube: 'Cryovial Tube', paper: 'Paper', static_well: 'Static Well' }[f.containerType] ?? f.containerType
    chips.push({ key: 'containerType', label: 'Container', value: label })
  }
  if (f.tagIds?.length) chips.push({ key: 'tagIds', label: 'Tags', value: `${f.tagIds.length} selected` })
  const custodyChip = custodyFilterChipValue(f.custody)
  if (custodyChip) chips.push({ key: 'custody', label: 'Custody', value: custodyChip })
  if (f.collectionDateFrom) chips.push({ key: 'collectionDateFrom', label: 'Collection from', value: f.collectionDateFrom })
  if (f.collectionDateTo) chips.push({ key: 'collectionDateTo', label: 'Collection to', value: f.collectionDateTo })
  if (f.createdFrom) chips.push({ key: 'createdFrom', label: 'Specimen created from', value: f.createdFrom })
  if (f.createdTo) chips.push({ key: 'createdTo', label: 'Specimen created to', value: f.createdTo })
  if (f.locationId || (f.locationSelections?.length ?? 0) > 0) {
    const name = f.locationSelections?.[0]?.name ?? `Location ${f.locationId ?? ''}`
    chips.push({ key: 'locationId', label: 'Location', value: name })
  }
  return chips
}

export default function Statistics() {
  const [filters, setFilters] = useState<StatisticsFilters>({})
  const [appliedFilters, setAppliedFilters] = useState<StatisticsFilters>({})
  const statisticsQuery = useStatistics(appliedFilters)
  const data = (statisticsQuery.data as StatisticsData | undefined) ?? null
  const pageStatus = fromQuery(statisticsQuery, {
    isEmpty: statisticsQuery.isSuccess && data !== null && data.specimens.total === 0,
  })
  const [searchParams, setSearchParams] = useSearchParams()
  const binParam = searchParams.get('bin')
  const binSize: BinSize =
    binParam === 'week' || binParam === 'month' || binParam === 'quarter' || binParam === 'year'
      ? binParam
      : 'day'
  const histogramMinDate = searchParams.get('minDate') ?? '2000-01-01'

  const setBinSize = (size: BinSize) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      next.set('bin', size)
      return next
    })
  }

  const setHistogramMinDate = (date: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev)
      next.set('minDate', date)
      return next
    })
  }

  const handleFilterSubmit = (newFilters: StatisticsFilters) => {
    setAppliedFilters(newFilters)
  }

  const handleCustodyChange = (mode: CustodyFilterMode) => {
    const custody = custodyModeToFilter(mode)
    const next: StatisticsFilters = { ...appliedFilters }
    if (custody) {
      next.custody = custody
    } else {
      delete next.custody
    }
    setFilters(next)
    setAppliedFilters(next)
  }

  const handleRemoveFilter = (key: keyof StatisticsFilters) => {
    const next = { ...appliedFilters }
    if (key === 'locationId') {
      delete next.locationId
      delete next.locationSelections
    } else {
      delete next[key]
    }
    setFilters(next)
    setAppliedFilters(next)
  }

  const hasActiveFilters = Object.keys(appliedFilters).length > 0
  const filterChips = useMemo(() => buildFilterChips(appliedFilters), [appliedFilters])
  const isEmptyWithFilters = data !== null && data.specimens.total === 0 && hasActiveFilters

  /** Section one-liners derived from current data. */
  const specimenSummary = useMemo(() => {
    if (!data) return ''
    const n = data.specimens.total
    const studies = Object.keys(data.specimens.byStudy).length
    const specimenTypeEntries = Object.entries(data.specimens.bySpecimenType).sort((a, b) => b[1] - a[1])
    const topType = specimenTypeEntries.length > 0 ? specimenTypeEntries[0][0] : '—'
    return `${n.toLocaleString()} specimens across ${studies} studies; top type: ${topType}`
  }, [data])
  const containerSummary = useMemo(() => {
    if (!data) return ''
    const n = data.containers.total
    const types = Object.keys(data.containers.byType).length
    const avg = data.containers.averagePerSpecimen.toFixed(1)
    return `${n.toLocaleString()} containers across ${types} types; avg ${avg} per specimen`
  }, [data])
  const storageSummary = useMemo(() => {
    if (!data) return ''
    const n = data.storage.byLocation.length
    const locs = data.storage.byLocation
    const firstLoc = locs.length > 0 ? locs[0].location : '—'
    const topName = firstLoc.length > 25 ? firstLoc.slice(0, 25) + '…' : firstLoc
    return `${n} locations; top: ${topName}`
  }, [data])

  // Transform data for charts
  const sourceTypeChartData = useMemo(() => {
    if (!data) return []
    const indexes = seriesIndexes(Object.keys(data.specimens.bySourceType), SOURCE_TYPE_ORDER)
    return Object.entries(data.specimens.bySourceType).map(([name, value]) => ({
      name: name.charAt(0).toUpperCase() + name.slice(1).replace('_', ' '),
      value,
      seriesIndex: indexes.get(name),
    }))
  }, [data])

  const specimenTypeChartData = useMemo(() => {
    if (!data) return []
    return Object.entries(data.specimens.bySpecimenType)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([name, value]) => ({ name, value }))
  }, [data])

  const studyChartData = useMemo(() => {
    if (!data) return []
    return Object.entries(data.specimens.byStudy)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([name, value]) => ({ name, value }))
  }, [data])

  const containerTypeChartData = useMemo(() => {
    if (!data) return []
    const indexes = seriesIndexes(
      Object.keys(data.containers.byType),
      CONTAINER_TYPES.map((t) => t.value),
    )
    return Object.entries(data.containers.byType).map(([name, value]) => ({
      name: name.replace('_', ' ').replace(/\b\w/g, l => l.toUpperCase()),
      value,
      seriesIndex: indexes.get(name),
    }))
  }, [data])

  const containerTagChartData = useMemo(() => {
    if (!data) return []
    return Object.entries(data.containers.byTags)
      .sort((a, b) => b[1] - a[1])
      .map(([name, value]) => ({ name, value }))
  }, [data])

  // Helper function to get bin key for a date based on bin size
  const getBinKey = (dateString: string, size: BinSize): string => {
    const date = parseDisplayDate(dateString)
    const year = date.getFullYear()
    const month = date.getMonth() + 1
    const day = date.getDate()
    
    switch (size) {
      case 'day':
        return dateString
      case 'week': {
        // Get week number (ISO week)
        const d = new Date(Date.UTC(year, month - 1, day))
        d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7))
        const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
        const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7)
        return `${year}-W${String(weekNo).padStart(2, '0')}`
      }
      case 'month':
        return `${year}-${String(month).padStart(2, '0')}`
      case 'quarter': {
        const quarter = Math.floor((month - 1) / 3) + 1
        return `${year}-Q${quarter}`
      }
      case 'year':
        return String(year)
      default:
        return dateString
    }
  }

  // Helper function to format bin key for display
  const formatBinKey = (key: string, size: BinSize): string => {
    switch (size) {
      case 'day': {
        const date = parseDisplayDate(key)
        return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      }
      case 'week': {
        const [year, week] = key.split('-W')
        return `${year} Week ${week}`
      }
      case 'month': {
        const [year, month] = key.split('-')
        const date = new Date(parseInt(year), parseInt(month) - 1, 1)
        return date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
      }
      case 'quarter':
        return key.replace('-Q', ' Q')
      case 'year':
        return key
      default:
        return key
    }
  }

  const collectionTimelineData = useMemo(() => {
    if (!data) return []
    const minTimestamp = histogramMinDate ? displayDateTime(histogramMinDate) : 0
    const grouped = data.specimens.collectionTimeline
      .filter(({ date }) => {
        const dateTimestamp = displayDateTime(date)
        return dateTimestamp >= minTimestamp
      })
      .reduce((acc, { date, count }) => {
        const binKey = getBinKey(date, binSize)
        const existing = acc.find(x => x.date === binKey)
        if (existing) {
          existing.count += count
        } else {
          acc.push({ date: binKey, count })
        }
        return acc
      }, [] as Array<{ date: string; count: number }>)
      .sort((a, b) => a.date.localeCompare(b.date))

    return grouped.map(({ date, count }) => ({
      name: formatBinKey(date, binSize),
      value: count,
    }))
  }, [data, binSize, histogramMinDate])

  const creationTimelineData = useMemo(() => {
    if (!data) return []
    const minTimestamp = histogramMinDate ? displayDateTime(histogramMinDate) : 0
    const grouped = data.specimens.creationTimeline
      .filter(({ date }) => {
        const dateTimestamp = displayDateTime(date)
        return dateTimestamp >= minTimestamp
      })
      .reduce((acc, { date, count }) => {
        const binKey = getBinKey(date, binSize)
        const existing = acc.find(x => x.date === binKey)
        if (existing) {
          existing.count += count
        } else {
          acc.push({ date: binKey, count })
        }
        return acc
      }, [] as Array<{ date: string; count: number }>)
      .sort((a, b) => a.date.localeCompare(b.date))

    return grouped.map(({ date, count }) => ({
      name: formatBinKey(date, binSize),
      value: count,
    }))
  }, [data, binSize, histogramMinDate])

  const locationChartData = useMemo(() => {
    if (!data) return []
    return data.storage.byLocation.slice(0, 10).map(({ location, count }) => ({
      // StatChart shortens long names on the axis; the tooltip shows them whole.
      name: location,
      value: count,
    }))
  }, [data])

  const byRootLocationChartData = useMemo(() => {
    if (!data) return []
    // Root Locations have no fixed list here; alphabetical order keeps each one's colour while the set holds.
    const names = Object.keys(data.storage.byRootLocation).sort((a, b) => a.localeCompare(b))
    const indexes = seriesIndexes(names, names)
    return names.map((name) => ({
      name,
      value: data.storage.byRootLocation[name],
      seriesIndex: indexes.get(name),
    }))
  }, [data])

  if (pageStatus === 'loading' && !data) {
    return (
      <div className="statistics-page relative z-10 min-h-full">
        <div className="container mx-auto px-4 py-8 relative z-10">
          <div className="mb-6">
            <div className="statistics-skeleton h-9 w-64 rounded animate-pulse" />
            <div className="statistics-skeleton mt-2 h-5 w-96 rounded animate-pulse" />
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
            {Array.from({ length: 4 }).map((_, i) => (
              <SkeletonCard key={i} height="h-24" className="statistics-card border border-app-border" />
            ))}
          </div>
          <div className="text-center py-8" style={{ color: 'rgb(var(--app-text-muted))' }}>
            Loading statistics…
          </div>
        </div>
      </div>
    )
  }

  if (pageStatus === 'error') {
    return (
      <div className="statistics-page relative z-10 min-h-full">
        <div className="container mx-auto px-4 py-8 relative z-10">
          <div className="mb-6">
            <h1 className="text-3xl font-bold">Statistics & Analytics</h1>
            <p className="mt-1" style={{ color: 'rgb(var(--app-text-muted))' }}>
              Comprehensive statistics about specimens, containers, and storage utilization
            </p>
          </div>
          <PageError
            title="Could not load statistics"
            message={getQueryErrorMessage(statisticsQuery.error, 'Failed to load statistics')}
            onRetry={() => void statisticsQuery.refetch()}
          />
        </div>
      </div>
    )
  }

  if (!data) {
    return null
  }

  return (
    <div className="statistics-page relative z-10 min-h-full">
      <div className="container mx-auto px-4 py-8 relative z-10">
        {/* Hero */}
        <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-3xl font-bold">Statistics & Analytics</h1>
            <p className="mt-1" style={{ color: 'rgb(var(--app-text-muted))' }}>
              Comprehensive statistics about specimens, containers, and storage utilization
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium" style={{ color: 'rgb(var(--app-text-muted))' }}>
              Custody
            </span>
            <SegmentedControl
              size="sm"
              label="Custody status"
              value={custodyFilterToMode(appliedFilters.custody)}
              onChange={handleCustodyChange}
              options={CUSTODY_FILTER_OPTIONS}
            />
          </div>
        </div>

        <StatisticsFilter
          filters={appliedFilters}
          onChange={setFilters}
          onSubmit={handleFilterSubmit}
          isLoading={statisticsQuery.isFetching}
          className="statistics-card mb-6"
        />

        {/* Filter chips */}
        {filterChips.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 mb-4">
            {filterChips.map(({ key, label, value }) => (
              <FilterChip
                key={key}
                label={label}
                value={value}
                active
                onRemove={() => handleRemoveFilter(key)}
              />
            ))}
            <button
              type="button"
              onClick={() => {
                setFilters({})
                setAppliedFilters({})
              }}
              className="statistics-link text-sm"
            >
              Clear all
            </button>
          </div>
        )}

        {/* Loading overlay when refreshing with data */}
        {statisticsQuery.isFetching && (
          <div className="mb-6 p-4 rounded-lg flex items-center gap-3 border" style={{ backgroundColor: 'rgb(var(--app-accent-muted))', borderColor: 'rgb(var(--app-accent) / 0.3)' }}>
            <svg className="animate-spin h-5 w-5 flex-shrink-0" style={{ color: 'rgb(var(--app-accent-hover))' }} fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
            </svg>
            <span className="font-medium" style={{ color: 'rgb(var(--app-accent-hover))' }}>Updating statistics…</span>
          </div>
        )}

        {/* Unified empty state */}
        {isEmptyWithFilters && (
          <div className="statistics-card p-6 mb-8 text-center">
            <p className="text-lg font-medium mb-2" style={{ color: 'rgb(var(--app-text))' }}>
              No data for this filter combination
            </p>
            <p className="text-sm mb-4" style={{ color: 'rgb(var(--app-text-muted))' }}>
              Try broadening or clearing filters to see statistics.
            </p>
            <button
              type="button"
              onClick={() => {
                setFilters({})
                setAppliedFilters({})
              }}
              className="statistics-btn-primary px-4 py-2 rounded-lg text-sm"
            >
              Clear filters
            </button>
          </div>
        )}

        {/* Summary Cards */}
        {!isEmptyWithFilters && (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
              <StatCard
                title="Total Specimens"
                value={data.specimens.total}
                subtitle={`Across ${Object.keys(data.specimens.byStudy).length} studies`}
                className="statistics-card p-6"
              />
              <StatCard
                title="Total Containers"
                value={data.containers.total}
                subtitle={`Avg ${data.containers.averagePerSpecimen.toFixed(2)} per specimen`}
                className="statistics-card p-6"
              />
              <StatCard
                title="Storage Locations"
                value={data.storage.byLocation.length}
                subtitle="Active storage locations"
                className="statistics-card p-6"
              />
              <StatCard
                title="Container Types"
                value={Object.keys(data.containers.byType).length}
                subtitle="Different container types in use"
                className="statistics-card p-6"
              />
            </div>

            {/* Timeline chart display: bin/date apply only to Collection and Creation timeline charts */}
            <div className="statistics-card p-4 mb-8">
              <h3 className="text-sm font-semibold mb-1" style={{ color: 'rgb(var(--app-text))' }}>
                Timeline chart display
              </h3>
              <p className="text-sm mb-4" style={{ color: 'rgb(var(--app-text-muted))' }}>
                Bin size and date range apply only to the Collection Timeline and Creation Timeline charts below.
              </p>
              <div className="flex flex-wrap items-center gap-4 md:gap-6">
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium" style={{ color: 'rgb(var(--app-text))' }}>
                    Bin size:
                  </label>
                  <select
                    value={binSize}
                    onChange={(e) => setBinSize(e.target.value as BinSize)}
                    className="px-3 py-2 rounded-lg border text-sm focus:ring-2 focus:ring-offset-0"
                    style={{ borderColor: 'rgb(var(--app-border))', outlineColor: 'rgb(var(--app-accent))' }}
                  >
                    <option value="day">Daily</option>
                    <option value="week">Weekly</option>
                    <option value="month">Monthly</option>
                    <option value="quarter">Quarterly</option>
                    <option value="year">Yearly</option>
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <label className="text-sm font-medium" style={{ color: 'rgb(var(--app-text))' }}>
                    Min date:
                  </label>
                  <input
                    type="date"
                    value={histogramMinDate}
                    onChange={(e) => setHistogramMinDate(e.target.value)}
                    className="px-3 py-2 rounded-lg border text-sm focus:ring-2 focus:ring-offset-0"
                    style={{ borderColor: 'rgb(var(--app-border))', outlineColor: 'rgb(var(--app-accent))' }}
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {TIME_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => setHistogramMinDate(preset.getMinDate())}
                      className="statistics-link text-sm px-2 py-1 rounded hover:underline"
                    >
                      {preset.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => setHistogramMinDate('2000-01-01')}
                    className="text-sm px-3 py-1.5 rounded border transition-colors hover:bg-app-surface"
                    style={{ borderColor: 'rgb(var(--app-border))', color: 'rgb(var(--app-text-muted))' }}
                  >
                    Reset
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {/* Specimen Statistics */}
        {!isEmptyWithFilters && (
          <div className="mb-8">
            <h2 className="statistics-section-title mb-1">Specimen Overview</h2>
            <p className="text-sm mb-4" style={{ color: 'rgb(var(--app-text-muted))' }}>{specimenSummary}</p>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <StatChart
                type="pie"
                data={sourceTypeChartData}
                title="Specimens by Source Type"
                showPercentageList={true}
                cardClassName="statistics-card p-6"
              />
              <StatChart
                type="bar"
                data={specimenTypeChartData}
                title="Top Specimen Types"
                cardClassName="statistics-card p-6"
              />
              <StatChart
                type="bar"
                data={studyChartData}
                title="Specimens by Study"
                cardClassName="statistics-card p-6"
              />
              <StatChart
                type="bar"
                data={collectionTimelineData}
                title="Collection Timeline"
                orientation="vertical"
                xKey="name"
                yKey="value"
                cardClassName="statistics-card p-6"
              />
            </div>
          </div>
        )}

        {/* Container Statistics */}
        {!isEmptyWithFilters && (
          <div className="mb-8">
            <h2 className="statistics-section-title mb-1">Container Overview</h2>
            <p className="text-sm mb-4" style={{ color: 'rgb(var(--app-text-muted))' }}>{containerSummary}</p>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <StatChart
                type="pie"
                data={containerTypeChartData}
                title="Containers by Type"
                showPercentageList={true}
                cardClassName="statistics-card p-6"
              />
              <StatChart
                type="bar"
                data={containerTagChartData}
                title="Containers by Tags"
                cardClassName="statistics-card p-6"
              />
              <StatChart
                type="bar"
                data={creationTimelineData}
                title="Creation Timeline"
                orientation="vertical"
                xKey="name"
                yKey="value"
                cardClassName="statistics-card p-6"
              />
            </div>
          </div>
        )}

        {/* Storage Statistics */}
        {!isEmptyWithFilters && (
          <div className="mb-8">
            <h2 className="statistics-section-title mb-1">Storage Utilization</h2>
            <p className="text-sm mb-4" style={{ color: 'rgb(var(--app-text-muted))' }}>{storageSummary}</p>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <StatChart
                type="bar"
                data={locationChartData}
                title="Top Storage Locations"
                cardClassName="statistics-card p-6"
              />
              <StatChart
                type="pie"
                data={byRootLocationChartData}
                title="Containers by Root Location"
                showPercentageList={true}
                cardClassName="statistics-card p-6"
              />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

