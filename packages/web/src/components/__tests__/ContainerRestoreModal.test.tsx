import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import ContainerRestoreModal from '../ContainerRestoreModal'

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('collections', {
    collectionsApi: {
      listCollectionsByType: vi.fn(),
    },
  })
})

vi.mock('../../lib/api/containers', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('containers', {
    containersApi: {
      restore: vi.fn(),
    },
  })
})

import { collectionsApi } from '../../lib/api/collections'
import { containersApi } from '../../lib/api/containers'

describe('ContainerRestoreModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(collectionsApi.listCollectionsByType).mockResolvedValue({
      collections: [
        { id: 10, name: 'Plate Alpha', location: { id: 1, path: 'Freezer A → Shelf 1' } },
        { id: 11, name: 'Plate Beta', location: { id: 2, path: 'Freezer B' } },
      ],
    })
  })

  it('shows a loading state while compatible Collections are fetched, then lists them', async () => {
    let resolveList!: (value: { collections: Array<{ id: number; name: string; location?: { id: number; path: string | null } | null }> }) => void
    vi.mocked(collectionsApi.listCollectionsByType).mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve
      }),
    )

    await render(
      <ContainerRestoreModal
        isOpen
        onClose={vi.fn()}
        container={{
          id: 5,
          containerType: 'micronix_tube',
          label: 'MT-005',
          remainingQuantity: 0,
          totalQuantity: 1,
          unitSymbol: 'uL',
        }}
      />,
    )

    expect(screen.getByText(/loading micronix plates/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Return to storage' })).toBeDisabled()

    resolveList({
      collections: [{ id: 10, name: 'Plate Alpha', location: { id: 1, path: 'Freezer A → Shelf 1' } }],
    })

    expect(await screen.findByRole('combobox', { name: /micronix plate/i })).toBeInTheDocument()
    expect(collectionsApi.listCollectionsByType).toHaveBeenCalledWith('micronix_plate')
  })

  it('shows an inline error and retry action when loading Collections fails', async () => {
    vi.mocked(collectionsApi.listCollectionsByType).mockRejectedValueOnce(new Error('Network error'))
    const user = userEvent.setup()

    await render(
      <ContainerRestoreModal
        isOpen
        onClose={vi.fn()}
        container={{ id: 5, containerType: 'micronix_tube', label: 'MT-005' }}
      />,
    )

    expect(await screen.findByText(/network error/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Return to storage' })).toBeDisabled()

    vi.mocked(collectionsApi.listCollectionsByType).mockResolvedValueOnce({
      collections: [{ id: 10, name: 'Plate Alpha', location: { id: 1, path: 'Freezer A' } }],
    })
    await user.click(screen.getByRole('button', { name: /try again/i }))

    expect(await screen.findByRole('combobox', { name: /micronix plate/i })).toBeInTheDocument()
  })

  it('loads micronix plates for static wells, cryovial boxes for cryovial tubes, and hides Position for paper Sheets', async () => {
    const onClose = vi.fn()

    // Static well -> micronix_plate + Position shown
    const staticRender = await render(
      <ContainerRestoreModal
        isOpen
        onClose={onClose}
        container={{ id: 6, containerType: 'static_well', label: 'Static well' }}
      />,
    )
    expect(await screen.findByRole('combobox', { name: /micronix plate/i })).toBeInTheDocument()
    expect(screen.getByLabelText(/position/i)).toBeInTheDocument()
    expect(collectionsApi.listCollectionsByType).toHaveBeenCalledWith('micronix_plate')
    staticRender.unmount()

    // Cryovial tube -> cryovial_box + Position shown
    vi.mocked(collectionsApi.listCollectionsByType).mockResolvedValueOnce({
      collections: [{ id: 20, name: 'Cryo Box 1', location: { id: 1, path: 'LN2' } }],
    })
    const cryoRender = await render(
      <ContainerRestoreModal
        isOpen
        onClose={onClose}
        container={{ id: 7, containerType: 'cryovial_tube', label: 'CV-007' }}
      />,
    )
    expect(await screen.findByRole('combobox', { name: /cryovial box/i })).toBeInTheDocument()
    expect(screen.getByLabelText(/position/i)).toBeInTheDocument()
    expect(collectionsApi.listCollectionsByType).toHaveBeenCalledWith('cryovial_box')
    cryoRender.unmount()

    // Paper -> sheet + NO Position input
    vi.mocked(collectionsApi.listCollectionsByType).mockResolvedValueOnce({
      collections: [{ id: 30, name: 'Sheet 9' }],
    })
    await render(
      <ContainerRestoreModal
        isOpen
        onClose={onClose}
        container={{ id: 8, containerType: 'paper', label: 'Spot-A', remainingQuantity: 2 }}
      />,
    )
    expect(await screen.findByRole('combobox', { name: /sheet/i })).toBeInTheDocument()
    expect(screen.queryByLabelText(/position/i)).not.toBeInTheDocument()
    expect(collectionsApi.listCollectionsByType).toHaveBeenCalledWith('sheet')
  })

  it('pre-populates remaining quantity, submits selected plate, normalized position and updated quantity, then closes', async () => {
    const onClose = vi.fn()
    vi.mocked(containersApi.restore).mockResolvedValue({
      id: 5,
      containerType: 'micronix_tube',
      barcode: 'MT-005',
      remainingQuantity: 0.5,
      collection: { type: 'micronix_plate', id: 10, name: 'Plate Alpha', position: 'B03' },
    })
    const user = userEvent.setup()

    await render(
      <ContainerRestoreModal
        isOpen
        onClose={onClose}
        container={{
          id: 5,
          containerType: 'micronix_tube',
          label: 'MT-005',
          remainingQuantity: 0,
          totalQuantity: 1,
          unitSymbol: 'uL',
          lastPlacement: { collectionType: 'micronix_plate', collectionName: 'Old Plate', position: 'A01' },
        }}
      />,
    )

    expect(screen.getByText(/last placement: micronix plate old plate, position a01/i)).toBeInTheDocument()
    const qtyInput = screen.getByLabelText(/remaining quantity/i)
    expect(qtyInput).toHaveValue(0)

    const combo = await screen.findByRole('combobox', { name: /micronix plate/i })
    await user.click(combo)
    await user.click(screen.getByRole('option', { name: /plate alpha/i }))

    await user.type(screen.getByLabelText(/position/i), 'b3')
    await user.clear(qtyInput)
    await user.type(qtyInput, '0.5')

    await user.click(screen.getByRole('button', { name: 'Return to storage' }))

    await waitFor(() => {
      expect(containersApi.restore).toHaveBeenCalledWith(5, {
        collection: { type: 'micronix_plate', id: 10 },
        position: 'B03',
        remainingQuantity: 0.5,
      })
    })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid grid position and out-of-bounds quantity client-side without calling the API', async () => {
    const user = userEvent.setup()

    await render(
      <ContainerRestoreModal
        isOpen
        onClose={vi.fn()}
        container={{
          id: 5,
          containerType: 'micronix_tube',
          label: 'MT-005',
          remainingQuantity: 0.5,
          totalQuantity: 1,
          unitSymbol: 'uL',
        }}
      />,
    )

    const combo = await screen.findByRole('combobox', { name: /micronix plate/i })
    await user.click(combo)
    await user.click(screen.getByRole('option', { name: /plate alpha/i }))

    await user.type(screen.getByLabelText(/position/i), 'Z99')
    await user.click(screen.getByRole('button', { name: 'Return to storage' }))

    expect(await screen.findByText(/outside a micronix plate/i)).toBeInTheDocument()
    expect(containersApi.restore).not.toHaveBeenCalled()

    await user.clear(screen.getByLabelText(/position/i))
    const qtyInput = screen.getByLabelText(/remaining quantity/i)
    await user.clear(qtyInput)
    await user.type(qtyInput, '5')
    await user.click(screen.getByRole('button', { name: 'Return to storage' }))

    expect(await screen.findByText(/cannot exceed total quantity/i)).toBeInTheDocument()
    expect(containersApi.restore).not.toHaveBeenCalled()
  })

  it('shows server error inline when restore fails (e.g. occupied position 409)', async () => {
    vi.mocked(containersApi.restore).mockRejectedValue({
      response: { status: 409, data: { error: 'Position A01 is already used in this plate.' } },
    })
    const onClose = vi.fn()
    const user = userEvent.setup()

    await render(
      <ContainerRestoreModal
        isOpen
        onClose={onClose}
        container={{
          id: 5,
          containerType: 'micronix_tube',
          label: 'MT-005',
          remainingQuantity: 0.5,
          totalQuantity: 1,
        }}
      />,
    )

    const dialog = screen.getByRole('dialog', { name: /return to storage/i })
    const combo = await within(dialog).findByRole('combobox', { name: /micronix plate/i })
    await user.click(combo)
    await user.click(within(dialog).getByRole('option', { name: /plate alpha/i }))
    await user.type(within(dialog).getByLabelText(/position/i), 'A01')
    await user.click(within(dialog).getByRole('button', { name: 'Return to storage' }))

    expect(await within(dialog).findByText('Position A01 is already used in this plate.')).toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('restores a paper container to an existing Sheet by ID without position and disables Cancel while pending', async () => {
    vi.mocked(collectionsApi.listCollectionsByType).mockResolvedValueOnce({
      collections: [{ id: 30, name: 'Sheet 9' }],
    })
    let resolveRestore!: (value: {
      id: number
      containerType: 'paper'
      sublabel: string
      collection: { type: 'sheet'; id: number; name: string }
    }) => void
    vi.mocked(containersApi.restore).mockReturnValue(
      new Promise((resolve) => {
        resolveRestore = resolve
      }) as never,
    )
    const onClose = vi.fn()
    const user = userEvent.setup()

    await render(
      <ContainerRestoreModal
        isOpen
        onClose={onClose}
        container={{
          id: 8,
          containerType: 'paper',
          label: 'Spot-A',
          remainingQuantity: 2,
          totalQuantity: 4,
          unitSymbol: 'spots',
        }}
      />,
    )

    const combo = await screen.findByRole('combobox', { name: /sheet/i })
    await user.click(combo)
    await user.click(screen.getByRole('option', { name: /sheet 9/i }))
    await user.click(screen.getByRole('button', { name: 'Return to storage' }))

    await waitFor(() => {
      expect(containersApi.restore).toHaveBeenCalledWith(8, {
        collection: { type: 'sheet', id: 30 },
      })
    })
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()

    resolveRestore({
      id: 8,
      containerType: 'paper',
      sublabel: 'Spot-A',
      collection: { type: 'sheet', id: 30, name: 'Sheet 9' },
    })

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })
})
