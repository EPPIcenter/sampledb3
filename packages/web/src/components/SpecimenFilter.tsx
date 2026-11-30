import { useState, useEffect, useMemo, useRef } from 'react'
import { studiesApi } from '../lib/api/studies';
import type { Study } from '../lib/api/studies';
import { specimenTypesApi } from '../lib/api/reference-data';
import type { SpecimenType } from '../lib/api/types';
import { Modal } from '../ui'

export interface SpecimenFilters {
  study?: string
  sourceType?: string
  specimenTypeId?: string
  collectionDateFrom?: string
  collectionDateTo?: string
  createdFrom?: string
  createdTo?: string
  search?: string
}

interface SpecimenFilterProps {
  /** The applied filters. */
  filters: SpecimenFilters
  /**
   * Search text applies once typing pauses for `SPECIMEN_SEARCH_DEBOUNCE_MS`, so a search sends
   * one request instead of one per keystroke; other filter edits wait for Apply.
   */
  onSearchChange: (search: string | undefined) => void
  /** Apply the edited filters (Apply, Enter in search, or Clear). */
  onSubmit: (filters: SpecimenFilters) => void
  isLoading?: boolean
}

const FILTER_KEYS: Array<keyof SpecimenFilters> = [
  'study',
  'sourceType',
  'specimenTypeId',
  'collectionDateFrom',
  'collectionDateTo',
  'createdFrom',
  'createdTo',
  'search',
]

function sameFilters(a: SpecimenFilters, b: SpecimenFilters, ignore?: keyof SpecimenFilters): boolean {
  return FILTER_KEYS.every((key) => key === ignore || (a[key] || undefined) === (b[key] || undefined))
}

/** How long search typing must pause before the search applies. */
export const SPECIMEN_SEARCH_DEBOUNCE_MS = 300

const SOURCE_TYPES = [
  { value: '', label: 'All Sources' },
  { value: 'subject', label: 'Subject' },
  { value: 'control', label: 'Control' },
]

