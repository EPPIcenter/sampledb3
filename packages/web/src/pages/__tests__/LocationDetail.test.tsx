import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '../../__tests__/helpers/render'
import LocationDetail from '../LocationDetail'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '11' }),
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
  }
})

vi.mock('../../lib/api/locations', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('locations', {
    locationsApi: { get: vi.fn(), list: vi.fn() },
  })
})

vi.mock('../../lib/api/activity', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('activity', {
    activityLogApi: {
      list: vi.fn(),
      recordHistory: vi.fn().mockResolvedValue({
        record: { type: 'location', id: '11' },
        events: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false },
        createdBeforeTracking: false,
      }),
    },
  })
})

import { locationsApi } from '../../lib/api/locations'

function mockLocation(effectiveIsExternal: boolean) {
  vi.mocked(locationsApi.get).mockResolvedValue({
    location: {
      id: 11,
      name: 'Collaborator X',
      parentId: 10,
      path: 'Shipped → Collaborator X',
      storageTypeId: null,
      canContainCollections: true,
      isExternal: false,
      effectiveIsExternal,
      created: '2026-11-18 12:00:00',
      lastUpdated: '2026-11-18 12:00:00',
    },
    contents: { micronixPlates: [], cryovialBoxes: [], boxes: [], bags: [] },
  } as never)
}

describe('LocationDetail Off-site badge (#200)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(locationsApi.list).mockResolvedValue({ locations: [] })
  })

  it('marks a Location under an External root Off-site', async () => {
    mockLocation(true)
    await render(<LocationDetail />)

    expect(await screen.findByRole('heading', { name: 'Location Details' })).toBeInTheDocument()
    expect(screen.getByText('Off-site')).toBeInTheDocument()
  })

  it('shows no Off-site badge for an on-site Location', async () => {
    mockLocation(false)
    await render(<LocationDetail />)

    expect(await screen.findByRole('heading', { name: 'Location Details' })).toBeInTheDocument()
    expect(screen.queryByText('Off-site')).not.toBeInTheDocument()
  })
})
