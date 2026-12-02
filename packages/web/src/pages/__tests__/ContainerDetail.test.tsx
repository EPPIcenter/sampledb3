import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import ContainerDetail from '../ContainerDetail'

const userState = vi.hoisted(() => ({ canWrite: true }))

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '1' }),
  }
})

vi.mock('../../lib/api/client', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { containerDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { default: clientDefault } = containerDetailPageMock()
  return createMockedDomainModule('client', { default: { ...clientDefault, post: vi.fn() } })
})

vi.mock('../../lib/api/derivations', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { containerDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { derivationsApi } = containerDetailPageMock()
  return createMockedDomainModule('derivations', { derivationsApi })
})

vi.mock('../../contexts/UserContext', async () => {
  const actual = await vi.importActual<typeof import('../../contexts/UserContext')>('../../contexts/UserContext')
  return {
    ...actual,
    useUser: () => ({ canWrite: userState.canWrite }),
  }
})

import { api } from '../../lib/api/client'
import { derivationsApi } from '../../lib/api/derivations'

describe('ContainerDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    userState.canWrite = true
    vi.mocked(api.get).mockResolvedValue({
      container: {
        id: 1,
        containerType: 'micronix_tube',
        barcode: 'MT001',
        collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
      },
    })
    vi.mocked(derivationsApi.getSource).mockResolvedValue(null as never)
  })

  it('shows quantity status as a solid pill: In Use in the success tone, Exhausted in the danger tone', async () => {
    vi.mocked(api.get).mockResolvedValue({
      container: {
        id: 1,
        containerType: 'micronix_tube',
        barcode: 'MT001',
        remainingQuantity: 0,
        collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
      },
    })
    await render(<ContainerDetail />)

    expect(await screen.findByText('Exhausted', { selector: '.app-pill--solid' })).toHaveClass('app-tone-danger')
    expect(screen.queryByText('In Use')).not.toBeInTheDocument()
  })

  it('treats an Archived Tag as a Tag, not as Custody status (ADR 0015)', async () => {
    vi.mocked(api.get).mockResolvedValue({
      container: {
        id: 1,
        containerType: 'micronix_tube',
        barcode: 'MT001',
        remainingQuantity: 0.5,
        tags: [{ id: 7, name: 'Archived' }],
        collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
      },
    })
    await render(<ContainerDetail />)

    expect(await screen.findByText('In Use', { selector: '.app-pill--solid' })).toHaveClass('app-tone-success')
    // The Tag is listed with the other Tags, never as the solid status pill.
    expect(screen.getByText('Archived')).not.toHaveClass('app-pill--solid')
    expect(screen.queryByRole('region', { name: /archived container/i })).not.toBeInTheDocument()
  })

  describe('an Archived container', () => {
    const archivedContainer = {
      id: 1,
      containerType: 'micronix_tube',
      barcode: 'MT001',
      remainingQuantity: 0.5,
      totalQuantity: 1,
      archivedAt: '2026-11-30 12:00:00',
      archiveReason: 'lost',
      archivedByUser: { id: 4, name: 'Grace Hopper' },
      lastPlacement: {
        collectionType: 'micronix_plate',
        collectionId: 9,
        collectionName: 'Plate 9',
        position: 'B03',
        locationPath: 'Freezer A → Shelf 1',
      },
    }

    beforeEach(() => {
      vi.mocked(api.get).mockResolvedValue({ container: archivedContainer })
    })

    it('shows a solid Archived pill and never In Use, even with quantity remaining', async () => {
      await render(<ContainerDetail />)

      expect(await screen.findByText('Archived', { selector: '.app-pill--solid' })).toHaveClass('app-tone-warning')
      expect(screen.queryByText('In Use')).not.toBeInTheDocument()
      expect(screen.queryByText('Exhausted')).not.toBeInTheDocument()
    })

    it('shows when, by whom and why it was archived, and its last placement', async () => {
      await render(<ContainerDetail />)

      const banner = await screen.findByRole('region', { name: /archived container/i })
      expect(within(banner).getByText(/Nov 30, 2026/)).toBeInTheDocument()
      expect(within(banner).getByText(/Grace Hopper/)).toBeInTheDocument()
      expect(within(banner).getByText(/Lost/)).toBeInTheDocument()
      expect(within(banner).getByText(/Plate 9/)).toBeInTheDocument()
      expect(within(banner).getByText(/B03/)).toBeInTheDocument()
      expect(within(banner).getByText(/Freezer A → Shelf 1/)).toBeInTheDocument()
      expect(screen.queryByText('In collection')).not.toBeInTheDocument()
    })

    it('offers Edit and Return to storage in the Archived banner, but not Archive', async () => {
      await render(<ContainerDetail />)

      expect(await screen.findByRole('button', { name: 'Edit' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^archive/i })).not.toBeInTheDocument()
      const banner = screen.getByRole('region', { name: /archived container/i })
      expect(within(banner).getByRole('button', { name: 'Return to storage' })).toBeInTheDocument()
    })

    it('hides Return to storage from a Viewer', async () => {
      userState.canWrite = false
      await render(<ContainerDetail />)

      const banner = await screen.findByRole('region', { name: /archived container/i })
      expect(within(banner).queryByRole('button', { name: 'Return to storage' })).not.toBeInTheDocument()
    })

    it('returns an Archived container to storage through the dialog and closes it', async () => {
      vi.mocked(api.get).mockImplementation(async (url: string) => {
        if (url === '/collections/list/micronix_plate') {
          return {
            collections: [{ id: 12, name: 'Plate 12', location: { id: 1, path: 'Freezer A → Shelf 1' } }],
          }
        }
        return { container: archivedContainer }
      })
      vi.mocked(api.post).mockResolvedValue({
        container: {
          id: 1,
          containerType: 'micronix_tube',
          barcode: 'MT001',
          remainingQuantity: 0.5,
          totalQuantity: 1,
          collection: { type: 'micronix_plate', id: 12, name: 'Plate 12', position: 'C02' },
        },
      })
      const user = userEvent.setup()
      await render(<ContainerDetail />)

      const banner = await screen.findByRole('region', { name: /archived container/i })
      await user.click(within(banner).getByRole('button', { name: 'Return to storage' }))

      const dialog = await screen.findByRole('dialog', { name: /return to storage/i })
      const combo = await within(dialog).findByRole('combobox', { name: /micronix plate/i })
      await user.click(combo)
      await user.click(within(dialog).getByRole('option', { name: /plate 12/i }))
      await user.type(within(dialog).getByLabelText(/position/i), 'c2')
      await user.click(within(dialog).getByRole('button', { name: 'Return to storage' }))

      await waitFor(() => {
        expect(api.post).toHaveBeenCalledWith('/containers/1/restore', {
          collection: { type: 'micronix_plate', id: 12 },
          position: 'C02',
        })
      })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /return to storage/i })).not.toBeInTheDocument())
    })
  })

  describe('archiving', () => {
    const storedContainer = {
      id: 1,
      containerType: 'micronix_tube',
      barcode: 'MT001',
      remainingQuantity: 0.5,
      totalQuantity: 1,
      collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
    }

    beforeEach(() => {
      vi.mocked(api.get).mockResolvedValue({ container: storedContainer })
    })

    it('hides Archive from a Viewer', async () => {
      userState.canWrite = false
      await render(<ContainerDetail />)

      expect(await screen.findByText('In Use', { selector: '.app-pill--solid' })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /^archive/i })).not.toBeInTheDocument()
    })

    it('defaults to zeroing remaining quantity for consumed and keeping it for shipped, lost or damaged', async () => {
      const user = userEvent.setup()
      await render(<ContainerDetail />)

      await user.click(await screen.findByRole('button', { name: 'Archive' }))
      const dialog = await screen.findByRole('dialog', { name: /archive container/i })
      const reason = within(dialog).getByLabelText(/reason/i)
      const zero = within(dialog).getByRole('checkbox', { name: /set remaining quantity to 0/i })
      expect(zero).not.toBeChecked()

      await user.selectOptions(reason, 'consumed')
      expect(zero).toBeChecked()
      for (const keep of ['shipped', 'lost', 'damaged']) {
        await user.selectOptions(reason, keep)
        expect(zero).not.toBeChecked()
      }
    })

    it('archives with the chosen reason and quantity choice, then closes the dialog', async () => {
      vi.mocked(api.post).mockResolvedValue({
        container: { ...storedContainer, collection: undefined, archivedAt: '2026-11-30 12:00:00', archiveReason: 'consumed', remainingQuantity: 0 },
      })
      const user = userEvent.setup()
      await render(<ContainerDetail />)

      await user.click(await screen.findByRole('button', { name: 'Archive' }))
      const dialog = await screen.findByRole('dialog', { name: /archive container/i })
      await user.selectOptions(within(dialog).getByLabelText(/reason/i), 'consumed')
      await user.click(within(dialog).getByRole('checkbox', { name: /set remaining quantity to 0/i }))
      await user.click(within(dialog).getByRole('button', { name: 'Archive container' }))

      await waitFor(() => {
        expect(api.post).toHaveBeenCalledWith('/containers/1/archive', { reason: 'consumed', zeroRemainingQuantity: false })
      })
      await waitFor(() => expect(screen.queryByRole('dialog', { name: /archive container/i })).not.toBeInTheDocument())
    })

    it('shows the error in the dialog when archiving fails', async () => {
      vi.mocked(api.post).mockRejectedValue({ response: { status: 409, data: { error: 'Container is already archived' } } })
      const user = userEvent.setup()
      await render(<ContainerDetail />)

      await user.click(await screen.findByRole('button', { name: 'Archive' }))
      const dialog = await screen.findByRole('dialog', { name: /archive container/i })
      await user.click(within(dialog).getByRole('button', { name: 'Archive container' }))

      expect(await within(dialog).findByText('Container is already archived')).toBeInTheDocument()
      expect(api.post).toHaveBeenCalledWith('/containers/1/archive', { zeroRemainingQuantity: false })
    })
  })

  it('shows container content after load', async () => {
    await render(<ContainerDetail />)
    await waitFor(() => {
      const matches = screen.getAllByText(/A01|Plate1|MT001|Container/i)
      expect(matches.length).toBeGreaterThan(0)
    }, { timeout: 3000 })
  })

  it('renders source derivation details from wire-shaped getSource response', async () => {
    vi.mocked(derivationsApi.getSource).mockResolvedValue({
      type: 'derivation',
      derivation: {
        id: 42,
        parentContainerId: 9,
        childContainerId: 1,
        derivationType: 'dna_extraction',
        protocol: 'Qiagen Mini',
      },
      parentContainer: {
        id: 9,
        containerType: 'micronix_tube',
        barcode: 'MT-PARENT',
        collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A02' },
      },
      parentSpecimen: {
        id: 5,
        specimenTypeId: 1,
        created: '2025-01-01T00:00:00Z',
        lastUpdated: '2025-01-01T00:00:00Z',
      },
    })

    await render(<ContainerDetail />)
    expect(await screen.findByText('Source Derivation')).toBeInTheDocument()
    expect(screen.getByText('Qiagen Mini')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /view parent container/i })).toBeInTheDocument()
  })

  it('displays creator/updater names, deactivated suffix, and Not recorded tooltip (#164)', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      container: {
        id: 1,
        containerType: 'micronix_tube',
        barcode: 'MT001',
        created: '2026-03-15 10:00:00',
        lastUpdated: '2026-03-20 12:00:00',
        createdByUser: { id: 1, name: 'Ada Lovelace' },
        updatedByUser: { id: 2, name: 'Grace Hopper', deactivated: true },
        collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
      },
    })

    await render(<ContainerDetail />)
    expect(await screen.findByText(/Created Mar 15, 2026 by Ada Lovelace/i)).toBeInTheDocument()
    expect(
      screen.getByText(/Updated Mar 20, 2026 by Grace Hopper \(deactivated\)/i)
    ).toBeInTheDocument()

    vi.mocked(api.get).mockResolvedValueOnce({
      container: {
        id: 1,
        containerType: 'micronix_tube',
        barcode: 'MT002',
        created: '2025-01-05 08:00:00',
        lastUpdated: '2025-01-06 08:00:00',
        collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
      },
    })

    await render(<ContainerDetail />)
    const notRecorded = await screen.findAllByText('Not recorded')
    expect(notRecorded.length).toBeGreaterThanOrEqual(2)
    expect(notRecorded[0]).toHaveAttribute('title', 'Created before SampleDB recorded creators')
  })

  describe('Off-site badge (#202)', () => {
    it('shows an Off-site badge when stored under an External Location', async () => {
      vi.mocked(api.get).mockResolvedValue({
        container: {
          id: 1,
          containerType: 'micronix_tube',
          barcode: 'MT001',
          remainingQuantity: 1,
          collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
          location: { id: 11, name: 'Collaborator X', path: 'Shipped → Collaborator X', effectiveIsExternal: true },
          locationPath: 'Shipped → Collaborator X',
        },
      })

      await render(<ContainerDetail />)

      expect(await screen.findByRole('heading', { name: 'micronix tube' })).toBeInTheDocument()
      expect(screen.getByText('Off-site')).toBeInTheDocument()
    })

    it('omits the Off-site badge for an on-site Location', async () => {
      vi.mocked(api.get).mockResolvedValue({
        container: {
          id: 1,
          containerType: 'micronix_tube',
          barcode: 'MT001',
          remainingQuantity: 1,
          collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
          location: { id: 2, name: 'Shelf 1', path: 'Freezer 1 → Shelf 1', effectiveIsExternal: false },
          locationPath: 'Freezer 1 → Shelf 1',
        },
      })

      await render(<ContainerDetail />)

      expect(await screen.findByRole('heading', { name: 'micronix tube' })).toBeInTheDocument()
      expect(screen.queryByText('Off-site')).not.toBeInTheDocument()
    })

    it('omits the Off-site badge for an Archived container', async () => {
      vi.mocked(api.get).mockResolvedValue({
        container: {
          id: 1,
          containerType: 'micronix_tube',
          barcode: 'MT001',
          remainingQuantity: 1,
          archivedAt: '2026-11-30 12:00:00',
          archiveReason: 'shipped',
          location: { id: 11, name: 'Collaborator X', path: 'Shipped → Collaborator X', effectiveIsExternal: true },
        },
      })

      await render(<ContainerDetail />)

      expect(await screen.findByText('Archived', { selector: '.app-pill--solid' })).toBeInTheDocument()
      expect(screen.queryByText('Off-site')).not.toBeInTheDocument()
    })
  })
})
