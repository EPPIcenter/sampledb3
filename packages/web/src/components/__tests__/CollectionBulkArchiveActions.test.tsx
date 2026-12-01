import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import CollectionBulkArchiveActions from '../CollectionBulkArchiveActions'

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

import { containersApi } from '../../lib/api/containers'
import { authApi } from '../../lib/api/auth'

const plate = { type: 'micronix_plate' as const, id: 7, name: 'Plate 7' }

function signInAs(role: 'admin' | 'member' | 'viewer') {
  vi.mocked(authApi.getCurrentUser).mockResolvedValue({
    user: { id: 2, name: role, email: `${role}@test.com`, role },
  } as never)
}

describe('CollectionBulkArchiveActions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({
      selectedCount: 1,
      archivableCount: 1,
      containers: [],
      sourceCollections: [{ ...plate, count: 1 }],
      problems: [],
    })
  })

  it('hides every archive action from a Viewer', async () => {
    signInAs('viewer')
    await render(<CollectionBulkArchiveActions collection={plate} containerCount={3} unplacedCount={1} selectedContainerIds={[1]} />)

    await waitFor(() => expect(authApi.getCurrentUser).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /archive/i })).not.toBeInTheDocument()
  })

  it('offers nothing on an empty Collection', async () => {
    signInAs('member')
    await render(<CollectionBulkArchiveActions collection={plate} containerCount={0} />)

    await waitFor(() => expect(authApi.getCurrentUser).toHaveBeenCalled())
    expect(screen.queryByRole('button', { name: /archive/i })).not.toBeInTheDocument()
  })

  it('previews every Container in the Collection for a Member', async () => {
    signInAs('member')
    const user = userEvent.setup()
    await render(<CollectionBulkArchiveActions collection={plate} containerCount={3} />)

    await user.click(await screen.findByRole('button', { name: 'Archive all containers…' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Every container on Micronix plate Plate 7')).toBeInTheDocument()
    await waitFor(() =>
      expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: 7, scope: 'all' } },
      }),
    )
    expect(screen.queryByRole('button', { name: /archive unplaced/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /archive selected/i })).not.toBeInTheDocument()
  })

  it('previews the Unplaced containers', async () => {
    signInAs('admin')
    const user = userEvent.setup()
    await render(<CollectionBulkArchiveActions collection={plate} containerCount={3} unplacedCount={2} />)

    await user.click(await screen.findByRole('button', { name: 'Archive Unplaced (2)…' }))

    expect(await screen.findByText('Unplaced containers on Micronix plate Plate 7')).toBeInTheDocument()
    await waitFor(() =>
      expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({
        selection: { kind: 'collection', collection: { type: 'micronix_plate', id: 7, scope: 'unplaced' } },
      }),
    )
  })

  it('previews the selected rows and reports the archive', async () => {
    signInAs('member')
    vi.mocked(containersApi.bulkArchive).mockResolvedValue({ archivedCount: 2, zeroedCount: 0, sourceCollections: [], skipped: [] })
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({
      selectedCount: 2,
      archivableCount: 2,
      containers: [],
      sourceCollections: [{ ...plate, count: 2 }],
      problems: [],
    })
    const onArchived = vi.fn()
    const user = userEvent.setup()
    await render(
      <CollectionBulkArchiveActions collection={plate} containerCount={3} selectedContainerIds={[4, 5]} onArchived={onArchived} />,
    )

    await user.click(await screen.findByRole('button', { name: 'Archive selected (2)…' }))
    expect(await screen.findByText('2 selected containers on Micronix plate Plate 7')).toBeInTheDocument()
    await user.click(await screen.findByRole('button', { name: 'Archive 2 containers' }))

    await waitFor(() => expect(onArchived).toHaveBeenCalled())
    expect(containersApi.bulkArchive).toHaveBeenCalledWith({
      selection: { kind: 'containers', containerIds: [4, 5] },
      zeroRemainingQuantity: false,
    })
    expect(onArchived).toHaveBeenCalledWith(expect.objectContaining({ archivedCount: 2 }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('never offers Unplaced on a Sheet', async () => {
    signInAs('member')
    await render(
      <CollectionBulkArchiveActions collection={{ type: 'sheet', id: 3, name: 'Sheet 3' }} containerCount={2} unplacedCount={2} />,
    )

    expect(await screen.findByRole('button', { name: 'Archive all containers…' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /unplaced/i })).not.toBeInTheDocument()
  })
})
