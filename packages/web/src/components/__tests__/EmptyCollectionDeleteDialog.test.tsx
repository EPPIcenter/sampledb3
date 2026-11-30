import { describe, it, expect, beforeEach, vi } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient } from '@tanstack/react-query'
import { Route, Routes, useNavigate } from 'react-router-dom'
import { AxiosError, AxiosHeaders } from 'axios'
import { render } from '../../__tests__/helpers/render'
import EmptyCollectionDeleteDialog from '../EmptyCollectionDeleteDialog'
import { collectionsApi } from '../../lib/api/collections'
import { collectionKeys, useAllCollections, useMicronixPlate } from '../../hooks/useCollections'
import { dashboardKeys } from '../../hooks/useDashboard'
import { locationKeys } from '../../hooks/useLocations'

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('collections', {
    collectionsApi: {
      deleteEmpty: vi.fn(),
      listAllCollections: vi.fn(),
      getMicronixPlate: vi.fn(),
    },
  })
})

function renderDialog(onDeleted = vi.fn(), onClose = vi.fn()) {
  return render(
    <EmptyCollectionDeleteDialog
      isOpen
      onClose={onClose}
      collectionType="micronix_plate"
      id={4}
      collectionName="EMPTY-103"
      kindLabel="Micronix plate"
      onDeleted={onDeleted}
    />,
  )
}

describe('EmptyCollectionDeleteDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('confirms permanent deletion and deletes the empty collection', async () => {
    vi.mocked(collectionsApi.deleteEmpty).mockResolvedValue({
      deleted: true,
      collectionType: 'micronix_plate',
      id: 4,
    })
    const onDeleted = vi.fn()
    const onClose = vi.fn()
    const user = userEvent.setup()

    await renderDialog(onDeleted, onClose)

    expect(screen.getByRole('heading', { name: 'Delete Micronix plate?' })).toBeInTheDocument()
    expect(screen.getByText('EMPTY-103')).toBeInTheDocument()
    expect(screen.getByText(/cannot be undone/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Delete collection' }))

    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(collectionsApi.deleteEmpty).toHaveBeenCalledWith({
      collectionType: 'micronix_plate',
      id: 4,
    })
  })

  it('disables buttons while deleting', async () => {
    vi.mocked(collectionsApi.deleteEmpty).mockReturnValue(new Promise(() => {}))
    const user = userEvent.setup()

    await renderDialog()

    await user.click(screen.getByRole('button', { name: 'Delete collection' }))

    expect(screen.getByRole('button', { name: 'Deleting…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  it('shows an error alert when the server refuses deletion (e.g. collection is no longer empty)', async () => {
    vi.mocked(collectionsApi.deleteEmpty).mockRejectedValue(
      new AxiosError('Bad Request', '400', undefined, undefined, {
        status: 400,
        statusText: 'Bad Request',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: { error: 'Cannot delete micronix plate: it still contains containers. Move or remove them first.' },
      }),
    )
    const onDeleted = vi.fn()
    const user = userEvent.setup()

    await renderDialog(onDeleted)

    await user.click(screen.getByRole('button', { name: 'Delete collection' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/still contains containers/i)
    expect(onDeleted).not.toHaveBeenCalled()
  })
})

function EmptyPlatePage() {
  const navigate = useNavigate()
  const plate = useMicronixPlate(4)
  return (
    <>
      <h1>{plate.data ? `Plate ${plate.data.plate.name}` : 'Loading plate'}</h1>
      <EmptyCollectionDeleteDialog
        isOpen
        onClose={() => {}}
        collectionType="micronix_plate"
        id={4}
        collectionName="EMPTY-103"
        kindLabel="Micronix plate"
        onDeleted={() => navigate('/collections')}
      />
    </>
  )
}

function CollectionsListPage() {
  const list = useAllCollections()
  return (
    <ul aria-label="Collections">
      {(list.data ?? []).map((c) => (
        <li key={c.id}>{c.name}</li>
      ))}
    </ul>
  )
}

describe('EmptyCollectionDeleteDialog query invalidation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('refreshes Collections and marks Location and dashboard queries stale without refetching the deleted plate', async () => {
    vi.mocked(collectionsApi.deleteEmpty).mockResolvedValue({
      deleted: true,
      collectionType: 'micronix_plate',
      id: 4,
    })
    vi.mocked(collectionsApi.getMicronixPlate).mockResolvedValue({
      plate: { id: 4, name: 'EMPTY-103', locationId: 3, created: '', lastUpdated: '' },
      wells: {},
      unplaced: [],
    })
    vi.mocked(collectionsApi.listAllCollections).mockResolvedValue({
      collections: [{ id: 7, name: 'Other plate' }],
    } as Awaited<ReturnType<typeof collectionsApi.listAllCollections>>)

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 5 * 60 * 1000 }, mutations: { retry: false } },
    })
    queryClient.setQueryData(collectionKeys.listAll(), [
      { id: 4, name: 'EMPTY-103' },
      { id: 7, name: 'Other plate' },
    ])
    const otherKeys = [dashboardKeys.count('specimens'), locationKeys.detail(3)]
    for (const key of otherKeys) queryClient.setQueryData(key, { stale: false })

    const user = userEvent.setup()
    await render(
      <Routes>
        <Route path="/plates/4" element={<EmptyPlatePage />} />
        <Route path="/collections" element={<CollectionsListPage />} />
      </Routes>,
      { queryClient, initialEntries: ['/plates/4'] },
    )

    expect(await screen.findByRole('heading', { name: 'Plate EMPTY-103' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Delete collection' }))

    const list = await screen.findByRole('list', { name: 'Collections' })
    await waitFor(() => expect(within(list).queryByText('EMPTY-103')).not.toBeInTheDocument())
    expect(within(list).getByText('Other plate')).toBeInTheDocument()

    for (const key of otherKeys) {
      expect(queryClient.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true)
    }
    expect(queryClient.getQueryState(collectionKeys.micronixPlate(4))?.isInvalidated).toBe(true)
    expect(collectionsApi.getMicronixPlate).toHaveBeenCalledTimes(1)
  })
})
