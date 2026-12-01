import type { CustodyStatus } from '@sampledb/contract'

/** Derived Container Custody status values (CONTEXT.md, ADR 0015). */
export type { CustodyStatus }

/** UI choices for Custody status filtering on Statistics and Container export screens. */
export type CustodyFilterMode = 'on_site' | 'include_archived' | 'archived_only'

export const CUSTODY_FILTER_OPTIONS = [
  { value: 'on_site', label: 'On-site' },
  { value: 'include_archived', label: 'Include archived' },
  { value: 'archived_only', label: 'Archived only' },
] as const

/** Map a Custody UI choice to API `custody` query values (`undefined` for the on-site default). */
export function custodyModeToFilter(mode: CustodyFilterMode): CustodyStatus[] | undefined {
  switch (mode) {
    case 'on_site':
      return undefined
    case 'include_archived':
      return ['on_site', 'archived']
    case 'archived_only':
      return ['archived']
  }
}

/** Map API `custody` query values back to the Custody UI choice. */
export function custodyFilterToMode(custody?: readonly CustodyStatus[]): CustodyFilterMode {
  if (!custody || custody.length === 0) return 'on_site'
  const hasOnSite = custody.includes('on_site')
  const hasArchived = custody.includes('archived')
  if (hasArchived && !hasOnSite) return 'archived_only'
  if (hasArchived && hasOnSite) return 'include_archived'
  return 'on_site'
}

/** Label shown in an active filter chip when Custody differs from the on-site default. */
export function custodyFilterChipValue(custody?: readonly CustodyStatus[]): string | undefined {
  const mode = custodyFilterToMode(custody)
  if (mode === 'include_archived') return 'Include archived'
  if (mode === 'archived_only') return 'Archived only'
  return undefined
}
