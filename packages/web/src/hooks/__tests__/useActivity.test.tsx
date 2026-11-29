import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'

vi.mock('../../lib/api/activity', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('activity', {
    activityLogApi: {
      list: vi.fn(),
      recordHistory: vi.fn(),
      recent: vi.fn(),
      redact: vi.fn(),
    },
  })
})

import { activityLogApi } from '../../lib/api/activity'
import { activityKeys, useActivityList, useRecordHistory, useRedactActivityEvent } from '../useActivity'
import { dashboardKeys } from '../useDashboard'

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
}

describe('useActivity hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('loads record history via activityLogApi.recordHistory', async () => {
    vi.mocked(activityLogApi.recordHistory).mockResolvedValue({
      record: { type: 'container', id: '7' },
      events: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false },
      trackingStartedAt: '2026-11-01 00:00:00',
      createdBeforeTracking: false,
    })

    const { result } = renderHook(() => useRecordHistory('container', 7, { page: 1, limit: 20 }), {
      wrapper: createWrapper(),
    })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(activityLogApi.recordHistory).toHaveBeenCalledWith('container', 7, {
      page: 1,
      limit: 20,
    })
    expect(result.current.data?.record.id).toBe('7')
  })

  it('does not fetch when entityId is undefined', () => {
    const { result } = renderHook(() => useRecordHistory('container', undefined), {
      wrapper: createWrapper(),
    })
    expect(result.current.fetchStatus).toBe('idle')
    expect(activityLogApi.recordHistory).not.toHaveBeenCalled()
  })

  it('surfaces errors cleanly on useActivityList', async () => {
    vi.mocked(activityLogApi.list).mockRejectedValue(new Error('Network down'))

    const { result } = renderHook(() => useActivityList({ page: 1 }), {
      wrapper: createWrapper(),
    })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error?.message).toBe('Network down')
  })

  it('redacts an event and invalidates activity and dashboard queries', async () => {
    vi.mocked(activityLogApi.redact).mockResolvedValue({
      event: {
        id: 14,
        action: 'container.updated',
        category: 'data',
        redactedAt: '2026-11-11 10:00:00',
        redactedByUser: { id: 1, name: 'Ada Admin' },
      },
      redactedFields: ['changes.comment'],
      redactionEventId: 15,
    })

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    })
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )

    const { result } = renderHook(() => useRedactActivityEvent(), { wrapper })
    await result.current.mutateAsync(14)

    expect(activityLogApi.redact).toHaveBeenCalledWith(14)
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: activityKeys.all })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: dashboardKeys.all })
  })
})
