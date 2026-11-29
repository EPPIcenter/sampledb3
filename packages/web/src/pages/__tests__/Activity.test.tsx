import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import type { ActivityEventWire, ActivityListWire } from '@sampledb/contract/wire'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import Activity from '../Activity'
import { activityLogApi } from '../../lib/api/activity'
import { studiesApi } from '../../lib/api/studies'
import { authApi } from '../../lib/api/auth'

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

vi.mock('../../lib/api/studies', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('studies', {
    studiesApi: {
      list: vi.fn(),
    },
  })
})

vi.mock('../../lib/api/auth', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('auth', {
    authApi: {
      getCurrentUser: vi.fn(),
    },
  })
})

function mockRole(role: 'admin' | 'member' | 'viewer') {
  vi.mocked(authApi.getCurrentUser).mockResolvedValue({
    user: {
      id: 1,
      email: `${role}@test.com`,
      name: role === 'admin' ? 'Ada Admin' : role === 'member' ? 'Maya Member' : 'Vera Viewer',
      role,
    },
  } as never)
}

function makeEvent(overrides: Partial<ActivityEventWire> = {}): ActivityEventWire {
  return {
    id: 1,
    occurredAt: '2026-11-10 14:30:00',
    category: 'data',
    action: 'container.updated',
    outcome: 'succeeded',
    actor: { type: 'user', id: 2, name: 'Maya Chen', role: 'member' },
    channel: 'web',
    target: { type: 'container', id: '42', label: 'MT-0042' },
    requestId: 'req-abc-123',
    summary: {
      changes: {
        comment: { from: 'sensitive note', to: 'cleaned' },
      },
    },
    count: 1,
    ...overrides,
  }
}

function makeListResponse(
  events: ActivityEventWire[],
  overrides: Partial<ActivityListWire> = {},
): ActivityListWire {
  return {
    events,
    pagination: {
      page: 1,
      limit: 25,
      total: events.length,
      totalPages: events.length === 0 ? 0 : 1,
      hasMore: false,
    },
    trackingStartedAt: '2026-11-01 00:00:00',
    ...overrides,
  }
}

