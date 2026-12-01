import { describe, expect, it } from 'vitest'
import { custodyFilterChipValue, selectedCustodyStatuses, toggleCustodyStatus } from '../custody'

describe('selectedCustodyStatuses', () => {
  it('reads an omitted or empty filter as the on-site default', () => {
    expect(selectedCustodyStatuses(undefined)).toEqual(['on_site'])
    expect(selectedCustodyStatuses([])).toEqual(['on_site'])
  })

  it('lists the selected statuses in On-site, Off-site, Archived order without duplicates', () => {
    expect(selectedCustodyStatuses(['archived', 'off_site', 'archived'])).toEqual(['off_site', 'archived'])
  })
})

describe('toggleCustodyStatus', () => {
  it('adds a status alongside the on-site default', () => {
    expect(toggleCustodyStatus(undefined, 'off_site')).toEqual(['on_site', 'off_site'])
    expect(toggleCustodyStatus(['on_site', 'off_site'], 'archived')).toEqual(['on_site', 'off_site', 'archived'])
  })

  it('removes a status to isolate the others', () => {
    expect(toggleCustodyStatus(['on_site', 'off_site'], 'on_site')).toEqual(['off_site'])
  })

  it('returns undefined when the result is the on-site default', () => {
    expect(toggleCustodyStatus(['on_site', 'archived'], 'archived')).toBeUndefined()
  })

  it('keeps the last selected status selected', () => {
    expect(toggleCustodyStatus(undefined, 'on_site')).toBeUndefined()
    expect(toggleCustodyStatus(['off_site'], 'off_site')).toEqual(['off_site'])
  })
})

describe('custodyFilterChipValue', () => {
  it('shows no chip for the on-site default', () => {
    expect(custodyFilterChipValue(undefined)).toBeUndefined()
    expect(custodyFilterChipValue(['on_site'])).toBeUndefined()
  })

  it('names the selected statuses', () => {
    expect(custodyFilterChipValue(['on_site', 'off_site'])).toBe('On-site, Off-site')
    expect(custodyFilterChipValue(['archived'])).toBe('Archived')
    expect(custodyFilterChipValue(['archived', 'off_site', 'on_site'])).toBe('On-site, Off-site, Archived')
  })
})
