import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import userEvent from '@testing-library/user-event'
import SearchModal from '../SearchModal'
import { searchApi } from '../../lib/api/search'

const mockNavigate = vi.fn()

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  }
})

vi.mock('../../lib/api/search', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('search', {
    searchApi: {
      search: vi.fn().mockResolvedValue({ results: [], query: '', count: 0 }),
    },
  })
})

describe('SearchModal', () => {
  const onClose = vi.fn()

  beforeEach(() => {
    onClose.mockClear()
    mockNavigate.mockClear()
    vi.mocked(searchApi.search).mockResolvedValue({ results: [], query: '', count: 0 })
  })

  it('renders nothing when closed', async () => {
    await render(<SearchModal isOpen={false} onClose={onClose} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('renders search input when open', async () => {
    await render(<SearchModal isOpen={true} onClose={onClose} />)
    expect(screen.getByPlaceholderText(/search/i)).toBeInTheDocument()
  })

  it('shows placeholder or empty results when open', async () => {
    await render(<SearchModal isOpen={true} onClose={onClose} />)
    expect(screen.getByPlaceholderText(/search/i)).toBeInTheDocument()
  })

  it('renders an Archived pill and archived subtitle for archived container search results', async () => {
    const user = userEvent.setup()
    vi.mocked(searchApi.search).mockResolvedValueOnce({
      query: 'MX-ARCH',
      count: 1,
      results: [
        {
          type: 'container',
          id: 42,
          title: 'Micronix Tube: MX-ARCH-1',
          subtitle: 'Archived • Last in Plate 9 (B03)',
          url: '/containers/42',
          archived: true,
          data: {},
        },
      ],
    })

    await render(<SearchModal isOpen={true} onClose={onClose} />)
    await user.type(screen.getByRole('textbox', { name: 'Search' }), 'MX-ARCH')

    expect(await screen.findByText('Micronix Tube: MX-ARCH-1')).toBeInTheDocument()
    expect(screen.getByText('Archived')).toBeInTheDocument()
    expect(screen.getByText('Archived • Last in Plate 9 (B03)')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /Micronix Tube: MX-ARCH-1/i }))
    await waitFor(() => {
      expect(mockNavigate).toHaveBeenCalledWith('/containers/42')
    })
  })
})
