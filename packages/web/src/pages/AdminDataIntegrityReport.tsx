import { Link } from 'react-router-dom'
import type { EmptyCollectionItem } from '../lib/api/admin'
import { useAdminIntegrityReport } from '../hooks/useAdmin'
import { PageError, fromQuery, getQueryErrorMessage } from '../ui'
import '../styles/admin.css'

function typeLabel(type: EmptyCollectionItem['type'] | 'sheet'): string {
  switch (type) {
    case 'sheet':
      return 'Sheet'
    case 'micronix_plate':
      return 'Micronix plate'
    case 'cryovial_box':
      return 'Cryovial box'
    case 'box':
      return 'Box'
    case 'bag':
      return 'Bag'
    default:
      return type
  }
}

function getCollectionDetailUrl(type: EmptyCollectionItem['type'] | 'sheet', id: number): string {
  switch (type) {
    case 'sheet':
      return `/collections/sheets/${id}`
    case 'micronix_plate':
      return `/collections/micronix-plates/${id}`
    case 'cryovial_box':
      return `/collections/cryovial-boxes/${id}`
    case 'box':
      return `/collections/boxes/${id}`
    case 'bag':
      return `/collections/bags/${id}`
    default:
      return '#'
  }
}

function getContainerCollectionType(
  containerType: 'micronix_tube' | 'cryovial_tube' | 'paper' | 'static_well',
): EmptyCollectionItem['type'] | 'sheet' {
  switch (containerType) {
    case 'cryovial_tube':
      return 'cryovial_box'
    case 'paper':
      return 'sheet'
    case 'micronix_tube':
    case 'static_well':
      return 'micronix_plate'
  }
}

function IntegritySection({
  title,
  count,
  description,
  children,
}: {
  title: string
  count: number
  description: string
  children: React.ReactNode
}) {
  if (count === 0) return null
  return (
    <section className="admin-card p-4 mb-6">
      <details className="group" open={false}>
        <summary className="cursor-pointer list-none flex items-center justify-between gap-2 py-1">
          <div>
            <h2 className="text-xl font-semibold inline" style={{ color: 'rgb(var(--app-text))' }}>
              {title}
            </h2>
            <span className="ml-2 text-sm font-normal text-[rgb(var(--app-text-muted))]">({count})</span>
          </div>
          <span className="text-[rgb(var(--app-text-muted))] group-open:rotate-180 transition-transform" aria-hidden>
            ▼
          </span>
        </summary>
        <p className="text-sm text-[rgb(var(--app-text-muted))] mt-2 mb-4">{description}</p>
        <div className="mt-2">{children}</div>
      </details>
    </section>
  )
}

