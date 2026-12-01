import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import SpecimenDetail from '../SpecimenDetail'

const mockNavigate = vi.fn()

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '1' }),
    useNavigate: () => mockNavigate,
  }
})

const mockAddContainer = vi.fn()

vi.mock('../../lib/api/client', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { default: clientDefault } = specimenDetailPageMock((...args: unknown[]) => mockAddContainer(...args))
  return createMockedDomainModule('client', { default: clientDefault })
})

vi.mock('../../lib/api/specimens', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { specimensApi } = specimenDetailPageMock((...args: unknown[]) => mockAddContainer(...args))
  return createMockedDomainModule('specimens', { specimensApi })
})

vi.mock('../../lib/api/reference-data', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { unitsApi, specimenTypesApi } = specimenDetailPageMock((...args: unknown[]) => mockAddContainer(...args))
  return createMockedDomainModule('reference-data', { unitsApi, specimenTypesApi })
})

vi.mock('../../lib/api/settings', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { settingsApi } = specimenDetailPageMock((...args: unknown[]) => mockAddContainer(...args))
  return createMockedDomainModule('settings', { settingsApi })
})

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { collectionsApi } = specimenDetailPageMock((...args: unknown[]) => mockAddContainer(...args))
  return createMockedDomainModule('collections', { collectionsApi })
})

vi.mock('../../lib/api/containers', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { containersApi } = specimenDetailPageMock((...args: unknown[]) => mockAddContainer(...args))
  return createMockedDomainModule('containers', { containersApi })
})

vi.mock('../../contexts/UserContext', async () => {
  const actual = await vi.importActual<typeof import('../../contexts/UserContext')>('../../contexts/UserContext')
  return { ...actual, useUser: () => ({ canWrite: true }) }
})

import { api } from '../../lib/api/client'
import { containersApi } from '../../lib/api/containers'
import { specimensApi } from '../../lib/api/specimens'

describe('SpecimenDetail', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockResolvedValue({
      subject: { id: 1, name: 'S1', studyId: 1 },
      study: { title: 'Study', code: 'ST1' },
    })
    mockAddContainer.mockResolvedValue({ containerId: 101 })
    mockNavigate.mockReset()
  })

  it('shows the collection date on its own calendar day', async () => {
    vi.mocked(specimensApi.get).mockResolvedValueOnce({
      specimen: { id: 1, specimenTypeId: 1, specimenType: { name: 'Blood' }, studySubjectId: 1, collectionDate: '2024-01-15' },
    } as Awaited<ReturnType<typeof specimensApi.get>>)
    await render(<SpecimenDetail />)
    expect(await screen.findByText('1/15/2024')).toBeInTheDocument()
  })

  it('shows specimen content after load', async () => {
    await render(<SpecimenDetail />)
    await waitFor(() => {
      const matches = screen.getAllByText(/Containers|No containers found/i)
      expect(matches.length).toBeGreaterThan(0)
    }, { timeout: 3000 })
  })

  it('shows Add container button when user can write', async () => {
    await render(<SpecimenDetail />)
    await waitFor(() => {
      expect(screen.getByText(/No containers found for this specimen/i)).toBeInTheDocument()
    }, { timeout: 3000 })
    expect(screen.getByRole('button', { name: /add container/i })).toBeInTheDocument()
  })

  it('opens Add container modal when Add container is clicked', async () => {
    const user = userEvent.setup()
    await render(<SpecimenDetail />)
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /add container/i })).toBeInTheDocument()
    }, { timeout: 3000 })
    await user.click(screen.getByRole('button', { name: /add container/i }))
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: /add container/i })).toBeInTheDocument()
    })
  })

  it('goes back to /specimens on Backspace', async () => {
    const user = userEvent.setup()
    await render(<SpecimenDetail />)
    await screen.findByRole('button', { name: /add container/i })

    await user.keyboard('{Backspace}')

    expect(mockNavigate).toHaveBeenCalledWith('/specimens')
  })

  it('ignores Backspace while the Add container modal is open', async () => {
    const user = userEvent.setup()
    await render(<SpecimenDetail />)
    await user.click(await screen.findByRole('button', { name: /add container/i }))
    const dialog = await screen.findByRole('dialog', { name: /add container/i })
    within(dialog).getAllByRole('button')[0].focus()

    await user.keyboard('{Backspace}')

    expect(mockNavigate).not.toHaveBeenCalledWith('/specimens')
    expect(screen.getByRole('dialog', { name: /add container/i })).toBeInTheDocument()
  })

  it('shows Record authorship with user names and Not recorded tooltip (#164)', async () => {
    vi.mocked(specimensApi.get).mockResolvedValueOnce({
      specimen: {
        id: 1,
        specimenTypeId: 1,
        specimenType: { id: 1, name: 'Blood' },
        studySubjectId: 1,
        created: '2026-03-10 10:00:00',
        lastUpdated: '2026-03-12 12:00:00',
        createdByUser: { id: 1, name: 'Alice Specimen' },
      },
    } as Awaited<ReturnType<typeof specimensApi.get>>)

    await render(<SpecimenDetail />)
    expect(await screen.findByText(/Created Mar 10, 2026 by Alice Specimen/i)).toBeInTheDocument()
    const notRecorded = screen.getByText('Not recorded')
    expect(notRecorded).toHaveAttribute('title', 'Created before SampleDB recorded creators')
  })

  it('shows Archived pill and Not in storage (never In Use) for archived containers with remainingQuantity > 0 (#195)', async () => {
    vi.mocked(containersApi.list).mockResolvedValueOnce({
      containers: [
        {
          id: 501,
          specimenId: 1,
          containerType: 'micronix_tube',
          barcode: 'MX-ARCH-501',
          totalQuantity: 10,
          remainingQuantity: 5,
          archivedAt: '2026-04-01 12:00:00',
          archiveReason: 'shipped',
          lastPlacement: {
            collectionType: 'micronix_plate',
            collectionId: 9,
            collectionName: 'Plate 9',
            position: 'B03',
            locationPath: 'Freezer 1',
          },
          collection: null,
          location: null,
        },
        {
          id: 502,
          specimenId: 1,
          containerType: 'cryovial_tube',
          barcode: 'CV-LIVE-502',
          totalQuantity: 10,
          remainingQuantity: 4,
          collection: { type: 'cryovial_box', id: 2, name: 'Box 2', position: 'A01' },
          locationPath: 'Freezer 1 / Shelf A',
        },
      ],
      pagination: { page: 1, limit: 50, total: 2, totalPages: 1 },
    } as Awaited<ReturnType<typeof containersApi.list>>)

    await render(<SpecimenDetail />)

    const archivedCard = (await screen.findByRole('link', { name: /Micronix Tube/i }))
    expect(within(archivedCard).getByText('Archived')).toBeInTheDocument()
    expect(within(archivedCard).queryByText('In Use')).not.toBeInTheDocument()
    expect(within(archivedCard).getByText('Not in storage')).toBeInTheDocument()
    expect(within(archivedCard).getByText(/Last placement: Micronix plate Plate 9, position B03/i)).toBeInTheDocument()
    expect(archivedCard).not.toHaveTextContent('#undefined')

    const activeCard = screen.getByRole('link', { name: /Cryovial Tube/i })
    expect(within(activeCard).getByText('In Use')).toBeInTheDocument()
    expect(within(activeCard).queryByText('Archived')).not.toBeInTheDocument()
    expect(within(activeCard).getByText(/Box 2/i)).toBeInTheDocument()
  })
})
