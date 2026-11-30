import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import ContainerDetail from '../ContainerDetail'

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
  return createMockedDomainModule('client', { default: clientDefault })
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
    useUser: () => ({ canWrite: true }),
  }
})

import { api } from '../../lib/api/client'
import { derivationsApi } from '../../lib/api/derivations'

describe('ContainerDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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

  it('shows the container state as solid pills: Archived in the warning tone, Exhausted in the danger tone', async () => {
    vi.mocked(api.get).mockResolvedValue({
      container: {
        id: 1,
        containerType: 'micronix_tube',
        barcode: 'MT001',
        remainingQuantity: 0,
        tags: [{ id: 7, name: 'Archived' }],
        collection: { type: 'micronix_plate', id: 1, name: 'Plate1', position: 'A01' },
      },
    })
    await render(<ContainerDetail />)

    // The header pill is solid; the tag list further down repeats the name as a plain tag.
    const archived = await screen.findByText('Archived', { selector: '.app-pill--solid' }, { timeout: 3000 })
    expect(archived).toHaveClass('app-tone-warning')
    expect(screen.getByText('Exhausted', { selector: '.app-pill--solid' })).toHaveClass('app-tone-danger')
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
})
