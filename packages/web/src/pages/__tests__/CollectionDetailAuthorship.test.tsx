import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '../../__tests__/helpers/render'
import BoxDetail from '../BoxDetail'
import BagDetail from '../BagDetail'
import SheetDetail from '../SheetDetail'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '1' }),
    useNavigate: () => vi.fn(),
    useSearchParams: () => [new URLSearchParams()],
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

describe('Collection detail pages Record authorship (#164)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('BoxDetail shows active creator and deactivated updater', async () => {
    vi.mocked(collectionsApi.getBox).mockResolvedValue({
      box: {
        id: 1,
        name: 'BOX-1',
        locationId: 1,
        locationPath: 'Freezer 1',
        created: '2026-04-01 10:00:00',
        lastUpdated: '2026-04-02 12:00:00',
        createdByUser: { id: 1, name: 'Alice Box' },
        updatedByUser: { id: 2, name: 'Bob Box', deactivated: true },
      },
      contents: { sheets: [] },
    })

    await render(<BoxDetail />)
    expect(await screen.findByText(/Created Apr 1, 2026 by Alice Box/i)).toBeInTheDocument()
    expect(screen.getByText(/Updated Apr 2, 2026 by Bob Box \(deactivated\)/i)).toBeInTheDocument()
  })

  it('BagDetail shows Not recorded with tooltip for legacy blank authorship', async () => {
    vi.mocked(collectionsApi.getBag).mockResolvedValue({
      bag: {
        id: 1,
        name: 'BAG-1',
        locationId: 1,
        locationPath: 'Cabinet 1',
        created: '2025-02-10 08:00:00',
        lastUpdated: '2025-02-11 08:00:00',
      },
      contents: { sheets: [] },
    })

    await render(<BagDetail />)
    const notRecorded = await screen.findAllByText('Not recorded')
    expect(notRecorded).toHaveLength(2)
    expect(notRecorded[0]).toHaveAttribute('title', 'Created before SampleDB recorded creators')
    expect(screen.queryByText(/Unknown user/i)).not.toBeInTheDocument()
  })

  it('SheetDetail shows creator and updater authorship', async () => {
    vi.mocked(collectionsApi.getSheet).mockResolvedValue({
      sheet: {
        id: 1,
        name: 'SHEET-1',
        boxId: 1,
        locationPath: 'Freezer 1',
        created: '2026-05-03 10:00:00',
        lastUpdated: '2026-05-04 10:00:00',
        createdByUser: { id: 3, name: 'Carol Sheet' },
        updatedByUser: { id: 4, name: 'Dan Sheet', deactivated: true },
      },
      papers: [],
    })

    await render(<SheetDetail />)
    expect(await screen.findByText(/Created May 3, 2026 by Carol Sheet/i)).toBeInTheDocument()
    expect(screen.getByText(/Updated May 4, 2026 by Dan Sheet \(deactivated\)/i)).toBeInTheDocument()
  })
})
