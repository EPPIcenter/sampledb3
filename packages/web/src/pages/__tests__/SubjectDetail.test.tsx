import { describe, it, expect, vi, beforeEach } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import SubjectDetail from '../SubjectDetail'

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom')
  return {
    ...actual,
    useParams: () => ({ id: '1' }),
    useSearchParams: () => [new URLSearchParams(), vi.fn()],
  }
})

vi.mock('../../lib/api/subjects', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { subjectDetailPageMock } = await import('../../__tests__/helpers/mock-api-templates')
  return createMockedDomainModule('subjects', subjectDetailPageMock())
})

vi.mock('../../lib/api/settings', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenFormMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { settingsApi } = specimenFormMock()
  return createMockedDomainModule('settings', { settingsApi })
})

vi.mock('../../lib/api/reference-data', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenFormMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { specimenTypesApi, cellLinesApi, plasmidsApi, standardsApi, unitsApi } = specimenFormMock()
  return createMockedDomainModule('reference-data', { specimenTypesApi, cellLinesApi, plasmidsApi, standardsApi, unitsApi })
})

vi.mock('../../lib/api/collections', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenFormMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { collectionsApi } = specimenFormMock()
  return createMockedDomainModule('collections', { collectionsApi })
})

vi.mock('../../lib/api/studies', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenFormMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { studiesApi } = specimenFormMock()
  return createMockedDomainModule('studies', { studiesApi })
})

vi.mock('../../lib/api/controls', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenFormMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { controlsApi } = specimenFormMock()
  return createMockedDomainModule('controls', { controlsApi })
})

vi.mock('../../lib/api/reagents', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  const { specimenFormMock } = await import('../../__tests__/helpers/mock-api-templates')
  const { reagentsApi } = specimenFormMock()
  return createMockedDomainModule('reagents', { reagentsApi })
})

vi.mock('../../contexts/UserContext', async () => {
  const actual = await vi.importActual<typeof import('../../contexts/UserContext')>('../../contexts/UserContext')
  return {
    ...actual,
    useUser: () => ({ canWrite: true }),
  }
})

import { subjectsApi } from '../../lib/api/subjects'

describe('SubjectDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows subject name after load', async () => {
    await render(<SubjectDetail />)
    await waitFor(() => {
      expect(screen.getAllByText(/Subject 1/i).length).toBeGreaterThan(0)
    }, { timeout: 3000 })
  })

  it('shows Add Specimen when user can write', async () => {
    await render(<SubjectDetail />)
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /add specimen/i }).length).toBeGreaterThan(0)
    }, { timeout: 3000 })
  })

  it('opens Add Specimen modal when clicked', async () => {
    const user = userEvent.setup()
    await render(<SubjectDetail />)
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: /add specimen/i }).length).toBeGreaterThan(0)
    }, { timeout: 3000 })
    await user.click(screen.getAllByRole('button', { name: /add specimen/i })[0]!)
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: /add specimen/i })).toBeInTheDocument()
    })
  })

  it('shows page error when summary fails to load', async () => {
    vi.mocked(subjectsApi.getSummary).mockRejectedValue({
      response: { data: { error: 'Server unavailable' } },
    })
    await render(<SubjectDetail />)
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Server unavailable')
    })
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument()
  })

  it('renders Subject Record authorship in the header (#164)', async () => {
    vi.mocked(subjectsApi.getSummary).mockResolvedValueOnce({
      subject: {
        id: 1,
        studyId: 1,
        name: 'Subject 1',
        created: '2026-02-05 10:00:00',
        lastUpdated: '2026-02-06 11:00:00',
        createdByUser: { id: 1, name: 'Alice Subj' },
        updatedByUser: { id: 2, name: 'Bob Subj', deactivated: true },
        study: { id: 1, title: 'Study 1', shortCode: 'ST1' },
      },
      specimens: [],
      summary: {
        totalSpecimens: 0,
        totalContainers: 0,
        specimenTypes: [],
        collectionDateRange: null,
        timeline: [],
      },
    })

    await render(<SubjectDetail />)
    expect(await screen.findByText(/Created Feb 5, 2026 by Alice Subj/i)).toBeInTheDocument()
    expect(screen.getByText(/Updated Feb 6, 2026 by Bob Subj \(deactivated\)/i)).toBeInTheDocument()
  })

  it('shows Archived pill and Not in storage for archived containers on Subject detail (#195)', async () => {
    vi.mocked(subjectsApi.getSummary).mockResolvedValueOnce({
      subject: {
        id: 1,
        studyId: 1,
        name: 'Subject 1',
        created: '2026-02-05 10:00:00',
        lastUpdated: '2026-02-06 11:00:00',
        study: { id: 1, title: 'Study 1', shortCode: 'ST1' },
      },
      specimens: [
        {
          id: 10,
          specimenTypeId: 1,
          specimenTypeName: 'DBS',
          collectionDate: '2026-02-05',
          created: '2026-02-05 10:00:00',
          lastUpdated: '2026-02-05 10:00:00',
          containerCount: 1,
          containerBreakdown: { cryovial_tube: 1 },
          unitBreakdown: {},
          containers: [
            {
              id: 88,
              type: 'cryovial_tube',
              remainingQuantity: 4,
              unit: 'spots',
              archivedAt: '2026-04-01 12:00:00',
              archiveReason: 'lost',
            },
          ],
        },
      ],
      summary: {
        totalSpecimens: 1,
        totalContainers: 1,
        specimenTypes: [{ name: 'DBS', count: 1 }],
        containerTypes: { cryovial_tube: 1 },
        collectionDateRange: { earliest: '2026-02-05', latest: '2026-02-05' },
        timeline: [{ id: 10, date: '2026-02-05', specimenTypeName: 'DBS', specimenTypeId: 1 }],
      },
    })

    await render(<SubjectDetail />)

    const archivedLink = await screen.findByRole('link', { name: /Archived/i })
    expect(archivedLink).toHaveAttribute('href', '/containers/88')
    expect(archivedLink).toHaveTextContent('Not in storage')
    expect(screen.queryByText('In Use')).not.toBeInTheDocument()
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument()
  })
})
