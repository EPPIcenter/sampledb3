import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Route, Routes } from 'react-router-dom'
import { AxiosError, AxiosHeaders } from 'axios'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import userEvent from '@testing-library/user-event'
import Collections from '../Collections'
import type { CollectionListItem } from '../../lib/collections-browse'

const mockCollections: CollectionListItem[] = [
  {
    id: 1,
    name: 'Plate Alpha',
    type: 'micronix_plate',
    barcode: 'PLT-001',
    locationId: 10,
    itemCount: 96,
    location: { id: 10, path: '/Freezer A/Shelf 1' },
  },
  {
    id: 2,
    name: 'Cryo Box Beta',
    type: 'cryovial_box',
    barcode: null,
    locationId: 20,
    itemCount: 81,
    location: { id: 20, path: '/Freezer B' },
  },
  {
    id: 3,
    name: 'Generic Box Gamma',
    type: 'box',
    barcode: null,
    locationId: 10,
    itemCount: 0,
    location: { id: 10, path: '/Freezer A/Shelf 1' },
  },
  {
    id: 4,
    name: 'Bag Delta',
    type: 'bag',
    barcode: null,
    locationId: 30,
    itemCount: 0,
    location: { id: 30, path: '/Room 1/Cabinet' },
  },
]

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { collectionsPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  return createMockedDomainModule('collections', collectionsPageMock())
})

import { collectionsApi } from '../../lib/api/collections'
import { authApi } from '../../lib/api/auth'

type Role = 'admin' | 'member' | 'viewer'

function signInAs(role: Role) {
  vi.mocked(authApi.getCurrentUser).mockResolvedValue({
    user: { id: 1, name: 'Test', email: 'test@test.com', role },
  })
}

