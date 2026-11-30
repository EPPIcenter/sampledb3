import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import Statistics from '../Statistics'
import { statisticsApi } from '../../lib/api/statistics'
import { emptyStatisticsData } from '../../__tests__/helpers/mock-api-templates'

vi.mock('../../lib/api/statistics', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { statisticsPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  return createMockedDomainModule('statistics', statisticsPageMock())
})

vi.mock('../../contexts/UserContext', async () => {
  const actual = await vi.importActual<typeof import('../../contexts/UserContext')>('../../contexts/UserContext')
  return { ...actual, useUser: () => ({ canWrite: true }) }
})

describe('Statistics', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(statisticsApi.get).mockResolvedValue(emptyStatisticsData)
  })

  it('shows Statistics heading or filter content', async () => {
    await render(<Statistics />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /statistics/i })).toBeInTheDocument()
    }, { timeout: 3000 })
  })

  it('renders without crashing with completely empty new-app data (minimal valid structure)', async () => {
    // Simulate API response from a freshly set up app with no specimens, containers, or locations
    const { statisticsApi } = await import('../../lib/api/statistics')
    vi.mocked(statisticsApi.get).mockResolvedValue({
      specimens: {
        total: 0,
        bySourceType: {},
        bySpecimenType: {},
        byStudy: {},
        collectionTimeline: [],
        creationTimeline: [],
      },
      containers: {
        total: 0,
        byType: {},
        byTags: {},
        byStatus: {},
        averagePerSpecimen: 0,
      },
      storage: {
        byLocation: [],
        byRootLocation: {},
      },
    })
    const { container } = await render(<Statistics />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /statistics/i })).toBeInTheDocument()
    })
    expect(container).toBeInTheDocument()
    // Should show zero values without crashing (multiple stat cards show "0")
    expect(screen.getAllByText('0').length).toBeGreaterThan(0)
  })

  it('shows PageError with retry when statistics load fails', async () => {
    vi.mocked(statisticsApi.get).mockRejectedValue(new Error('Server error'))
    await render(<Statistics />)
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(screen.getByText(/Could not load statistics/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument()
    })
  })

  it('filters and labels the date range as Specimen created', async () => {
    const user = userEvent.setup()
    await render(<Statistics />)
    await user.click(await screen.findByRole('button', { name: /filters/i }))

    await user.type(screen.getByLabelText('Specimen Created From'), '2024-01-01')
    await user.type(screen.getByLabelText('Specimen Created To'), '2024-12-31')
    await user.click(screen.getByRole('button', { name: /apply filters/i }))

    const fromChip = (await screen.findByRole('button', { name: 'Remove Specimen created from filter' })).parentElement!
    expect(fromChip).toHaveTextContent('Specimen created from 2024-01-01')
    const toChip = screen.getByRole('button', { name: 'Remove Specimen created to filter' }).parentElement!
    expect(toChip).toHaveTextContent('Specimen created to 2024-12-31')
    expect(statisticsApi.get).toHaveBeenLastCalledWith(
      expect.objectContaining({ created_from: '2024-01-01', created_to: '2024-12-31' }),
    )
  })

  // We do not defend against malformed API responses: the server is under our control
  // and must return the full StatisticsData shape; malformed data indicates a server bug and we fail loudly.
})
