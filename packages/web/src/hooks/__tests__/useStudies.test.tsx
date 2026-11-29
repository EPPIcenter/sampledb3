import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ReactNode } from 'react'
import { ToastProvider } from '../../contexts/ToastContext'
import { activityKeys } from '../useActivity'
import {
  useStudies,
  useStudy,
  useStudySubjects,
  useCreateStudy,
  useUpdateStudy,
  useStudySummaryCards,
  studyKeys,
} from '../useStudies'
import { invalidateAfterBulkWrite } from '../../lib/query-client'
import { studiesApi, type StudySummaryBasic } from '../../lib/api/studies'

vi.mock('../../lib/api/studies', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { studiesHooksMock } = await import('../../__tests__/helpers/mock-api-templates')
  return createMockedDomainModule('studies', studiesHooksMock())
})

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        gcTime: 0,
      },
      mutations: {
        retry: false,
      },
    },
  })

  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        {children}
      </ToastProvider>
    </QueryClientProvider>
  )
}

describe('useStudies Hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useStudies', () => {
    it('should fetch and return studies', async () => {
      const mockData = {
        studies: [
          { id: 1, title: 'Study 1', shortCode: 'ST1', isLongitudinal: false, leadPerson: 'Lead 1', created: '2024-01-01', lastUpdated: '2024-01-01' },
          { id: 2, title: 'Study 2', shortCode: 'ST2', isLongitudinal: false, leadPerson: 'Lead 2', created: '2024-01-01', lastUpdated: '2024-01-01' },
        ],
        pagination: { total: 2, page: 1, limit: 10, totalPages: 1 },
      }

      vi.mocked(studiesApi.list).mockResolvedValue(mockData)

      const { result } = renderHook(() => useStudies(), {
        wrapper: createWrapper(),
      })

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true)
      })

      expect(result.current.data).toEqual(mockData)
      expect(studiesApi.list).toHaveBeenCalledWith(undefined, undefined)
    })

    it('should pass search and pagination parameters', async () => {
      const mockData = { studies: [], pagination: { total: 0, page: 1, limit: 10, totalPages: 0 } }

      vi.mocked(studiesApi.list).mockResolvedValue(mockData)

      const { result } = renderHook(() => useStudies('test', { page: 2, limit: 20 }), {
        wrapper: createWrapper(),
      })

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true)
      })

      expect(studiesApi.list).toHaveBeenCalledWith('test', { page: 2, limit: 20 })
    })
  })

  describe('useStudy', () => {
    it('should fetch a single study by ID', async () => {
      const mockData = {
        study: {
          id: 1,
          title: 'Test Study',
          shortCode: 'TEST',
          isLongitudinal: false,
          leadPerson: 'Dr. Test',
          created: '2024-01-01',
          lastUpdated: '2024-01-01',
        },
      }

      vi.mocked(studiesApi.get).mockResolvedValue(mockData)

      const { result } = renderHook(() => useStudy(1), {
        wrapper: createWrapper(),
      })

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true)
      })

      expect(result.current.data).toEqual(mockData.study)
      expect(studiesApi.get).toHaveBeenCalledWith(1)
    })

    it('should not fetch when ID is falsy', () => {
      const { result } = renderHook(() => useStudy(0), {
        wrapper: createWrapper(),
      })

      expect(result.current.isFetching).toBe(false)
      expect(studiesApi.get).not.toHaveBeenCalled()
    })
  })

  describe('useStudySubjects', () => {
    it('should fetch study subjects', async () => {
      const mockData = {
        subjects: [
          { id: 1, name: 'Subject 1', studyId: 1, created: '2024-01-01', lastUpdated: '2024-01-01' },
        ],
        pagination: { total: 1, page: 1, limit: 10, totalPages: 1 },
      }

      vi.mocked(studiesApi.getSubjects).mockResolvedValue(mockData)

      const { result } = renderHook(() => useStudySubjects(1), {
        wrapper: createWrapper(),
      })

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true)
      })

      expect(result.current.data).toEqual(mockData)
      expect(studiesApi.getSubjects).toHaveBeenCalledWith(1, undefined)
    })
  })

  describe('useCreateStudy', () => {
    it('should create a study and invalidate queries', async () => {
      const mockCreated = {
        study: {
          id: 3,
          title: 'New Study',
          shortCode: 'NEW',
          isLongitudinal: false,
          leadPerson: 'Dr. New',
          created: '2024-01-01',
          lastUpdated: '2024-01-01',
        },
      }

      vi.mocked(studiesApi.create).mockResolvedValue(mockCreated)

      const queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })

      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            {children}
          </ToastProvider>
        </QueryClientProvider>
      )

      const { result } = renderHook(() => useCreateStudy(), {
        wrapper,
      })

      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

      result.current.mutate({
        title: 'New Study',
        shortCode: 'NEW',
        isLongitudinal: false,
        leadPerson: 'Dr. New',
      })

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true)
      })

      expect(studiesApi.create).toHaveBeenCalled()
      expect(result.current.data).toEqual(mockCreated.study)
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: activityKeys.all })
    })

    it('invalidates the Studies page list of all studies', async () => {
      vi.mocked(studiesApi.create).mockResolvedValue({
        study: { id: 4, title: 'T', shortCode: 'T4', isLongitudinal: false, leadPerson: 'L', created: '2024-01-01', lastUpdated: '2024-01-01' },
      })
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
      queryClient.setQueryData(studyKeys.browse(''), { studies: [], total: 0 })
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>{children}</ToastProvider>
        </QueryClientProvider>
      )

      const { result } = renderHook(() => useCreateStudy(), { wrapper })
      result.current.mutate({ title: 'T', shortCode: 'T4', isLongitudinal: false, leadPerson: 'L' })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(queryClient.getQueryState(studyKeys.browse(''))?.isInvalidated).toBe(true)
    })
  })

  describe('useUpdateStudy', () => {
    it('should update a study and invalidate queries', async () => {
      const mockUpdated = {
        study: {
          id: 1,
          title: 'Updated Study',
          shortCode: 'UPD',
          isLongitudinal: true,
          leadPerson: 'Dr. Updated',
          created: '2024-01-01',
          lastUpdated: '2024-01-02',
        },
      }

      vi.mocked(studiesApi.update).mockResolvedValue(mockUpdated)

      const queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false, gcTime: 0 },
          mutations: { retry: false },
        },
      })

      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            {children}
          </ToastProvider>
        </QueryClientProvider>
      )

      const { result } = renderHook(() => useUpdateStudy(), {
        wrapper,
      })

      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries')

      result.current.mutate({
        id: 1,
        data: { title: 'Updated Study' },
      })

      await waitFor(() => {
        expect(result.current.isSuccess).toBe(true)
      })

      expect(studiesApi.update).toHaveBeenCalledWith(1, { title: 'Updated Study' })
      expect(result.current.data).toEqual(mockUpdated.study)
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: activityKeys.all })
    })
  })
})

