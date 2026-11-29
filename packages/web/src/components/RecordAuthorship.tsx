import type { UserAttributionWire } from '@sampledb/contract/wire'
import { parseDisplayDate } from '../lib/date-utils'

export const NOT_RECORDED_TOOLTIP = 'Created before SampleDB recorded creators'

export interface RecordAuthorshipProps {
  created?: string | null
  lastUpdated?: string | null
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
  className?: string
}

function formatAuthorshipDate(value?: string | null): string | null {
  if (!value) return null
  const date = parseDisplayDate(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

function UserAttributionLabel({ user }: { user?: UserAttributionWire }) {
  if (!user) {
    return (
      <span title={NOT_RECORDED_TOOLTIP} className="underline decoration-dotted underline-offset-2 cursor-help">
        Not recorded
      </span>
    )
  }
  return <>{user.deactivated ? `${user.name} (deactivated)` : user.name}</>
}

export default function RecordAuthorship({
  created,
  lastUpdated,
  createdByUser,
  updatedByUser,
  className = '',
}: RecordAuthorshipProps) {
  const createdDate = formatAuthorshipDate(created)
  const updatedDate = formatAuthorshipDate(lastUpdated)
  const showCreated = createdDate !== null || createdByUser !== undefined
  const showUpdated = updatedDate !== null || updatedByUser !== undefined

  if (!showCreated && !showUpdated) {
    return null
  }

  return (
    <p
      className={`text-xs ${className}`.trim()}
      style={{ color: 'rgb(var(--app-text-muted))' }}
    >
      {showCreated && (
        <span>
          Created {createdDate ? `${createdDate} ` : ''}by{' '}
          <UserAttributionLabel user={createdByUser} />
        </span>
      )}
      {showCreated && showUpdated && ' · '}
      {showUpdated && (
        <span>
          Updated {updatedDate ? `${updatedDate} ` : ''}by{' '}
          <UserAttributionLabel user={updatedByUser} />
        </span>
      )}
    </p>
  )
}
