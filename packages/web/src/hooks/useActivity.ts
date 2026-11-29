import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  activityLogApi,
  type ActivityListParams,
  type RecordHistoryParams,
} from '../lib/api/activity'
import { invalidateDashboardQueries } from './useDashboard'

export const activityKeys = {
  all: ['activity'] as const,
  lists: () => [...activityKeys.all, 'list'] as const,
  list: (params?: ActivityListParams) => [...activityKeys.lists(), params] as const,
  records: () => [...activityKeys.all, 'record'] as const,
  record: (entityType: string, entityId: string | number, params?: RecordHistoryParams) =>
    [...activityKeys.records(), entityType, String(entityId), params] as const,
}

/**
 * Query a paged, filtered Activity list (no toast on fetch failure per ADR 0001).
 */
export function useActivityList(
  params?: ActivityListParams,
  options?: { enabled?: boolean },
) {
  return useQuery({
    queryKey: activityKeys.list(params),
    queryFn: () => activityLogApi.list(params),
    enabled: options?.enabled ?? true,
  })
}

/**
 * Query a single record's Activity history newest-first (no toast on fetch failure per ADR 0001).
 */
export function useRecordHistory(
  entityType: string,
  entityId: string | number | undefined,
  params?: RecordHistoryParams,
  options?: { enabled?: boolean },
) {
  const hasId = entityId !== undefined && String(entityId).trim().length > 0
  return useQuery({
    queryKey: activityKeys.record(entityType, entityId ?? '', params),
    queryFn: () => activityLogApi.recordHistory(entityType, entityId!, params),
    enabled: hasId && (options?.enabled ?? true),
  })
}

/**
 * Admin-only mutation to redact free-text fields from an existing Activity event.
 * Invalidates all Activity queries and Dashboard widgets on success (ADR 0001).
 */
export function useRedactActivityEvent() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (eventId: number) => activityLogApi.redact(eventId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: activityKeys.all })
      invalidateDashboardQueries(queryClient)
    },
  })
}
