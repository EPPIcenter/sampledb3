import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import BoxDetail from '../BoxDetail'
import BagDetail from '../BagDetail'
import { authApi } from '../../lib/api/auth'
import { collectionsApi } from '../../lib/api/collections'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '1' }),
    useNavigate: () => vi.fn(),
    useSearchParams: () => [new URLSearchParams()],
  }
})

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('collections', {
    collectionsApi: {
      getBox: vi.fn(),
      getBag: vi.fn(),
      deleteEmpty: vi.fn(),
      deletePreflight: vi.fn(),
      deleteWithContents: vi.fn(),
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

function signInAs(role: 'admin' | 'member' | 'viewer') {
  vi.mocked(authApi.getCurrentUser).mockResolvedValue({
    user: { id: 1, name: 'Test User', email: 'test@test.com', role },
  })
}

const baseBox = { id: 1, name: 'BOX-EMPTY', locationId: 1, locationPath: 'Freezer 1', created: '', lastUpdated: '' }
const baseBag = { id: 1, name: 'BAG-EMPTY', locationId: 1, locationPath: 'Cabinet 1', created: '', lastUpdated: '' }
const emptySheet = { id: 10, name: 'S1', created: '', lastUpdated: '', papers: [] }

describe('BoxDetail and BagDetail collection delete by role', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('lets a member delete an empty box', async () => {
    signInAs('member')
    vi.mocked(collectionsApi.getBox).mockResolvedValue({
      box: baseBox,
      contents: { sheets: [] },
    })
    vi.mocked(collectionsApi.deleteEmpty).mockResolvedValue({
      deleted: true,
      collectionType: 'box',
      id: 1,
    })
    const user = userEvent.setup()

    await render(<BoxDetail />)
    await screen.findByRole('heading', { name: 'Box BOX-EMPTY' })

    await user.click(screen.getByRole('button', { name: /Delete collection/i }))
    expect(await screen.findByRole('heading', { name: 'Delete Box?' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Delete collection' }))
    await waitFor(() => {
      expect(collectionsApi.deleteEmpty).toHaveBeenCalledWith({ collectionType: 'box', id: 1 })
    })
  })

  it('hides delete from a member when a box holds even an empty sheet', async () => {
    signInAs('member')
    vi.mocked(collectionsApi.getBox).mockResolvedValue({
      box: { ...baseBox, name: 'BOX-WITH-SHEET' },
      contents: { sheets: [emptySheet] },
    })

    await render(<BoxDetail />)
    await screen.findByRole('heading', { name: 'Box BOX-WITH-SHEET' })
    expect(screen.queryByRole('button', { name: /Delete collection/i })).not.toBeInTheDocument()
  })

  it('opens cascade delete for an admin on a non-empty box', async () => {
    signInAs('admin')
    vi.mocked(collectionsApi.getBox).mockResolvedValue({
      box: { ...baseBox, name: 'BOX-FULL' },
      contents: { sheets: [emptySheet] },
    })
    vi.mocked(collectionsApi.deletePreflight).mockResolvedValue({
      canDelete: true,
      blockers: [],
      summary: { containerCount: 0, specimenCount: 0, emptySubjectCount: 0 },
    })
    const user = userEvent.setup()

    await render(<BoxDetail />)
    await screen.findByRole('heading', { name: 'Box BOX-FULL' })

    await user.click(screen.getByRole('button', { name: /Delete collection/i }))
    expect(await screen.findByText('This removes:')).toBeInTheDocument()
    expect(collectionsApi.deletePreflight).toHaveBeenCalledWith({ collectionType: 'box', id: 1 })
  })

  it('lets a member delete an empty bag', async () => {
    signInAs('member')
    vi.mocked(collectionsApi.getBag).mockResolvedValue({
      bag: baseBag,
      contents: { sheets: [] },
    })
    vi.mocked(collectionsApi.deleteEmpty).mockResolvedValue({
      deleted: true,
      collectionType: 'bag',
      id: 1,
    })
    const user = userEvent.setup()

    await render(<BagDetail />)
    await screen.findByRole('heading', { name: 'Bag BAG-EMPTY' })

    await user.click(screen.getByRole('button', { name: /Delete collection/i }))
    expect(await screen.findByRole('heading', { name: 'Delete Bag?' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Delete collection' }))
    await waitFor(() => {
      expect(collectionsApi.deleteEmpty).toHaveBeenCalledWith({ collectionType: 'bag', id: 1 })
    })
  })

  it('hides delete from a member when a bag holds even an empty sheet', async () => {
    signInAs('member')
    vi.mocked(collectionsApi.getBag).mockResolvedValue({
      bag: { ...baseBag, name: 'BAG-WITH-SHEET' },
      contents: { sheets: [{ ...emptySheet, id: 20, name: 'S2' }] },
    })

    await render(<BagDetail />)
    await screen.findByRole('heading', { name: 'Bag BAG-WITH-SHEET' })
    expect(screen.queryByRole('button', { name: /Delete collection/i })).not.toBeInTheDocument()
  })

  it('opens cascade delete for an admin on a non-empty bag', async () => {
    signInAs('admin')
    vi.mocked(collectionsApi.getBag).mockResolvedValue({
      bag: { ...baseBag, name: 'BAG-FULL' },
      contents: { sheets: [{ ...emptySheet, id: 20, name: 'S2' }] },
    })
    vi.mocked(collectionsApi.deletePreflight).mockResolvedValue({
      canDelete: true,
      blockers: [],
      summary: { containerCount: 0, specimenCount: 0, emptySubjectCount: 0 },
    })
    const user = userEvent.setup()

    await render(<BagDetail />)
    await screen.findByRole('heading', { name: 'Bag BAG-FULL' })

    await user.click(screen.getByRole('button', { name: /Delete collection/i }))
    expect(await screen.findByText('This removes:')).toBeInTheDocument()
    expect(collectionsApi.deletePreflight).toHaveBeenCalledWith({ collectionType: 'bag', id: 1 })
  })

  describe('Off-site badge (#202)', () => {
    const externalLocation = {
      id: 11,
      name: 'Collaborator X',
      parentId: 10,
      path: 'Shipped → Collaborator X',
      storageTypeId: null,
      canContainCollections: true,
      effectiveIsExternal: true,
      created: '',
      lastUpdated: '',
    }
    const onSiteLocation = {
      id: 2,
      name: 'Shelf 1',
      parentId: 1,
      path: 'Freezer 1 → Shelf 1',
      storageTypeId: null,
      canContainCollections: true,
      effectiveIsExternal: false,
      created: '',
      lastUpdated: '',
    }

    it('shows Off-site on BoxDetail when stored under an External Location', async () => {
      signInAs('member')
      vi.mocked(collectionsApi.getBox).mockResolvedValue({
        box: { ...baseBox, location: externalLocation, locationPath: externalLocation.path },
        contents: { sheets: [] },
      })
      await render(<BoxDetail />)
      expect(await screen.findByRole('heading', { name: 'Box BOX-EMPTY' })).toBeInTheDocument()
      expect(screen.getByText('Off-site')).toBeInTheDocument()
    })

    it('omits Off-site on BoxDetail when stored at an on-site Location', async () => {
      signInAs('member')
      vi.mocked(collectionsApi.getBox).mockResolvedValue({
        box: { ...baseBox, name: 'BOX-ONSITE', location: onSiteLocation, locationPath: onSiteLocation.path },
        contents: { sheets: [] },
      })
      await render(<BoxDetail />)
      expect(await screen.findByRole('heading', { name: 'Box BOX-ONSITE' })).toBeInTheDocument()
      expect(screen.queryByText('Off-site')).not.toBeInTheDocument()
    })

    it('shows Off-site on BagDetail when stored under an External Location', async () => {
      signInAs('member')
      vi.mocked(collectionsApi.getBag).mockResolvedValue({
        bag: { ...baseBag, location: externalLocation, locationPath: externalLocation.path },
        contents: { sheets: [] },
      })
      await render(<BagDetail />)
      expect(await screen.findByRole('heading', { name: 'Bag BAG-EMPTY' })).toBeInTheDocument()
      expect(screen.getByText('Off-site')).toBeInTheDocument()
    })

    it('omits Off-site on BagDetail when stored at an on-site Location', async () => {
      signInAs('member')
      vi.mocked(collectionsApi.getBag).mockResolvedValue({
        bag: { ...baseBag, name: 'BAG-ONSITE', location: onSiteLocation, locationPath: onSiteLocation.path },
        contents: { sheets: [] },
      })
      await render(<BagDetail />)
      expect(await screen.findByRole('heading', { name: 'Bag BAG-ONSITE' })).toBeInTheDocument()
      expect(screen.queryByText('Off-site')).not.toBeInTheDocument()
    })
  })
})