export default function SpecimenFilter({ filters, onSearchChange, onSubmit, isLoading = false }: SpecimenFilterProps) {
  const [localFilters, setLocalFilters] = useState<SpecimenFilters>(filters)
  const prevFiltersRef = useRef<SpecimenFilters>(filters)
  const [studies, setStudies] = useState<Study[]>([])
  const [specimenTypes, setSpecimenTypes] = useState<SpecimenType[]>([])
  const [loading, setLoading] = useState(false)
  const [studyPickerOpen, setStudyPickerOpen] = useState(false)
  const [studySearch, setStudySearch] = useState('')
  const [studyLoading, setStudyLoading] = useState(false)

  // Sync local filters when the applied filters change (during render to avoid extra pass).
  // A live search edit changes only `search`, so unapplied edits to the other filters survive it.
  if (filters !== prevFiltersRef.current) {
    const searchOnly = sameFilters(filters, prevFiltersRef.current, 'search')
    prevFiltersRef.current = filters
    setLocalFilters(searchOnly ? { ...localFilters, search: filters.search } : filters)
  }

  // Apply typed search text once typing pauses. Apply, Enter, Clear, or an outside change to the
  // applied search makes the two equal, which cancels a pending apply.
  const onSearchChangeRef = useRef(onSearchChange)
  useEffect(() => {
    onSearchChangeRef.current = onSearchChange
  })
  const typedSearch = localFilters.search || undefined
  const appliedSearch = filters.search || undefined
  useEffect(() => {
    if (typedSearch === appliedSearch) return
    const timer = setTimeout(() => onSearchChangeRef.current(typedSearch), SPECIMEN_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [typedSearch, appliedSearch])

  useEffect(() => {
    loadReferenceData()
  }, [])

  const loadReferenceData = async () => {
    try {
      setLoading(true)
      const [specimenTypesRes] = await Promise.all([
        specimenTypesApi.list().catch(() => ({ data: [] })),
      ])
      setSpecimenTypes(specimenTypesRes.data)
    } catch (error) {
      console.error('Failed to load reference data:', error)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (!studyPickerOpen) return
    let ignore = false
    const timeout = setTimeout(async () => {
      try {
        setStudyLoading(true)
        const response = await studiesApi.list(studySearch || undefined)
        if (!ignore) {
          setStudies(response.studies)
        }
      } catch (error) {
        if (!ignore) {
          console.error('Failed to load studies:', error)
        }
      } finally {
        if (!ignore) {
          setStudyLoading(false)
        }
      }
    }, 300)
    return () => {
      ignore = true
      clearTimeout(timeout)
    }
  }, [studySearch, studyPickerOpen])

  const loadStudies = async () => {
    try {
      setStudyLoading(true)
      const response = await studiesApi.list(studySearch || undefined)
      setStudies(response.studies)
    } catch (error) {
      console.error('Failed to load studies:', error)
    } finally {
      setStudyLoading(false)
    }
  }

  const selectedStudy = studies.find((s) => s.shortCode === localFilters.study)

  const updateFilter = (key: keyof SpecimenFilters, value: string) => {
    const newFilters = { ...localFilters }
    if (value === '') {
      delete newFilters[key]
    } else {
      newFilters[key] = value
    }
    setLocalFilters(newFilters)
  }

  const handleSubmit = () => {
    onSubmit(localFilters)
  }

  const clearFilters = () => {
    const emptyFilters: SpecimenFilters = {}
    setLocalFilters(emptyFilters)
    onSubmit(emptyFilters)
  }

  const activeFilterCount = Object.entries(localFilters).filter(([k, v]) => k !== 'search' && v !== undefined && v !== null && v !== '').length
  const hasActiveFilters = activeFilterCount > 0
  const hasChanges = !sameFilters(localFilters, filters)

  return (
    <div className="bg-app-card rounded-xl shadow-sm border border-app-border mb-6 overflow-hidden">
      <div className="p-6">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div className="flex items-center gap-3">
            <h2 className="text-lg font-semibold text-app-text">Filters</h2>
            {hasActiveFilters && (
              <span className="px-2.5 py-1 text-xs font-medium bg-app-accent-muted text-app-accent-on-tint rounded-full">
                {activeFilterCount}
              </span>
            )}
          </div>
          <div className="flex min-w-0 flex-1 items-center justify-end space-x-4">
            <div className="relative w-full sm:w-80">
              <input
                type="text"
                placeholder="Search subject, batch, or type..."
                aria-label="Search specimens"
                value={localFilters.search || ''}
                onChange={(e) => updateFilter('search', e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleSubmit()}
                className="form-input w-full pr-10 rounded-lg"
              />
              <button
                type="button"
                aria-label="Search"
                onClick={handleSubmit}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-app-text-muted hover:text-app-accent transition-colors"
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </button>
            </div>
            {hasActiveFilters && (
              <button
                onClick={clearFilters}
                className="text-sm text-app-accent hover:text-app-accent-hover font-medium transition-colors"
              >
                Clear all
              </button>
            )}
          </div>
        </div>

        <div className="space-y-4">
          {loading && (
            <div className="text-center py-4 text-app-text-muted">Loading filter options...</div>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {/* Study Filter - Searchable */}
            <div>
              <label htmlFor="filter-study" className="block text-sm font-medium mb-2 text-app-text-muted">
                Study
              </label>
              <div className="relative">
                <button
                  type="button"
                  id="filter-study"
                  onClick={() => {
                setStudyPickerOpen(true)
                void loadStudies()
              }}
                  className="w-full px-3 py-2 border border-app-border rounded-lg shadow-sm bg-app-card text-left text-app-text focus:outline-none focus:ring-2 focus:ring-app-accent focus:border-app-accent transition-colors hover:border-app-border/80"
                >
                  {selectedStudy ? (
                    <span className="block truncate">
                      {selectedStudy.shortCode} - {selectedStudy.title}
                    </span>
                  ) : (
                    <span className="text-app-text-muted">All Studies</span>
                  )}
                </button>
                {localFilters.study && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      updateFilter('study', '')
                    }}
                    aria-label="Clear study filter"
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-app-text-muted hover:text-app-text"
                  >
                    <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  </button>
                )}
              </div>

              <Modal
                isOpen={studyPickerOpen}
                onClose={() => setStudyPickerOpen(false)}
                title="Select Study"
                size="lg"
                panelClassName="border border-app-border"
                contentClassName="p-6"
              >
                        <div className="mb-4">
                          <input
                            type="text"
                            value={studySearch}
                            onChange={(e) => setStudySearch(e.target.value)}
                            placeholder="Search by title or short code…"
                            className="w-full form-input rounded-lg"
                            autoFocus
                          />
                        </div>

                        <div className="border border-app-border rounded-lg max-h-80 overflow-y-auto">
                          {studyLoading ? (
                            <div className="p-4 text-sm text-app-text-muted">Loading studies…</div>
                          ) : studies.length === 0 ? (
                            <div className="p-4 text-sm text-app-text-muted">No studies found.</div>
                          ) : (
                            <ul className="divide-y divide-app-border">
                              <li>
                                <button
                                  type="button"
                                  className="w-full px-4 py-3 text-left hover:bg-app-surface text-app-text"
                                  onClick={() => {
                                    updateFilter('study', '')
                                    setStudyPickerOpen(false)
                                    setStudySearch('')
                                  }}
                                >
                                  <p className="text-sm font-medium">All Studies</p>
                                  <p className="text-xs text-app-text-muted">Clear study filter</p>
                                </button>
                              </li>
                              {studies.map((study) => (
                                <li key={study.id}>
                                  <button
                                    type="button"
                                    className="w-full px-4 py-3 text-left hover:bg-app-surface text-app-text"
                                    onClick={() => {
                                      updateFilter('study', study.shortCode)
                                      setStudyPickerOpen(false)
                                      setStudySearch('')
                                    }}
                                  >
                                    <p className="text-sm font-medium">{study.title}</p>
                                    <p className="text-xs text-app-text-muted">{study.shortCode}</p>
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
              </Modal>
            </div>

            {/* Source Type Filter */}
            <div>
              <label htmlFor="filter-source-type" className="block text-sm font-medium mb-2 text-app-text-muted">
                Source Type
              </label>
              <select
                id="filter-source-type"
                value={localFilters.sourceType || ''}
                onChange={(e) => updateFilter('sourceType', e.target.value)}
                className="w-full form-select rounded-lg"
              >
                {SOURCE_TYPES.map((type) => (
                  <option key={type.value} value={type.value}>
                    {type.label}
                  </option>
                ))}
              </select>
            </div>

            {/* Specimen Type Filter */}
            <div>
              <label htmlFor="filter-specimen-type" className="block text-sm font-medium mb-2 text-app-text-muted">
                Specimen Type
              </label>
              <select
                id="filter-specimen-type"
                value={localFilters.specimenTypeId || ''}
                onChange={(e) => updateFilter('specimenTypeId', e.target.value)}
                className="w-full form-select rounded-lg"
              >
                <option value="">All Types</option>
                {specimenTypes.map((type) => (
                  <option key={type.id} value={type.id.toString()}>
                    {type.name}
                  </option>
                ))}
              </select>
            </div>

            {/* Collection Date Range */}
            <div>
              <label className="block text-sm font-medium mb-2 text-app-text-muted">
                Collection Date From
              </label>
              <input
                type="date"
                value={localFilters.collectionDateFrom || ''}
                onChange={(e) => updateFilter('collectionDateFrom', e.target.value)}
                className="w-full form-input rounded-lg"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-app-text-muted">
                Collection Date To
              </label>
              <input
                type="date"
                value={localFilters.collectionDateTo || ''}
                onChange={(e) => updateFilter('collectionDateTo', e.target.value)}
                className="w-full form-input rounded-lg"
              />
            </div>

            {/* Created Date Range */}
            <div>
              <label className="block text-sm font-medium mb-2 text-app-text-muted">
                Created Date From
              </label>
              <input
                type="date"
                value={localFilters.createdFrom || ''}
                onChange={(e) => updateFilter('createdFrom', e.target.value)}
                className="w-full form-input rounded-lg"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-2 text-app-text-muted">
                Created Date To
              </label>
              <input
                type="date"
                value={localFilters.createdTo || ''}
                onChange={(e) => updateFilter('createdTo', e.target.value)}
                className="w-full form-input rounded-lg"
              />
            </div>
          </div>

          <div className="flex items-center justify-end pt-4 border-t border-app-border space-x-3">
            <button
              type="button"
              onClick={clearFilters}
              className="subject-specimen-btn-secondary disabled:opacity-50"
              disabled={isLoading}
            >
              Clear All
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={isLoading || !hasChanges}
              className="subject-specimen-btn-primary disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            >
              {isLoading && (
                <svg className="animate-spin h-4 w-4" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                </svg>
              )}
              Apply Filters
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

