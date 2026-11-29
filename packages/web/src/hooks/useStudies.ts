import { useCallback, useEffect, useRef, useState } from 'react'
import {
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
  keepPreviousData,
} from '@tanstack/react-query'
import { studiesApi, type Study, type StudySummaryBasic } from '../lib/api/studies'
import { api } from '../lib/api/client'
import { useToast } from '../contexts/ToastContext'
import { dashboardKeys } from './useDashboard'
import { activityKeys } from './useActivity'

export const studyKeys = {
  all: ['studies'] as const,
  lists: () => [...studyKeys.all, 'list'] as const,
  list: (filters?: { search?: string; page?: number; limit?: number }) =>
    [...studyKeys.lists(), filters] as const,
  /** Every study matching the search, for the Studies page. */
  browse: (search: string) => [...studyKeys.lists(), 'browse', { search }] as const,
  leadPersons: () => [...studyKeys.all, 'lead-persons'] as const,
  details: () => [...studyKeys.all, 'detail'] as const,
  detail: (id: number) => [...studyKeys.details(), id] as const,
  specimenCount: (shortCode: string) => [...studyKeys.all, 'specimen-count', shortCode] as const,
  summaryCard: (id: number) => [...studyKeys.all, 'summary-card', id] as const,
}

/** Page size for loading every study; the API clamps it to its configured maximum. */
const ALL_STUDIES_PAGE_LIMIT = 1000

function summaryBatchKey(ids: number[]) {
  return [...studyKeys.all, 'summaries-batch', [...ids].sort((a, b) => a - b)] as const
}

/** A card is resolved once loaded, until a write invalidates it. */
function isSummaryCardResolved(queryClient: QueryClient, id: number): boolean {
  const state = queryClient.getQueryState(studyKeys.summaryCard(id))
  return (state?.status === 'success' || state?.status === 'error') && !state.isInvalidated
}

export async function prefetchStudySummaryCards(
  queryClient: QueryClient,
  studyIds: number[]
): Promise<void> {
  const toFetch = studyIds.filter((id) => !isSummaryCardResolved(queryClient, id))
  if (toFetch.length === 0) return

  await queryClient.fetchQuery({
    queryKey: summaryBatchKey(toFetch),
    queryFn: async () => {
      const { summaries } = await studiesApi.getSummaries(toFetch)
      const found = new Set(summaries.map((s) => s.studyId))
      summaries.forEach((summary) => {
        queryClient.setQueryData(studyKeys.summaryCard(summary.studyId), summary)
      })
      toFetch
        .filter((id) => !found.has(id))
        .forEach((id) => queryClient.setQueryData(studyKeys.summaryCard(id), null))
      return summaries
    },
    // Callers pass only unresolved cards, so fetch even when an earlier batch of the same ids is cached.
    staleTime: 0,
  })
}

/** Batched lazy summaries for Studies list cards (viewport-driven prefetch). */
export function useStudySummaryCards() {
  const queryClient = useQueryClient()
  const [cacheTick, setCacheTick] = useState(0)
  const loadingIdsRef = useRef(new Set<number>())
  /** Cards this page has asked for, so an invalidated one on screen refetches. */
  const requestedIdsRef = useRef(new Set<number>())

  const prefetch = useCallback(
    (studyIds: number[]) => {
      studyIds.forEach((id) => requestedIdsRef.current.add(id))
      const toFetch = studyIds.filter((id) => !isSummaryCardResolved(queryClient, id))
      if (toFetch.length === 0) return
      toFetch.forEach((id) => loadingIdsRef.current.add(id))
      setCacheTick((n) => n + 1)
      void prefetchStudySummaryCards(queryClient, toFetch).finally(() => {
        toFetch.forEach((id) => loadingIdsRef.current.delete(id))
        setCacheTick((n) => n + 1)
      })
    },
    [queryClient]
  )

  useEffect(() => {
    let invalidatedIds: number[] = []
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      const key = event.query.queryKey
      if (
        key[0] !== studyKeys.all[0] ||
        (key[1] !== 'summary-card' && key[1] !== 'summaries-batch')
      ) {
        return
      }
      setCacheTick((n) => n + 1)
      const id = key[2]
      if (
        key[1] === 'summary-card' &&
        typeof id === 'number' &&
        requestedIdsRef.current.has(id) &&
        event.type === 'updated' &&
        event.action.type === 'invalidate'
      ) {
        // An invalidation marks every card in one pass; refetch them in one batch.
        if (invalidatedIds.length === 0) {
          queueMicrotask(() => {
            const ids = invalidatedIds
            invalidatedIds = []
            prefetch(ids)
          })
        }
        invalidatedIds.push(id)
      }
    })
    return unsubscribe
  }, [queryClient, prefetch])

  const getCardState = useCallback(
    (studyId: number): { summary?: StudySummaryBasic | null; loading: boolean } => {
      void cacheTick
      const cached = queryClient.getQueryData<StudySummaryBasic | null>(
        studyKeys.summaryCard(studyId)
      )
      return {
        summary: cached,
        loading: loadingIdsRef.current.has(studyId),
      }
    },
    [queryClient, cacheTick]
  )

  return { prefetch, getCardState }
}

