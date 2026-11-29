import { Link } from 'react-router-dom'
import type { ActivityCategoryWire, ActivityEventWire } from '@sampledb/contract/wire'
import { Button, SectionMessage, SkeletonList, getQueryErrorMessage } from '../../ui'
import { formatDate, formatDateTime, parseDisplayDate } from '../../lib/date-utils'
import {
  formatActivityActorSentence,
  formatActivityCategoryLabel,
  getActivityTargetUrl,
} from '../../lib/activity-sentences'

export interface ActivityFeedProps {
  events: ActivityEventWire[]
  trackingStartedAt?: string
  loading?: boolean
  error?: unknown
  onRetry?: () => void
}

function formatRelativeTime(timestamp: string): string {
  const date = parseDisplayDate(timestamp)
  const now = new Date()
  // Clock skew can put a server timestamp slightly ahead of this clock; never show a negative age.
  const diffMs = Math.max(0, now.getTime() - date.getTime())
  const diffMins = Math.floor(diffMs / 60000)
  const diffHours = Math.floor(diffMs / 3600000)
  const diffDays = Math.floor(diffMs / 86400000)

  if (diffMins < 1) return 'Just now'
  if (diffMins < 60) return `${diffMins} minute${diffMins !== 1 ? 's' : ''} ago`
  if (diffHours < 24) return `${diffHours} hour${diffHours !== 1 ? 's' : ''} ago`
  if (diffDays < 7) return `${diffDays} day${diffDays !== 1 ? 's' : ''} ago`
  return date.toLocaleDateString()
}

function getCategoryIcon(category: ActivityCategoryWire) {
  const iconClass = 'w-4 h-4'
  switch (category) {
    case 'import':
      return (
        <svg className={iconClass} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12"
          />
        </svg>
      )
    case 'move':
      return (
        <svg className={iconClass} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"
          />
        </svg>
      )
    case 'delete':
      return (
        <svg className={iconClass} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
          />
        </svg>
      )
    case 'reference':
      return (
        <svg className={iconClass} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M4 7v10c0 2.21 3.582 4 8 4s8-1.79 8-4V7M4 7c0 2.21 3.582 4 8 4s8-1.79 8-4M4 7c0-2.21 3.582-4 8-4s8 1.79 8 4"
          />
        </svg>
      )
    default:
      return (
        <svg className={iconClass} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
          />
        </svg>
      )
  }
}

/* Dashboard palette: muted badge colors that fit the lab theme */
function getCategoryBadgeColor(category: ActivityCategoryWire): string {
  switch (category) {
    case 'import':
      return 'bg-emerald-50 text-emerald-700'
    case 'move':
      return 'bg-amber-50 text-amber-700'
    case 'delete':
      return 'bg-rose-50 text-rose-700'
    case 'reference':
      return 'bg-indigo-50 text-indigo-700'
    case 'data':
      return 'bg-app-accent-muted text-app-accent-hover'
    default:
      return 'bg-slate-100 text-slate-700'
  }
}

function groupEventsByDate(events: ActivityEventWire[]): {
  today: ActivityEventWire[]
  yesterday: ActivityEventWire[]
  thisWeek: ActivityEventWire[]
  older: ActivityEventWire[]
} {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const yesterday = new Date(today)
  yesterday.setDate(yesterday.getDate() - 1)
  const weekAgo = new Date(today)
  weekAgo.setDate(weekAgo.getDate() - 7)

  const grouped = {
    today: [] as ActivityEventWire[],
    yesterday: [] as ActivityEventWire[],
    thisWeek: [] as ActivityEventWire[],
    older: [] as ActivityEventWire[],
  }

  events.forEach((event) => {
    const eventDate = parseDisplayDate(event.occurredAt)
    if (eventDate >= today) {
      grouped.today.push(event)
    } else if (eventDate >= yesterday) {
      grouped.yesterday.push(event)
    } else if (eventDate >= weekAgo) {
      grouped.thisWeek.push(event)
    } else {
      grouped.older.push(event)
    }
  })

  return grouped
}

