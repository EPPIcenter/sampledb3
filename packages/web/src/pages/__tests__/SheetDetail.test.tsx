import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import SheetDetail from '../SheetDetail'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '9' }),
    useNavigate: () => vi.fn(),
    useSearchParams: () => [new URLSearchParams()],
  }
})

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('collections', {
    collectionsApi: { getSheet: vi.fn() },
  })
})

vi.mock('../../lib/api/containers', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('containers', {
    containersApi: {
      list: vi.fn(),
      get: vi.fn(),
      update: vi.fn(),
      archive: vi.fn(),
      previewBulkArchive: vi.fn(),
      bulkArchive: vi.fn(),
    },
  })
})

vi.mock('../../hooks/useTableViewConfigurations', () => ({
  useTableViewConfigurations: () => ({
    configurations: [],
    selectedConfigId: '',
    setSelectedConfigId: vi.fn(),
    loading: false,
    error: null,
    loadConfigurations: vi.fn(),
  }),
}))

import { collectionsApi } from '../../lib/api/collections'
import { containersApi } from '../../lib/api/containers'
import { authApi } from '../../lib/api/auth'

const paperEntry = (id: number, sublabel: string) => ({
  id,
  sublabel,
  position: null,
  container: { specimenId: id, remainingQuantity: 2, totalQuantity: 4, tags: [], source: { type: 'subject', name: `Sub-${id}` } },
})

const sheetResponse = {
  sheet: { id: 9, name: 'Sheet 9', locationPath: 'Freezer A', created: '', lastUpdated: '' },
  papers: [paperEntry(51, 'S-1'), paperEntry(52, 'S-2')],
}

describe('SheetDetail', () => {
  beforeEach(() => {
    vi.mocked(collectionsApi.getSheet).mockResolvedValue(sheetResponse as never)
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({
      selectedCount: 1,
      archivableCount: 1,
      containers: [],
      sourceCollections: [{ type: 'sheet', id: 9, name: 'Sheet 9', count: 1 }],
      problems: [],
    })
    vi.mocked(containersApi.bulkArchive).mockResolvedValue({
      archivedCount: 1,
      zeroedCount: 0,
      sourceCollections: [{ type: 'sheet', id: 9, name: 'Sheet 9', count: 1 }],
      skipped: [],
    })
  })

  it('shows a loading state, then the Sheet', async () => {
    let resolve: (value: unknown) => void = () => {}
    vi.mocked(collectionsApi.getSheet).mockReturnValue(new Promise((r) => (resolve = r)) as never)
    await render(<SheetDetail />)
    expect(screen.queryByRole('heading', { name: /Sheet: Sheet 9/ })).not.toBeInTheDocument()

    resolve(sheetResponse)
    expect(await screen.findByRole('heading', { name: 'Sheet: Sheet 9' })).toBeInTheDocument()
  })

  it('shows an error when the Sheet does not load', async () => {
    vi.mocked(collectionsApi.getSheet).mockRejectedValue(new Error('boom'))
    await render(<SheetDetail />)
    expect(await screen.findByText('Could not load sheet')).toBeInTheDocument()
  })

  it('lets a Member preview archiving every paper container on the Sheet, with no Unplaced option', async () => {
    await render(<SheetDetail />)

    await userEvent.click(await screen.findByRole('button', { name: 'Archive all containers…' }))

    await waitFor(() =>
      expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({
        selection: { kind: 'collection', collection: { type: 'sheet', id: 9, scope: 'all' } },
      }),
    )
    expect(screen.queryByRole('button', { name: /unplaced/i })).not.toBeInTheDocument()
  })

  it('archives the papers selected in the table view', async () => {
    await render(<SheetDetail />)
    await screen.findByRole('heading', { name: 'Sheet: Sheet 9' })
    await userEvent.click(screen.getByRole('button', { name: 'Table' }))

    await userEvent.click(await screen.findByRole('checkbox', { name: 'Select S-2' }))
    await userEvent.click(screen.getByRole('button', { name: 'Archive selected (1)…' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Archive 1 container' }))

    await waitFor(() =>
      expect(containersApi.bulkArchive).toHaveBeenCalledWith({
        selection: { kind: 'containers', containerIds: [52] },
        zeroRemainingQuantity: false,
      }),
    )
  })

  it('hides archiving from a Viewer', async () => {
    vi.mocked(authApi.getCurrentUser).mockResolvedValue({
      user: { id: 3, name: 'Viewer', email: 'viewer@test.com', role: 'viewer' },
    } as never)
    await render(<SheetDetail />)
    await screen.findByRole('heading', { name: 'Sheet: Sheet 9' })
    await userEvent.click(screen.getByRole('button', { name: 'Table' }))

    await screen.findByRole('table')
    expect(screen.queryByRole('button', { name: /archive/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  describe('Off-site badge (#202)', () => {
    it('shows Off-site when the sheet sits under an External Location', async () => {
      vi.mocked(collectionsApi.getSheet).mockResolvedValue({
        ...sheetResponse,
        sheet: {
          ...sheetResponse.sheet,
          locationPath: 'Shipped → Collaborator X',
          location: {
            id: 11,
            name: 'Collaborator X',
            parentId: 10,
            path: 'Shipped → Collaborator X',
            storageTypeId: null,
            canContainCollections: true,
            effectiveIsExternal: true,
            created: '',
            lastUpdated: '',
          },
        },
      } as never)

      await render(<SheetDetail />)

      expect(await screen.findByRole('heading', { name: 'Sheet: Sheet 9' })).toBeInTheDocument()
      expect(screen.getByText('Off-site')).toBeInTheDocument()
    })

    it('omits Off-site when the sheet sits at an on-site Location', async () => {
      vi.mocked(collectionsApi.getSheet).mockResolvedValue({
        ...sheetResponse,
        sheet: {
          ...sheetResponse.sheet,
          locationPath: 'Freezer A',
          location: {
            id: 1,
            name: 'Freezer A',
            parentId: null,
            path: 'Freezer A',
            storageTypeId: '1',
            canContainCollections: true,
            effectiveIsExternal: false,
            created: '',
            lastUpdated: '',
          },
        },
      } as never)

      await render(<SheetDetail />)

      expect(await screen.findByRole('heading', { name: 'Sheet: Sheet 9' })).toBeInTheDocument()
      expect(screen.queryByText('Off-site')).not.toBeInTheDocument()
    })
  })
})
