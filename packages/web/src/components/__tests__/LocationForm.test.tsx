import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import userEvent from '@testing-library/user-event'
import { fireEvent } from '@testing-library/react'
import LocationForm from '../LocationForm'
import { storageTypesApi } from '../../lib/api/reference-data'

const userState = vi.hoisted(() => ({ isAdmin: true }))

vi.mock('../../contexts/UserContext', async () => {
  const actual = await vi.importActual<typeof import('../../contexts/UserContext')>('../../contexts/UserContext')
  return { ...actual, useUser: () => ({ isAdmin: userState.isAdmin }) }
})

vi.mock('../../lib/api/reference-data', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('reference-data', {
    storageTypesApi: {
      list: vi.fn().mockResolvedValue({
        data: [
          { id: 1, name: 'Freezer', description: '-80°C' },
          { id: 2, name: 'Fridge', description: '4°C' },
        ],
      }),
    },
  })
})

vi.mock('../../lib/api/locations', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('locations', {
    locationsApi: {},
  })
})

describe('LocationForm', () => {
  const onSave = vi.fn()
  const onCancel = vi.fn()

  beforeEach(() => {
    vi.clearAllMocks()
    userState.isAdmin = true
    vi.mocked(storageTypesApi.list).mockResolvedValue({
      data: [
        { id: 1, name: 'Freezer', description: '-80°C' },
        { id: 2, name: 'Fridge', description: '4°C' },
      ],
    } as never)
  })

  it('renders Add Root Location when no location and no parentId', async () => {
    await render(
      <LocationForm onSave={onSave} onCancel={onCancel} />
    )
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /add root location/i })).toBeInTheDocument()
    })
    expect(screen.getByLabelText(/^name/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/storage type/i)).toBeInTheDocument()
  })

  it('calls onCancel when Cancel is clicked', async () => {
    const user = userEvent.setup()
    await render(
      <LocationForm onSave={onSave} onCancel={onCancel} />
    )
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /add root location/i })).toBeInTheDocument()
    })
    await user.click(screen.getByRole('button', { name: /cancel/i }))
    expect(onCancel).toHaveBeenCalled()
  })

  it('calls onSave with form data when root location is submitted', async () => {
    onSave.mockResolvedValue(undefined)
    const user = userEvent.setup()
    await render(
      <LocationForm onSave={onSave} onCancel={onCancel} />
    )
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: /storage type/i })).toBeInTheDocument()
    })
    await user.type(screen.getByLabelText(/^name/i), 'Building A')
    await user.selectOptions(screen.getByRole('combobox', { name: /storage type/i }), '1')
    await user.click(screen.getByRole('button', { name: /create/i }))
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Building A',
          storageTypeId: '1',
          parentId: null,
          canContainCollections: false,
        })
      )
    })
  })

  it('shows error when root location is submitted without storage type', async () => {
    const user = userEvent.setup()
    await render(
      <LocationForm onSave={onSave} onCancel={onCancel} />
    )
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: /storage type/i })).toBeInTheDocument()
    })
    await user.type(screen.getByLabelText(/^name/i), 'Building A')
    const form = screen.getByRole('button', { name: /create/i }).closest('form')
    expect(form).toBeInTheDocument()
    fireEvent.submit(form!)
    await waitFor(() => {
      expect(screen.getByText(/storage type is required for root locations/i)).toBeInTheDocument()
    })
    expect(onSave).not.toHaveBeenCalled()
  })

  it('renders Add Child Location when parentId is provided', async () => {
    await render(
      <LocationForm
        parentId={10}
        parentLocation={{ id: 10, name: 'Building A', path: 'Building A' } as never}
        onSave={onSave}
        onCancel={onCancel}
      />
    )
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /add child location/i })).toBeInTheDocument()
    })
    expect(screen.getByText(/Parent Location/)).toBeInTheDocument()
    expect(screen.getByText(/Building A/)).toBeInTheDocument()
    expect(screen.queryByLabelText(/storage type/i)).not.toBeInTheDocument()
  })

  it('renders Edit Location when location is provided', async () => {
    await render(
      <LocationForm
        location={{
          id: 5,
          name: 'Room 101',
          description: 'Lab room',
          storageTypeId: 1,
          parentId: null,
          canContainCollections: true,
        } as never}
        onSave={onSave}
        onCancel={onCancel}
      />
    )
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /edit location/i })).toBeInTheDocument()
    })
    expect(screen.getByLabelText(/^name/i)).toHaveValue('Room 101')
    expect(screen.getByLabelText(/description/i)).toHaveValue('Lab room')
  })

  it('treats omitted parentId as root when editing (omit-on-wire)', async () => {
    await render(
      <LocationForm
        location={{
          id: 5,
          name: 'Building A',
          description: '',
          storageTypeId: '1',
          canContainCollections: true,
        } as never}
        onSave={onSave}
        onCancel={onCancel}
      />
    )
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: /storage type/i })).toBeInTheDocument()
    })
    expect(screen.queryByText(/Storage Type \(inherited\)/i)).not.toBeInTheDocument()
  })

  describe('External / off-site location (#200)', () => {
    const offSiteLabel = /external \/ off-site location/i

    it('offers the checkbox on a new root Location, explains inheritance, and sends isExternal', async () => {
      onSave.mockResolvedValue(undefined)
      const user = userEvent.setup()
      await render(<LocationForm onSave={onSave} onCancel={onCancel} />)
      await waitFor(() => {
        expect(screen.getByRole('combobox', { name: /storage type/i })).toBeInTheDocument()
      })

      const checkbox = screen.getByRole('checkbox', { name: offSiteLabel })
      expect(checkbox).not.toBeChecked()
      expect(screen.getByText(/every child location inherits it/i)).toBeInTheDocument()

      await user.type(screen.getByLabelText(/^name/i), 'Shipped')
      await user.selectOptions(screen.getByRole('combobox', { name: /storage type/i }), '1')
      await user.click(checkbox)
      await user.click(screen.getByRole('button', { name: /create/i }))

      await waitFor(() => {
        expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ name: 'Shipped', parentId: null, isExternal: true }))
      })
    })

    it('sends isExternal: false for a root Location left on-site', async () => {
      onSave.mockResolvedValue(undefined)
      const user = userEvent.setup()
      await render(<LocationForm onSave={onSave} onCancel={onCancel} />)
      await waitFor(() => {
        expect(screen.getByRole('combobox', { name: /storage type/i })).toBeInTheDocument()
      })

      await user.type(screen.getByLabelText(/^name/i), 'Freezer 1')
      await user.selectOptions(screen.getByRole('combobox', { name: /storage type/i }), '1')
      await user.click(screen.getByRole('button', { name: /create/i }))

      await waitFor(() => {
        expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ isExternal: false }))
      })
    })

    it('does not offer the checkbox on a new child Location, and sends no isExternal', async () => {
      onSave.mockResolvedValue(undefined)
      const user = userEvent.setup()
      await render(
        <LocationForm
          parentId={10}
          parentLocation={{ id: 10, name: 'Shipped', path: 'Shipped' } as never}
          onSave={onSave}
          onCancel={onCancel}
        />
      )
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: /add child location/i })).toBeInTheDocument()
      })
      expect(screen.queryByRole('checkbox', { name: offSiteLabel })).not.toBeInTheDocument()

      await user.type(screen.getByLabelText(/^name/i), 'Collaborator X')
      await user.click(screen.getByRole('button', { name: /create/i }))

      await waitFor(() => expect(onSave).toHaveBeenCalled())
      expect(onSave.mock.calls[0][0]).not.toHaveProperty('isExternal')
    })

    it('shows the flag of an External root Location checked when editing it', async () => {
      await render(
        <LocationForm
          location={{
            id: 5, name: 'Shipped', storageTypeId: '1', parentId: null,
            canContainCollections: false, isExternal: true, effectiveIsExternal: true,
          } as never}
          onSave={onSave}
          onCancel={onCancel}
        />
      )

      expect(await screen.findByRole('checkbox', { name: offSiteLabel })).toBeChecked()
    })

    it('does not offer a member the checkbox on a new root Location, and sends no isExternal', async () => {
      userState.isAdmin = false
      onSave.mockResolvedValue(undefined)
      const user = userEvent.setup()
      await render(<LocationForm onSave={onSave} onCancel={onCancel} />)
      await waitFor(() => {
        expect(screen.getByRole('combobox', { name: /storage type/i })).toBeInTheDocument()
      })
      expect(screen.queryByRole('checkbox', { name: offSiteLabel })).not.toBeInTheDocument()

      await user.type(screen.getByLabelText(/^name/i), 'Freezer 1')
      await user.selectOptions(screen.getByRole('combobox', { name: /storage type/i }), '1')
      await user.click(screen.getByRole('button', { name: /create/i }))

      await waitFor(() => expect(onSave).toHaveBeenCalled())
      expect(onSave.mock.calls[0][0]).toMatchObject({ name: 'Freezer 1', parentId: null })
      expect(onSave.mock.calls[0][0]).not.toHaveProperty('isExternal')
    })

    it('does not offer a member the checkbox when editing a root Location', async () => {
      userState.isAdmin = false
      await render(
        <LocationForm
          location={{
            id: 5, name: 'Shipped', storageTypeId: '1', parentId: null,
            canContainCollections: false, isExternal: true, effectiveIsExternal: true,
          } as never}
          onSave={onSave}
          onCancel={onCancel}
        />
      )
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: /edit location/i })).toBeInTheDocument()
      })

      expect(screen.queryByRole('checkbox', { name: offSiteLabel })).not.toBeInTheDocument()
    })

    it('does not offer the checkbox when editing a child Location, even under an External root', async () => {
      await render(
        <LocationForm
          location={{
            id: 6, name: 'Collaborator X', storageTypeId: null, parentId: 5, path: 'Shipped → Collaborator X',
            canContainCollections: true, isExternal: false, effectiveIsExternal: true,
          } as never}
          onSave={onSave}
          onCancel={onCancel}
        />
      )
      await waitFor(() => {
        expect(screen.getByRole('heading', { name: /edit location/i })).toBeInTheDocument()
      })

      expect(screen.queryByRole('checkbox', { name: offSiteLabel })).not.toBeInTheDocument()
    })
  })
})
