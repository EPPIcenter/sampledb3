import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.unmock('../activity')

vi.mock('../client', async () => {
  const { createMockedDomainModule } = await import('../../../__tests__/helpers/mock-api')
  return createMockedDomainModule('client', {
    default: {
      get: vi.fn(),
      post: vi.fn(),
    },
  })
})

import { api } from '../client'
import { activityLogApi } from '../activity'
import { ApiContractError } from '../parse-response'

describe('activityLogApi', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('fetches and validates GET /activity wire payload', async () => {
    vi.mocked(api.get).mockResolvedValue({
      events: [
        {
          id: 1,
          occurredAt: '2026-11-10 10:00:00',
          category: 'import',
          action: 'import.bulk_combined',
          outcome: 'succeeded',
          actor: { type: 'user', id: 2, name: 'Maya Chen', role: 'member' },
          channel: 'mcp',
          connectedApp: { id: 'app-1', name: 'Claude Code' },
          count: 1,
        },
      ],
      pagination: { page: 1, limit: 25, total: 1, totalPages: 1, hasMore: false },
      trackingStartedAt: '2026-11-01 00:00:00',
    })

    const res = await activityLogApi.list({ category: 'import', page: 1 })
    expect(api.get).toHaveBeenCalledWith('/activity', { params: { category: 'import', page: 1 } })
    expect(res.events).toHaveLength(1)
    expect(res.events[0].connectedApp?.name).toBe('Claude Code')
  })

  it('fetches and validates GET /activity/records/:type/:id wire payload', async () => {
    vi.mocked(api.get).mockResolvedValue({
      record: { type: 'container', id: '42', createdAt: '2026-10-01 00:00:00' },
      events: [],
      pagination: { page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false },
      trackingStartedAt: '2026-11-01 00:00:00',
      createdBeforeTracking: true,
    })

    const res = await activityLogApi.recordHistory('container', 42, { page: 1, limit: 20 })
    expect(api.get).toHaveBeenCalledWith('/activity/records/container/42', {
      params: { page: 1, limit: 20 },
    })
    expect(res.createdBeforeTracking).toBe(true)
  })

  it('rejects malformed payloads with ApiContractError', async () => {
    vi.mocked(api.get).mockResolvedValue({
      events: [
        {
          id: 1,
          occurredAt: '2026-11-10 10:00:00',
          category: 'data',
          action: 'container.updated',
          outcome: 'succeeded',
          actor: { type: 'user', name: 'Maya', email: 'maya@lab.org' },
          channel: 'web',
          count: 1,
        },
      ],
      pagination: { page: 1, limit: 25, total: 1, totalPages: 1, hasMore: false },
    })

    await expect(activityLogApi.list()).rejects.toThrow(ApiContractError)
  })

  it('fetches and validates GET /activity/recent wire payload', async () => {
    vi.mocked(api.get).mockResolvedValue({
      events: [
        {
          id: 9,
          occurredAt: '2026-11-10 10:00:00',
          category: 'import',
          action: 'import.bulk_combined',
          outcome: 'succeeded',
          actor: { type: 'user', id: 2, name: 'Maya', role: 'member' },
          channel: 'mcp',
          connectedApp: { id: 'app-1', name: 'Claude Code' },
          target: { type: 'study', id: '1', label: 'MAL-01' },
          summary: { atomicMode: 'full_file', containersCreated: 96, specimensCreated: 0, subjectsCreated: 0 },
          count: 1,
        },
      ],
      trackingStartedAt: '2026-11-01 00:00:00',
    })

    const res = await activityLogApi.recent(10)
    expect(api.get).toHaveBeenCalledWith('/activity/recent', { params: { limit: 10 } })
    expect(res.events).toHaveLength(1)
    expect(res.events[0].connectedApp?.name).toBe('Claude Code')
  })

  it('posts admin redaction via POST /activity/:id/redact', async () => {
    vi.mocked(api.post).mockResolvedValue({
      event: {
        id: 5,
        action: 'container.updated',
        category: 'data',
        redactedAt: '2026-11-11 10:00:00',
        redactedByUser: { id: 1, name: 'Ada Admin' },
      },
      redactedFields: ['changes.comment'],
      redactionEventId: 12,
    })

    const res = await activityLogApi.redact(5)
    expect(api.post).toHaveBeenCalledWith('/activity/5/redact')
    expect(res.redactedFields).toEqual(['changes.comment'])
    expect(res.event.redactedByUser).toEqual({ id: 1, name: 'Ada Admin' })
  })

  it('rejects malformed POST /activity/:id/redact payloads with ApiContractError (Finding 3)', async () => {
    vi.mocked(api.post).mockResolvedValue({
      event: {
        id: 5,
        action: 'container.updated',
        category: 'data',
        redactedAt: '2026-11-11 10:00:00',
        redactedBy: 1,
      },
      redactedFields: ['changes.comment'],
      redactionEventId: 12,
    })

    await expect(activityLogApi.redact(5)).rejects.toThrow(ApiContractError)
  })
})
