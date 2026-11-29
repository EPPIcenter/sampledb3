import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import RecordHistoryPanel from '../RecordHistoryPanel'

vi.mock('../../lib/api/activity', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('activity', {
    activityLogApi: {
      list: vi.fn(),
      recordHistory: vi.fn(),
    },
  })
})

import { activityLogApi } from '../../lib/api/activity'

describe('RecordHistoryPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders loading state while fetching history', async () => {
    vi.mocked(activityLogApi.recordHistory).mockReturnValue(new Promise(() => {}))

    await render(<RecordHistoryPanel entityType="container" entityId={42} />)

    expect(screen.getByRole('heading', { name: 'History' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Loading history')
  })

  it('renders events newest first, "via Claude Code" badge, and pre-tracking note', async () => {
    vi.mocked(activityLogApi.recordHistory).mockResolvedValue({
      record: { type: 'container', id: '42', createdAt: '2026-10-01 12:00:00' },
      events: [
        {
          id: 2,
          occurredAt: '2026-11-18 14:30:00',
          category: 'move',
          action: 'scan_move.executed',
          outcome: 'succeeded',
          actor: { type: 'user', id: 2, name: 'Alex Kim' },
          channel: 'web',
          summary: {
            collectionType: 'micronix_plate',
            movedCount: 96,
            sourceCollections: [{ type: 'micronix_plate', name: 'Plate-A' }],
            targetCollections: [{ type: 'micronix_plate', name: 'Plate-B' }],
          },
          count: 1,
        },
        {
          id: 1,
          occurredAt: '2026-11-15 10:00:00',
          category: 'import',
          action: 'import.bulk_combined',
          outcome: 'succeeded',
          actor: { type: 'user', id: 1, name: 'Maya Chen' },
          channel: 'mcp',
          connectedApp: { id: 'conn-1', name: 'Claude Code' },
          summary: {
            atomicMode: 'full_file',
            studyShortCodes: ['MAL-01'],
            subjectsCreated: 4,
            specimensCreated: 12,
            containersCreated: 96,
          },
          count: 1,
        },
      ],
      pagination: { page: 1, limit: 20, total: 2, totalPages: 1, hasMore: false },
      trackingStartedAt: '2026-11-04 12:00:00',
      createdBeforeTracking: true,
    })

    await render(<RecordHistoryPanel entityType="container" entityId={42} />)

    const items = await screen.findAllByRole('listitem')
    expect(items).toHaveLength(2)
    expect(items[0]).toHaveTextContent('Moved from Plate-A to Plate-B in a Scan move of 96 tubes')
    expect(items[0]).toHaveTextContent('Alex Kim')
    expect(items[1]).toHaveTextContent('Imported 96 Containers, 12 Specimens, 4 Subjects into MAL-01')
    expect(items[1]).toHaveTextContent('Maya Chen')
    expect(items[1]).toHaveTextContent('via Claude Code')
    expect(screen.getByText(/History before Nov 4, 2026 isn't recorded\./)).toBeInTheDocument()
  })

  it('renders empty state for new records and pre-tracking note for legacy records with no events', async () => {
    vi.mocked(activityLogApi.recordHistory).mockResolvedValueOnce({
      record: { type: 'study', id: '1', createdAt: '2026-11-20 12:00:00' },
      events: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false },
      trackingStartedAt: '2026-11-04 12:00:00',
      createdBeforeTracking: false,
    })

    await render(<RecordHistoryPanel entityType="study" entityId={1} />)
    expect(await screen.findByText('No activity recorded yet.')).toBeInTheDocument()

    vi.mocked(activityLogApi.recordHistory).mockResolvedValueOnce({
      record: { type: 'study', id: '2', createdAt: '2026-09-01 12:00:00' },
      events: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false },
      trackingStartedAt: '2026-11-04 12:00:00',
      createdBeforeTracking: true,
    })

    await render(<RecordHistoryPanel entityType="study" entityId={2} />)
    expect(
      await screen.findByText(/History before Nov 4, 2026 isn't recorded\./),
    ).toBeInTheDocument()
  })

  it('renders inline error state and retries on click (ADR 0001)', async () => {
    const user = userEvent.setup()
    vi.mocked(activityLogApi.recordHistory)
      .mockRejectedValueOnce(new Error('Database busy'))
      .mockResolvedValueOnce({
        record: { type: 'specimen', id: '5' },
        events: [
          {
            id: 9,
            occurredAt: '2026-11-20 12:00:00',
            category: 'data',
            action: 'specimen.registered',
            outcome: 'succeeded',
            actor: { type: 'user', id: 1, name: 'Maya Chen' },
            channel: 'web',
            summary: { specimenType: 'Whole Blood', containersCreated: 2 },
            count: 1,
          },
        ],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1, hasMore: false },
        createdBeforeTracking: false,
      })

    await render(<RecordHistoryPanel entityType="specimen" entityId={5} />)

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Database busy')

    await user.click(screen.getByRole('button', { name: 'Retry' }))

    expect(
      await screen.findByText('Registered Whole Blood Specimen with 2 Containers'),
    ).toBeInTheDocument()
    await waitFor(() => expect(activityLogApi.recordHistory).toHaveBeenCalledTimes(2))
  })

  it('resets pagination to page 1 when switching to another record (S9)', async () => {
    const user = userEvent.setup()
    vi.mocked(activityLogApi.recordHistory).mockImplementation(async (entityType, entityId, params) => ({
      record: { type: entityType, id: String(entityId) },
      events: [
        {
          id: Number(entityId) * 100 + (params?.page ?? 1),
          occurredAt: '2026-11-20 12:00:00',
          category: 'data',
          action: 'container.updated',
          outcome: 'succeeded',
          actor: { type: 'user', id: 1, name: 'Maya Chen' },
          channel: 'web',
          summary: { changes: { comment: { from: 'a', to: 'b' } } },
          count: 1,
        },
      ],
      pagination: {
        page: params?.page ?? 1,
        limit: 20,
        total: 40,
        totalPages: 2,
        hasMore: (params?.page ?? 1) < 2,
      },
      createdBeforeTracking: false,
    }))

    const { rerender } = await render(<RecordHistoryPanel entityType="container" entityId={42} />)
    expect(await screen.findByText('Page 1 of 2')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Page 2 of 2')).toBeInTheDocument()

    rerender(<RecordHistoryPanel entityType="container" entityId={99} />)
    expect(await screen.findByText('Page 1 of 2')).toBeInTheDocument()

    const callsFor99 = vi
      .mocked(activityLogApi.recordHistory)
      .mock.calls.filter(([, id]) => id === 99)
    expect(callsFor99.length).toBeGreaterThan(0)
    expect(callsFor99.every(([, , params]) => params?.page === 1)).toBe(true)
  })
})