describe('useStudySummaryCards', () => {
  function summary(studyId: number, totalSpecimens: number) {
    return { studyId, totalSpecimens } as unknown as StudySummaryBasic
  }

  function setup() {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    })
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
    return { queryClient, ...renderHook(() => useStudySummaryCards(), { wrapper }) }
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('loads a card once while its summary is current', async () => {
    vi.mocked(studiesApi.getSummaries).mockResolvedValue({ summaries: [summary(1, 4)] })
    const { result } = setup()

    act(() => result.current.prefetch([1]))
    await waitFor(() => expect(result.current.getCardState(1).summary).toEqual(summary(1, 4)))
    act(() => result.current.prefetch([1]))

    expect(studiesApi.getSummaries).toHaveBeenCalledTimes(1)
  })

  it('refetches a loaded card when a write invalidates it', async () => {
    vi.mocked(studiesApi.getSummaries)
      .mockResolvedValueOnce({ summaries: [summary(1, 4), summary(2, 0)] })
      .mockResolvedValueOnce({ summaries: [summary(1, 5), summary(2, 1)] })
    const { queryClient, result } = setup()

    act(() => result.current.prefetch([1, 2]))
    await waitFor(() => expect(result.current.getCardState(1).summary).toEqual(summary(1, 4)))

    await act(() => invalidateAfterBulkWrite(queryClient))

    await waitFor(() => expect(result.current.getCardState(1).summary).toEqual(summary(1, 5)))
    expect(result.current.getCardState(2).summary).toEqual(summary(2, 1))
    expect(studiesApi.getSummaries).toHaveBeenCalledTimes(2)
    expect(studiesApi.getSummaries).toHaveBeenLastCalledWith([1, 2])
  })

  it('refetches an invalidated card that comes into view later', async () => {
    vi.mocked(studiesApi.getSummaries)
      .mockResolvedValueOnce({ summaries: [summary(1, 4)] })
      .mockResolvedValueOnce({ summaries: [summary(1, 5)] })
    const { queryClient, result, unmount } = setup()
    act(() => result.current.prefetch([1]))
    await waitFor(() => expect(result.current.getCardState(1).summary).toEqual(summary(1, 4)))
    unmount()

    // The write happens on another page; the Studies page is not mounted.
    await invalidateAfterBulkWrite(queryClient)
    const remounted = renderHook(() => useStudySummaryCards(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    })
    act(() => remounted.result.current.prefetch([1]))

    await waitFor(() => expect(remounted.result.current.getCardState(1).summary).toEqual(summary(1, 5)))
    expect(studiesApi.getSummaries).toHaveBeenCalledTimes(2)
  })
})