export default function AdminDataIntegrityReport() {
  const reportQuery = useAdminIntegrityReport()
  const reportStatus = fromQuery(reportQuery)
  const report = reportQuery.data ?? null

  if (reportStatus === 'loading') {
    return <div className="p-8 text-center text-[rgb(var(--app-text-muted))]">Loading…</div>
  }

  if (reportStatus === 'error') {
    return (
      <PageError
        title="Could not load integrity report"
        message={getQueryErrorMessage(reportQuery.error, 'Failed to load integrity report')}
        onRetry={() => void reportQuery.refetch()}
      />
    )
  }

  if (!report) return null

  return (
    <div className="space-y-0">
      <p className="text-sm text-[rgb(var(--app-text-muted))] mb-6">
        Read-only checks. Fix issues via normal app flows or database corrections.
      </p>

      <IntegritySection
        title="Collections with missing location"
        count={report.collectionsWithMissingLocation.length}
        description="Plates, boxes, or bags whose location no longer exists."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Name</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Missing location ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.collectionsWithMissingLocation.map((c) => (
                <tr key={`${c.type}-${c.id}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">{typeLabel(c.type)}</td>
                  <td className="px-4 py-3 text-sm font-medium">
                    <Link to={getCollectionDetailUrl(c.type, c.id)} className="text-[rgb(var(--app-accent))] hover:underline">
                      {c.name}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{c.locationId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Containers with missing specimen"
        count={report.containersWithMissingSpecimen.length}
        description="Storage containers that reference a deleted specimen."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Missing specimen ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.containersWithMissingSpecimen.map((c) => (
                <tr key={c.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${c.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {c.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{c.specimenId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Subtype orphans"
        count={report.subtypeOrphans.length}
        description="Storage container rows with no micronix_tube, cryovial_tube, paper, or static_well row."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.subtypeOrphans.map((c) => (
                <tr key={c.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${c.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {c.id}
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Sheets with missing box or bag"
        count={report.sheetsWithMissingBoxOrBag.length}
        description="Sheets that reference a deleted box or bag."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Name</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Box ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Bag ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.sheetsWithMissingBoxOrBag.map((s) => (
                <tr key={s.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">{s.id}</td>
                  <td className="px-4 py-3 text-sm font-medium">{s.name}</td>
                  <td className="px-4 py-3 text-sm">{s.boxId ?? '—'}</td>
                  <td className="px-4 py-3 text-sm">{s.bagId ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Specimens with missing subject or batch"
        count={report.specimensWithMissingSubjectOrBatch.length}
        description="Specimens that reference a deleted study subject or control batch."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Specimen ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Study subject ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Control batch ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.specimensWithMissingSubjectOrBatch.map((s) => (
                <tr key={s.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/specimens/${s.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {s.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{s.studySubjectId ?? '—'}</td>
                  <td className="px-4 py-3 text-sm">{s.controlBatchId ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Study subjects with missing study"
        count={report.studySubjectsWithMissingStudy.length}
        description="Study subjects that reference a deleted study."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Subject ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Name</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Missing study ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.studySubjectsWithMissingStudy.map((s) => (
                <tr key={s.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">{s.id}</td>
                  <td className="px-4 py-3 text-sm font-medium">{s.name}</td>
                  <td className="px-4 py-3 text-sm">{s.studyId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Derivation broken references"
        count={report.derivationBrokenRefs.length}
        description="Container derivation rows with missing parent or child container."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Derivation ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Parent container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Child container ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.derivationBrokenRefs.map((d) => (
                <tr key={d.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">{d.id}</td>
                  <td className="px-4 py-3 text-sm">{d.parentContainerId}</td>
                  <td className="px-4 py-3 text-sm">{d.childContainerId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Storage container tag orphans"
        count={report.storageContainerTagOrphans.length}
        description="Tag links that reference a deleted container or tag."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Tag ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.storageContainerTagOrphans.map((t, i) => (
                <tr key={`${t.storageContainerId}-${t.tagId}-${i}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">{t.storageContainerId}</td>
                  <td className="px-4 py-3 text-sm">{t.tagId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Duplicate tube barcodes"
        count={report.duplicateBarcodes.length}
        description="Micronix and cryovial tubes that share a barcode, ignoring case and surrounding spaces. Scanning or looking up one of these barcodes stops and asks which tube you mean."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Barcode</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Spellings</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container IDs</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.duplicateBarcodes.map((d, i) => (
                <tr key={`${d.barcode}-${i}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm font-medium">{d.barcode}</td>
                  <td className="px-4 py-3 text-sm">
                    {d.variants.length > 1 ? d.variants.map((v) => JSON.stringify(v)).join(', ') : '—'}
                  </td>
                  <td className="px-4 py-3 text-sm">{d.containerTypes.join(', ')}</td>
                  <td className="px-4 py-3 text-sm">
                    {d.ids.map((id) => (
                      <Link key={id} to={`/containers/${id}`} className="text-[rgb(var(--app-accent))] hover:underline mr-2">
                        {id}
                      </Link>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Duplicate Specimens"
        count={report.duplicateSpecimenIdentities.length}
        description="Specimens of one Subject with the same Specimen type and collection date, which registration would treat as one collection event. Existing groups are listed for review; new registrations add Containers to the existing Specimen instead."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Study</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Subject</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Specimen type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Collection date</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Specimen IDs</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.duplicateSpecimenIdentities.map((g) => (
                <tr key={`${g.subjectId}-${g.specimenTypeId}-${g.collectionDate ?? ''}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">{g.studyShortCode}</td>
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/subjects/${g.subjectId}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {g.subjectName}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{g.specimenTypeName}</td>
                  <td className="px-4 py-3 text-sm">{g.collectionDate ?? 'No date'}</td>
                  <td className="px-4 py-3 text-sm">
                    {g.specimenIds.map((id) => (
                      <Link key={id} to={`/specimens/${id}`} className="text-[rgb(var(--app-accent))] hover:underline mr-2">
                        {id}
                      </Link>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Subject names that differ only by case"
        count={report.caseVariantSubjectNames.length}
        description="Subjects in one study whose names are the same ignoring case. Subject names in a study ignore case, so merge or rename them."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Study</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Subjects</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.caseVariantSubjectNames.map((g) => (
                <tr key={g.subjects.map((subject) => subject.id).join('-')} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">{g.studyShortCode}</td>
                  <td className="px-4 py-3 text-sm">
                    {g.subjects.map((subject) => (
                      <Link key={subject.id} to={`/subjects/${subject.id}`} className="text-[rgb(var(--app-accent))] hover:underline mr-2">
                        {subject.name}
                      </Link>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Collection names that differ only by case or spaces"
        count={report.caseVariantCollectionNames.length}
        description="Plates, boxes or bags of one type, or sheets in one box or bag, whose names are the same ignoring case and surrounding spaces. Names are quoted to show spaces. Rename one, or delete it if it is empty."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Collections</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.caseVariantCollectionNames.map((g) => (
                <tr key={`${g.type}-${g.collections.map((c) => c.id).join('-')}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">{typeLabel(g.type)}</td>
                  <td className="px-4 py-3 text-sm">
                    {g.collections.map((c) => (
                      <Link key={c.id} to={getCollectionDetailUrl(g.type, c.id)} className="text-[rgb(var(--app-accent))] hover:underline mr-2">
                        {JSON.stringify(c.name)}
                      </Link>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Containers in a type their Specimen type does not allow"
        count={report.containersInDisallowedContainerType.length}
        description="Containers whose Container type is not one of the allowed Container types of their Specimen type. Allow the type for the Specimen type in Reference data, or correct the Container."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Specimen</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Specimen type</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.containersInDisallowedContainerType.map((row) => (
                <tr key={row.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${row.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {row.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{row.containerType}</td>
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/specimens/${row.specimenId}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {row.specimenId}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{row.specimenTypeName}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Exhausted Containers with remaining quantity"
        count={report.exhaustedContainersWithRemainingQuantity.length}
        description="Containers whose comment says exhausted but whose remaining quantity is above 0, so they show as In Use. Set the remaining quantity to 0 if the material is used up, or correct the comment."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Comment</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Remaining quantity</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.exhaustedContainersWithRemainingQuantity.map((row) => (
                <tr key={row.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${row.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {row.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{row.comment}</td>
                  <td className="px-4 py-3 text-sm">{row.remainingQuantity}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Placeholder collection dates"
        count={report.specimensWithPlaceholderCollectionDate.length}
        description="Specimens dated 1970-01-01, 1999-09-09, 1899-12-30 or 1111-01-01, dates the old application stored for an unknown date. Clear the date, or enter the real one."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Specimen ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Collection date</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.specimensWithPlaceholderCollectionDate.map((s) => (
                <tr key={s.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/specimens/${s.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {s.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{s.collectionDate}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Collection dates in the future"
        count={report.specimensWithFutureCollectionDate.length}
        description="Specimens whose collection date is after today, most likely from a spreadsheet fill-down. Correct the date by hand."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Specimen ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Collection date</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.specimensWithFutureCollectionDate.map((s) => (
                <tr key={s.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/specimens/${s.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {s.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{s.collectionDate}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Location path inconsistencies"
        count={report.locationPathInconsistencies.length}
        description="Locations whose stored path does not match the path computed from the parent chain."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Location ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Name</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Stored path</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Expected path</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.locationPathInconsistencies.map((loc) => (
                <tr key={loc.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/locations/${loc.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {loc.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm font-medium">{loc.name}</td>
                  <td className="px-4 py-3 text-sm">{loc.storedPath ?? '—'}</td>
                  <td className="px-4 py-3 text-sm">{loc.expectedPath}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Collection date not ISO"
        count={report.specimensWithNonIsoCollectionDate.length}
        description="Specimens whose collection date is not a real date written YYYY-MM-DD. Date filters, exports and study summaries can't read such a date, so they leave these Specimens out. Correct the date of each Specimen listed."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Specimen ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Collection date</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.specimensWithNonIsoCollectionDate.map((s) => (
                <tr key={s.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/specimens/${s.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {s.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{s.collectionDate}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Containers with an invalid Grid position"
        count={report.containersWithInvalidGridPosition.length}
        description="Tubes or wells whose stored position is not a well or slot of their plate (A01–H12) or box (A01–J10), or is not in stored form (A1 instead of A01). They appear as unplaced, and their cell can be filled by another Container. Move each one to its real position, or clear the position."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Collection ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Stored position</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.containersWithInvalidGridPosition.map((row) => (
                <tr key={`${row.containerType}-${row.id}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${row.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {row.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{row.containerType}</td>
                  <td className="px-4 py-3 text-sm">
                    <Link
                      to={getCollectionDetailUrl(row.containerType === 'cryovial_tube' ? 'cryovial_box' : 'micronix_plate', row.collectionId)}
                      className="text-[rgb(var(--app-accent))] hover:underline"
                    >
                      {row.collectionId}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm font-mono">{row.position}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Archived Containers with a Collection or Grid position"
        count={report.archivedContainersWithPlacement.length}
        description="Archived Containers (archived_at set) that still reference a Collection or Grid position. Archiving should detach a Container from its Collection and clear its position."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Archived at</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Collection ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Position</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.archivedContainersWithPlacement.map((row) => (
                <tr key={`${row.containerType}-${row.id}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${row.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {row.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{row.containerType}</td>
                  <td className="px-4 py-3 text-sm font-mono">{row.archivedAt}</td>
                  <td className="px-4 py-3 text-sm">
                    {row.collectionId != null ? (
                      <Link
                        to={getCollectionDetailUrl(getContainerCollectionType(row.containerType), row.collectionId)}
                        className="text-[rgb(var(--app-accent))] hover:underline"
                      >
                        {row.collectionId}
                      </Link>
                    ) : (
                      '—'
                    )}
                  </td>
                  <td className="px-4 py-3 text-sm font-mono">{row.position ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Non-archived Containers without a Collection"
        count={report.unarchivedContainersWithoutCollection.length}
        description="Typed Containers whose archived_at is unset but whose subtype row has no Collection (collection_id or sheet_id is NULL). Return each Container to a Collection or archive it."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Type</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.unarchivedContainersWithoutCollection.map((row) => (
                <tr key={`${row.containerType}-${row.id}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${row.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {row.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{row.containerType}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Non-archived Containers with stale archive metadata"
        count={report.unarchivedContainersWithArchiveMetadata.length}
        description="Containers whose archived_at is unset but still carry archived_by, archive_reason, or last-known placement snapshot fields. Return to storage should clear all archive metadata."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Populated fields</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.unarchivedContainersWithArchiveMetadata.map((row) => (
                <tr key={row.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${row.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {row.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm font-mono">{row.populatedFields.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Non-root External Locations"
        count={report.nonRootExternalLocations.length}
        description="Non-root Locations (with a parent) that have is_external set directly. Only root Locations may be marked as External Locations; descendants inherit the setting from their root."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Location ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Name</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Parent ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Path</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.nonRootExternalLocations.map((loc) => (
                <tr key={loc.id} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/locations/${loc.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {loc.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm font-medium">{loc.name}</td>
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/locations/${loc.parentId}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {loc.parentId}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{loc.path ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>

      <IntegritySection
        title="Containers with no grid position"
        count={report.containersWithNoGridPosition.length}
        description="Tubes or wells in a collection with no well or slot assigned. Legacy rows are allowed; they do not occupy a grid position. Assign a position via edit or scan move when you know the well."
      >
        <div className="overflow-x-auto">
          <table className="admin-table min-w-full">
            <thead>
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Container ID</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Type</th>
                <th className="px-4 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">Collection ID</th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {report.containersWithNoGridPosition.map((row) => (
                <tr key={`${row.containerType}-${row.id}`} className="hover:bg-app-surface">
                  <td className="px-4 py-3 text-sm">
                    <Link to={`/containers/${row.id}`} className="text-[rgb(var(--app-accent))] hover:underline">
                      {row.id}
                    </Link>
                  </td>
                  <td className="px-4 py-3 text-sm">{row.containerType}</td>
                  <td className="px-4 py-3 text-sm">{row.collectionId}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </IntegritySection>
    </div>
  )
}
