import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Route, Routes } from 'react-router-dom'
import userEvent from '@testing-library/user-event'
import type { BulkArchivePreview } from '@sampledb/contract'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import { createInvalidationTestClient, keysNotInvalidated, seedQueries } from '../../__tests__/helpers/query-invalidation'
import { collectionKeys } from '../../hooks/useCollections'
import { dashboardKeys } from '../../hooks/useDashboard'
import { containersApi } from '../../lib/api/containers'
import ArchiveContainers from '../ArchiveContainers'
import Sidebar from '../../components/Sidebar'

const mockUseUser = vi.fn()
vi.mock('../../contexts/UserContext', async () => {
  const actual = await vi.importActual<typeof import('../../contexts/UserContext')>('../../contexts/UserContext')
  return { ...actual, useUser: () => mockUseUser() }
})

vi.mock('../../lib/api/containers', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('containers', {
    containersApi: {
      list: vi.fn(),
      get: vi.fn(),
      update: vi.fn(),
      archive: vi.fn(),
      restore: vi.fn(),
      previewBulkArchive: vi.fn(),
      bulkArchive: vi.fn(),
    },
  })
})

const samplePreview: BulkArchivePreview = {
  selectedCount: 5,
  archivableCount: 2,
  containers: [
    {
      id: 101,
      containerType: 'micronix_tube',
      identifier: 'MT-1',
      collection: { type: 'micronix_plate', id: 7, name: 'Plate 7' },
      position: 'A01',
    },
    {
      id: 102,
      containerType: 'cryovial_tube',
      identifier: 'CV-2',
      collection: { type: 'cryovial_box', id: 8, name: 'Box 8' },
      position: 'B2',
    },
  ],
  sourceCollections: [
    { type: 'micronix_plate', id: 7, name: 'Plate 7', count: 1 },
    { type: 'cryovial_box', id: 8, name: 'Box 8', count: 1 },
  ],
  problems: [
    { code: 'unknown_barcode', identifier: 'NO-SUCH', message: 'No tube found with barcode NO-SUCH' },
    {
      code: 'ambiguous_barcode',
      identifier: 'DUP-1',
      message: 'Barcode DUP-1 matches 2 tubes (#201, #202); archive the right one from its Collection instead',
    },
    { code: 'already_archived', containerId: 103, identifier: 'MT-OLD', message: 'MT-OLD is already archived' },
  ],
}

async function renderPage({ canWrite = true, queryClient }: { canWrite?: boolean; queryClient?: ReturnType<typeof createInvalidationTestClient> } = {}) {
  mockUseUser.mockReturnValue({
    user: { id: 1, name: canWrite ? 'Member' : 'Viewer', email: 'u@test.com', role: canWrite ? 'member' : 'viewer' },
    canWrite,
    isAdmin: false,
  })
  return render(
    <Routes>
      <Route path="/" element={<div>Home Dashboard</div>} />
      <Route path="/archive-containers" element={<ArchiveContainers />} />
    </Routes>,
    { initialEntries: ['/archive-containers'], ...(queryClient ? { queryClient } : {}) },
  )
}

