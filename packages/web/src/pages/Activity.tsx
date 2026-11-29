import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  ADMIN_ONLY_ACTIVITY_CATEGORIES,
  PUBLIC_ACTIVITY_CATEGORIES,
  type ActivityCategoryWire,
  type ActivityChannelWire,
  type ActivityEventWire,
} from '@sampledb/contract/wire'
import { useUser } from '../contexts/UserContext'
import { useToast } from '../contexts/ToastContext'
import { useActivityList, useRedactActivityEvent } from '../hooks/useActivity'
import { useFocusSearchOnSlash } from '../hooks/useHotkey'
import type { ActivityListParams } from '../lib/api/activity'
import {
  formatActivityActor,
  formatActivityCategoryLabel,
  formatActivitySentence,
  getActivityTargetUrl,
} from '../lib/activity-sentences'
import { formatDate, formatDateTime } from '../lib/date-utils'
import Pagination from '../components/Pagination'
import StudyFilterPicker, { type SelectedStudyOption } from '../components/StudyFilterPicker'
import {
  Button,
  EmptyState,
  Modal,
  PageError,
  SkeletonList,
  fromQuery,
  getQueryErrorMessage,
} from '../ui'

const PAGE_SIZE = 25

const CHANNEL_OPTIONS: ReadonlyArray<{ value: ActivityChannelWire; label: string }> = [
  { value: 'web', label: 'Web app' },
  { value: 'mcp', label: 'Connected app (MCP)' },
  { value: 'transfer', label: 'Transfer link' },
  { value: 'system', label: 'System' },
]

function getCategoryBadgeStyle(category: ActivityCategoryWire): string {
  switch (category) {
    case 'import':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200'
    case 'move':
      return 'bg-amber-50 text-amber-700 border-amber-200'
    case 'delete':
      return 'bg-rose-50 text-rose-700 border-rose-200'
    case 'reference':
      return 'bg-indigo-50 text-indigo-700 border-indigo-200'
    case 'security':
      return 'bg-red-50 text-red-700 border-red-200'
    case 'settings':
      return 'bg-purple-50 text-purple-700 border-purple-200'
    case 'connected_app':
      return 'bg-sky-50 text-sky-700 border-sky-200'
    case 'data':
      return 'bg-app-accent-muted text-app-accent-hover border-app-accent/30'
  }
}

