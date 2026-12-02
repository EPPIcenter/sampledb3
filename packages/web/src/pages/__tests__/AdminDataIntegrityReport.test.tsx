import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import AdminDataIntegrityReport from '../AdminDataIntegrityReport'
import { adminApi } from '../../lib/api/admin'

function emptyIntegrityReport() {
  return {
    emptyCollections: [],
    collectionsWithMissingLocation: [],
    containersWithMissingSpecimen: [],
    subtypeOrphans: [],
    sheetsWithMissingBoxOrBag: [],
    specimensWithMissingSubjectOrBatch: [],
    studySubjectsWithMissingStudy: [],
    derivationBrokenRefs: [],
    storageContainerTagOrphans: [],
    duplicateBarcodes: [],
    locationPathInconsistencies: [],
    containersWithNoGridPosition: [],
    specimensWithNonIsoCollectionDate: [],
    containersWithInvalidGridPosition: [],
    duplicateSpecimenIdentities: [],
    caseVariantSubjectNames: [],
    caseVariantCollectionNames: [],
    containersInDisallowedContainerType: [],
    exhaustedContainersWithRemainingQuantity: [],
    specimensWithPlaceholderCollectionDate: [],
    specimensWithFutureCollectionDate: [],
    archivedContainersWithPlacement: [],
    unarchivedContainersWithoutCollection: [],
    unarchivedContainersWithArchiveMetadata: [],
    nonRootExternalLocations: [],
  }
}

vi.mock('../../lib/api/admin', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('admin', {
    adminApi: {
      getIntegrityReport: vi.fn().mockResolvedValue(emptyIntegrityReport()),
    },
  })
})

