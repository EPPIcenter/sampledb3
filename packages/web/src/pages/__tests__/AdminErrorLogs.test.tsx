import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useNavigate } from 'react-router-dom'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import userEvent from '@testing-library/user-event'
import AdminErrorLogs from '../AdminErrorLogs'
import { formatErrorLogForLLM } from '../../lib/error-log-prompt'
import { errorLogsApi, type ErrorLog, type ErrorLogsResponse } from '../../lib/api/error-logs'

vi.mock('../../lib/api/error-logs', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('error-logs', {
  errorLogsApi: {
    list: vi.fn().mockResolvedValue({ logs: [] }),
    get: vi.fn(),
    resolve: vi.fn().mockResolvedValue(undefined),
  }
  })
})

const mockErrorLog: ErrorLog = {
  id: 42,
  timestamp: '2025-03-05T12:00:00Z',
  source: 'frontend',
  level: 'error',
  message: 'Test error message for copy',
  stack: 'Error at foo (bar.ts:10)',
  resolved: false,
}

const emptyListResponse: ErrorLogsResponse = {
  logs: [],
  pagination: { page: 1, limit: 50, total: 0, totalPages: 0 },
}

describe('AdminErrorLogs', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(errorLogsApi.list).mockResolvedValue(emptyListResponse)
  })

  it('shows Error Logs heading', async () => {
    await render(<AdminErrorLogs />)
    const heading = await screen.findByRole('heading', { name: /error logs/i })
    expect(heading).toBeInTheDocument()
  })

  it('Copy for LLM button copies formatted prompt to clipboard', async () => {
    vi.mocked(errorLogsApi.list).mockResolvedValue({
      logs: [mockErrorLog],
      pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
    })
    vi.mocked(errorLogsApi.get).mockResolvedValue(mockErrorLog)

    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.assign(navigator, { clipboard: { writeText } })

    await render(<AdminErrorLogs />)
    await waitFor(() => {
      expect(screen.getByText('Test error message for copy')).toBeInTheDocument()
    })

    const viewButton = screen.getByRole('button', { name: /view/i })
    await userEvent.click(viewButton)

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /error log details/i })).toBeInTheDocument()
    })

    const copyButton = screen.getByRole('button', { name: /copy for llm/i })
    await userEvent.click(copyButton)

    const expectedPrompt = formatErrorLogForLLM(mockErrorLog)
    expect(writeText).toHaveBeenCalledTimes(1)
    expect(writeText).toHaveBeenCalledWith(expectedPrompt)
  })

  it('initializes search filter from URL search query param (e.g. requestId link from Activity)', async () => {
    await render(<AdminErrorLogs />, {
      initialEntries: ['/admin/error-logs?search=req-xyz-789'],
    })

    await waitFor(() => {
      expect(errorLogsApi.list).toHaveBeenCalledWith(
        expect.objectContaining({
          search: 'req-xyz-789',
          resolved: undefined,
        }),
      )
    })
  })

  it('syncs search input and resolved filter when URL search params change while mounted (Finding 7)', async () => {
    const user = userEvent.setup()

    function Harness() {
      const navigate = useNavigate()
      return (
        <>
          <button type="button" onClick={() => navigate('/admin/error-logs?search=req-second')}>
            Go to second request
          </button>
          <button type="button" onClick={() => navigate('/admin/error-logs')}>
            Clear URL search
          </button>
          <AdminErrorLogs />
        </>
      )
    }

    await render(<Harness />, {
      initialEntries: ['/admin/error-logs?search=req-first'],
    })

    const searchInput = screen.getByPlaceholderText(/search message or error code/i)
    expect(searchInput).toHaveValue('req-first')
    await waitFor(() => {
      expect(errorLogsApi.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: 'req-first', resolved: undefined }),
      )
    })

    await user.click(screen.getByRole('button', { name: /go to second request/i }))
    expect(searchInput).toHaveValue('req-second')
    await waitFor(() => {
      expect(errorLogsApi.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: 'req-second', resolved: undefined }),
      )
    })

    await user.click(screen.getByRole('button', { name: /clear url search/i }))
    expect(searchInput).toHaveValue('')
    await waitFor(() => {
      expect(errorLogsApi.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: undefined, resolved: false }),
      )
    })
  })
})
