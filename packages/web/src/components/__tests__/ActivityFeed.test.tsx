import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import type { ActivityEventWire } from '@sampledb/contract/wire'
import { render, screen } from '../../__tests__/helpers/render'
import ActivityFeed from '../dashboard/ActivityFeed'

function makeEvent(overrides: Partial<ActivityEventWire>): ActivityEventWire {
  return {
    id: 1,
    occurredAt: new Date().toISOString().replace('T', ' ').slice(0, 19),
    category: 'data',
    action: 'study.created',
    outcome: 'succeeded',
    actor: { type: 'user', id: 1, name: 'Maya' },
    channel: 'web',
    target: { type: 'study', id: '1', label: 'MAL-01' },
    summary: { shortCode: 'MAL-01' },
    count: 1,
    ...overrides,
  }
}

describe('ActivityFeed', () => {
  it('renders empty state with optional pre-tracking legacy note', async () => {
    await render(<ActivityFeed events={[]} trackingStartedAt="2026-11-01 00:00:00" />)
    expect(screen.getByText(/no recent activity/i)).toBeInTheDocument()
    expect(screen.getByText(/activity before/i)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /view all/i })).toHaveAttribute('href', '/activity')
  })

  it('renders grouped Activity events with actor sentence and via Claude Code badge', async () => {
    const events: ActivityEventWire[] = [
      makeEvent({
        id: 10,
        category: 'import',
        action: 'import.bulk_combined',
        actor: { type: 'user', id: 2, name: 'Maya' },
        channel: 'mcp',
        connectedApp: { id: 'conn-1', name: 'Claude Code' },
        target: { type: 'study', id: '3', label: 'MAL-01' },
        summary: {
          atomicMode: 'full_file',
          studyShortCodes: ['MAL-01'],
          containersCreated: 96,
          specimensCreated: 0,
          subjectsCreated: 0,
        },
      }),
    ]
    await render(<ActivityFeed events={events} />)
    expect(screen.getByText('Maya imported 96 Containers into MAL-01')).toBeInTheDocument()
    expect(screen.getByText('via Claude Code')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Maya imported 96 Containers into MAL-01/i })).toHaveAttribute(
      'href',
      '/studies/3',
    )
  })

  it('shows skeleton when loading', async () => {
    await render(<ActivityFeed events={[]} loading />)
    const skeleton = document.querySelector('[class*="animate-pulse"]')
    expect(skeleton).toBeInTheDocument()
  })

  it('shows inline error with retry when fetch fails', async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    await render(<ActivityFeed events={[]} error={new Error('Activity offline')} onRetry={onRetry} />)
    expect(screen.getByRole('alert')).toHaveTextContent('Activity offline')
    await user.click(screen.getByRole('button', { name: /retry/i }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('never renders database IDs in activity cards', async () => {
    const events: ActivityEventWire[] = [
      makeEvent({
        id: 42,
        category: 'data',
        action: 'specimen.registered',
        target: { type: 'specimen', id: '42' },
        summary: { specimenType: 'Whole Blood', containersCreated: 2 },
      }),
      makeEvent({
        id: 99,
        category: 'delete',
        action: 'collection.deleted_with_contents',
        target: { type: 'box', id: '99', label: 'BX-12' },
        summary: { collectionType: 'box', containersDeleted: 12, specimensDeleted: 6 },
      }),
    ]
    const { container } = await render(<ActivityFeed events={events} />)
    expect(container.innerHTML).not.toMatch(/#\d+/)
  })
})

describe('ActivityFeed server timestamps', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // 6:20 PM PDT on Oct 31, 2026 (vitest.config.ts runs in America/Los_Angeles)
    vi.setSystemTime(new Date('2026-11-01T01:20:02Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads a timestamp just after midnight UTC as UTC: today, minutes ago', async () => {
    await render(
      <ActivityFeed
        events={[
          makeEvent({
            id: 1,
            occurredAt: '2026-11-01 01:10:02',
            action: 'study.updated',
            target: { type: 'study', id: '1', label: 'Study A' },
            summary: { shortCode: 'Study A', changes: { title: { from: 'Old', to: 'New' } } },
          }),
        ]}
      />,
    )
    expect(screen.getByText('Today')).toBeInTheDocument()
    expect(screen.getByText('10 minutes ago')).toBeInTheDocument()
  })

  it('never shows a negative age for a timestamp ahead of the browser clock', async () => {
    await render(
      <ActivityFeed
        events={[
          makeEvent({
            id: 1,
            occurredAt: '2026-11-01 01:20:40',
            action: 'study.created',
            target: { type: 'study', id: '1', label: 'Study A' },
            summary: { shortCode: 'Study A' },
          }),
        ]}
      />,
    )
    expect(screen.getByText('Just now')).toBeInTheDocument()
  })
})
