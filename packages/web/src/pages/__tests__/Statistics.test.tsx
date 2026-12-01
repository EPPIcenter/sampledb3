import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import Statistics from '../Statistics'
import { statisticsApi, type StatisticsData } from '../../lib/api/statistics'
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
    vi.mocked(statisticsApi.get).mockReset()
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

  it('shows loading state while initial statistics request is pending', async () => {
    let resolveRequest: (value: StatisticsData) => void = () => {}
    vi.mocked(statisticsApi.get).mockReturnValue(
      new Promise<StatisticsData>((resolve) => {
        resolveRequest = resolve
      }),
    )

    await render(<Statistics />)

    expect(screen.getByText('Loading statistics…')).toBeInTheDocument()

    resolveRequest(emptyStatisticsData)
    expect(await screen.findByRole('heading', { name: /statistics/i })).toBeInTheDocument()
  })

  it('shows PageError with retry when statistics load fails and recovers on retry', async () => {
    const user = userEvent.setup()
    vi.mocked(statisticsApi.get)
      .mockRejectedValueOnce(new Error('Server error'))
      .mockResolvedValueOnce(emptyStatisticsData)

    await render(<Statistics />)
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument()
      expect(screen.getByText(/Could not load statistics/i)).toBeInTheDocument()
    })

    await user.click(screen.getByRole('button', { name: /try again/i }))

    expect(await screen.findByRole('radiogroup', { name: 'Custody status' })).toBeInTheDocument()
    expect(statisticsApi.get).toHaveBeenCalledTimes(2)
  })

  it('defaults Custody status to On-site and updates metrics when toggling archived views', async () => {
    const user = userEvent.setup()
    const makeStats = (specimenTotal: number, containerTotal: number): StatisticsData => ({
      specimens: {
        total: specimenTotal,
        bySourceType: { subject: specimenTotal },
        bySpecimenType: { Blood: specimenTotal },
        byStudy: { ST1: specimenTotal },
        collectionTimeline: [],
        creationTimeline: [],
      },
      containers: {
        total: containerTotal,
        byType: containerTotal > 0 ? { micronix_tube: containerTotal } : {},
        byTags: {},
        byStatus: containerTotal > 0 ? { 'In Use': containerTotal } : {},
        averagePerSpecimen: specimenTotal > 0 ? Number((containerTotal / specimenTotal).toFixed(2)) : 0,
      },
      storage: {
        byLocation: containerTotal > 0 ? [{ location: 'Freezer 1', count: containerTotal }] : [],
        byRootLocation: containerTotal > 0 ? { 'Freezer 1': containerTotal } : {},
      },
    })

    vi.mocked(statisticsApi.get).mockImplementation(async (filters) => {
      const custody = filters?.custody
      if (!custody) return makeStats(12, 10)
      if (custody.includes('on_site') && custody.includes('archived')) return makeStats(12, 15)
      if (custody.includes('archived')) return makeStats(12, 5)
      return makeStats(12, 10)
    })

    await render(<Statistics />)

    const custodyGroup = await screen.findByRole('radiogroup', { name: 'Custody status' })
    expect(within(custodyGroup).getByRole('radio', { name: 'On-site' })).toHaveAttribute('aria-checked', 'true')
    expect(within(custodyGroup).getByRole('radio', { name: 'Include archived' })).toHaveAttribute('aria-checked', 'false')
    expect(within(custodyGroup).getByRole('radio', { name: 'Archived only' })).toHaveAttribute('aria-checked', 'false')
    expect(statisticsApi.get).toHaveBeenLastCalledWith({})
    expect(screen.getByText(/10 containers across 1 types/i)).toBeInTheDocument()

    await user.click(within(custodyGroup).getByRole('radio', { name: 'Include archived' }))
    await waitFor(() => {
      expect(statisticsApi.get).toHaveBeenLastCalledWith({ custody: ['on_site', 'archived'] })
      expect(screen.getByText(/15 containers across 1 types/i)).toBeInTheDocument()
    })
    const includeChip = screen.getByRole('button', { name: 'Remove Custody filter' }).parentElement!
    expect(includeChip).toHaveTextContent('Custody Include archived')

    await user.click(within(custodyGroup).getByRole('radio', { name: 'Archived only' }))
    await waitFor(() => {
      expect(statisticsApi.get).toHaveBeenLastCalledWith({ custody: ['archived'] })
      expect(screen.getByText(/5 containers across 1 types/i)).toBeInTheDocument()
    })
    const archivedChip = screen.getByRole('button', { name: 'Remove Custody filter' }).parentElement!
    expect(archivedChip).toHaveTextContent('Custody Archived only')

    await user.click(screen.getByRole('button', { name: 'Remove Custody filter' }))
    await waitFor(() => {
      expect(within(custodyGroup).getByRole('radio', { name: 'On-site' })).toHaveAttribute('aria-checked', 'true')
      expect(statisticsApi.get).toHaveBeenLastCalledWith({})
      expect(screen.getByText(/10 containers across 1 types/i)).toBeInTheDocument()
    })
    expect(screen.queryByRole('button', { name: 'Remove Custody filter' })).not.toBeInTheDocument()
  })

  it('shows refreshing banner while toggling Custody status', async () => {
    const user = userEvent.setup()
    let resolveArchived: (value: StatisticsData) => void = () => {}
    vi.mocked(statisticsApi.get)
      .mockResolvedValueOnce(emptyStatisticsData)
      .mockReturnValueOnce(
        new Promise<StatisticsData>((resolve) => {
          resolveArchived = resolve
        }),
      )

    await render(<Statistics />)
    const custodyGroup = await screen.findByRole('radiogroup', { name: 'Custody status' })

    await user.click(within(custodyGroup).getByRole('radio', { name: 'Archived only' }))

    expect(await screen.findByText('Updating statistics…')).toBeInTheDocument()

    resolveArchived(emptyStatisticsData)
    await waitFor(() => {
      expect(screen.queryByText('Updating statistics…')).not.toBeInTheDocument()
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
