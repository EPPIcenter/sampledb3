import {
  activityListWireSchema,
  activityRedactionWireSchema,
  recentActivityWireSchema,
  recordHistoryWireSchema,
  type ActivityCategoryWire,
  type ActivityChannelWire,
  type ActivityEventWire,
  type ActivityListWire,
  type ActivityOutcomeWire,
  type ActivityRedactionWire,
  type RecentActivityWire,
  type RecordHistoryWire,
} from '@sampledb/contract/wire'
import { api } from './client'
import { parseWithSchema } from './parse-response'

export type {
  ActivityCategoryWire,
  ActivityChannelWire,
  ActivityEventWire,
  ActivityListWire,
  ActivityOutcomeWire,
  ActivityRedactionWire,
  RecentActivityWire,
  RecordHistoryWire,
}

export type ActivityRedactionResponse = ActivityRedactionWire

export interface ActivityListParams {
  page?: number
  limit?: number
  actorUserId?: number
  actor?: string
  channel?: ActivityChannelWire | string
  category?: ActivityCategoryWire | string
  action?: string
  outcome?: ActivityOutcomeWire | string
  studyId?: number
  studyShortCode?: string
  targetType?: string
  targetId?: string | number
  connectedAppId?: string
  connectedAppName?: string
  requestId?: string
  search?: string
  from?: string
  to?: string
}

export interface RecordHistoryParams {
  page?: number
  limit?: number
}

export const activityLogApi = {
  list: async (params?: ActivityListParams): Promise<ActivityListWire> => {
    const body = await api.get<unknown>('/activity', { params })
    return parseWithSchema(activityListWireSchema, body, 'GET /activity')
  },

  recordHistory: async (
    entityType: string,
    entityId: string | number,
    params?: RecordHistoryParams,
  ): Promise<RecordHistoryWire> => {
    const path = `/activity/records/${encodeURIComponent(entityType)}/${encodeURIComponent(String(entityId))}`
    const body = await api.get<unknown>(path, { params })
    return parseWithSchema(recordHistoryWireSchema, body, 'GET /activity/records/:type/:id')
  },

  recent: async (limit?: number): Promise<RecentActivityWire> => {
    const body = await api.get<unknown>('/activity/recent', {
      params: limit !== undefined ? { limit } : undefined,
    })
    return parseWithSchema(recentActivityWireSchema, body, 'GET /activity/recent')
  },

  redact: async (eventId: number): Promise<ActivityRedactionWire> => {
    const body = await api.post<unknown>(`/activity/${encodeURIComponent(String(eventId))}/redact`)
    return parseWithSchema(activityRedactionWireSchema, body, 'POST /activity/:id/redact')
  },
}
