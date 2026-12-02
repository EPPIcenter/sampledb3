import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import { exportApi } from '../../lib/api/export'
import BarcodeExport from '../BarcodeExport'
import { settingsApi } from '../../lib/api/settings'
import { mockSettingsApiGetValue } from '../../__tests__/helpers/settings-mocks'

vi.mock('../../lib/api/export', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('export', {
    exportApi: { exportBarcodes: vi.fn(), containersByBarcodes: vi.fn(), downloadEnvelope: vi.fn() },
  })
})

vi.mock('../../lib/export-filter-csv', () => ({
  parseBarcodeExportFilterFile: vi.fn().mockResolvedValue(['MX-1', 'MX-GONE', 'MX-GONE-2', 'NOPE']),
}))

vi.mock('../../lib/api/settings', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('settings', {
    settingsApi: {
      getValue: vi.fn(),
    },
  })
})

describe('BarcodeExport', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(settingsApi.getValue).mockImplementation(mockSettingsApiGetValue())
  })

  it('shows barcode export content', async () => {
    await render(<BarcodeExport />)
    await waitFor(() => {
      const matches = screen.getAllByText(/Barcode|barcode|Export|export/i)
      expect(matches.length).toBeGreaterThan(0)
    }, { timeout: 3000 })
  })

  it('loads export configurations on mount', async () => {
    await render(<BarcodeExport />)
    await waitFor(() => {
      expect(settingsApi.getValue).toHaveBeenCalledWith('export_configurations', { scope: 'shared' })
      expect(settingsApi.getValue).toHaveBeenCalledWith('export_configurations', { scope: 'personal' })
    })
  })

  it('shows file input for CSV upload', async () => {
    await render(<BarcodeExport />)
    await waitFor(() => {
      const fileInput = document.querySelector('input[type="file"][accept=".csv"]')
      expect(fileInput).toBeInTheDocument()
    }, { timeout: 3000 })
  })

  it('reports how many matched Containers are Archived in the Export summary', async () => {
    const user = userEvent.setup()
    vi.mocked(exportApi.containersByBarcodes).mockResolvedValue({
      summary: {
        total_containers: 3,
        archived_count: 2,
        barcodes_found: ['MX-1', 'MX-GONE', 'MX-GONE-2'],
        barcodes_not_found: ['NOPE'],
      },
      data: btoa('csv'),
      format: 'csv',
      filename: 'barcode_export.csv',
    })
    await render(<BarcodeExport />)

    const fileInput = await waitFor(() => {
      const input = document.querySelector('input[type="file"][accept=".csv"]')
      expect(input).toBeInTheDocument()
      return input as HTMLInputElement
    })
    await user.upload(fileInput, new File(['barcode\nMX-1'], 'barcodes.csv', { type: 'text/csv' }))
    await user.click(await screen.findByRole('button', { name: /^Export$/ }))

    expect(await screen.findByText('Archived Containers (included):')).toBeInTheDocument()
    expect(screen.getByTestId('barcode-export-archived-count')).toHaveTextContent('2')
    expect(exportApi.containersByBarcodes).toHaveBeenCalledWith(expect.not.objectContaining({ custody: expect.anything() }))
  })
})