describe('Collections page', () => {
  beforeEach(() => {
    vi.mocked(collectionsApi.listAllCollections).mockResolvedValue({
      collections: mockCollections,
    })
  })

  it('renders title and table with expected columns and rows', async () => {
    await render(<Collections />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /Collections/i })).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(screen.getByText('Plate Alpha')).toBeInTheDocument()
    })
    expect(screen.getByText('Cryo Box Beta')).toBeInTheDocument()
    expect(screen.getByText('Generic Box Gamma')).toBeInTheDocument()
    expect(screen.getByText('Bag Delta')).toBeInTheDocument()
    expect(screen.getByText('PLT-001')).toBeInTheDocument()
    expect(screen.getAllByText(/Freezer A\/Shelf 1/).length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('96')).toBeInTheDocument()
  })

  it('filters list when search input is changed', async () => {
    const user = userEvent.setup()
    await render(<Collections />)
    await waitFor(() => {
      expect(screen.getByText('Plate Alpha')).toBeInTheDocument()
    })
    const searchInput = screen.getByPlaceholderText(/Search by name, barcode, or location/i)
    await user.type(searchInput, 'Alpha')
    await waitFor(() => {
      expect(screen.getByText('Plate Alpha')).toBeInTheDocument()
      expect(screen.queryByText('Cryo Box Beta')).not.toBeInTheDocument()
    })
  })

  it('filters by type when a type tab is selected', async () => {
    const user = userEvent.setup()
    await render(<Collections />)
    await waitFor(() => {
      expect(screen.getByText('Plate Alpha')).toBeInTheDocument()
    })
    const cryovialTab = screen.getByRole('tab', { name: /Cryovial Boxes/i })
    await user.click(cryovialTab)
    await waitFor(() => {
      expect(screen.getByText('Cryo Box Beta')).toBeInTheDocument()
      expect(screen.queryByText('Plate Alpha')).not.toBeInTheDocument()
      expect(screen.queryByText('Generic Box Gamma')).not.toBeInTheDocument()
      expect(screen.queryByText('Bag Delta')).not.toBeInTheDocument()
    })
  })

  it('renders name links with correct detail URLs', async () => {
    const user = userEvent.setup()
    await render(<Collections />)
    const allTab = await screen.findByRole('tab', { name: 'All' })
    await user.click(allTab)
    const plateLink = await screen.findByRole('link', { name: 'Plate Alpha' })
    expect(plateLink).toHaveAttribute('href', '/collections/micronix-plates/1')
    const cryoLink = screen.getByRole('link', { name: 'Cryo Box Beta' })
    expect(cryoLink).toHaveAttribute('href', '/collections/cryovial-boxes/2')
  })

  it('shows All tab and other type tabs', async () => {
    await render(<Collections />)
    expect(screen.getByRole('tab', { name: 'All' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Micronix Plates/i })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /Cryovial Boxes/i })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /^Boxes$/i })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /^Bags$/i })).toBeInTheDocument()
  })

  it('uses URL as source of truth for tab so tab and page reset when opening with ?tab=', async () => {
    await render(<Collections />, { initialEntries: ['/collections?tab=micronix_plate'] })
    await waitFor(() => {
      expect(screen.getByText('Plate Alpha')).toBeInTheDocument()
    })
    expect(screen.queryByText('Cryo Box Beta')).not.toBeInTheDocument()
    expect(screen.queryByText('Generic Box Gamma')).not.toBeInTheDocument()
    expect(screen.queryByText('Bag Delta')).not.toBeInTheDocument()
    const micronixTab = screen.getByRole('tab', { name: /Micronix Plates/i })
    expect(micronixTab).toHaveAttribute('aria-selected', 'true')
  })

  it('after sorting by Items and switching to a type tab, list shows only that type', async () => {
    const user = userEvent.setup()
    await render(<Collections />)
    await waitFor(() => {
      expect(screen.getByText('Plate Alpha')).toBeInTheDocument()
    })
    const itemsHeader = screen.getByRole('columnheader', { name: /Items/i })
    await user.click(itemsHeader)
    await waitFor(() => {
      expect(screen.getByText('Plate Alpha')).toBeInTheDocument()
    })
    const micronixTab = screen.getByRole('tab', { name: /Micronix Plates/i })
    await user.click(micronixTab)
    await waitFor(() => {
      expect(screen.getByText('Plate Alpha')).toBeInTheDocument()
      expect(screen.queryByText('Cryo Box Beta')).not.toBeInTheDocument()
      expect(screen.queryByText('Generic Box Gamma')).not.toBeInTheDocument()
      expect(screen.queryByText('Bag Delta')).not.toBeInTheDocument()
    })
  })

  it('renders a plate and a box with the same id without logging duplicate React key errors', async () => {
    vi.mocked(collectionsApi.listAllCollections).mockResolvedValueOnce({
      collections: [
        {
          id: 1,
          name: 'Plate One',
          type: 'micronix_plate',
          barcode: 'PLT-1',
          locationId: 10,
          itemCount: 12,
          location: { id: 10, path: '/Freezer A' },
        },
        {
          id: 1,
          name: 'Box One',
          type: 'box',
          barcode: null,
          locationId: 10,
          itemCount: 4,
          location: { id: 10, path: '/Freezer A' },
        },
      ],
    })

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await render(<Collections />, { initialEntries: ['/collections'] })

      expect(await screen.findByRole('link', { name: 'Plate One' })).toHaveAttribute(
        'href',
        '/collections/micronix-plates/1',
      )
      expect(screen.getByRole('link', { name: 'Box One' })).toHaveAttribute(
        'href',
        '/collections/boxes/1',
      )

      const duplicateKeyLogs = errorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('same key')),
      )
      expect(duplicateKeyLogs).toEqual([])
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('filters to empty collections when Empty only is checked or ?empty=1 is in the URL', async () => {
    signInAs('member')
    const user = userEvent.setup()
    await render(<Collections />, { initialEntries: ['/collections'] })
    await screen.findByRole('link', { name: 'Plate Alpha' })

    await user.click(screen.getByRole('checkbox', { name: /Empty only/i }))

    expect(screen.queryByRole('link', { name: 'Plate Alpha' })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Cryo Box Beta' })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Generic Box Gamma' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Bag Delta' })).toBeInTheDocument()

    // Direct URL entry with ?empty=1 starts filtered
    await render(<Collections />, { initialEntries: ['/collections?empty=1'] })
    const checkboxes = screen.getAllByRole('checkbox', { name: /Empty only/i })
    expect(checkboxes[checkboxes.length - 1]).toBeChecked()
  })

  it('lets a member delete an empty collection from the table via click or Enter without navigating', async () => {
    signInAs('member')
    vi.mocked(collectionsApi.deleteEmpty).mockResolvedValue({
      deleted: true,
      collectionType: 'box',
      id: 3,
    })
    const user = userEvent.setup()
    await render(
      <Routes>
        <Route path="/collections" element={<Collections />} />
        <Route path="/collections/boxes/:id" element={<h1>Box Detail Page</h1>} />
      </Routes>,
      { initialEntries: ['/collections'] },
    )
    await screen.findByRole('link', { name: 'Generic Box Gamma' })

    expect(screen.queryByRole('button', { name: 'Delete Micronix plate Plate Alpha' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete Cryovial box Cryo Box Beta' })).not.toBeInTheDocument()
    const deleteBoxButton = screen.getByRole('button', { name: 'Delete Box Generic Box Gamma' })
    expect(screen.getByRole('button', { name: 'Delete Bag Bag Delta' })).toBeInTheDocument()

    // Pressing Enter on the focused Delete button opens the dialog and does not navigate
    deleteBoxButton.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('heading', { name: 'Delete Box?' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Box Detail Page' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Delete collection' }))
    await waitFor(() => {
      expect(collectionsApi.deleteEmpty).toHaveBeenCalledWith({ collectionType: 'box', id: 3 })
    })
    expect(screen.queryByRole('heading', { name: 'Box Detail Page' })).not.toBeInTheDocument()
  })

  it('shows the error and refreshes the list when deleting an empty collection from the table fails', async () => {
    signInAs('admin')
    vi.mocked(collectionsApi.listAllCollections).mockClear()
    vi.mocked(collectionsApi.deleteEmpty).mockRejectedValue(
      new AxiosError('Bad Request', '400', undefined, undefined, {
        status: 400,
        statusText: 'Bad Request',
        headers: {},
        config: { headers: new AxiosHeaders() },
        data: { error: 'Cannot delete bag: it still contains sheets. Move or remove them first.' },
      }),
    )
    const user = userEvent.setup()
    await render(<Collections />, { initialEntries: ['/collections'] })
    await screen.findByRole('link', { name: 'Bag Delta' })

    await user.click(screen.getByRole('button', { name: 'Delete Bag Bag Delta' }))
    await user.click(screen.getByRole('button', { name: 'Delete collection' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/still contains sheets/i)
    await waitFor(() => {
      expect(collectionsApi.listAllCollections).toHaveBeenCalledTimes(2)
    })
  })

  it('lets a member rename any collection from the table, empty or not, without navigating', async () => {
    signInAs('member')
    vi.mocked(collectionsApi.update).mockResolvedValue({
      collection: { id: 1, collectionType: 'micronix_plate', name: 'Plate Omega', barcode: null },
    })
    const user = userEvent.setup()
    await render(
      <Routes>
        <Route path="/collections" element={<Collections />} />
        <Route path="/collections/micronix-plates/:id" element={<h1>Plate Detail Page</h1>} />
      </Routes>,
      { initialEntries: ['/collections'] },
    )
    await screen.findByRole('link', { name: 'Plate Alpha' })
    expect(screen.getByRole('button', { name: 'Edit Box Generic Box Gamma' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Edit Micronix plate Plate Alpha' }))
    const name = await screen.findByRole('textbox', { name: 'Name' })
    expect(name).toHaveValue('Plate Alpha')
    expect(screen.getByRole('textbox', { name: /Barcode/ })).toHaveValue('PLT-001')
    await user.clear(name)
    await user.type(name, 'Plate Omega')
    vi.mocked(collectionsApi.listAllCollections).mockResolvedValue({
      collections: mockCollections.map((c) => (c.id === 1 ? { ...c, name: 'Plate Omega' } : c)),
    })
    await user.click(screen.getByRole('button', { name: 'Save changes' }))

    expect(await screen.findByRole('link', { name: 'Plate Omega' })).toBeInTheDocument()
    expect(collectionsApi.update).toHaveBeenCalledWith({
      collectionType: 'micronix_plate',
      id: 1,
      data: { name: 'Plate Omega' },
    })
    expect(screen.queryByRole('heading', { name: 'Plate Detail Page' })).not.toBeInTheDocument()
  })

  it('hides edit and delete buttons from viewers', async () => {
    signInAs('viewer')
    await render(<Collections />, { initialEntries: ['/collections'] })
    await screen.findByRole('link', { name: 'Generic Box Gamma' })

    expect(screen.queryByRole('button', { name: /^(Edit|Delete) / })).not.toBeInTheDocument()
  })
})