export function useStudies(
  search?: string,
  params?: { page?: number; limit?: number },
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: studyKeys.list({ search, ...params }),
    queryFn: () => studiesApi.list(search, params),
    enabled: options?.enabled ?? true,
  })
}

/**
 * Every study matching the search, fetching each page the API reports, so the page can
 * sort and filter the whole list rather than the pages loaded so far.
 */
export async function listAllStudies(search?: string): Promise<{ studies: Study[]; total: number }> {
  const first = await studiesApi.list(search || undefined, { page: 1, limit: ALL_STUDIES_PAGE_LIMIT })
  const totalPages = first.pagination?.totalPages ?? 1
  const rest = await Promise.all(
    Array.from({ length: Math.max(0, totalPages - 1) }, (_, i) =>
      studiesApi.list(search || undefined, { page: i + 2, limit: ALL_STUDIES_PAGE_LIMIT })
    )
  )
  const studies = [...first.studies, ...rest.flatMap((page) => page.studies)]
  return { studies, total: first.pagination?.total ?? studies.length }
}

/** All studies matching the search (the Studies page sorts and filters them client-side). */
export function useAllStudies(search: string, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: studyKeys.browse(search),
    queryFn: () => listAllStudies(search),
    enabled: options?.enabled ?? true,
  })
}

export function useStudyLeadPersons() {
  return useQuery({
    queryKey: studyKeys.leadPersons(),
    queryFn: async () => {
      const res = await listAllStudies()
      const leads = new Set(res.studies.map((s) => s.leadPerson).filter(Boolean))
      return Array.from(leads).sort() as string[]
    },
  })
}

export function useStudy(id: number) {
  return useQuery({
    queryKey: studyKeys.detail(id),
    queryFn: async () => {
      const res = await studiesApi.get(id)
      return res.study
    },
    enabled: !!id,
  })
}

/**
 * One page of a study's subjects. `search` matches a name containing the text or the exact
 * subject ID, on the server.
 */
export function useStudySubjects(
  studyId: number,
  params?: { page?: number; limit?: number; search?: string },
  /** `keepPreviousResults`: while new params load, keep showing the last results (a search box). */
  options?: { enabled?: boolean; keepPreviousResults?: boolean },
) {
  return useQuery({
    queryKey: [...studyKeys.detail(studyId), 'subjects', params],
    queryFn: async () => {
      const res = await studiesApi.getSubjects(studyId, params)
      return res
    },
    enabled: !!studyId && (options?.enabled ?? true),
    ...(options?.keepPreviousResults ? { placeholderData: keepPreviousData } : {}),
  })
}

export function useStudySummary(studyId: number) {
  return useQuery({
    queryKey: [...studyKeys.detail(studyId), 'summary'],
    queryFn: () => studiesApi.getSummary(studyId),
    enabled: !!studyId,
  })
}

export function useStudyTimeline(studyId: number) {
  return useQuery({
    queryKey: [...studyKeys.detail(studyId), 'timeline'],
    queryFn: () => studiesApi.getTimeline(studyId),
    enabled: !!studyId,
  })
}

export function useStudySpecimenCount(shortCode: string | undefined) {
  return useQuery({
    queryKey: studyKeys.specimenCount(shortCode ?? ''),
    queryFn: async () => {
      const response = await api.get<{ pagination?: { total: number } }>('/specimens', {
        params: { study: shortCode, limit: 1 },
      })
      return response.pagination?.total ?? 0
    },
    enabled: !!shortCode,
  })
}

export function useCreateStudy(options?: { silent?: boolean }) {
  const queryClient = useQueryClient()
  const { success, error: showError } = useToast()

  return useMutation({
    mutationFn: async (data: Omit<Study, 'id' | 'created' | 'lastUpdated'>) => {
      const res = await studiesApi.create(data)
      return res.study
    },
    onError: (err: unknown) => {
      if (options?.silent) return
      const message =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      showError(message || 'Failed to create study')
    },
    onSuccess: () => {
      // Every studies query (lists, lead persons, summaries) can change.
      void queryClient.invalidateQueries({ queryKey: studyKeys.all })
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all })
      void queryClient.invalidateQueries({ queryKey: activityKeys.all })
      success('Study created successfully')
    },
  })
}

export function useUpdateStudy(options?: { silent?: boolean }) {
  const queryClient = useQueryClient()
  const { success, error: showError } = useToast()

  return useMutation({
    mutationFn: async ({
      id,
      data,
    }: {
      id: number
      data: Partial<
        Pick<Study, 'title' | 'leadPerson' | 'shortCode' | 'description' | 'isLongitudinal'>
      >
    }) => {
      const res = await studiesApi.update(id, data)
      return res.study
    },
    onError: (err: unknown) => {
      if (options?.silent) return
      const message =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      showError(message || 'Failed to update study')
    },
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: studyKeys.all })
      void queryClient.invalidateQueries({ queryKey: dashboardKeys.all })
      void queryClient.invalidateQueries({ queryKey: activityKeys.all })
      success('Study updated successfully')
    },
  })
}
