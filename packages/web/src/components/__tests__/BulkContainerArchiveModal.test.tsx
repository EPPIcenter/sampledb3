import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import type { BulkArchivePreview, BulkArchiveSelection } from '@sampledb/contract'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import BulkContainerArchiveModal from '../BulkContainerArchiveModal'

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

const selection: BulkArchiveSelection = {
  kind: 'collection',
  collection: { type: 'micronix_plate', id: 7, scope: 'all' },
}

const preview: BulkArchivePreview = {
  selectedCount: 3,
  archivableCount: 2,
  containers: [
    { id: 1, containerType: 'micronix_tube', identifier: 'MT-1', collection: { type: 'micronix_plate', id: 7, name: 'Plate 7' }, position: 'A01' },
    { id: 2, containerType: 'static_well', collection: { type: 'micronix_plate', id: 7, name: 'Plate 7' }, position: 'H12' },
  ],
  sourceCollections: [{ type: 'micronix_plate', id: 7, name: 'Plate 7', count: 2 }],
  problems: [{ code: 'already_archived', containerId: 3, identifier: 'MT-3', message: 'MT-3 is already archived' }],
}

async function renderModal(props: Partial<Parameters<typeof BulkContainerArchiveModal>[0]> = {}) {
  const onClose = vi.fn()
  const onArchived = vi.fn()
  await render(
    <BulkContainerArchiveModal
      isOpen
      onClose={onClose}
      onArchived={onArchived}
      selection={selection}
      scopeLabel="Every container on Plate 7"
      {...props}
    />,
  )
  return { onClose, onArchived }
}

describe('BulkContainerArchiveModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows a loading message while the preview runs', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockReturnValue(new Promise(() => {}))
    await renderModal()

    expect(await screen.findByText(/checking which containers can be archived/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /archive/i, hidden: false })).toBeDisabled()
  })

  it('shows the preview error and keeps confirm disabled', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockRejectedValue(new Error('Micronix plate with id 7 not found'))
    await renderModal()

    expect(await screen.findByText(/could not preview this archive: micronix plate with id 7 not found/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^archive/i })).toBeDisabled()
  })

  it('previews counts, source Collections and skipped items, then archives with the chosen reason', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue(preview)
    vi.mocked(containersApi.bulkArchive).mockResolvedValue({
      archivedCount: 2,
      zeroedCount: 2,
      sourceCollections: preview.sourceCollections,
      skipped: preview.problems,
    })
    const user = userEvent.setup()
    const { onClose, onArchived } = await renderModal()

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Every container on Plate 7')).toBeInTheDocument()
    expect(await within(dialog).findByText(/2 containers will leave storage/i)).toBeInTheDocument()
    expect(within(dialog).getByText(/Plate 7/, { selector: 'li' })).toHaveTextContent('Micronix plate Plate 7: 2')
    expect(within(dialog).getByText(/1 selected item will be skipped/i)).toBeInTheDocument()
    expect(within(dialog).getByText('MT-3 is already archived')).toBeInTheDocument()
    expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({ selection })

    await user.selectOptions(within(dialog).getByLabelText(/reason/i), 'consumed')
    expect(within(dialog).getByRole('checkbox', { name: /set remaining quantity to 0/i })).toBeChecked()
    await user.click(within(dialog).getByRole('button', { name: 'Archive 2 containers' }))

    await waitFor(() => expect(onArchived).toHaveBeenCalled())
    expect(containersApi.bulkArchive).toHaveBeenCalledWith({ selection, reason: 'consumed', zeroRemainingQuantity: true })
    expect(onArchived).toHaveBeenCalledWith(expect.objectContaining({ archivedCount: 2 }))
    expect(onClose).toHaveBeenCalled()
  })

  it('archives without a reason and keeps remaining quantity by default', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({ ...preview, problems: [], selectedCount: 2 })
    vi.mocked(containersApi.bulkArchive).mockResolvedValue({ archivedCount: 2, zeroedCount: 0, sourceCollections: [], skipped: [] })
    const user = userEvent.setup()
    await renderModal()

    await user.click(await screen.findByRole('button', { name: 'Archive 2 containers' }))

    await waitFor(() =>
      expect(containersApi.bulkArchive).toHaveBeenCalledWith({ selection, zeroRemainingQuantity: false }),
    )
  })

  it('says when there is nothing to archive', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({
      selectedCount: 1,
      archivableCount: 0,
      containers: [],
      sourceCollections: [],
      problems: [{ code: 'already_archived', containerId: 3, message: 'MT-3 is already archived' }],
    })
    await renderModal()

    expect(await screen.findByText(/nothing here can be archived/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^archive/i })).toBeDisabled()
  })

  it('shows an archive failure in the dialog and stays open', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue(preview)
    vi.mocked(containersApi.bulkArchive).mockRejectedValue(new Error('There are no Containers to archive in this selection'))
    const user = userEvent.setup()
    const { onClose, onArchived } = await renderModal()

    await user.click(await screen.findByRole('button', { name: 'Archive 2 containers' }))

    expect(await screen.findByText(/there are no containers to archive in this selection/i)).toBeInTheDocument()
    expect(onArchived).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('does not preview while closed', async () => {
    await renderModal({ isOpen: false })
    expect(containersApi.previewBulkArchive).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
