import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AxiosError, AxiosHeaders } from 'axios'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import userEvent from '@testing-library/user-event'
import MicronixPlateDetail from '../MicronixPlateDetail'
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

const mockPlate = { id: 1, name: 'PLATE1', barcode: 'PLT-001', locationId: 1, created: '', lastUpdated: '' }
const mockWells: Record<string, { type: 'micronix_tube'; id: number; barcode?: string | null; position?: string | null; container?: unknown }> = {
  A01: {
    type: 'micronix_tube',
    id: 101,
    barcode: 'MTX-001',
    position: 'A01',
    container: {
      specimenId: 42,
      remainingQuantity: 1,
      tags: [{ id: 1, name: 'QC' }, { id: 2, name: 'Hold' }],
      source: { type: 'subject', name: 'Subject-1' },
    },
  },
}

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('collections', {
  collectionsApi: {
    getMicronixPlate: vi.fn(),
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
      { name: 'Minimal', columns: ['status', 'position', 'barcode'], isDefault: true },
      { name: 'Full', columns: ['position', 'barcode', 'subject_name', 'study_code', 'status'], isDefault: false },
    ],
    selectedConfigId: 'Minimal',
    setSelectedConfigId: vi.fn(),
    loading: false,
    error: null,
    loadConfigurations: vi.fn(),
  }),
}))

import { collectionsApi } from '../../lib/api/collections'
import { containersApi } from '../../lib/api/containers'
import { authApi } from '../../lib/api/auth'

