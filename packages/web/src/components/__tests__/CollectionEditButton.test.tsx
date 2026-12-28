import { describe, it, expect, vi, beforeEach } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import userEvent from '@testing-library/user-event'
import { AxiosError, AxiosHeaders } from 'axios'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import CollectionEditButton from '../CollectionEditButton'
import { ToastContainer } from '../Toast'
import type { EditableCollection } from '../CollectionEditModal'
import { authApi } from '../../lib/api/auth'
import { collectionsApi } from '../../lib/api/collections'
import { collectionKeys } from '../../hooks/useCollections'
import { dashboardKeys } from '../../hooks/useDashboard'
import { locationKeys } from '../../hooks/useLocations'

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('collections', { collectionsApi: { update: vi.fn() } })
})

function signInAs(role: 'admin' | 'member' | 'viewer') {
  vi.mocked(authApi.getCurrentUser).mockResolvedValue({
    user: { id: 1, name: 'Test User', email: 'test@test.com', role },
  })
}

const plate: EditableCollection = { type: 'micronix_plate', id: 4, name: 'PLATE-4', barcode: 'BC-4' }

async function openDialog(collection: EditableCollection = plate, options?: Parameters<typeof render>[1]) {
  const user = userEvent.setup()
  await render(
    <>
      <CollectionEditButton collection={collection} />
      <ToastContainer />
    </>,
    options,
  )
  await user.click(await screen.findByRole('button', { name: 'Edit…' }))
  return user
}

const nameField = () => screen.getByRole('textbox', { name: 'Name' })
const barcodeField = () => screen.getByRole('textbox', { name: /Barcode/ })
const save = () => screen.getByRole('button', { name: 'Save changes' })

describe('CollectionEditButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    signInAs('member')
    vi.mocked(collectionsApi.update).mockResolvedValue({
      collection: { id: 4, collectionType: 'micronix_plate', name: 'PLATE-X', barcode: null },
    })
  })

  it('hides the edit control from a viewer', async () => {
    signInAs('viewer')
    await render(<CollectionEditButton collection={plate} />)
    expect(screen.queryByRole('button', { name: 'Edit…' })).not.toBeInTheDocument()
  })

  it.each(['member', 'admin'] as const)('lets a %s rename a plate, sending only the trimmed name', async (role) => {
    signInAs(role)
    const user = await openDialog()
    expect(screen.getByRole('dialog', { name: 'Edit micronix plate' })).toBeInTheDocument()

    await user.clear(nameField())
    await user.type(nameField(), ' PLATE-X ')
    await user.click(save())

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(collectionsApi.update).toHaveBeenCalledWith({
      collectionType: 'micronix_plate',
      id: 4,
      data: { name: 'PLATE-X' },
    })
    expect(await screen.findByText('Micronix plate updated')).toBeInTheDocument()
  })

  it('clears a barcode with null and leaves the name out', async () => {
    const user = await openDialog()
    await user.clear(barcodeField())
    await user.click(save())
    await waitFor(() =>
      expect(collectionsApi.update).toHaveBeenCalledWith({
        collectionType: 'micronix_plate',
        id: 4,
        data: { barcode: null },
      }),
    )
  })

  it.each([
    ['box', 'Edit box'],
    ['bag', 'Edit bag'],
    ['sheet', 'Edit sheet'],
  ] as const)('offers a %s a name but no barcode', async (type, title) => {
    await openDialog({ type, id: 1, name: 'N-1' })
    expect(screen.getByRole('dialog', { name: title })).toBeInTheDocument()
    expect(nameField()).toHaveValue('N-1')
    expect(screen.queryByRole('textbox', { name: /Barcode/ })).not.toBeInTheDocument()
  })

  it('disables saving until something changes, and while the name is blank', async () => {
    const user = await openDialog()
    expect(save()).toBeDisabled()
    await user.clear(nameField())
    expect(save()).toBeDisabled()
    await user.type(nameField(), '   ')
    expect(save()).toBeDisabled()
    await user.type(nameField(), 'P')
    expect(save()).toBeEnabled()
  })

  it('keeps the dialog open while saving', async () => {
    vi.mocked(collectionsApi.update).mockReturnValue(new Promise(() => {}))
    const user = await openDialog()
    await user.type(nameField(), '-B')
    await user.click(save())
    expect(nameField()).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
  })

  it('shows why the server refused the name and keeps what was typed', async () => {
    vi.mocked(collectionsApi.update).mockRejectedValue(
      new AxiosError('Conflict', '409', undefined, undefined, {
        status: 409,
        statusText: 'Conflict',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: { error: 'A micronix plate named "PLATE-4-B" already exists' },
      }),
    )
    const user = await openDialog()
    await user.type(nameField(), '-B')
    await user.click(save())
    expect(await screen.findByRole('alert')).toHaveTextContent('A micronix plate named "PLATE-4-B" already exists')
    expect(nameField()).toHaveValue('PLATE-4-B')
  })

  it('marks Collection, Location and dashboard queries stale after a save', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    const keys = [
      collectionKeys.listAll(),
      collectionKeys.micronixPlate(4),
      locationKeys.detail(3),
      dashboardKeys.count('specimens'),
    ]
    for (const key of keys) queryClient.setQueryData(key, {})

    const user = await openDialog(plate, { queryClient })
    await user.type(nameField(), '-B')
    await user.click(save())

    await waitFor(() => {
      for (const key of keys) expect(queryClient.getQueryState(key)?.isInvalidated, JSON.stringify(key)).toBe(true)
    })
  })
})