export default function Activity() {
  const { isAdmin } = useUser()
  const toast = useToast()

  const [page, setPage] = useState(1)
  const [personInput, setPersonInput] = useState('')
  const [personFilter, setPersonFilter] = useState('')
  const [selectedStudy, setSelectedStudy] = useState<SelectedStudyOption | null>(null)
  const [category, setCategory] = useState<ActivityCategoryWire | ''>('')
  const [channel, setChannel] = useState<ActivityChannelWire | ''>('')
  const [appNameInput, setAppNameInput] = useState('')
  const [appNameFilter, setAppNameFilter] = useState('')
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [searchFilter, setSearchFilter] = useState('')

  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set())
  const [eventToRedact, setEventToRedact] = useState<ActivityEventWire | null>(null)

  const searchInputRef = useRef<HTMLInputElement>(null)
  useFocusSearchOnSlash(searchInputRef)

  // Debounce text inputs so typing doesn't fire a query on every keystroke, and reset
  // page only when the debounced filter actually applies.
  useEffect(() => {
    const nextPerson = personInput.trim()
    const nextApp = appNameInput.trim()
    const nextSearch = searchInput.trim()
    if (
      nextPerson === personFilter &&
      nextApp === appNameFilter &&
      nextSearch === searchFilter
    ) {
      return
    }
    const timer = setTimeout(() => {
      setPersonFilter(nextPerson)
      setAppNameFilter(nextApp)
      setSearchFilter(nextSearch)
      setPage(1)
    }, 150)
    return () => clearTimeout(timer)
  }, [personInput, appNameInput, searchInput, personFilter, appNameFilter, searchFilter])

  const categoryOptions: readonly ActivityCategoryWire[] = useMemo(
    () =>
      isAdmin
        ? [...PUBLIC_ACTIVITY_CATEGORIES, ...ADMIN_ONLY_ACTIVITY_CATEGORIES]
        : [...PUBLIC_ACTIVITY_CATEGORIES],
    [isAdmin],
  )

  const effectiveCategory: ActivityCategoryWire | '' =
    category && categoryOptions.includes(category) ? category : ''

  const listParams: ActivityListParams = useMemo(() => {
    const params: ActivityListParams = { page, limit: PAGE_SIZE }
    if (personFilter) params.actor = personFilter
    if (selectedStudy) params.studyId = selectedStudy.id
    if (effectiveCategory) params.category = effectiveCategory
    if (channel) params.channel = channel
    if (appNameFilter) params.connectedAppName = appNameFilter
    if (dateFrom) params.from = dateFrom
    if (dateTo) params.to = dateTo
    if (searchFilter) params.search = searchFilter
    return params
  }, [
    page,
    personFilter,
    selectedStudy,
    effectiveCategory,
    channel,
    appNameFilter,
    dateFrom,
    dateTo,
    searchFilter,
  ])

  const hasFilterInputs = Boolean(
    personInput.trim() ||
      selectedStudy ||
      effectiveCategory ||
      channel ||
      appNameInput.trim() ||
      dateFrom ||
      dateTo ||
      searchInput.trim(),
  )

  const hasAppliedFilters = Boolean(
    personFilter ||
      selectedStudy ||
      effectiveCategory ||
      channel ||
      appNameFilter ||
      dateFrom ||
      dateTo ||
      searchFilter,
  )

  const activityQuery = useActivityList(listParams)
  const redactMutation = useRedactActivityEvent()

  const data = activityQuery.data
  const events = data?.events ?? []
  const status = fromQuery(activityQuery, { isEmpty: events.length === 0 })

  const trackingNote = data?.trackingStartedAt
    ? `Activity before ${formatDate(data.trackingStartedAt, 'short')} isn't recorded.`
    : null

  const clearFilters = () => {
    setPersonInput('')
    setPersonFilter('')
    setSelectedStudy(null)
    setCategory('')
    setChannel('')
    setAppNameInput('')
    setAppNameFilter('')
    setDateFrom('')
    setDateTo('')
    setSearchInput('')
    setSearchFilter('')
    setPage(1)
  }

  const toggleExpanded = (eventId: number) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(eventId)) {
        next.delete(eventId)
      } else {
        next.add(eventId)
      }
      return next
    })
  }

  const handleConfirmRedact = async () => {
    if (!eventToRedact) return
    try {
      await redactMutation.mutateAsync(eventToRedact.id)
      toast.success('Event text redacted')
      setEventToRedact(null)
    } catch (err) {
      toast.error(getQueryErrorMessage(err, 'Failed to redact event text'))
    }
  }

  return (
    <div className="container mx-auto px-4 py-8">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-[rgb(var(--app-text))]">Activity</h1>
          <p className="mt-1 text-sm text-[rgb(var(--app-text-muted))]">
            Recorded changes across SampleDB, newest first
          </p>
        </div>
        {data && data.pagination.total > 0 && (
          <p className="text-sm text-[rgb(var(--app-text-muted))]">
            {data.pagination.total.toLocaleString()}{' '}
            {data.pagination.total === 1 ? 'event' : 'events'}
          </p>
        )}
      </header>

      {/* Filters */}
      <section
        aria-label="Activity filters"
        className="mb-6 rounded-xl border border-[rgb(var(--app-border))] bg-[rgb(var(--app-card))] p-4"
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label
              htmlFor="activity-filter-person"
              className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1"
            >
              Person
            </label>
            <input
              id="activity-filter-person"
              type="text"
              value={personInput}
              onChange={(e) => setPersonInput(e.target.value)}
              placeholder="Filter by name..."
              className="w-full form-input"
            />
          </div>

          <div>
            <label
              htmlFor="activity-filter-study"
              className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1"
            >
              Study
            </label>
            <StudyFilterPicker
              id="activity-filter-study"
              value={selectedStudy}
              onChange={(nextStudy) => {
                setSelectedStudy(nextStudy)
                setPage(1)
              }}
            />
          </div>

          <div>
            <label
              htmlFor="activity-filter-category"
              className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1"
            >
              Kind of action
            </label>
            <select
              id="activity-filter-category"
              value={effectiveCategory}
              onChange={(e) => {
                setCategory(e.target.value as ActivityCategoryWire | '')
                setPage(1)
              }}
              className="w-full form-select"
            >
              <option value="">All kinds</option>
              {categoryOptions.map((cat) => (
                <option key={cat} value={cat}>
                  {formatActivityCategoryLabel(cat)}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="activity-filter-channel"
              className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1"
            >
              Source
            </label>
            <select
              id="activity-filter-channel"
              value={channel}
              onChange={(e) => {
                setChannel(e.target.value as ActivityChannelWire | '')
                setPage(1)
              }}
              className="w-full form-select"
            >
              <option value="">All sources</option>
              {CHANNEL_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="activity-filter-app-name"
              className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1"
            >
              App
            </label>
            <input
              id="activity-filter-app-name"
              type="text"
              value={appNameInput}
              onChange={(e) => setAppNameInput(e.target.value)}
              placeholder="e.g. Claude Code"
              className="w-full form-input"
            />
          </div>

          <div>
            <label
              htmlFor="activity-filter-from"
              className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1"
            >
              Date from
            </label>
            <input
              id="activity-filter-from"
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value)
                setPage(1)
              }}
              className="w-full form-input"
            />
          </div>

          <div>
            <label
              htmlFor="activity-filter-to"
              className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1"
            >
              Date to
            </label>
            <input
              id="activity-filter-to"
              type="date"
              value={dateTo}
              onChange={(e) => {
                setDateTo(e.target.value)
                setPage(1)
              }}
              className="w-full form-input"
            />
          </div>

          <div>
            <label
              htmlFor="activity-filter-search"
              className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1"
            >
              Label search
            </label>
            <input
              ref={searchInputRef}
              id="activity-filter-search"
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Barcode, plate, Study..."
              className="w-full form-input"
            />
          </div>
        </div>

        {hasFilterInputs && (
          <div className="mt-4 flex justify-end">
            <Button variant="secondary" onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        )}
      </section>

      {/* Content */}
      {status === 'error' ? (
        <PageError
          title="Could not load activity"
          message={getQueryErrorMessage(activityQuery.error, 'Failed to load activity')}
          onRetry={() => void activityQuery.refetch()}
        />
      ) : (
        <div className="rounded-xl border border-[rgb(var(--app-border))] bg-[rgb(var(--app-card))] overflow-hidden">
          {status === 'loading' ? (
            <div className="p-6">
              <SkeletonList count={6} itemHeight="h-14" />
            </div>
          ) : status === 'empty' ? (
            <div className="p-8">
              <EmptyState
                title={hasAppliedFilters ? 'No activity matches your filters' : 'No activity recorded yet'}
                description={
                  hasAppliedFilters
                    ? 'Try widening the date range or clearing one of your filters.'
                    : trackingNote ?? undefined
                }
                action={
                  hasAppliedFilters ? (
                    <Button variant="secondary" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <>
              <ol className="divide-y divide-[rgb(var(--app-border))]">
                {events.map((event) => {
                  const isExpanded = expandedIds.has(event.id)
                  const detailsId = `activity-details-${event.id}`
                  const sentence = formatActivitySentence(event)
                  const actorLabel = formatActivityActor(event.actor)
                  const targetUrl = getActivityTargetUrl(event)
                  const canRedact = isAdmin && event.redactable === true
                  const hasSummaryEntries =
                    event.summary !== undefined && Object.keys(event.summary).length > 0

                  return (
                    <li key={event.id} className="p-4">
                      <div className="flex items-start gap-3">
                        <button
                          type="button"
                          onClick={() => toggleExpanded(event.id)}
                          aria-expanded={isExpanded}
                          aria-controls={detailsId}
                          aria-label={isExpanded ? 'Collapse event details' : 'Expand event details'}
                          className="mt-0.5 flex-shrink-0 rounded p-1 text-[rgb(var(--app-text-muted))] hover:bg-[rgb(var(--app-surface))] hover:text-[rgb(var(--app-text))]"
                        >
                          <svg
                            className={`w-4 h-4 transition-transform ${isExpanded ? 'rotate-90' : ''}`}
                            fill="none"
                            stroke="currentColor"
                            viewBox="0 0 24 24"
                            aria-hidden="true"
                          >
                            <path
                              strokeLinecap="round"
                              strokeLinejoin="round"
                              strokeWidth={2}
                              d="M9 5l7 7-7 7"
                            />
                          </svg>
                        </button>

                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span
                              className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium border ${getCategoryBadgeStyle(event.category)}`}
                            >
                              {formatActivityCategoryLabel(event.category)}
                            </span>
                            <p className="text-sm font-medium text-[rgb(var(--app-text))] break-words">
                              {sentence}
                            </p>
                          </div>

                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[rgb(var(--app-text-muted))]">
                            <span>{actorLabel}</span>
                            <span aria-hidden="true">·</span>
                            <time dateTime={event.occurredAt}>
                              {formatDateTime(event.occurredAt)}
                            </time>
                            {event.connectedApp?.name && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span
                                  className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium border"
                                  style={{
                                    borderColor: 'rgb(var(--app-accent) / 0.35)',
                                    backgroundColor: 'rgb(var(--app-accent-muted))',
                                    color: 'rgb(var(--app-accent))',
                                  }}
                                >
                                  via {event.connectedApp.name}
                                </span>
                              </>
                            )}
                            {event.outcome !== 'succeeded' && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium border border-[rgb(var(--app-border))] bg-[rgb(var(--app-surface))] capitalize">
                                {event.outcome}
                              </span>
                            )}
                            {event.count > 1 && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium border border-[rgb(var(--app-border))] bg-[rgb(var(--app-surface))]">
                                ×{event.count.toLocaleString()}
                              </span>
                            )}
                            {event.redactedAt && (
                              <span className="text-[11px] italic">Text redacted</span>
                            )}
                          </div>
                        </div>

                        {canRedact && (
                          <div className="flex-shrink-0">
                            <Button
                              variant="secondary"
                              onClick={() => setEventToRedact(event)}
                              className="text-xs px-2.5 py-1"
                            >
                              Redact text
                            </Button>
                          </div>
                        )}
                      </div>

                      {isExpanded && (
                        <div
                          id={detailsId}
                          className="mt-3 ml-8 rounded-lg border border-[rgb(var(--app-border))] bg-[rgb(var(--app-surface))] p-4 space-y-3 text-xs"
                        >
                          <dl className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                            <div>
                              <dt className="font-medium text-[rgb(var(--app-text-muted))]">
                                Action
                              </dt>
                              <dd className="mt-0.5 font-mono text-[rgb(var(--app-text))]">
                                {event.action}
                              </dd>
                            </div>
                            <div>
                              <dt className="font-medium text-[rgb(var(--app-text-muted))]">
                                Channel
                              </dt>
                              <dd className="mt-0.5 text-[rgb(var(--app-text))]">
                                {event.channel}
                                {event.connectedApp?.name ? ` (${event.connectedApp.name})` : ''}
                              </dd>
                            </div>
                            <div>
                              <dt className="font-medium text-[rgb(var(--app-text-muted))]">
                                Outcome
                              </dt>
                              <dd className="mt-0.5 capitalize text-[rgb(var(--app-text))]">
                                {event.outcome}
                              </dd>
                            </div>
                            {event.target && (
                              <div>
                                <dt className="font-medium text-[rgb(var(--app-text-muted))]">
                                  Target
                                </dt>
                                <dd className="mt-0.5 text-[rgb(var(--app-text))]">
                                  {targetUrl ? (
                                    <Link
                                      to={targetUrl}
                                      className="text-[rgb(var(--app-accent))] hover:underline"
                                    >
                                      {event.target.label ?? event.target.type}
                                    </Link>
                                  ) : (
                                    <span>{event.target.label ?? event.target.type}</span>
                                  )}
                                </dd>
                              </div>
                            )}
                            {event.requestId && (
                              <div>
                                <dt className="font-medium text-[rgb(var(--app-text-muted))]">
                                  Request ID
                                </dt>
                                <dd className="mt-0.5 font-mono break-all text-[rgb(var(--app-text))]">
                                  {isAdmin ? (
                                    <Link
                                      to={`/admin/error-logs?search=${encodeURIComponent(event.requestId)}`}
                                      className="text-[rgb(var(--app-accent))] hover:underline"
                                      title="View matching entries in Error Logs"
                                    >
                                      {event.requestId}
                                    </Link>
                                  ) : (
                                    <code>{event.requestId}</code>
                                  )}
                                </dd>
                              </div>
                            )}
                            {event.redactedAt && (
                              <div>
                                <dt className="font-medium text-[rgb(var(--app-text-muted))]">
                                  Redacted
                                </dt>
                                <dd className="mt-0.5 text-[rgb(var(--app-text))]">
                                  {formatDateTime(event.redactedAt)}
                                  {event.redactedByUser?.name
                                    ? ` by ${event.redactedByUser.name}`
                                    : ''}
                                </dd>
                              </div>
                            )}
                          </dl>

                          {hasSummaryEntries && (
                            <div>
                              <div className="font-medium text-[rgb(var(--app-text-muted))] mb-1">
                                Summary
                              </div>
                              <pre className="rounded border border-[rgb(var(--app-border))] bg-[rgb(var(--app-card))] p-3 overflow-x-auto text-xs text-[rgb(var(--app-text))]">
                                {JSON.stringify(event.summary, null, 2)}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ol>

              {data && data.pagination.totalPages > 1 && (
                <Pagination
                  currentPage={data.pagination.page}
                  totalPages={data.pagination.totalPages}
                  totalItems={data.pagination.total}
                  itemsPerPage={data.pagination.limit}
                  onPageChange={setPage}
                />
              )}

              {trackingNote && (
                <div className="px-6 py-3 border-t border-[rgb(var(--app-border))] text-xs text-[rgb(var(--app-text-muted))]">
                  {trackingNote}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Admin-only Redact text confirmation modal */}
      {isAdmin && (
        <Modal
          isOpen={eventToRedact !== null}
          onClose={() => {
            if (!redactMutation.isPending) {
              setEventToRedact(null)
            }
          }}
          title="Redact event text"
          size="md"
        >
          <div className="space-y-4">
            <p className="text-sm text-[rgb(var(--app-text-muted))]">
              This will permanently replace stored free-text values (comment, description, notes,
              protocol, or properties) in this Activity event with <code>[redacted]</code>. Counts,
              labels, and timestamps stay intact, and an admin-only redaction event will be
              recorded.
            </p>
            {eventToRedact && (
              <p className="text-sm font-medium text-[rgb(var(--app-text))] rounded-lg border border-[rgb(var(--app-border))] bg-[rgb(var(--app-surface))] p-3">
                {formatActivitySentence(eventToRedact)}
              </p>
            )}
            <div className="flex justify-end gap-2 pt-2">
              <Button
                variant="secondary"
                disabled={redactMutation.isPending}
                onClick={() => setEventToRedact(null)}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                disabled={redactMutation.isPending}
                onClick={() => void handleConfirmRedact()}
              >
                {redactMutation.isPending ? 'Redacting...' : 'Redact text'}
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