describe('MicronixPlateDetail', () => {
  beforeEach(() => {
    vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValue({
      plate: mockPlate,
      wells: mockWells,
      unplaced: [],
    })
  })

  it('shows a loading state before the plate arrives', async () => {
    vi.mocked(collectionsApi.getMicronixPlate).mockReturnValue(new Promise(() => {}))
    await render(<MicronixPlateDetail />)
    expect(screen.queryByText('Plate Layout')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /Unplaced/ })).not.toBeInTheDocument()
  })

  it('shows plate layout and loads grid by default', async () => {
    await render(<MicronixPlateDetail />)
    await waitFor(() => {
      expect(screen.getByText('Plate Layout')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /Grid/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Table/i })).toBeInTheDocument()
  })

  it('shows tag names in grid legend when wells have tags', async () => {
    await render(<MicronixPlateDetail />)
    await waitFor(() => {
      expect(screen.getByText('Legend:')).toBeInTheDocument()
    })
    expect(screen.getByText('QC')).toBeInTheDocument()
    expect(screen.getByText('Hold')).toBeInTheDocument()
    expect(screen.getByText('In Use')).toBeInTheDocument()
  })

  it('table view shows expected columns and row count', async () => {
    await render(<MicronixPlateDetail />)
    await waitFor(() => {
      expect(screen.getByText('Plate Layout')).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: /Table/i }))
    await waitFor(() => {
      expect(screen.getByRole('columnheader', { name: /Position/i })).toBeInTheDocument()
    })
    // Mocked default config "Minimal" has columns status, position, barcode
    expect(screen.getByRole('columnheader', { name: /Status/i })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: /Barcode/i })).toBeInTheDocument()
    // No internal IDs in table
    expect(screen.queryByRole('columnheader', { name: /Container ID/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: /Specimen ID/i })).not.toBeInTheDocument()
    // 96 positions; one filled (A01)
    const tbody = document.querySelector('tbody')
    expect(tbody?.querySelectorAll('tr').length).toBe(96)
  })

  it('Export CSV triggers download with expected header and data', async () => {
    const downloadSpy = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {})
    await render(<MicronixPlateDetail />)
    await waitFor(() => {
      expect(screen.getByText('Plate Layout')).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: /Table/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Export CSV/i })).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: /Export CSV/i }))
    expect(downloadSpy).toHaveBeenCalled()
    const [csvContent, filename] = downloadSpy.mock.calls[0]
    expect(filename).toMatch(/micronix-plate.*\.csv$/)
    expect(csvContent).toContain('Position')
    expect(csvContent).toContain('Barcode')
    expect(csvContent).toContain('A01')
    expect(csvContent).toContain('MTX-001')
    // Mocked config "Minimal" has columns status, position, barcode only (no subject_name)
    expect(csvContent).toContain('Status')
    expect(csvContent).toContain('Position')
    expect(csvContent).toContain('Barcode')
    // No internal IDs in export
    expect(csvContent).not.toMatch(/\bContainer ID\b/)
    expect(csvContent).not.toMatch(/\bSpecimen ID\b/)
    downloadSpy.mockRestore()
  })

  it('table view uses selected view config for columns when configs are available', async () => {
    await render(<MicronixPlateDetail />)
    await waitFor(() => {
      expect(screen.getByText('Plate Layout')).toBeInTheDocument()
    })
    await userEvent.click(screen.getByRole('button', { name: /Table/i }))
    await waitFor(() => {
      expect(screen.getByRole('columnheader', { name: /Status/i })).toBeInTheDocument()
    })
    // Mocked config "Minimal" has columns ['status', 'position', 'barcode']
    expect(screen.getByRole('columnheader', { name: /Status/i })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: /Position/i })).toBeInTheDocument()
    expect(screen.getByRole('columnheader', { name: /Barcode/i })).toBeInTheDocument()
    // Columns not in Minimal config should not appear
    expect(screen.queryByRole('columnheader', { name: /Subject Name/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('columnheader', { name: /Study Code/i })).not.toBeInTheDocument()
  })

  describe('with unplaced Containers', () => {
    const unplacedTube = (id: number, barcode: string, position: string | null) => ({
      type: 'micronix_tube' as const,
      id,
      barcode,
      ...(position != null && { position }),
      container: { specimenId: id, remainingQuantity: 1, tags: [], source: { type: 'subject', name: `Sub-${id}` } },
    })

    beforeEach(() => {
      vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValue({
        plate: mockPlate,
        wells: mockWells,
        unplaced: [
          unplacedTube(301, 'MTX-BAD', 'A1145868849'),
          unplacedTube(302, 'MTX-NOPOS-1', null),
          unplacedTube(303, 'MTX-NOPOS-2', null),
        ],
      })
    })

    it('lists unplaced Containers in an Unplaced section labelled with their stored position', async () => {
      await render(<MicronixPlateDetail />)

      const heading = await screen.findByRole('heading', { name: 'Unplaced (3)' })
      const section = heading.closest('section')!
      const rows = within(section).getAllByRole('row').slice(1)
      expect(rows.map((row) => within(row).getAllByRole('cell')[0]!.textContent)).toEqual([
        'A1145868849',
        'None',
        'None',
      ])
      expect(within(section).getByRole('link', { name: 'MTX-NOPOS-1' })).toHaveAttribute('href', '/containers/302')
      expect(within(section).getByText('Sub-303')).toBeInTheDocument()
    })

    it('includes unplaced Containers after the 96 wells in the table view', async () => {
      await render(<MicronixPlateDetail />)
      await screen.findByText('Plate Layout')
      await userEvent.click(screen.getByRole('button', { name: /Table/i }))

      const table = await screen.findByRole('table')
      const rows = within(table).getAllByRole('row').slice(1)
      expect(rows).toHaveLength(99)
      // The default user can write, so the first cell of each row selects its Container for archiving.
      expect(rows.slice(96).map((row) => within(row).getAllByRole('cell').map((c) => c.textContent))).toEqual([
        ['', 'In Use', 'A1145868849', 'MTX-BAD'],
        ['', 'In Use', '', 'MTX-NOPOS-1'],
        ['', 'In Use', '', 'MTX-NOPOS-2'],
      ])
      expect(within(rows[98]).getByRole('checkbox', { name: 'Select MTX-NOPOS-2' })).not.toBeChecked()
      expect(screen.queryByRole('heading', { name: /Unplaced/ })).not.toBeInTheDocument()
    })

    describe('archiving containers', () => {
      const preview = {
        selectedCount: 2,
        archivableCount: 2,
        containers: [],
        sourceCollections: [{ type: 'micronix_plate' as const, id: 1, name: 'PLATE1', count: 2 }],
        problems: [],
      }

      beforeEach(() => {
        vi.mocked(containersApi.previewBulkArchive).mockResolvedValue(preview)
        vi.mocked(containersApi.bulkArchive).mockResolvedValue({
          archivedCount: 2,
          zeroedCount: 0,
          sourceCollections: preview.sourceCollections,
          skipped: [],
        })
      })

      it('previews the Unplaced containers of the plate', async () => {
        await render(<MicronixPlateDetail />)

        await userEvent.click(await screen.findByRole('button', { name: 'Archive Unplaced (3)…' }))

        expect(await screen.findByText('Unplaced containers on Micronix plate PLATE1')).toBeInTheDocument()
        await waitFor(() =>
          expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({
            selection: { kind: 'collection', collection: { type: 'micronix_plate', id: 1, scope: 'unplaced' } },
          }),
        )
      })

      it('previews every Container on the plate', async () => {
        await render(<MicronixPlateDetail />)

        await userEvent.click(await screen.findByRole('button', { name: 'Archive all containers…' }))

        await waitFor(() =>
          expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({
            selection: { kind: 'collection', collection: { type: 'micronix_plate', id: 1, scope: 'all' } },
          }),
        )
      })

      it('archives the rows selected in the table view and refreshes the plate', async () => {
        await render(<MicronixPlateDetail />)
        await screen.findByText('Plate Layout')
        expect(screen.queryByRole('button', { name: /archive selected/i })).not.toBeInTheDocument()
        await userEvent.click(screen.getByRole('button', { name: /Table/i }))

        await userEvent.click(await screen.findByRole('checkbox', { name: 'Select MTX-NOPOS-1' }))
        await userEvent.click(screen.getByRole('checkbox', { name: 'Select MTX-001' }))
        await userEvent.click(screen.getByRole('button', { name: 'Archive selected (2)…' }))
        const confirm = await screen.findByRole('button', { name: 'Archive 2 containers' })
        vi.mocked(collectionsApi.getMicronixPlate).mockClear()
        await userEvent.click(confirm)

        await waitFor(() =>
          expect(containersApi.bulkArchive).toHaveBeenCalledWith({
            selection: { kind: 'containers', containerIds: [101, 302] },
            zeroRemainingQuantity: false,
          }),
        )
        // The archive refreshes the plate and clears the selection.
        await waitFor(() => expect(collectionsApi.getMicronixPlate).toHaveBeenCalled())
        expect(screen.queryByRole('button', { name: /archive selected/i })).not.toBeInTheDocument()
      })

      it('shows no archive actions or row checkboxes to a Viewer', async () => {
        vi.mocked(authApi.getCurrentUser).mockResolvedValue({
          user: { id: 3, name: 'Viewer', email: 'viewer@test.com', role: 'viewer' },
        } as never)
        await render(<MicronixPlateDetail />)
        await screen.findByText('Plate Layout')
        await userEvent.click(screen.getByRole('button', { name: /Table/i }))

        await screen.findByRole('table')
        expect(screen.queryByRole('button', { name: /archive/i })).not.toBeInTheDocument()
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
      })
    })

    it('exports unplaced Containers with the table', async () => {
      const downloadSpy = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {})
      await render(<MicronixPlateDetail />)
      await screen.findByText('Plate Layout')
      await userEvent.click(screen.getByRole('button', { name: /Table/i }))
      await userEvent.click(await screen.findByRole('button', { name: /Export CSV/i }))

      const [csvContent] = downloadSpy.mock.calls[0]!
      expect(csvContent).toContain('A1145868849')
      expect(csvContent).toContain('MTX-BAD')
      expect(csvContent).toContain('MTX-NOPOS-1')
      expect(csvContent).toContain('MTX-NOPOS-2')
      downloadSpy.mockRestore()
    })
  })

  it('shows plate Record authorship in the header (#164)', async () => {
    vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValueOnce({
      plate: {
        ...mockPlate,
        created: '2026-06-01 10:00:00',
        lastUpdated: '2026-06-02 10:00:00',
        createdByUser: { id: 1, name: 'Alice Plate' },
      },
      wells: mockWells,
      unplaced: [],
    })

    await render(<MicronixPlateDetail />)
    expect(await screen.findByText(/Created Jun 1, 2026 by Alice Plate/i)).toBeInTheDocument()
    expect(screen.getByText('Not recorded')).toHaveAttribute(
      'title',
      'Created before SampleDB recorded creators'
    )
  })

  describe('empty collection delete by role', () => {
    it('lets a member delete an empty micronix plate from the detail page', async () => {
      vi.mocked(authApi.getCurrentUser).mockResolvedValue({
        user: { id: 2, name: 'Member', email: 'member@test.com', role: 'member' },
      })
      vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValue({
        plate: mockPlate,
        wells: {},
        unplaced: [],
      })
      vi.mocked(collectionsApi.deleteEmpty).mockResolvedValue({
        deleted: true,
        collectionType: 'micronix_plate',
        id: 1,
      })
      const user = userEvent.setup()

      await render(<MicronixPlateDetail />)
      await screen.findByText('Plate Layout')

      await user.click(screen.getByRole('button', { name: /Delete collection/i }))
      expect(await screen.findByRole('heading', { name: 'Delete Micronix plate?' })).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Delete collection' }))
      await waitFor(() => {
        expect(collectionsApi.deleteEmpty).toHaveBeenCalledWith({ collectionType: 'micronix_plate', id: 1 })
      })
    })

    it('hides delete from a member when the plate holds placed or unplaced containers', async () => {
      vi.mocked(authApi.getCurrentUser).mockResolvedValue({
        user: { id: 2, name: 'Member', email: 'member@test.com', role: 'member' },
      })
      vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValue({
        plate: mockPlate,
        wells: {},
        unplaced: [
          {
            type: 'micronix_tube',
            id: 102,
            barcode: 'MTX-UNPLACED',
            position: null,
            container: { specimenId: 42, remainingQuantity: 1, tags: [] },
          },
        ],
      })

      await render(<MicronixPlateDetail />)
      await screen.findByText('Plate Layout')

      expect(screen.queryByRole('button', { name: /Delete collection/i })).not.toBeInTheDocument()
    })

    it('hides delete from a viewer even when the plate is empty', async () => {
      vi.mocked(authApi.getCurrentUser).mockResolvedValue({
        user: { id: 3, name: 'Viewer', email: 'viewer@test.com', role: 'viewer' },
      })
      vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValue({
        plate: mockPlate,
        wells: {},
        unplaced: [],
      })

      await render(<MicronixPlateDetail />)
      await screen.findByText('Plate Layout')

      expect(screen.queryByRole('button', { name: /Delete collection/i })).not.toBeInTheDocument()
    })

    it('refreshes the plate when a stale empty-delete is refused by the server', async () => {
      vi.mocked(authApi.getCurrentUser).mockResolvedValue({
        user: { id: 2, name: 'Member', email: 'member@test.com', role: 'member' },
      })
      vi.mocked(collectionsApi.getMicronixPlate)
        .mockResolvedValueOnce({
          plate: mockPlate,
          wells: {},
          unplaced: [],
        })
        .mockResolvedValueOnce({
          plate: mockPlate,
          wells: mockWells,
          unplaced: [],
        })
      vi.mocked(collectionsApi.deleteEmpty).mockRejectedValue(
        new AxiosError('Bad Request', '400', undefined, undefined, {
          status: 400,
          statusText: 'Bad Request',
          headers: {},
          config: { headers: new AxiosHeaders() },
          data: { error: 'Cannot delete micronix plate: it still contains containers. Move or remove them first.' },
        }),
      )
      const user = userEvent.setup()

      await render(<MicronixPlateDetail />)
      await screen.findByText('Plate Layout')

      await user.click(screen.getByRole('button', { name: /Delete collection/i }))
      await user.click(screen.getByRole('button', { name: 'Delete collection' }))

      expect(await screen.findByRole('alert')).toHaveTextContent(/still contains containers/i)
      // Stale dialog stays open until dismissed instead of swapping mid-dialog
      expect(screen.getByRole('heading', { name: 'Delete Micronix plate?' })).toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Cancel' }))
      // Plate was refetched with the newly added tube, so the member no longer sees Delete
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: /Delete collection/i })).not.toBeInTheDocument()
      })
    })

    it('opens the cascade delete dialog for an admin on a non-empty plate', async () => {
      vi.mocked(authApi.getCurrentUser).mockResolvedValue({
        user: { id: 1, name: 'Admin', email: 'admin@test.com', role: 'admin' },
      })
      vi.mocked(collectionsApi.deletePreflight).mockResolvedValue({
        canDelete: true,
        blockers: [],
        summary: { containerCount: 1, specimenCount: 1, emptySubjectCount: 0 },
      })
      const user = userEvent.setup()

      await render(<MicronixPlateDetail />)
      await screen.findByText('Plate Layout')

      await user.click(screen.getByRole('button', { name: /Delete collection/i }))
      expect(await screen.findByText('This removes:')).toBeInTheDocument()
      expect(collectionsApi.deletePreflight).toHaveBeenCalledWith({ collectionType: 'micronix_plate', id: 1 })
    })
  })

  describe('Off-site badge (#202)', () => {
    it('shows Off-site when the plate sits under an External Location', async () => {
      vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValue({
        plate: {
          ...mockPlate,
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
        wells: mockWells,
        unplaced: [],
      })

      await render(<MicronixPlateDetail />)

      expect(await screen.findByRole('heading', { name: 'Micronix Plate PLATE1' })).toBeInTheDocument()
      expect(screen.getByText('Off-site')).toBeInTheDocument()
    })

    it('omits Off-site when the plate sits at an on-site Location', async () => {
      vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValue({
        plate: {
          ...mockPlate,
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
        wells: mockWells,
        unplaced: [],
      })

      await render(<MicronixPlateDetail />)

      expect(await screen.findByRole('heading', { name: 'Micronix Plate PLATE1' })).toBeInTheDocument()
      expect(screen.queryByText('Off-site')).not.toBeInTheDocument()
    })
  })
})
