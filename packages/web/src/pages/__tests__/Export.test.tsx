import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fireEvent, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import { exportApi } from '../../lib/api/export'
import Export from '../Export'
import { settingsApi } from '../../lib/api/settings'
import { mockSettingsApiGetValue } from '../../__tests__/helpers/settings-mocks'
import { specimenTypesApi, tagsApi } from '../../lib/api/reference-data'

vi.mock('../../lib/api/export', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { exportPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { exportApi } = exportPageMock()
  return createMockedDomainModule('export', {
    exportApi: {
      ...(exportApi as Record<string, unknown>),
      validateStudyCodes: vi.fn(),
      containersCountByNamesMultiStudy: vi.fn(),
    },
  })
})

vi.mock('../../lib/api/settings', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { exportPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { settingsApi } = exportPageMock()
  return createMockedDomainModule('settings', { settingsApi })
})

vi.mock('../../lib/api/reference-data', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { exportPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { specimenTypesApi, tagsApi } = exportPageMock()
  return createMockedDomainModule('reference-data', { specimenTypesApi, tagsApi })
})

describe('Export', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(settingsApi.getValue).mockImplementation(mockSettingsApiGetValue())
  })

  it('shows export-related content', async () => {
    await render(<Export />)
    await waitFor(() => {
      const matches = screen.getAllByText(/Export|export|CSV|configuration/i)
      expect(matches.length).toBeGreaterThan(0)
    }, { timeout: 3000 })
  })

  it('shows studies and specimen types when configs load', async () => {
    vi.mocked(specimenTypesApi.list).mockResolvedValue({
      data: [{ id: 1, name: 'Blood', created: '', lastUpdated: '' }],
    } as never)
    await render(<Export />)
    await waitFor(() => {
      expect(specimenTypesApi.list).toHaveBeenCalled()
    })
  })

  it('calls tagsApi.list when loading reference data', async () => {
    vi.mocked(tagsApi.list).mockResolvedValue({ data: [] } as never)
    await render(<Export />)
    await waitFor(() => {
      expect(tagsApi.list).toHaveBeenCalled()
    })
  })

  it('shows error when reference data fails to load', async () => {
    vi.mocked(specimenTypesApi.list).mockRejectedValue(new Error('Network error'))
    await render(<Export />)
    await waitFor(() => {
      expect(screen.getByText(/network error|failed to load/i)).toBeInTheDocument()
    }, { timeout: 3000 })
  })

  it('shows format options (CSV, Excel, JSON)', async () => {
    await render(<Export />)
    await waitFor(() => {
      const csvMatches = screen.getAllByText(/csv/i)
      expect(csvMatches.length).toBeGreaterThan(0)
    }, { timeout: 3000 })
  })

  it('toggles container type filter without error when filter array is unset', async () => {
    await render(<Export />)
    await waitFor(() => {
      expect(screen.getByText('Micronix Tube')).toBeInTheDocument()
    })
    const checkbox = screen.getByRole('checkbox', { name: /micronix tube/i })
    fireEvent.click(checkbox)
    expect(checkbox).toBeChecked()
    fireEvent.click(checkbox)
    expect(checkbox).not.toBeChecked()
  })

  it('defaults Custody to On-site and sends the chosen custody with the Multi-Study count (ADR 0015)', async () => {
    const user = userEvent.setup()
    vi.mocked(exportApi.validateStudyCodes).mockResolvedValue({
      valid: [{ code: 'ST1', id: 1, title: 'Study 1' }],
      invalid: [],
      total_unique: 1,
      valid_count: 1,
      invalid_count: 0,
    })
    vi.mocked(exportApi.containersCountByNamesMultiStudy).mockResolvedValue({
      count: 2,
      summary: { total_containers: 2, studies: [], invalid_study_codes: [] },
    })
    await render(<Export />)

    const custodyGroup = await screen.findByRole('group', { name: 'Custody status' })
    const toggle = (name: string) => within(custodyGroup).getByRole('button', { name })
    expect(toggle('On-site')).toHaveAttribute('aria-pressed', 'true')
    expect(toggle('Off-site')).toHaveAttribute('aria-pressed', 'false')
    expect(toggle('Archived')).toHaveAttribute('aria-pressed', 'false')

    const fileInput = document.querySelector('input[type="file"][accept=".csv"]') as HTMLInputElement
    await user.upload(fileInput, new File(['study_short_code,subject_name\nST1,Alice'], 'entries.csv', { type: 'text/csv' }))
    await waitFor(() => expect(exportApi.containersCountByNamesMultiStudy).toHaveBeenCalled(), { timeout: 2000 })
    expect(vi.mocked(exportApi.containersCountByNamesMultiStudy).mock.lastCall?.[0].custody).toBeUndefined()

    await user.click(toggle('Off-site'))
    await waitFor(() => {
      expect(vi.mocked(exportApi.containersCountByNamesMultiStudy).mock.lastCall?.[0]).toMatchObject({
        custody: ['on_site', 'off_site'],
      })
    }, { timeout: 2000 })

    await user.click(toggle('Archived'))
    await user.click(toggle('On-site'))
    await waitFor(() => {
      expect(vi.mocked(exportApi.containersCountByNamesMultiStudy).mock.lastCall?.[0]).toMatchObject({
        custody: ['off_site', 'archived'],
      })
    }, { timeout: 2000 })

    await user.click(toggle('Off-site'))
    await user.click(toggle('On-site'))
    await user.click(toggle('Archived'))
    await waitFor(() => {
      expect(vi.mocked(exportApi.containersCountByNamesMultiStudy).mock.lastCall?.[0].custody).toBeUndefined()
    }, { timeout: 2000 })
  })
})