function renderEventCardContent(event: ActivityEventWire) {
  const headline = formatActivityActorSentence(event)
  const relativeTime = formatRelativeTime(event.occurredAt)
  const fullDateTime = formatDateTime(event.occurredAt)

  return (
    <div className="flex items-start gap-3">
      <div className={`flex-shrink-0 p-1.5 rounded-lg ${getCategoryBadgeColor(event.category)}`}>
        {getCategoryIcon(event.category)}
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-[rgb(var(--app-text))] break-words">
          {headline}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[rgb(var(--app-text-muted))]">
          <span className={`px-1.5 py-0.5 text-[11px] font-medium rounded ${getCategoryBadgeColor(event.category)}`}>
            {formatActivityCategoryLabel(event.category)}
          </span>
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
            <span className="text-[11px] italic">Text redacted</span>
          )}
        </div>
      </div>
      <time
        dateTime={event.occurredAt}
        title={fullDateTime}
        className="text-xs text-[rgb(var(--app-text-muted))] flex-shrink-0 whitespace-nowrap"
      >
        {relativeTime}
      </time>
    </div>
  )
}

function renderActivityGroup(title: string, events: ActivityEventWire[]) {
  if (events.length === 0) return null

  return (
    <div className="mb-4 last:mb-0">
      <h3 className="text-xs font-semibold text-[rgb(var(--app-text-muted))] uppercase tracking-wider mb-2">
        {title}
      </h3>
      <div className="space-y-2">
        {events.map((event) => {
          const targetUrl = getActivityTargetUrl(event)
          const itemClasses =
            'block p-3 border border-[rgb(var(--app-border))] rounded-lg transition-all duration-200'
          if (targetUrl) {
            return (
              <Link
                key={event.id}
                to={targetUrl}
                className={`${itemClasses} hover:border-[rgb(var(--app-accent)/0.4)] hover:bg-[rgb(var(--app-surface))]`}
              >
                {renderEventCardContent(event)}
              </Link>
            )
          }
          return (
            <div key={event.id} className={itemClasses}>
              {renderEventCardContent(event)}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function CardHeader() {
  return (
    <div className="flex items-center justify-between mb-4">
      <h2 id="recent-activity-title" className="dashboard-section-title">
        Recent Activity
      </h2>
      <Link to="/activity" className="dashboard-link text-sm">
        View all →
      </Link>
    </div>
  )
}

export default function ActivityFeed({
  events,
  trackingStartedAt,
  loading,
  error,
  onRetry,
}: ActivityFeedProps) {
  if (loading) {
    return (
      <section className="dashboard-card p-6" aria-labelledby="recent-activity-title">
        <CardHeader />
        <SkeletonList count={5} itemHeight="h-16" />
      </section>
    )
  }

  if (error) {
    return (
      <section className="dashboard-card p-6" aria-labelledby="recent-activity-title">
        <CardHeader />
        <div className="py-4 text-center space-y-3">
          <SectionMessage
            message={getQueryErrorMessage(error, 'Failed to load recent activity')}
            variant="error"
          />
          {onRetry && (
            <Button variant="secondary" onClick={onRetry}>
              Retry
            </Button>
          )}
        </div>
      </section>
    )
  }

  if (events.length === 0) {
    return (
      <section className="dashboard-card p-6" aria-labelledby="recent-activity-title">
        <CardHeader />
        <div className="text-center py-8 space-y-1">
          <p className="text-[rgb(var(--app-text-muted))]">No recent activity</p>
          {trackingStartedAt && (
            <p className="text-xs text-[rgb(var(--app-text-muted))]">
              Activity before {formatDate(trackingStartedAt, 'short')} isn&apos;t recorded.
            </p>
          )}
        </div>
      </section>
    )
  }

  const grouped = groupEventsByDate(events)

  return (
    <section className="dashboard-card p-6" aria-labelledby="recent-activity-title">
      <CardHeader />
      <div className="space-y-4">
        {renderActivityGroup('Today', grouped.today)}
        {renderActivityGroup('Yesterday', grouped.yesterday)}
        {renderActivityGroup('This Week', grouped.thisWeek)}
        {renderActivityGroup('Older', grouped.older)}
      </div>
    </section>
  )
}
