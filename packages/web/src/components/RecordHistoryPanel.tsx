import { useState } from 'react'
import { useRecordHistory } from '../hooks/useActivity'
import { formatActivityActor, formatActivitySentence } from '../lib/activity-sentences'
import { formatDate, formatDateTime } from '../lib/date-utils'
import { AsyncPresentation, Button, SectionMessage, fromQuery, getQueryErrorMessage } from '../ui'

const DEFAULT_PAGE_SIZE = 20

export interface RecordHistoryPanelProps {
  entityType: string
  entityId: string | number
  className?: string
  variant?: 'dashboard' | 'storage'
}

export default function RecordHistoryPanel({
  entityType,
  entityId,
  className = '',
  variant = 'dashboard',
}: RecordHistoryPanelProps) {
  const recordKey = `${entityType}:${String(entityId)}`
  const [pageState, setPageState] = useState<{ recordKey: string; page: number }>({
    recordKey,
    page: 1,
  })
  const page = pageState.recordKey === recordKey ? pageState.page : 1
  const setPage = (updater: (prev: number) => number) => {
    setPageState((prev) => ({
      recordKey,
      page: updater(prev.recordKey === recordKey ? prev.page : 1),
    }))
  }
  const query = useRecordHistory(entityType, entityId, { page, limit: DEFAULT_PAGE_SIZE })
  const data = query.data
  const events = data?.events ?? []
  const status = fromQuery(query, { isEmpty: events.length === 0 })

  const preTrackingNote =
    data?.createdBeforeTracking && data.trackingStartedAt
      ? `History before ${formatDate(data.trackingStartedAt, 'short')} isn't recorded.`
      : null

  const cardClass = variant === 'storage' ? 'storage-card' : 'dashboard-card'
  const headingClass =
    variant === 'storage'
      ? 'text-lg font-semibold storage-section-title'
      : 'dashboard-section-title text-lg font-semibold'
  const headingId = `record-history-heading-${entityType}-${String(entityId)}`

  return (
    <section
      aria-labelledby={headingId}
      className={`${cardClass} overflow-hidden ${className}`.trim()}
    >
      <div
        className="px-6 py-4 border-b flex items-center justify-between gap-2"
        style={{ borderColor: 'rgb(var(--app-border))' }}
      >
        <h2 id={headingId} className={headingClass}>
          History
        </h2>
        {data && data.pagination.total > 0 && (
          <span className="text-xs" style={{ color: 'rgb(var(--app-text-muted))' }}>
            {data.pagination.total.toLocaleString()}{' '}
            {data.pagination.total === 1 ? 'event' : 'events'}
          </span>
        )}
      </div>

      <div className="px-6 py-4">
        <AsyncPresentation
          status={status}
          loadingFallback={<SectionMessage message="Loading history…" variant="loading" />}
          errorFallback={
            <div className="py-4 text-center space-y-3">
              <SectionMessage
                message={getQueryErrorMessage(query.error, 'Failed to load history')}
                variant="error"
              />
              <Button variant="secondary" onClick={() => void query.refetch()}>
                Retry
              </Button>
            </div>
          }
          emptyFallback={
            <p
              className="py-4 text-sm text-center"
              style={{ color: 'rgb(var(--app-text-muted))' }}
            >
              {preTrackingNote ?? 'No activity recorded yet.'}
            </p>
          }
        >
          <ol className="divide-y" style={{ borderColor: 'rgb(var(--app-border))' }}>
            {events.map((event) => {
              const sentence = formatActivitySentence(event, { contextEntityType: entityType })
              const actorLabel = formatActivityActor(event.actor)
              const dateShort = formatDate(event.occurredAt, 'short')
              const dateFull = formatDateTime(event.occurredAt)

              return (
                <li
                  key={event.id}
                  className="py-3 first:pt-0 last:pb-0"
                  style={{ borderColor: 'rgb(var(--app-border))' }}
                >
                  <p className="text-sm" style={{ color: 'rgb(var(--app-text))' }}>
                    {sentence}
                  </p>
                  <div
                    className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                    style={{ color: 'rgb(var(--app-text-muted))' }}
                  >
                    <span>{actorLabel}</span>
                    <span aria-hidden="true">·</span>
                    <time dateTime={event.occurredAt} title={dateFull}>
                      {dateShort}
                    </time>
                    {event.connectedApp?.name && (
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
                    )}
                    {event.outcome !== 'succeeded' && (
                      <span
                        className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] font-medium border capitalize"
                        style={{
                          borderColor: 'rgb(var(--app-border))',
                          backgroundColor: 'rgb(var(--app-surface))',
                          color: 'rgb(var(--app-text-muted))',
                        }}
                      >
                        {event.outcome}
                      </span>
                    )}
                    {event.redactedAt && (
                      <span
                        className="inline-flex items-center px-1.5 py-0.5 rounded text-[11px] italic"
                        style={{ color: 'rgb(var(--app-text-muted))' }}
                      >
                        Text redacted
                      </span>
                    )}
                  </div>
                </li>
              )
            })}
          </ol>

          {data && data.pagination.totalPages > 1 && (
            <div
              className="mt-4 pt-3 border-t flex items-center justify-between text-xs"
              style={{
                borderColor: 'rgb(var(--app-border))',
                color: 'rgb(var(--app-text-muted))',
              }}
            >
              <span>
                Page {data.pagination.page} of {data.pagination.totalPages}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  Previous
                </Button>
                <Button
                  variant="secondary"
                  disabled={!data.pagination.hasMore}
                  onClick={() => setPage((p) => p + 1)}
                >
                  Next
                </Button>
              </div>
            </div>
          )}

          {preTrackingNote && (
            <p
              className="mt-4 pt-3 border-t text-xs"
              style={{
                borderColor: 'rgb(var(--app-border))',
                color: 'rgb(var(--app-text-muted))',
              }}
            >
              {preTrackingNote}
            </p>
          )}
        </AsyncPresentation>
      </div>
    </section>
  )
}