describe('Activity page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockRole('admin')
    vi.mocked(studiesApi.list).mockResolvedValue({
      studies: [
        {
          id: 10,
          title: 'Malaria Cohort',
          shortCode: 'MAL-01',
          isLongitudinal: false,
          leadPerson: 'Dr. Smith',
          created: '2026-01-01 00:00:00',
          lastUpdated: '2026-01-01 00:00:00',
        },
      ],
      pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
    } as never)
    vi.mocked(activityLogApi.list).mockResolvedValue(makeListResponse([]))
  })

  describe('role scoping', () => {
    it.each(['viewer', 'member'] as const)(
      'hides admin-only category filters, Redact text action, and Error Logs link from %s users',
      async (role) => {
        const user = userEvent.setup()
        mockRole(role)
        vi.mocked(activityLogApi.list).mockResolvedValue(
          makeListResponse([
            makeEvent({
              id: 7,
              requestId: 'req-secret-trace',
              summary: { changes: { comment: { from: 'oops', to: 'fixed' } } },
              redactable: true,
            }),
          ]),
        )

        await render(<Activity />)

        expect(await screen.findByText(/Updated Container MT-0042/)).toBeInTheDocument()

        const categorySelect = screen.getByLabelText(/kind of action/i)
        const optionValues = Array.from(categorySelect.querySelectorAll('option')).map((o) => o.value)
        expect(optionValues).toEqual(['', 'data', 'import', 'move', 'delete', 'reference'])
        expect(optionValues).not.toContain('security')
        expect(optionValues).not.toContain('settings')
        expect(optionValues).not.toContain('connected_app')

        // Non-admins never see the Redact text button
        expect(screen.queryByRole('button', { name: /redact text/i })).not.toBeInTheDocument()

        // Expand row: shows summary and request id as plain text, NEVER as an Error Logs link
        await user.click(screen.getByRole('button', { name: /expand event details/i }))
        expect(screen.getByText('req-secret-trace')).toBeInTheDocument()
        expect(screen.queryByRole('link', { name: /req-secret-trace|error logs/i })).not.toBeInTheDocument()
      },
    )

    it('shows admin-only filters, Redact text only when server marks redactable true, and Error Logs link for admins', async () => {
      const user = userEvent.setup()
      mockRole('admin')
      vi.mocked(activityLogApi.list).mockResolvedValue(
        makeListResponse([
          makeEvent({
            id: 11,
            requestId: 'req-admin-99',
            summary: { changes: { comment: { from: 'private text', to: 'clean' } } },
            redactable: true,
          }),
          makeEvent({
            id: 12,
            action: 'import.bulk_combined',
            category: 'import',
            channel: 'mcp',
            connectedApp: { id: 'conn-1', name: 'Claude Code' },
            target: { type: 'study', id: '10', label: 'MAL-01' },
            requestId: 'req-import-88',
            summary: {
              atomicMode: 'full_file',
              studyShortCodes: ['MAL-01'],
              containersCreated: 96,
              specimensCreated: 0,
              subjectsCreated: 0,
            },
            redactable: false,
          }),
          makeEvent({
            id: 13,
            redactedAt: '2026-11-11 08:00:00',
            redactedByUser: { id: 1, name: 'Ada Admin' },
            summary: { changes: { comment: { from: '[redacted]', to: '[redacted]' } } },
            redactable: false,
          }),
          makeEvent({
            id: 14,
            // Even if summary carries a comment-like key, web relies strictly on server redactable flag
            summary: { changes: { comment: { from: 'unflagged', to: 'still unflagged' } } },
            redactable: false,
          }),
        ]),
      )

      await render(<Activity />)

      expect(await screen.findByText(/Imported 96 Containers into MAL-01/)).toBeInTheDocument()
      expect(screen.getByText('via Claude Code')).toBeInTheDocument()

      const categorySelect = screen.getByLabelText(/kind of action/i)
      const optionValues = Array.from(categorySelect.querySelectorAll('option')).map((o) => o.value)
      expect(optionValues).toEqual([
        '',
        'data',
        'import',
        'move',
        'delete',
        'reference',
        'security',
        'settings',
        'connected_app',
      ])

      // Only the 1 unredacted free-text event gets a Redact text button
      const redactButtons = screen.getAllByRole('button', { name: /redact text/i })
      expect(redactButtons).toHaveLength(1)

      // Expand first row: shows summary and request ID linked to Error Logs
      const expandButtons = screen.getAllByRole('button', { name: /expand event details/i })
      await user.click(expandButtons[0])

      const errorLogsLink = screen.getByRole('link', { name: /req-admin-99/i })
      expect(errorLogsLink).toHaveAttribute('href', '/admin/error-logs?search=req-admin-99')
      expect(screen.getByText(/"private text"/)).toBeInTheDocument()
    })

    it('renders deactivated suffix on redactedByUser in expanded details (Finding 8)', async () => {
      const user = userEvent.setup()
      mockRole('admin')
      vi.mocked(activityLogApi.list).mockResolvedValue(
        makeListResponse([
          makeEvent({
            id: 21,
            redactedAt: '2026-11-11 08:00:00',
            redactedByUser: { id: 9, name: 'Former Admin', deactivated: true },
            summary: { changes: { comment: { from: '[redacted]', to: '[redacted]' } } },
            redactable: false,
          }),
        ]),
      )

      await render(<Activity />)
      expect(await screen.findByText(/Updated Container MT-0042/)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: /expand event details/i }))
      expect(screen.getByText(/by Former Admin \(deactivated\)/)).toBeInTheDocument()
    })
  })

  describe('filtering and pagination', () => {
    it('passes person, Study, category, date, and app filters and resets page to 1', async () => {
      const user = userEvent.setup()
      vi.mocked(activityLogApi.list).mockResolvedValue(
        makeListResponse([makeEvent()], {
          pagination: { page: 1, limit: 25, total: 30, totalPages: 2, hasMore: true },
        }),
      )

      await render(<Activity />)
      expect(await screen.findByText(/Updated Container MT-0042/)).toBeInTheDocument()

      // Go to page 2
      await user.click(screen.getByRole('button', { name: /^next$/i }))
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ page: 2, limit: 25 }),
        )
      })

      // Apply Study filter via searchable, paged Study picker -> resets page to 1
      await user.click(screen.getByLabelText(/^study$/i))
      const studyDialog = await screen.findByRole('dialog')
      await user.click(await within(studyDialog).findByRole('button', { name: /MAL-01/i }))
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ page: 1, studyId: 10 }),
        )
      })

      // Apply Kind of action filter
      await user.selectOptions(screen.getByLabelText(/kind of action/i), 'import')
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ page: 1, studyId: 10, category: 'import' }),
        )
      })

      // Apply App / Source filter
      await user.selectOptions(screen.getByLabelText(/^source$/i), 'mcp')
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ page: 1, studyId: 10, category: 'import', channel: 'mcp' }),
        )
      })

      // Apply Person filter
      await user.type(screen.getByLabelText(/^person$/i), 'Maya')
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ actor: 'Maya' }),
        )
      })

      // Apply Connected app name filter
      await user.type(screen.getByLabelText(/^app$/i), 'Claude')
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ connectedAppName: 'Claude' }),
        )
      })

      // Apply Date range
      await user.type(screen.getByLabelText(/date from/i), '2026-11-01')
      await user.type(screen.getByLabelText(/date to/i), '2026-11-15')
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith(
          expect.objectContaining({ from: '2026-11-01', to: '2026-11-15' }),
        )
      })

      // Clear filters resets all filter params
      await user.click(screen.getByRole('button', { name: /clear filters/i }))
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith({ page: 1, limit: 25 })
      })
    })

    it('does not fire an unfiltered page 1 request when typing a text filter on page 2 (Finding 4)', async () => {
      const user = userEvent.setup()
      vi.mocked(activityLogApi.list).mockImplementation(async (params) =>
        makeListResponse([makeEvent()], {
          pagination: {
            page: params?.page ?? 1,
            limit: 25,
            total: 30,
            totalPages: 2,
            hasMore: (params?.page ?? 1) < 2,
          },
        }),
      )

      await render(<Activity />)
      expect(await screen.findByText(/Updated Container MT-0042/)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: /^next$/i }))
      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith({ page: 2, limit: 25 })
      })

      vi.mocked(activityLogApi.list).mockClear()

      await user.type(screen.getByLabelText(/^person$/i), 'Maya')

      await waitFor(() => {
        expect(activityLogApi.list).toHaveBeenLastCalledWith({
          page: 1,
          limit: 25,
          actor: 'Maya',
        })
      })

      // Never sent an unfiltered page 1 request while typing
      const unfilteredPageOneCalls = vi
        .mocked(activityLogApi.list)
        .mock.calls.filter(([params]) => params?.page === 1 && !params.actor)
      expect(unfilteredPageOneCalls).toEqual([])
    })

    it('keeps filtered empty-state copy while clearing a text filter before debounce applies (Finding 4)', async () => {
      const user = userEvent.setup()
      vi.mocked(activityLogApi.list).mockImplementation(async (params) => {
        if (params?.search === 'nope') {
          return makeListResponse([])
        }
        return makeListResponse([makeEvent()])
      })

      await render(<Activity />)
      expect(await screen.findByText(/Updated Container MT-0042/)).toBeInTheDocument()

      const searchInput = screen.getByLabelText(/label search/i)
      await user.type(searchInput, 'nope')
      expect(await screen.findByText(/no activity matches your filters/i)).toBeInTheDocument()

      // Clear the text input; immediately (before the 150ms debounce runs), EmptyState must not flash "No activity recorded yet"
      await user.clear(searchInput)
      expect(screen.queryByText(/no activity recorded yet/i)).not.toBeInTheDocument()
      expect(screen.getByText(/no activity matches your filters/i)).toBeInTheDocument()

      // Once debounce applies, results load back
      expect(await screen.findByText(/Updated Container MT-0042/)).toBeInTheDocument()
    })
  })

  describe('admin redaction flow', () => {
    it('confirms and calls activityLogApi.redact when admin clicks Redact text', async () => {
      const user = userEvent.setup()
      mockRole('admin')
      vi.mocked(activityLogApi.list).mockResolvedValue(
        makeListResponse([
          makeEvent({
            id: 55,
            summary: { changes: { comment: { from: 'secret', to: 'ok' } } },
            redactable: true,
          }),
        ]),
      )
      vi.mocked(activityLogApi.redact).mockResolvedValue({
        event: {
          id: 55,
          action: 'container.updated',
          category: 'data',
          redactedAt: '2026-11-12 09:00:00',
          redactedByUser: { id: 1, name: 'Ada Admin' },
        },
        redactedFields: ['changes.comment'],
        redactionEventId: 56,
      })

      await render(<Activity />)
      expect(await screen.findByText(/Updated Container MT-0042/)).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: /redact text/i }))
      const dialog = await screen.findByRole('dialog')
      expect(within(dialog).getByText(/permanently replace/i)).toBeInTheDocument()

      await user.click(within(dialog).getByRole('button', { name: /^redact text$/i }))
      await waitFor(() => {
        expect(activityLogApi.redact).toHaveBeenCalledWith(55)
      })
    })
  })

  describe('loading, empty, legacy, and error states (ADR 0001)', () => {
    it('renders loading state while fetching', async () => {
      vi.mocked(activityLogApi.list).mockImplementation(() => new Promise(() => {}))
      await render(<Activity />)
      expect(document.querySelector('[class*="animate-pulse"]')).toBeInTheDocument()
    })

    it('renders empty state with pre-tracking note when no events exist', async () => {
      vi.mocked(activityLogApi.list).mockResolvedValue(
        makeListResponse([], { trackingStartedAt: '2026-11-01 00:00:00' }),
      )
      await render(<Activity />)
      expect(await screen.findByText(/no activity recorded yet/i)).toBeInTheDocument()
      expect(screen.getByText(/activity before/i)).toBeInTheDocument()
    })

    it('renders inline PageError and retries on failure', async () => {
      const user = userEvent.setup()
      vi.mocked(activityLogApi.list).mockRejectedValueOnce(new Error('Activity service down'))

      await render(<Activity />)
      expect(await screen.findByRole('alert')).toHaveTextContent('Activity service down')

      vi.mocked(activityLogApi.list).mockResolvedValueOnce(makeListResponse([makeEvent()]))
      await user.click(screen.getByRole('button', { name: /try again/i }))
      expect(await screen.findByText(/Updated Container MT-0042/)).toBeInTheDocument()
    })
  })
})
