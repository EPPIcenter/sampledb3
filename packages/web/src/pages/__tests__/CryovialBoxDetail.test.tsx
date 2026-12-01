import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import userEvent from '@testing-library/user-event'
import CryovialBoxDetail from '../CryovialBoxDetail'
import * as csv from '../../lib/csv'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '1' }),
    useNavigate: () => vi.fn(),
    useSearchParams: () => [new URLSearchParams()],
  }
})

const mockBox = { id: 1, name: 'CRYO1', barcode: 'CRY-001', locationId: 1, created: '', lastUpdated: '' }
const mockPositions: Record<string, Array<{ kind: 'cryovial_tube'; id: number; barcode?: string | null; position?: string | null; container?: unknown }>> = {
  A01: [
    {
      kind: 'cryovial_tube',
      id: 201,
      barcode: 'CV-001',
      position: 'A01',
      container: {
        specimenId: 10,
        remainingQuantity: 1,
        tags: [{ id: 1, name: 'QC' }],
        source: { type: 'subject', name: 'Sub-1' },
      },
    },
  ],
}

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('collections', {
  collectionsApi: {
    getCryovialBox: vi.fn(),
    deleteEmpty: vi.fn(),
    deletePreflight: vi.fn(),
    deleteWithContents: vi.fn(),
  }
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
    configurations: [
      { name: 'Default', columns: ['position', 'barcode', 'status', 'subject_name'], isDefault: true },
    ],
    selectedConfigId: 'Default',
    setSelectedConfigId: vi.fn(),
    loading: false,
    error: null,
    loadConfigurations: vi.fn(),
  }),
}))

import { collectionsApi } from '../../lib/api/collections'
import { containersApi } from '../../lib/api/containers'
import { authApi } from '../../lib/api/auth'

