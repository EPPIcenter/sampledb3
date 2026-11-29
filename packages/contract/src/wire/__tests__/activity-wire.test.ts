import { describe, expect, it } from 'bun:test'
import {
  activityEventWireSchema,
  activityRedactionWireSchema,
  parseActivityListWire,
  parseActivityRedactionWire,
  parseRecentActivityWire,
  parseRecordHistoryWire,
} from '../activity-wire'

describe('activity wire schemas', () => {
  it('accepts a valid Activity event with omit-on-wire optional fields', () => {
    const parsed = activityEventWireSchema.parse({
      id: 42,
      occurredAt: '2026-11-20 14:30:00',
      category: 'import',
      action: 'import.bulk_combined',
      outcome: 'succeeded',
      actor: {
        type: 'user',
        id: 7,
        name: 'Maya Chen',
        role: 'member',
      },
      channel: 'mcp',
      connectedApp: {
        id: 'app-1',
        name: 'Claude Code',
      },
      target: {
        type: 'study',
        id: '3',
        label: 'MAL-01',
      },
      summary: {
        atomicMode: 'full_file',
        subjectsCreated: 4,
        specimensCreated: 12,
        containersCreated: 96,
      },
      count: 1,
    })

    expect(parsed.actor.name).toBe('Maya Chen')
    expect(parsed.connectedApp?.name).toBe('Claude Code')
  })

  it('rejects email on actor and rejects explicit nulls on optional fields (ADR 0005)', () => {
    const withEmail = activityEventWireSchema.safeParse({
      id: 1,
      occurredAt: '2026-11-20 14:30:00',
      category: 'data',
      action: 'container.updated',
      outcome: 'succeeded',
      actor: {
        type: 'user',
        id: 1,
        name: 'Maya Chen',
        email: 'maya@lab.org',
      },
      channel: 'web',
      count: 1,
    })
    expect(withEmail.success).toBe(false)

    const withNulls = activityEventWireSchema.safeParse({
      id: 1,
      occurredAt: '2026-11-20 14:30:00',
      category: 'data',
      action: 'container.updated',
      outcome: 'succeeded',
      actor: {
        type: 'user',
        name: null,
      },
      channel: 'web',
      count: 1,
    })
    expect(withNulls.success).toBe(false)

    const withRawRedactedBy = activityEventWireSchema.safeParse({
      id: 1,
      occurredAt: '2026-11-20 14:30:00',
      category: 'data',
      action: 'container.updated',
      outcome: 'succeeded',
      actor: { type: 'system' },
      channel: 'system',
      redactedBy: 2,
      count: 1,
    })
    expect(withRawRedactedBy.success).toBe(false)
  })

  it('parses list and record history responses including tracking metadata and relations', () => {
    const list = parseActivityListWire({
      events: [],
      pagination: {
        page: 1,
        limit: 25,
        total: 0,
        totalPages: 0,
        hasMore: false,
      },
      trackingStartedAt: '2026-11-01 00:00:00',
    })
    expect(list.trackingStartedAt).toBe('2026-11-01 00:00:00')

    const history = parseRecordHistoryWire({
      record: {
        type: 'container',
        id: '99',
        createdAt: '2026-10-01 00:00:00',
      },
      events: [
        {
          id: 10,
          occurredAt: '2026-11-05 09:00:00',
          category: 'move',
          action: 'scan_move.executed',
          outcome: 'succeeded',
          actor: { type: 'user', id: 2, name: 'Alex Kim', deactivated: true },
          channel: 'web',
          count: 1,
          relations: ['moved'],
        },
      ],
      pagination: {
        page: 1,
        limit: 20,
        total: 1,
        totalPages: 1,
        hasMore: false,
      },
      trackingStartedAt: '2026-11-01 00:00:00',
      createdBeforeTracking: true,
    })
    expect(history.createdBeforeTracking).toBe(true)
    expect(history.events[0].relations).toEqual(['moved'])

    const recent = parseRecentActivityWire({
      events: [
        {
          id: 11,
          occurredAt: '2026-11-06 11:00:00',
          category: 'import',
          action: 'import.bulk_combined',
          outcome: 'succeeded',
          actor: { type: 'user', id: 1, name: 'Maya Chen' },
          channel: 'mcp',
          connectedApp: { id: 'conn-1', name: 'Claude Code' },
          target: { type: 'study', id: '1', label: 'MAL-01' },
          summary: { atomicMode: 'full_file', containersCreated: 96, specimensCreated: 32, subjectsCreated: 8 },
          count: 1,
        },
      ],
      trackingStartedAt: '2026-11-01 00:00:00',
    })
    expect(recent.events).toHaveLength(1)
    expect(recent.events[0].connectedApp?.name).toBe('Claude Code')
    expect(recent.trackingStartedAt).toBe('2026-11-01 00:00:00')
  })

  it('accepts label-only targets when targetType is omitted (Spec 1)', () => {
    const parsed = activityEventWireSchema.parse({
      id: 77,
      occurredAt: '2026-11-20 14:30:00',
      category: 'security',
      action: 'auth.login_failed',
      outcome: 'failed',
      actor: { type: 'anonymous' },
      channel: 'web',
      target: {
        label: 'Unknown account',
      },
      summary: { reason: 'unknown_account', unknownAccount: true },
      count: 3,
    })

    expect(parsed.target).toEqual({ label: 'Unknown account' })
  })

  it('accepts optional boolean redactable and rejects null (Finding 1, ADR 0005)', () => {
    const base = {
      id: 88,
      occurredAt: '2026-11-20 14:30:00',
      category: 'data' as const,
      action: 'container.updated',
      outcome: 'succeeded' as const,
      actor: { type: 'user' as const, id: 1, name: 'Maya Chen' },
      channel: 'web' as const,
      count: 1,
    }

    expect(activityEventWireSchema.parse({ ...base, redactable: true }).redactable).toBe(true)
    expect(activityEventWireSchema.parse({ ...base, redactable: false }).redactable).toBe(false)
    expect(activityEventWireSchema.parse(base).redactable).toBeUndefined()
    expect(activityEventWireSchema.safeParse({ ...base, redactable: null }).success).toBe(false)
  })

  it('parses redaction wire responses and rejects raw redactedBy or null redactedByUser (Finding 3)', () => {
    const valid = parseActivityRedactionWire({
      event: {
        id: 12,
        action: 'container.updated',
        category: 'data',
        redactedAt: '2026-11-20 15:00:00',
        redactedByUser: { id: 1, name: 'Ada Admin', deactivated: true },
        summary: { changes: { comment: { from: '[redacted]', to: '[redacted]' } } },
      },
      redactedFields: ['changes.comment'],
      redactionEventId: 13,
    })
    expect(valid.event.redactedByUser).toEqual({ id: 1, name: 'Ada Admin', deactivated: true })

    const withRawRedactedBy = activityRedactionWireSchema.safeParse({
      event: {
        id: 12,
        action: 'container.updated',
        category: 'data',
        redactedAt: '2026-11-20 15:00:00',
        redactedBy: 1,
      },
      redactedFields: ['changes.comment'],
      redactionEventId: 13,
    })
    expect(withRawRedactedBy.success).toBe(false)

    const withNullRedactedByUser = activityRedactionWireSchema.safeParse({
      event: {
        id: 12,
        action: 'container.updated',
        category: 'data',
        redactedAt: '2026-11-20 15:00:00',
        redactedByUser: null,
      },
      redactedFields: ['changes.comment'],
      redactionEventId: 13,
    })
    expect(withNullRedactedByUser.success).toBe(false)
  })
})
