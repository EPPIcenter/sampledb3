import { CUSTODY_STATUS_OPTIONS, selectedCustodyStatuses, toggleCustodyStatus, type CustodyStatus } from '../lib/custody'

interface CustodyStatusToggleProps {
  /** The current `custody` filter; omitted means the on-site default. */
  value: readonly CustodyStatus[] | undefined
  /** Receives the next filter, or `undefined` for the on-site default. */
  onChange: (custody: CustodyStatus[] | undefined) => void
  className?: string
}

/**
 * Custody status filter for Statistics and Container export (ADR 0015, #185): toggles that include
 * or isolate On-site, Off-site and Archived Containers. At least one stays selected.
 */
export default function CustodyStatusToggle({ value, onChange, className }: CustodyStatusToggleProps) {
  const selected = selectedCustodyStatuses(value)
  return (
    <div
      role="group"
      aria-label="Custody status"
      className={['app-segmented', 'app-segmented--sm', className].filter(Boolean).join(' ')}
    >
      {CUSTODY_STATUS_OPTIONS.map((option) => {
        const pressed = selected.includes(option.value)
        const isLast = pressed && selected.length === 1
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={pressed}
            // aria-disabled, not disabled: the last selected status keeps its filled look.
            aria-disabled={isLast || undefined}
            title={isLast ? 'At least one custody status stays selected' : undefined}
            className={['app-segmented__option', pressed && 'app-segmented__option--checked', isLast && 'cursor-default']
              .filter(Boolean)
              .join(' ')}
            onClick={() => {
              if (!isLast) onChange(toggleCustodyStatus(value, option.value))
            }}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}
