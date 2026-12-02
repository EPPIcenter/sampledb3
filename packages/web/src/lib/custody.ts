import { CUSTODY_STATUSES, type CustodyStatus } from '@sampledb/contract'

/** Derived Container Custody status values (CONTEXT.md, ADR 0015). */
export type { CustodyStatus }

/** Custody statuses offered on Statistics and Container export screens, in display order. */
export const CUSTODY_STATUS_OPTIONS: ReadonlyArray<{ value: CustodyStatus; label: string }> = [
  { value: 'on_site', label: 'On-site' },
  { value: 'off_site', label: 'Off-site' },
  { value: 'archived', label: 'Archived' },
]

const CUSTODY_LABELS = new Map(CUSTODY_STATUS_OPTIONS.map((option) => [option.value, option.label]))

/**
 * The statuses a `custody` filter selects, in `CUSTODY_STATUSES` order. Omitted or empty means
 * the on-site default.
 */
export function selectedCustodyStatuses(custody?: readonly CustodyStatus[]): CustodyStatus[] {
  if (!custody || custody.length === 0) return ['on_site']
  return CUSTODY_STATUSES.filter((status) => custody.includes(status))
}

/** Whether a `custody` filter is the on-site default, which the API applies when it is omitted. */
function isDefaultCustody(statuses: readonly CustodyStatus[]): boolean {
  return statuses.length === 1 && statuses[0] === 'on_site'
}

/**
 * Turn one status on or off. The last selected status stays selected. Returns `undefined` for
 * the on-site default, so callers leave `custody` out of the request.
 */
export function toggleCustodyStatus(
  custody: readonly CustodyStatus[] | undefined,
  status: CustodyStatus,
): CustodyStatus[] | undefined {
  const selected = selectedCustodyStatuses(custody)
  const next = selected.includes(status)
    ? selected.length > 1
      ? selected.filter((s) => s !== status)
      : selected
    : CUSTODY_STATUSES.filter((s) => s === status || selected.includes(s))
  return isDefaultCustody(next) ? undefined : next
}

/** Label shown in an active filter chip when Custody differs from the on-site default. */
export function custodyFilterChipValue(custody?: readonly CustodyStatus[]): string | undefined {
  const selected = selectedCustodyStatuses(custody)
  if (isDefaultCustody(selected)) return undefined
  return selected.map((status) => CUSTODY_LABELS.get(status) ?? status).join(', ')
}
