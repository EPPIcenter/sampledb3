import { useMemo, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { Pill, type Tone } from '@eppicenter/ui/react'
import {
  MAX_BULK_ARCHIVE_CONTAINER_IDS,
  archiveZeroesRemainingQuantityByDefault,
  type ArchiveReason,
  type BulkArchiveProblemCode,
  type BulkArchiveResult,
  type BulkArchiveSelection,
} from '@sampledb/contract'
import WriteGuard from '../components/WriteGuard'
import { useBulkArchiveContainers, useBulkArchivePreview } from '../hooks/useContainers'
import {
  ARCHIVE_REASON_OPTIONS,
  BULK_ARCHIVE_PROBLEM_LABELS,
  COLLECTION_TYPE_LABELS,
  CONTAINER_TYPE_LABELS,
  deduplicateBarcodes,
  parsePastedBarcodes,
} from '../lib/container-custody'
import { parseBarcodeExportFilterFile } from '../lib/export-filter-csv'
import { Button, SectionMessage, getQueryErrorMessage } from '../ui'
import '../styles/storage.css'

const FIELD_CLASS =
  'w-full px-3 py-2 border border-app-border rounded-md shadow-sm bg-app-card text-app-text focus:ring-app-accent focus:border-app-accent'

function plural(n: number, singular: string, pluralForm: string): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : pluralForm}`
}

function problemTone(code: BulkArchiveProblemCode): Tone {
  switch (code) {
    case 'already_archived':
      return 'neutral'
    case 'ambiguous_barcode':
      return 'warning'
    case 'unknown_barcode':
    case 'not_found':
    case 'untyped':
      return 'danger'
  }
}

export default function ArchiveContainers() {
  return (
    <WriteGuard redirectTo="/">
      <ArchiveContainersContent />
    </WriteGuard>
  )
}

function ArchiveContainersContent() {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [csvFileName, setCsvFileName] = useState<string | null>(null)
  const [csvBarcodes, setCsvBarcodes] = useState<string[]>([])
  const [csvError, setCsvError] = useState<string | null>(null)
  const [pastedText, setPastedText] = useState('')
  const [previewSelection, setPreviewSelection] = useState<BulkArchiveSelection | null>(null)
  const [reason, setReason] = useState<ArchiveReason | ''>('')
  const [zeroRemainingQuantity, setZeroRemainingQuantity] = useState(false)
  const [archiveResult, setArchiveResult] = useState<BulkArchiveResult | null>(null)

  const parsedBarcodes = useMemo(
    () => (csvFileName ? csvBarcodes : parsePastedBarcodes(pastedText)),
    [csvFileName, csvBarcodes, pastedText],
  )
  const exceedsLimit = parsedBarcodes.length > MAX_BULK_ARCHIVE_CONTAINER_IDS

  const previewQuery = useBulkArchivePreview(previewSelection)
  const archive = useBulkArchiveContainers()

  const preview = previewQuery.data
  const archivableCount = preview?.archivableCount ?? 0
  const canConfirm = previewSelection != null && previewQuery.isSuccess && archivableCount > 0 && !archive.isPending

  const resetWorkflowOutput = () => {
    setPreviewSelection(null)
    setArchiveResult(null)
    archive.reset()
  }

  const handleCsvUpload = async (file: File) => {
    resetWorkflowOutput()
    setCsvError(null)
    setPastedText('')
    try {
      const rawBarcodes = await parseBarcodeExportFilterFile(file)
      const unique = deduplicateBarcodes(rawBarcodes)
      setCsvBarcodes(unique)
      setCsvFileName(file.name)
    } catch (err: unknown) {
      setCsvError(err instanceof Error ? err.message : 'Failed to parse CSV')
      setCsvBarcodes([])
      setCsvFileName(null)
    }
  }

  const clearCsv = () => {
    setCsvFileName(null)
    setCsvBarcodes([])
    setCsvError(null)
    if (fileInputRef.current) fileInputRef.current.value = ''
    resetWorkflowOutput()
  }

  const handlePasteChange = (value: string) => {
    if (csvFileName || csvError) {
      setCsvFileName(null)
      setCsvBarcodes([])
      setCsvError(null)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
    setPastedText(value)
    resetWorkflowOutput()
  }

  const handlePreview = () => {
    if (parsedBarcodes.length === 0 || exceedsLimit) return
    setArchiveResult(null)
    archive.reset()
    setPreviewSelection({ kind: 'barcodes', barcodes: parsedBarcodes })
  }

  const chooseReason = (value: ArchiveReason | '') => {
    setReason(value)
    setZeroRemainingQuantity(archiveZeroesRemainingQuantityByDefault(value === '' ? undefined : value))
  }

  const handleConfirm = async (event: FormEvent) => {
    event.preventDefault()
    if (!canConfirm) return
    const selection = previewSelection
    try {
      const result = await archive.mutateAsync({
        selection,
        ...(reason !== '' ? { reason } : {}),
        zeroRemainingQuantity,
      })
      setPreviewSelection(null)
      setArchiveResult(result)
      setCsvFileName(null)
      setCsvBarcodes([])
      setCsvError(null)
      setPastedText('')
      if (fileInputRef.current) fileInputRef.current.value = ''
    } catch {
      // Displayed inline from mutation error state.
    }
  }

  const startAnother = () => {
    setArchiveResult(null)
    setReason('')
    setZeroRemainingQuantity(false)
    archive.reset()
  }

  return (
    <div className="storage-page">
      <div className="container mx-auto px-4 py-8 relative z-10 max-w-4xl">
        <div className="mb-6">
          <h1 className="text-3xl font-bold mb-2">Archive Containers</h1>
          <p className="text-sm text-app-text-muted">
            Retire micronix or cryovial tubes by uploading a barcode CSV or pasting a list of barcodes. Archived
            containers leave storage while keeping their barcode, Specimen, Derivation, qPCR, Tag, and note history,
            and can be returned to storage later.
          </p>
        </div>

        {archiveResult && (
          <section
            role="status"
            aria-label="Archive completed"
            className="mb-6 p-5 bg-app-trend-up/10 border border-app-trend-up/40 rounded-lg space-y-3"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold text-app-success-text">
                  Archived {plural(archiveResult.archivedCount, 'container', 'containers')}
                </h2>
                <p className="text-sm text-app-text mt-0.5">
                  {archiveResult.zeroedCount > 0
                    ? `Remaining quantity set to 0 on ${archiveResult.zeroedCount.toLocaleString()}. `
                    : ''}
                  {archiveResult.skipped.length > 0
                    ? `${archiveResult.skipped.length.toLocaleString()} skipped.`
                    : 'All selected barcodes were archived.'}
                </p>
              </div>
              <Button variant="secondary" size="sm" onClick={startAnother}>
                Start another archive
              </Button>
            </div>

            {archiveResult.sourceCollections.length > 0 && (
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-app-text-muted mb-1">
                  Collections updated
                </p>
                <ul className="list-disc pl-5 text-sm text-app-text space-y-0.5">
                  {archiveResult.sourceCollections.map((collection) => (
                    <li key={`${collection.type}:${collection.id}`}>
                      {COLLECTION_TYPE_LABELS[collection.type]} {collection.name}: {collection.count}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {archiveResult.skipped.length > 0 && (
              <div>
                <p className="text-xs font-medium uppercase tracking-wide text-app-text-muted mb-1">Skipped items</p>
                <ul className="list-disc pl-5 text-sm text-app-text-muted space-y-0.5 max-h-40 overflow-y-auto">
                  {archiveResult.skipped.map((problem, index) => (
                    <li key={`${problem.code}:${problem.identifier ?? problem.containerId ?? index}`}>
                      {problem.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        )}

        <div className="storage-card p-6 space-y-6 storage-reveal storage-reveal-1">
          {/* Step 1: Provide barcodes */}
          <section aria-label="Barcode input" className="space-y-4">
            <h2 className="text-lg font-semibold text-app-text">1. Select tubes by barcode</h2>

            <div>
              <label htmlFor="archive-barcodes-csv" className="block text-sm font-medium text-app-text mb-1.5">
                Upload barcode CSV
              </label>
              <div className="flex flex-wrap items-center gap-3">
                <input
                  ref={fileInputRef}
                  id="archive-barcodes-csv"
                  type="file"
                  accept=".csv"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    if (file) {
                      void handleCsvUpload(file)
                    }
                  }}
                  disabled={archive.isPending}
                  className="file-input-accent"
                />
                {csvFileName && (
                  <Button variant="secondary" size="sm" onClick={clearCsv} disabled={archive.isPending}>
                    Clear file
                  </Button>
                )}
              </div>
              <p className="mt-1 text-xs text-app-text-muted">
                CSV must include a &quot;barcode&quot; (or &quot;container_barcode&quot;) column with micronix or
                cryovial tube barcodes.
              </p>
              {csvError && (
                <div
                  role="alert"
                  className="mt-2 p-2.5 bg-app-trend-down/10 border border-app-trend-down rounded text-app-danger-text text-sm"
                >
                  {csvError}
                </div>
              )}
            </div>

            <div>
              <label htmlFor="archive-barcodes-paste" className="block text-sm font-medium text-app-text mb-1.5">
                Or paste barcodes
              </label>
              <textarea
                id="archive-barcodes-paste"
                rows={5}
                value={pastedText}
                onChange={(e) => handlePasteChange(e.target.value)}
                disabled={archive.isPending}
                placeholder={'MT-0001\nMT-0002\nCV-0104'}
                className={`${FIELD_CLASS} font-mono text-sm`}
              />
              <p className="mt-1 text-xs text-app-text-muted">
                Separate barcodes with new lines, commas, semicolons, or tabs. Duplicates are automatically removed.
              </p>
            </div>

            {parsedBarcodes.length > 0 && !exceedsLimit && (
              <div className="p-2.5 bg-app-trend-up/10 border border-app-trend-up/30 rounded text-app-success-text text-sm">
                {plural(parsedBarcodes.length, 'barcode', 'barcodes')} ready
                {csvFileName ? ` from ${csvFileName}` : ''}.
              </div>
            )}

            {exceedsLimit && (
              <div
                role="alert"
                className="p-2.5 bg-app-trend-down/10 border border-app-trend-down rounded text-app-danger-text text-sm"
              >
                You can archive up to {MAX_BULK_ARCHIVE_CONTAINER_IDS.toLocaleString()} barcodes at once (
                {parsedBarcodes.length.toLocaleString()} provided).
              </div>
            )}

            <div className="flex justify-end">
              <Button
                type="button"
                onClick={handlePreview}
                loading={previewQuery.isFetching}
                disabled={parsedBarcodes.length === 0 || exceedsLimit || archive.isPending}
              >
                Preview archive
              </Button>
            </div>
          </section>

          {/* Step 2: Preview & Confirm */}
          {previewSelection != null && (
            <section aria-label="Archive preview" className="pt-6 border-t border-app-border space-y-5">
              <h2 className="text-lg font-semibold text-app-text">2. Review &amp; confirm</h2>

              {previewQuery.isError ? (
                <SectionMessage
                  variant="error"
                  align="start"
                  message={`Could not preview this archive: ${getQueryErrorMessage(previewQuery.error, 'Request failed')}`}
                />
              ) : !preview ? (
                <SectionMessage message="Checking which containers can be archived…" align="start" />
              ) : (
                <>
                  {preview.archivableCount === 0 ? (
                    <p className="text-sm text-app-text">No matched containers can be archived.</p>
                  ) : (
                    <div className="space-y-4">
                      <p className="text-sm text-app-text">
                        {plural(
                          archivableCount,
                          'container will leave storage',
                          'containers will leave storage',
                        )}
                        . Their barcodes, Specimens, Derivations, Tags, and notes are kept, and each can be returned to
                        storage later.
                      </p>

                      {preview.sourceCollections.length > 0 && (
                        <div>
                          <h3 className="text-sm font-medium text-app-text mb-1">Collections they leave</h3>
                          <ul
                            className="list-disc pl-5 text-sm text-app-text space-y-0.5"
                            aria-label="Collections they leave"
                          >
                            {preview.sourceCollections.map((collection) => (
                              <li key={`${collection.type}:${collection.id}`}>
                                {COLLECTION_TYPE_LABELS[collection.type]} {collection.name}: {collection.count}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      <div>
                        <h3 className="text-sm font-medium text-app-text mb-2">
                          Matched tubes ({preview.containers.length.toLocaleString()})
                        </h3>
                        <div className="max-h-64 overflow-y-auto border border-app-border rounded-md">
                          <table className="min-w-full divide-y divide-app-border text-sm">
                            <thead className="bg-app-surface sticky top-0">
                              <tr>
                                <th className="px-3 py-2 text-left font-medium text-app-text-muted">Barcode</th>
                                <th className="px-3 py-2 text-left font-medium text-app-text-muted">Type</th>
                                <th className="px-3 py-2 text-left font-medium text-app-text-muted">Collection</th>
                                <th className="px-3 py-2 text-left font-medium text-app-text-muted">Position</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-app-border bg-app-card">
                              {preview.containers.map((container) => (
                                <tr key={container.id}>
                                  <td className="px-3 py-2 font-mono">
                                    <Link
                                      to={`/containers/${container.id}`}
                                      className="storage-link hover:underline"
                                    >
                                      {container.identifier ?? `#${container.id}`}
                                    </Link>
                                  </td>
                                  <td className="px-3 py-2 text-app-text">
                                    {CONTAINER_TYPE_LABELS[container.containerType]}
                                  </td>
                                  <td className="px-3 py-2 text-app-text">
                                    {container.collection
                                      ? `${COLLECTION_TYPE_LABELS[container.collection.type]} ${container.collection.name}`
                                      : '—'}
                                  </td>
                                  <td className="px-3 py-2 text-app-text-muted">{container.position ?? 'Unplaced'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    </div>
                  )}

                  {preview.problems.length > 0 && (
                    <div className="rounded-md border border-app-border bg-app-surface p-4 space-y-2">
                      <p className="text-sm font-medium text-app-text">
                        {plural(
                          preview.problems.length,
                          'selected item will be skipped',
                          'selected items will be skipped',
                        )}
                        :
                      </p>
                      <ul className="space-y-1.5 max-h-56 overflow-y-auto" aria-label="Skipped items">
                        {preview.problems.map((problem, index) => (
                          <li
                            key={`${problem.code}:${problem.identifier ?? problem.containerId ?? index}`}
                            className="flex flex-wrap items-center gap-2 text-sm text-app-text"
                          >
                            <Pill tone={problemTone(problem.code)}>{BULK_ARCHIVE_PROBLEM_LABELS[problem.code]}</Pill>
                            <span className="text-app-text-muted">{problem.message}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <form onSubmit={handleConfirm} className="space-y-4 pt-2 border-t border-app-border">
                    {archive.isError && (
                      <div
                        role="alert"
                        className="bg-app-trend-down/10 border border-app-trend-down text-app-danger-text px-4 py-3 rounded text-sm"
                      >
                        {getQueryErrorMessage(archive.error, 'Failed to archive containers')}
                      </div>
                    )}

                    <div className="max-w-sm">
                      <label htmlFor="archive-containers-reason" className="block text-sm font-medium text-app-text mb-1">
                        Reason <span className="text-app-text-muted font-normal">(optional)</span>
                      </label>
                      <select
                        id="archive-containers-reason"
                        value={reason}
                        onChange={(e) => chooseReason(e.target.value as ArchiveReason | '')}
                        className={FIELD_CLASS}
                        disabled={archive.isPending}
                      >
                        <option value="">No reason</option>
                        {ARCHIVE_REASON_OPTIONS.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <label className="flex items-center gap-2 text-sm text-app-text cursor-pointer">
                      <input
                        type="checkbox"
                        checked={zeroRemainingQuantity}
                        onChange={(e) => setZeroRemainingQuantity(e.target.checked)}
                        disabled={archive.isPending}
                        className="rounded border-app-border text-app-accent focus:ring-app-accent"
                      />
                      Set remaining quantity to 0
                    </label>

                    <div className="flex justify-end">
                      <Button type="submit" loading={archive.isPending} disabled={!canConfirm}>
                        {archivableCount > 0
                          ? `Archive ${plural(archivableCount, 'container', 'containers')}`
                          : 'Archive containers'}
                      </Button>
                    </div>
                  </form>
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  )
}
