import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import StudyFilterPicker, { type SelectedStudyOption } from '../StudyFilterPicker'
import { studiesApi, type Study } from '../../lib/api/studies'

vi.mock('../../lib/api/studies', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('studies', {
    studiesApi: {
      list: vi.fn(),
    },
  })
})

function makeStudy(id: number, shortCode: string, title: string): Study {
  return {
    id,
    shortCode,
    title,
    isLongitudinal: false,
    leadPerson: 'Dr. Smith',
    created: '2026-01-01 00:00:00',
    lastUpdated: '2026-01-01 00:00:00',
  }
}

describe('StudyFilterPicker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('does not fetch Studies until opened and shows All Studies when unset', async () => {
    await render(
      <div>
        <label htmlFor="test-study-filter">Study</label>
        <StudyFilterPicker id="test-study-filter" value={null} onChange={vi.fn()} />
      </div>,
    )

    expect(screen.getByLabelText(/^study$/i)).toHaveTextContent('All Studies')
    expect(studiesApi.list).not.toHaveBeenCalled()
  })

  it('supports paging across multiple pages and selecting a Study from page 2', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()

    vi.mocked(studiesApi.list).mockImplementation(async (_search, params) => {
      if (params?.page === 2) {
        return {
          studies: [makeStudy(25, 'MAL-25', 'Malaria Page Two')],
          pagination: { page: 2, limit: 20, total: 21, totalPages: 2 },
        }
      }
      return {
        studies: [makeStudy(10, 'MAL-01', 'Malaria Cohort')],
        pagination: { page: 1, limit: 20, total: 21, totalPages: 2 },
      }
    })

    await render(
      <div>
        <label htmlFor="test-study-filter">Study</label>
        <StudyFilterPicker id="test-study-filter" value={null} onChange={onChange} />
      </div>,
    )

    await user.click(screen.getByLabelText(/^study$/i))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Malaria Cohort')).toBeInTheDocument()
    expect(within(dialog).getByText(/page 1 of 2/i)).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: /^next$/i }))
    expect(await within(dialog).findByText('Malaria Page Two')).toBeInTheDocument()
    expect(within(dialog).getByText(/page 2 of 2/i)).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: /MAL-25/i }))
    expect(onChange).toHaveBeenCalledWith({
      id: 25,
      shortCode: 'MAL-25',
      title: 'Malaria Page Two',
    })
  })

  it('searches Studies and resets picker page to 1', async () => {
    const user = userEvent.setup()
    vi.mocked(studiesApi.list).mockImplementation(async (search, params) => {
      if (search === 'Tororo') {
        return {
          studies: [makeStudy(40, 'TOR-01', 'Tororo Cohort')],
          pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
        }
      }
      return {
        studies: [makeStudy(params?.page === 2 ? 22 : 10, 'MAL-01', 'Malaria Cohort')],
        pagination: { page: params?.page ?? 1, limit: 20, total: 25, totalPages: 2 },
      }
    })

    await render(
      <div>
        <label htmlFor="test-study-filter">Study</label>
        <StudyFilterPicker id="test-study-filter" value={null} onChange={vi.fn()} />
      </div>,
    )

    await user.click(screen.getByLabelText(/^study$/i))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Malaria Cohort')).toBeInTheDocument()

    await user.click(within(dialog).getByRole('button', { name: /^next$/i }))
    await waitFor(() => {
      expect(studiesApi.list).toHaveBeenCalledWith(undefined, { page: 2, limit: 20 })
    })

    await user.type(within(dialog).getByLabelText(/search studies/i), 'Tororo')
    expect(await within(dialog).findByText('Tororo Cohort')).toBeInTheDocument()
    expect(studiesApi.list).toHaveBeenLastCalledWith('Tororo', { page: 1, limit: 20 })
  })

  it('shows an inline error message and retries when loading Studies fails (ADR 0001)', async () => {
    const user = userEvent.setup()
    vi.mocked(studiesApi.list)
      .mockRejectedValueOnce(new Error('Studies service unavailable'))
      .mockResolvedValueOnce({
        studies: [makeStudy(10, 'MAL-01', 'Malaria Cohort')],
        pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
      })

    await render(
      <div>
        <label htmlFor="test-study-filter">Study</label>
        <StudyFilterPicker id="test-study-filter" value={null} onChange={vi.fn()} />
      </div>,
    )

    await user.click(screen.getByLabelText(/^study$/i))
    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Studies service unavailable')

    await user.click(within(dialog).getByRole('button', { name: /retry/i }))
    expect(await within(dialog).findByText('Malaria Cohort')).toBeInTheDocument()
  })

  it('clears the selected Study via the clear button', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    const selected: SelectedStudyOption = { id: 10, shortCode: 'MAL-01', title: 'Malaria Cohort' }

    await render(
      <div>
        <label htmlFor="test-study-filter">Study</label>
        <StudyFilterPicker id="test-study-filter" value={selected} onChange={onChange} />
      </div>,
    )

    expect(screen.getByLabelText(/^study$/i)).toHaveTextContent('MAL-01 (Malaria Cohort)')
    await user.click(screen.getByRole('button', { name: /clear study filter/i }))
    expect(onChange).toHaveBeenCalledWith(null)
  })
})