describe('AdminDataIntegrityReport', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue(emptyIntegrityReport())
  })

  it('shows report intro when data loads', async () => {
    await render(<AdminDataIntegrityReport />)
    await waitFor(() => {
      expect(screen.getByText(/read-only checks/i)).toBeInTheDocument()
    })
  })

  it('shows Specimens sharing a Subject, Specimen type and collection date, undated ones as no date', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      duplicateSpecimenIdentities: [
        { studyId: 1, studyShortCode: 'HRP', subjectId: 2, subjectName: 'H-1', specimenTypeId: 3, specimenTypeName: 'DBS', collectionDate: '2022-03-17', specimenIds: [127776, 143389] },
        { studyId: 1, studyShortCode: 'HRP', subjectId: 5, subjectName: 'H-2', specimenTypeId: 3, specimenTypeName: 'DBS', specimenIds: [10, 11] },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Duplicate Specimens')).toBeInTheDocument()
    const rows = screen.getAllByRole('row')
    const dated = rows.find((row) => within(row).queryByText('2022-03-17'))!
    expect(within(dated).getByRole('link', { name: 'H-1' })).toHaveAttribute('href', '/subjects/2')
    expect(within(dated).getByRole('link', { name: '127776' })).toHaveAttribute('href', '/specimens/127776')
    expect(within(dated).getByRole('link', { name: '143389' })).toHaveAttribute('href', '/specimens/143389')
    const undated = rows.find((row) => within(row).queryByText('H-2'))!
    expect(within(undated).getByText('No date')).toBeInTheDocument()
  })

  it('shows Subjects whose names differ only by case', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      caseVariantSubjectNames: [{ studyId: 3, studyShortCode: 'CTRL', subjects: [{ id: 31049, name: '3d7_10k' }, { id: 66543, name: '3D7_10K' }] }],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Subject names that differ only by case')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '3d7_10k' })).toHaveAttribute('href', '/subjects/31049')
    expect(screen.getByRole('link', { name: '3D7_10K' })).toHaveAttribute('href', '/subjects/66543')
  })

  it('shows Collections whose names differ only by case or spaces, quoting each name', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      caseVariantCollectionNames: [{ type: 'micronix_plate', collections: [{ id: 1760, name: 'EXVIVO-27 ' }, { id: 1761, name: 'EXVIVO-27' }] }],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Collection names that differ only by case or spaces')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '"EXVIVO-27 "' })).toHaveAttribute('href', '/collections/micronix-plates/1760')
    expect(screen.getByRole('link', { name: '"EXVIVO-27"' })).toHaveAttribute('href', '/collections/micronix-plates/1761')
  })

  it('shows Containers in a Container type their Specimen type does not allow', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      containersInDisallowedContainerType: [
        { id: 153439, containerType: 'micronix_tube', specimenId: 141173, specimenTypeId: 47, specimenTypeName: 'Polyclonal Ab' },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Containers in a type their Specimen type does not allow')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '153439' })).toHaveAttribute('href', '/containers/153439')
    expect(screen.getByText('Polyclonal Ab')).toBeInTheDocument()
  })

  it('shows exhausted Containers that still have remaining quantity', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      exhaustedContainersWithRemainingQuantity: [{ id: 50465, comment: 'Z20329; exhausted', remainingQuantity: 1 }],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Exhausted Containers with remaining quantity')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '50465' })).toHaveAttribute('href', '/containers/50465')
    expect(screen.getByText('Z20329; exhausted')).toBeInTheDocument()
  })

  it('shows Specimens on a placeholder date and Specimens dated in the future', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      specimensWithPlaceholderCollectionDate: [{ id: 7, collectionDate: '1970-01-01' }],
      specimensWithFutureCollectionDate: [{ id: 8, collectionDate: '2073-02-08' }],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Placeholder collection dates')).toBeInTheDocument()
    expect(screen.getByText('Collection dates in the future')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '7' })).toHaveAttribute('href', '/specimens/7')
    expect(screen.getByText('1970-01-01')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '8' })).toHaveAttribute('href', '/specimens/8')
    expect(screen.getByText('2073-02-08')).toBeInTheDocument()
  })

  it('shows containers with no grid position when present', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      containersWithNoGridPosition: [
        { id: 42, containerType: 'micronix_tube', collectionId: 7 },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    await waitFor(() => {
      expect(screen.getByText('Containers with no grid position')).toBeInTheDocument()
      expect(screen.getByRole('link', { name: '42' })).toHaveAttribute('href', '/containers/42')
    })
  })

  it('shows specimens whose collection date is not ISO', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      specimensWithNonIsoCollectionDate: [{ id: 143200, collectionDate: '9/14/20' }],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Collection date not ISO')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '143200' })).toHaveAttribute('href', '/specimens/143200')
    expect(screen.getByText('9/14/20')).toBeInTheDocument()
  })

  it('shows Containers with an invalid Grid position, with the stored position and a Collection link', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      containersWithInvalidGridPosition: [
        { id: 51, containerType: 'cryovial_tube', collectionId: 790, position: '--A01' },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Containers with an invalid Grid position')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '51' })).toHaveAttribute('href', '/containers/51')
    expect(screen.getByRole('link', { name: '790' })).toHaveAttribute('href', '/collections/cryovial-boxes/790')
    expect(screen.getByText('--A01')).toBeInTheDocument()
  })

  it('lists duplicated tube barcodes with their spellings and tube types', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      duplicateBarcodes: [
        { barcode: 'CK3-3FR4', variants: ['CK3-3FR4', 'ck3-3fr4 '], containerTypes: ['cryovial_tube', 'micronix_tube'], ids: [42911, 137291] },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    const row = (await screen.findByRole('cell', { name: 'CK3-3FR4' })).closest('tr')!
    expect(within(row).getByRole('cell', { name: '"CK3-3FR4", "ck3-3fr4 "' })).toBeInTheDocument()
    expect(within(row).getByRole('cell', { name: 'cryovial_tube, micronix_tube' })).toBeInTheDocument()
    expect(within(row).getByRole('link', { name: '137291' })).toHaveAttribute('href', '/containers/137291')
    expect(screen.getByText('Duplicate tube barcodes')).toBeInTheDocument()
  })

  it('shows Archived Containers that still have a Collection or Grid position', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      archivedContainersWithPlacement: [
        { id: 101, containerType: 'micronix_tube', archivedAt: '2026-01-15 10:00:00', collectionId: 25, position: 'A01' },
        { id: 102, containerType: 'paper', archivedAt: '2026-01-16 11:00:00', collectionId: 30 },
        { id: 103, containerType: 'cryovial_tube', archivedAt: '2026-01-17 12:00:00', position: 'B02' },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Archived Containers with a Collection or Grid position')).toBeInTheDocument()
    const rows = screen.getAllByRole('row')
    const mxRow = rows.find((row) => within(row).queryByRole('link', { name: '101' }))!
    expect(within(mxRow).getByRole('link', { name: '101' })).toHaveAttribute('href', '/containers/101')
    expect(within(mxRow).getByRole('link', { name: '25' })).toHaveAttribute('href', '/collections/micronix-plates/25')
    expect(within(mxRow).getByText('A01')).toBeInTheDocument()
    expect(within(mxRow).getByText('2026-01-15 10:00:00')).toBeInTheDocument()

    const paperRow = rows.find((row) => within(row).queryByRole('link', { name: '102' }))!
    expect(within(paperRow).getByRole('link', { name: '30' })).toHaveAttribute('href', '/collections/sheets/30')

    const posOnlyRow = rows.find((row) => within(row).queryByRole('link', { name: '103' }))!
    expect(within(posOnlyRow).getByText('B02')).toBeInTheDocument()
  })

  it('shows non-archived typed Containers without a Collection', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      unarchivedContainersWithoutCollection: [
        { id: 201, containerType: 'cryovial_tube' },
        { id: 202, containerType: 'paper' },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Non-archived Containers without a Collection')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '201' })).toHaveAttribute('href', '/containers/201')
    expect(screen.getByText('cryovial_tube')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '202' })).toHaveAttribute('href', '/containers/202')
    expect(screen.getByText('paper')).toBeInTheDocument()
  })

  it('shows non-archived Containers carrying stale archive metadata', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      unarchivedContainersWithArchiveMetadata: [
        { id: 301, populatedFields: ['archived_by', 'archive_reason', 'archived_from_position'] },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Non-archived Containers with stale archive metadata')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '301' })).toHaveAttribute('href', '/containers/301')
    expect(screen.getByText('archived_by, archive_reason, archived_from_position')).toBeInTheDocument()
  })

  it('shows non-root External Locations with links to the Location and its parent', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockResolvedValue({
      ...emptyIntegrityReport(),
      nonRootExternalLocations: [
        { id: 401, name: 'Bad Shelf', parentId: 10, path: 'Freezer 1 → Bad Shelf' },
      ],
    })
    await render(<AdminDataIntegrityReport />)
    expect(await screen.findByText('Non-root External Locations')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '401' })).toHaveAttribute('href', '/locations/401')
    expect(screen.getByText('Bad Shelf')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '10' })).toHaveAttribute('href', '/locations/10')
    expect(screen.getByText('Freezer 1 → Bad Shelf')).toBeInTheDocument()
  })

  it('shows retry when report load fails', async () => {
    vi.mocked(adminApi.getIntegrityReport).mockRejectedValue(new Error('fail'))
    await render(<AdminDataIntegrityReport />)
    await waitFor(() => {
      expect(screen.getByText(/Could not load integrity report/i)).toBeInTheDocument()
      expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument()
    })
  })
})
