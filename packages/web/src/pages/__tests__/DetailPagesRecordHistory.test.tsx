import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import BoxDetail from '../BoxDetail'
import BagDetail from '../BagDetail'
import SheetDetail from '../SheetDetail'
import LocationDetail from '../LocationDetail'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '7' }),
    useNavigate: () => vi.fn(),
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
  }
})

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('collections', {
    collectionsApi: {
      getBox: vi.fn(),
      getBag: vi.fn(),
      getSheet: vi.fn(),
    },
  })
})

vi.mock('../../lib/api/locations', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('locations', {
    locationsApi: {
      get: vi.fn(),
      list: vi.fn(),
    },
  })
})

vi.mock('../../lib/api/activity', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('activity', {
    activityLogApi: {
      list: vi.fn(),
      recordHistory: vi.fn(),
    },
  })
})

vi.mock('../../hooks/useTableViewConfigurations', () => ({
  useTableViewConfigurations: () => ({
    configurations: [],
    selectedConfigId: '',
    setSelectedConfigId: vi.fn(),
    loading: false,
    error: null,
    loadConfigurations: vi.fn(),
  }),
}))

import { collectionsApi } from '../../lib/api/collections'
import { locationsApi } from '../../lib/api/locations'
import { activityLogApi } from '../../lib/api/activity'

describe('RecordHistoryPanel mounting on detail pages (#171)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(activityLogApi.recordHistory).mockImplementation((entityType, entityId) =>
      Promise.resolve({
        record: { type: entityType, id: String(entityId) },
        events: [
          {
            id: 101,
            occurredAt: '2026-11-18 12:00:00',
            category: 'data',
            action: 'location.created',
            outcome: 'succeeded',
            actor: { type: 'user', id: 1, name: 'Maya Chen' },
            channel: 'mcp',
            connectedApp: { id: 'conn-1', name: 'Claude Code' },
            target: { type: entityType, id: String(entityId), label: 'Record-7' },
            summary: { path: 'Freezer 1 → Shelf A' },
            count: 1,
          },
        ],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false },
        createdBeforeTracking: false,
      }),
    )
  })

  it('mounts History panel on LocationDetail and queries location history', async () => {
    vi.mocked(locationsApi.get).mockResolvedValue({
      location: {
        id: 7,
        name: 'Shelf A',
        parentId: null,
        path: 'Freezer 1 → Shelf A',
        storageTypeId: '1',
        canContainCollections: true,
        created: '2026-11-18 12:00:00',
        lastUpdated: '2026-11-18 12:00:00',
      },
      contents: { micronixPlates: [], cryovialBoxes: [], boxes: [], bags: [] },
      hierarchyStats: undefined,
      pagination: undefined,
    } as never)
    vi.mocked(locationsApi.list).mockResolvedValue({ locations: [] })

    await render(<LocationDetail />)

    expect(await screen.findByRole('heading', { name: 'History' })).toBeInTheDocument()
    expect(await screen.findByText('via Claude Code')).toBeInTheDocument()
    await waitFor(() =>
      expect(activityLogApi.recordHistory).toHaveBeenCalledWith('location', 7, {
        page: 1,
        limit: 20,
      }),
    )
  })

  it('mounts History panel on BoxDetail, BagDetail, and SheetDetail with matching entity types', async () => {
    vi.mocked(collectionsApi.getBox).mockResolvedValue({
      box: { id: 7, name: 'BX-7', locationId: 1, created: '2026-11-18 12:00:00', lastUpdated: '2026-11-18 12:00:00' },
      contents: { sheets: [] },
    })
    await render(<BoxDetail />)
    expect(await screen.findByRole('heading', { name: 'History' })).toBeInTheDocument()
    expect(activityLogApi.recordHistory).toHaveBeenCalledWith('box', 7, { page: 1, limit: 20 })

    vi.mocked(collectionsApi.getBag).mockResolvedValue({
      bag: { id: 7, name: 'BG-7', locationId: 1, created: '2026-11-18 12:00:00', lastUpdated: '2026-11-18 12:00:00' },
      contents: { sheets: [] },
    })
    await render(<BagDetail />)
    await waitFor(() =>
      expect(activityLogApi.recordHistory).toHaveBeenCalledWith('bag', 7, { page: 1, limit: 20 }),
    )

    vi.mocked(collectionsApi.getSheet).mockResolvedValue({
      sheet: { id: 7, name: 'SH-7', boxId: 1, created: '2026-11-18 12:00:00', lastUpdated: '2026-11-18 12:00:00' },
      papers: [],
    })
    await render(<SheetDetail />)
    await waitFor(() =>
      expect(activityLogApi.recordHistory).toHaveBeenCalledWith('sheet', 7, { page: 1, limit: 20 }),
    )
  })
})