describe('CryovialBoxDetail', () => {
  beforeEach(() => {
    vi.mocked(collectionsApi.getCryovialBox).mockResolvedValue({
      box: mockBox,
      positions: mockPositions,
      unplaced: [],
    })
  })

  it('shows an error when the box fails to load', async () => {
    vi.mocked(collectionsApi.getCryovialBox).mockRejectedValue(new Error('boom'))
    await render(<CryovialBoxDetail />)
    expect(await screen.findByText('Could not load cryovial box')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /Unplaced/ })).not.toBeInTheDocument()
  })

  it('draws every row and column of the box in natural order, even when only A01 is filled', async () => {
    await render(<CryovialBoxDetail />)
    await screen.findByText('Box Layout')

    const grid = screen.getAllByRole('table')[0]!
    const headerCells = within(within(grid).getAllByRole('row')[0]!).getAllByRole('columnheader')
    expect(headerCells.slice(1).map((c) => c.textContent)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'])
    const rowLabels = within(grid).getAllByRole('row').slice(1).map((row) => row.firstElementChild?.textContent)
    expect(rowLabels).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'])
    expect(within(grid).getAllByText('Empty')).toHaveLength(99)
  })

  it('shows box layout and Grid/Table toggle', async () => {
    await render(<CryovialBoxDetail />)
    await waitFor(() => {
      expect(screen.getByText('Box Layout')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /Grid/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Table/i })).toBeInTheDocument()
  })

  it('table view shows expected columns and Export CSV', async () => {
    await render(<CryovialBoxDetail />)
    await waitFor(() => {
      expect(screen.getByText('Box Layout')).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: /Table/i }))
    await waitFor(() => {
      expect(screen.getByRole('columnheader', { name: /Position/i })).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /Export CSV/i })).toBeInTheDocument()
  })

  it('Export CSV triggers download with expected filename', async () => {
    const downloadSpy = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {})
    await render(<CryovialBoxDetail />)
    await waitFor(() => {
      expect(screen.getByText('Box Layout')).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: /Table/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Export CSV/i })).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: /Export CSV/i }))
    expect(downloadSpy).toHaveBeenCalled()
    const [, filename] = downloadSpy.mock.calls[0]
    expect(filename).toMatch(/cryovial-box.*\.csv$/)
    downloadSpy.mockRestore()
  })

  describe('with unplaced Containers', () => {
    const unplacedTube = (id: number, barcode: string, position: string | null) => ({
      kind: 'cryovial_tube' as const,
      id,
      barcode,
      ...(position != null && { position }),
      container: { specimenId: id, remainingQuantity: 0, tags: [], source: { type: 'subject', name: `Sub-${id}` } },
    })

    beforeEach(() => {
      vi.mocked(collectionsApi.getCryovialBox).mockResolvedValue({
        box: mockBox,
        positions: mockPositions,
        unplaced: [
          unplacedTube(401, 'CV-DASH', '--A01'),
          unplacedTube(402, 'CV-NA', 'NA01'),
          unplacedTube(403, 'CV-NOPOS', null),
        ],
      })
    })

    it('lists unplaced Containers in an Unplaced section labelled with their stored position', async () => {
      await render(<CryovialBoxDetail />)

      const heading = await screen.findByRole('heading', { name: 'Unplaced (3)' })
      const section = heading.closest('section')!
      const rows = within(section).getAllByRole('row').slice(1)
      expect(rows.map((row) => within(row).getAllByRole('cell').map((c) => c.textContent))).toEqual([
        ['--A01', 'CV-DASH', 'Sub-401', '', 'Exhausted'],
        ['NA01', 'CV-NA', 'Sub-402', '', 'Exhausted'],
        ['None', 'CV-NOPOS', 'Sub-403', '', 'Exhausted'],
      ])
    })

    it('lets a Member preview archiving the Unplaced containers of the box', async () => {
      vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({
        selectedCount: 3,
        archivableCount: 3,
        containers: [],
        sourceCollections: [{ type: 'cryovial_box', id: 1, name: 'CRYO1', count: 3 }],
        problems: [],
      })
      await render(<CryovialBoxDetail />)

      await userEvent.click(await screen.findByRole('button', { name: /^Archive Unplaced \(\d+\)…$/ }))

      expect(await screen.findByText('3 containers will leave storage', { exact: false })).toBeInTheDocument()
      expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({
        selection: { kind: 'collection', collection: { type: 'cryovial_box', id: 1, scope: 'unplaced' } },
      })
    })

    it('includes unplaced Containers in the table view and its export', async () => {
      const downloadSpy = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {})
      await render(<CryovialBoxDetail />)
      await screen.findByText('Box Layout')
      await userEvent.click(screen.getByRole('button', { name: /Table/i }))

      const table = await screen.findByRole('table')
      const rows = within(table).getAllByRole('row').slice(1)
      // The default user can write, so the first cell of each row selects its Container for archiving.
      expect(rows.map((row) => within(row).getAllByRole('cell').slice(1, 3).map((c) => c.textContent))).toEqual([
        ['A01', 'CV-001'],
        ['--A01', 'CV-DASH'],
        ['NA01', 'CV-NA'],
        ['', 'CV-NOPOS'],
      ])
      expect(within(rows[3]).getByRole('checkbox', { name: 'Select CV-NOPOS' })).not.toBeChecked()

      await userEvent.click(screen.getByRole('button', { name: /Export CSV/i }))
      const [csvContent] = downloadSpy.mock.calls[0]!
      expect(csvContent).toContain('CV-DASH')
      expect(csvContent).toContain('NA01')
      expect(csvContent).toContain('CV-NOPOS')
      downloadSpy.mockRestore()
    })
  })

  it('shows cryovial box Record authorship in the header (#164)', async () => {
    vi.mocked(collectionsApi.getCryovialBox).mockResolvedValueOnce({
      box: {
        ...mockBox,
        created: '2026-07-01 10:00:00',
        lastUpdated: '2026-07-02 10:00:00',
        createdByUser: { id: 1, name: 'Alice Cryo' },
        updatedByUser: { id: 2, name: 'Bob Cryo', deactivated: true },
      },
      positions: mockPositions,
      unplaced: [],
    })

    await render(<CryovialBoxDetail />)
    expect(await screen.findByText(/Created Jul 1, 2026 by Alice Cryo/i)).toBeInTheDocument()
    expect(screen.getByText(/Updated Jul 2, 2026 by Bob Cryo \(deactivated\)/i)).toBeInTheDocument()
  })

  describe('empty collection delete by role', () => {
    it('lets a member delete an empty cryovial box', async () => {
      vi.mocked(authApi.getCurrentUser).mockResolvedValue({
        user: { id: 2, name: 'Member', email: 'member@test.com', role: 'member' },
      })
      vi.mocked(collectionsApi.getCryovialBox).mockResolvedValue({
        box: mockBox,
        positions: {},
        unplaced: [],
      })
      vi.mocked(collectionsApi.deleteEmpty).mockResolvedValue({
        deleted: true,
        collectionType: 'cryovial_box',
        id: 1,
      })
      const user = userEvent.setup()

      await render(<CryovialBoxDetail />)
      await screen.findByText('Box Layout')

      await user.click(screen.getByRole('button', { name: /Delete collection/i }))
      expect(await screen.findByRole('heading', { name: 'Delete Cryovial box?' })).toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'Delete collection' }))
      await waitFor(() => {
        expect(collectionsApi.deleteEmpty).toHaveBeenCalledWith({ collectionType: 'cryovial_box', id: 1 })
      })
    })

    it('hides delete from a member when the cryovial box holds unplaced tubes', async () => {
      vi.mocked(authApi.getCurrentUser).mockResolvedValue({
        user: { id: 2, name: 'Member', email: 'member@test.com', role: 'member' },
      })
      vi.mocked(collectionsApi.getCryovialBox).mockResolvedValue({
        box: mockBox,
        positions: {},
        unplaced: [
          {
            kind: 'cryovial_tube',
            id: 202,
            barcode: 'CV-UNPLACED',
            position: null,
            container: { specimenId: 10, remainingQuantity: 1, tags: [] },
          },
        ],
      })

      await render(<CryovialBoxDetail />)
      await screen.findByText('Box Layout')

      expect(screen.queryByRole('button', { name: /Delete collection/i })).not.toBeInTheDocument()
    })

    it('opens the cascade delete dialog for an admin on a non-empty cryovial box', async () => {
      vi.mocked(authApi.getCurrentUser).mockResolvedValue({
        user: { id: 1, name: 'Admin', email: 'admin@test.com', role: 'admin' },
      })
      vi.mocked(collectionsApi.deletePreflight).mockResolvedValue({
        canDelete: true,
        blockers: [],
        summary: { containerCount: 1, specimenCount: 1, emptySubjectCount: 0 },
      })
      const user = userEvent.setup()

      await render(<CryovialBoxDetail />)
      await screen.findByText('Box Layout')

      await user.click(screen.getByRole('button', { name: /Delete collection/i }))
      expect(await screen.findByText('This removes:')).toBeInTheDocument()
      expect(collectionsApi.deletePreflight).toHaveBeenCalledWith({ collectionType: 'cryovial_box', id: 1 })
    })
  })

  describe('Off-site badge (#202)', () => {
    it('shows Off-site when the cryovial box sits under an External Location', async () => {
      vi.mocked(collectionsApi.getCryovialBox).mockResolvedValue({
        box: {
          ...mockBox,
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
        positions: mockPositions,
        unplaced: [],
      })

      await render(<CryovialBoxDetail />)

      expect(await screen.findByRole('heading', { name: 'Cryovial Box CRYO1' })).toBeInTheDocument()
      expect(screen.getByText('Off-site')).toBeInTheDocument()
    })

    it('omits Off-site when the cryovial box sits at an on-site Location', async () => {
      vi.mocked(collectionsApi.getCryovialBox).mockResolvedValue({
        box: {
          ...mockBox,
          locationPath: 'Freezer 1 → Shelf 1',
          location: {
            id: 2,
            name: 'Shelf 1',
            parentId: 1,
            path: 'Freezer 1 → Shelf 1',
            storageTypeId: null,
            canContainCollections: true,
            effectiveIsExternal: false,
            created: '',
            lastUpdated: '',
          },
        },
        positions: mockPositions,
        unplaced: [],
      })

      await render(<CryovialBoxDetail />)

      expect(await screen.findByRole('heading', { name: 'Cryovial Box CRYO1' })).toBeInTheDocument()
      expect(screen.queryByText('Off-site')).not.toBeInTheDocument()
    })
  })
})