describe('ArchiveContainers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('redirects a Viewer away from the Archive Containers workflow', async () => {
    await renderPage({ canWrite: false })

    expect(screen.getByText('Home Dashboard')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /archive containers/i })).not.toBeInTheDocument()
    expect(containersApi.previewBulkArchive).not.toHaveBeenCalled()
  })

  it('shows Archive Containers in Sidebar for Members and hides it for Viewers', async () => {
    mockUseUser.mockReturnValue({
      user: { id: 1, name: 'Member', role: 'member' },
      canWrite: true,
    })
    const { unmount } = await render(<Sidebar />)
    expect(screen.getByRole('link', { name: 'Archive Containers' })).toHaveAttribute('href', '/archive-containers')
    unmount()

    mockUseUser.mockReturnValue({
      user: { id: 2, name: 'Viewer', role: 'viewer' },
      canWrite: false,
    })
    await render(<Sidebar />)
    expect(screen.queryByRole('link', { name: 'Archive Containers' })).not.toBeInTheDocument()
  })

  it('uploads a barcode CSV, previews matched tubes and problems, archives with smart zeroing, invalidates queries, and shows summary', async () => {
    let resolvePreview!: (value: BulkArchivePreview) => void
    vi.mocked(containersApi.previewBulkArchive).mockImplementation(
      () => new Promise<BulkArchivePreview>((resolve) => { resolvePreview = resolve }),
    )
    vi.mocked(containersApi.bulkArchive).mockResolvedValue({
      archivedCount: 2,
      zeroedCount: 2,
      sourceCollections: samplePreview.sourceCollections,
      skipped: samplePreview.problems,
    })

    const queryClient = createInvalidationTestClient()
    const trackedKeys = [collectionKeys.micronixPlate(7), collectionKeys.cryovialBox(8), dashboardKeys.count('containers')]
    seedQueries(queryClient, trackedKeys)

    const user = userEvent.setup()
    await renderPage({ canWrite: true, queryClient })

    const fileInput = screen.getByLabelText(/upload barcode csv/i) as HTMLInputElement
    const csvContent = 'barcode\nMT-1\nCV-2\nNO-SUCH\nDUP-1\nMT-OLD\nmt-1\n'
    await user.upload(fileInput, new File([csvContent], 'assay-run.csv', { type: 'text/csv' }))

    expect(await screen.findByText(/5 barcodes ready from assay-run\.csv/i)).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /preview archive/i }))

    expect(await screen.findByText(/checking which containers can be archived/i)).toBeInTheDocument()
    expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({
      selection: { kind: 'barcodes', barcodes: ['MT-1', 'CV-2', 'NO-SUCH', 'DUP-1', 'MT-OLD'] },
    })

    resolvePreview(samplePreview)

    expect(await screen.findByText(/2 containers will leave storage/i)).toBeInTheDocument()
    expect(screen.getByText('Micronix plate Plate 7: 1')).toBeInTheDocument()
    expect(screen.getByText('Cryovial box Box 8: 1')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'MT-1' })).toHaveAttribute('href', '/containers/101')
    expect(screen.getByRole('link', { name: 'CV-2' })).toHaveAttribute('href', '/containers/102')

    expect(screen.getByText(/3 selected items will be skipped/i)).toBeInTheDocument()
    expect(screen.getByText('Unknown barcode')).toBeInTheDocument()
    expect(screen.getByText('Ambiguous barcode')).toBeInTheDocument()
    expect(screen.getByText('Already archived')).toBeInTheDocument()
    expect(screen.getByText('No tube found with barcode NO-SUCH')).toBeInTheDocument()
    expect(screen.getByText(/Barcode DUP-1 matches 2 tubes/)).toBeInTheDocument()
    expect(screen.getByText('MT-OLD is already archived')).toBeInTheDocument()

    const reasonSelect = screen.getByLabelText(/reason/i)
    const zeroCheckbox = screen.getByRole('checkbox', { name: /set remaining quantity to 0/i })
    expect(zeroCheckbox).not.toBeChecked()

    await user.selectOptions(reasonSelect, 'consumed')
    expect(zeroCheckbox).toBeChecked()
    await user.selectOptions(reasonSelect, 'lost')
    expect(zeroCheckbox).not.toBeChecked()
    await user.selectOptions(reasonSelect, 'consumed')
    expect(zeroCheckbox).toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Archive 2 containers' }))

    expect(await screen.findByRole('status')).toHaveTextContent(/archived 2 containers/i)
    expect(screen.getByRole('status')).toHaveTextContent(/remaining quantity set to 0 on 2/i)
    expect(screen.getByRole('status')).toHaveTextContent(/3 skipped/i)
    expect(containersApi.bulkArchive).toHaveBeenCalledWith({
      selection: { kind: 'barcodes', barcodes: ['MT-1', 'CV-2', 'NO-SUCH', 'DUP-1', 'MT-OLD'] },
      reason: 'consumed',
      zeroRemainingQuantity: true,
    })
    expect(keysNotInvalidated(queryClient, trackedKeys)).toEqual([])
    // Preview must not automatically refetch after archive succeeds.
    expect(containersApi.previewBulkArchive).toHaveBeenCalledTimes(1)
  })

  it('parses pasted newline- and comma-separated barcodes, strips a barcode header, and archives without a reason', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({
      selectedCount: 2,
      archivableCount: 2,
      containers: samplePreview.containers,
      sourceCollections: samplePreview.sourceCollections,
      problems: [],
    })
    vi.mocked(containersApi.bulkArchive).mockResolvedValue({
      archivedCount: 2,
      zeroedCount: 0,
      sourceCollections: samplePreview.sourceCollections,
      skipped: [],
    })

    const user = userEvent.setup()
    await renderPage()

    const textarea = screen.getByLabelText(/paste barcodes/i)
    await user.type(textarea, 'barcode\nMT-1, CV-2\nmt-1')

    expect(screen.getByText(/2 barcodes ready/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /preview archive/i }))

    expect(await screen.findByText(/2 containers will leave storage/i)).toBeInTheDocument()
    expect(containersApi.previewBulkArchive).toHaveBeenCalledWith({
      selection: { kind: 'barcodes', barcodes: ['MT-1', 'CV-2'] },
    })

    await user.click(screen.getByRole('button', { name: 'Archive 2 containers' }))

    await waitFor(() =>
      expect(containersApi.bulkArchive).toHaveBeenCalledWith({
        selection: { kind: 'barcodes', barcodes: ['MT-1', 'CV-2'] },
        zeroRemainingQuantity: false,
      }),
    )
    expect(await screen.findByRole('status')).toHaveTextContent(/archived 2 containers/i)
  })

  it('shows a CSV parse error when the uploaded file has no barcode column', async () => {
    const user = userEvent.setup()
    await renderPage()

    const fileInput = screen.getByLabelText(/upload barcode csv/i) as HTMLInputElement
    await user.upload(fileInput, new File(['well,notes\nA01,ok\n'], 'bad.csv', { type: 'text/csv' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(/barcode/i)
    expect(screen.getByRole('button', { name: /preview archive/i })).toBeDisabled()
  })

  it('shows preview error state and keeps archive disabled', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockRejectedValue(new Error('Network unavailable'))
    const user = userEvent.setup()
    await renderPage()

    await user.type(screen.getByLabelText(/paste barcodes/i), 'MT-1')
    await user.click(screen.getByRole('button', { name: /preview archive/i }))

    expect(await screen.findByText(/could not preview this archive: network unavailable/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^archive \d+ container/i })).not.toBeInTheDocument()
  })

  it('disables confirmation when preview finds no archivable containers', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({
      selectedCount: 1,
      archivableCount: 0,
      containers: [],
      sourceCollections: [],
      problems: [{ code: 'unknown_barcode', identifier: 'NO-SUCH', message: 'No tube found with barcode NO-SUCH' }],
    })
    const user = userEvent.setup()
    await renderPage()

    await user.type(screen.getByLabelText(/paste barcodes/i), 'NO-SUCH')
    await user.click(screen.getByRole('button', { name: /preview archive/i }))

    expect(await screen.findByText(/no matched containers can be archived/i)).toBeInTheDocument()
    expect(screen.getByText('No tube found with barcode NO-SUCH')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /archive containers/i })).toBeDisabled()
  })

  it('shows an inline error alert when archiving fails and keeps the preview visible', async () => {
    vi.mocked(containersApi.previewBulkArchive).mockResolvedValue({
      selectedCount: 1,
      archivableCount: 1,
      containers: [samplePreview.containers[0]],
      sourceCollections: [samplePreview.sourceCollections[0]],
      problems: [],
    })
    vi.mocked(containersApi.bulkArchive).mockRejectedValue(new Error('Container was already archived'))
    const user = userEvent.setup()
    await renderPage()

    await user.type(screen.getByLabelText(/paste barcodes/i), 'MT-1')
    await user.click(screen.getByRole('button', { name: /preview archive/i }))
    await user.click(await screen.findByRole('button', { name: 'Archive 1 container' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Container was already archived')
    expect(screen.getByRole('button', { name: 'Archive 1 container' })).toBeEnabled()
  })
})
