import { useState, type FormEvent } from 'react'
import {
  archiveZeroesRemainingQuantityByDefault,
  type ArchiveReason,
  type BulkArchiveResult,
  type BulkArchiveSelection,
} from '@sampledb/contract'
import { useBulkArchiveContainers, useBulkArchivePreview } from '../hooks/useContainers'
import { ARCHIVE_REASON_OPTIONS, COLLECTION_TYPE_LABELS } from '../lib/container-custody'
import { Button, Modal, SectionMessage, getQueryErrorMessage } from '../ui'

interface BulkContainerArchiveModalProps {
  isOpen: boolean
  onClose: () => void
  /** The Containers to archive. Previewed when the dialog opens. */
  selection: BulkArchiveSelection
  /** What the user chose, in a few words, such as "Unplaced containers on Plate 7". */
  scopeLabel: string
  onArchived?: (result: BulkArchiveResult) => void
}

const FIELD_CLASS =
  'w-full px-3 py-2 border border-app-border rounded-md shadow-sm focus:ring-app-accent focus:border-app-accent'

function plural(n: number, singular: string, pluralForm: string): string {
  return `${n} ${n === 1 ? singular : pluralForm}`
}

/**
 * Archive many Containers at once (ADR 0015): preview what leaves storage and what is skipped, choose
 * an optional reason and whether to zero remaining quantity, then confirm. Every archived Container
 * keeps its record and can be returned to storage later.
 */
export default function BulkContainerArchiveModal({
  isOpen,
  onClose,
  selection,
  scopeLabel,
  onArchived,
}: BulkContainerArchiveModalProps) {
  const previewQuery = useBulkArchivePreview(isOpen ? selection : null)
  const archive = useBulkArchiveContainers()
  const [reason, setReason] = useState<ArchiveReason | ''>('')
  const [zeroRemainingQuantity, setZeroRemainingQuantity] = useState(false)

  const preview = previewQuery.data
  const archivableCount = preview?.archivableCount ?? 0
  const canArchive = previewQuery.isSuccess && archivableCount > 0 && !archive.isPending

  const close = () => {
    if (!archive.isPending) onClose()
  }

  const chooseReason = (value: ArchiveReason | '') => {
    setReason(value)
    setZeroRemainingQuantity(archiveZeroesRemainingQuantityByDefault(value === '' ? undefined : value))
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canArchive) return
    try {
      const result = await archive.mutateAsync({
        selection,
        ...(reason !== '' ? { reason } : {}),
        zeroRemainingQuantity,
      })
      onArchived?.(result)
      onClose()
    } catch {
      // The error is shown in the dialog from the mutation state.
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title="Archive containers"
      size="md"
      closeDisabled={archive.isPending}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={archive.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="bulk-container-archive-form" loading={archive.isPending} disabled={!canArchive}>
            {archivableCount > 0 ? `Archive ${plural(archivableCount, 'container', 'containers')}` : 'Archive containers'}
          </Button>
        </>
      }
    >
      <form id="bulk-container-archive-form" onSubmit={submit} className="space-y-4">
        <p className="text-sm font-medium text-app-text">{scopeLabel}</p>

        <section aria-label="Archive preview" className="space-y-3">
          {previewQuery.isError ? (
            <SectionMessage
              variant="error"
              align="start"
              message={`Could not preview this archive: ${getQueryErrorMessage(previewQuery.error, 'Request failed')}`}
            />
          ) : !preview ? (
            <SectionMessage message="Checking which containers can be archived…" align="start" />
          ) : preview.archivableCount === 0 ? (
            <p className="text-sm text-app-text">Nothing here can be archived.</p>
          ) : (
            <>
              <p className="text-sm text-app-text">
                {plural(archivableCount, 'container will leave storage', 'containers will leave storage')}. Their barcodes,
                Specimens, Derivations, Tags and notes are kept, and each can be returned to storage later.
              </p>
              {preview.sourceCollections.length > 0 && (
                <ul className="list-disc pl-5 text-sm text-app-text space-y-0.5" aria-label="Collections they leave">
                  {preview.sourceCollections.map((collection) => (
                    <li key={`${collection.type}:${collection.id}`}>
                      {COLLECTION_TYPE_LABELS[collection.type]} {collection.name}: {collection.count}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          {preview && preview.problems.length > 0 && (
            <div className="rounded border border-app-border bg-app-surface p-3 text-sm">
              <p className="font-medium text-app-text">
                {plural(preview.problems.length, 'selected item will be skipped', 'selected items will be skipped')}:
              </p>
              <ul className="mt-1 list-disc pl-5 space-y-0.5 text-app-text-muted max-h-40 overflow-y-auto">
                {preview.problems.map((problem, index) => (
                  <li key={`${problem.code}:${problem.containerId ?? index}`}>{problem.message}</li>
                ))}
              </ul>
            </div>
          )}
        </section>

        {archive.isError && (
          <div
            role="alert"
            className="bg-app-trend-down/10 border border-app-trend-down text-app-danger-text px-4 py-3 rounded text-sm"
          >
            {getQueryErrorMessage(archive.error, 'Failed to archive containers')}
          </div>
        )}

        <div>
          <label htmlFor="bulk-archive-reason" className="block text-sm font-medium text-app-text mb-1">
            Reason <span className="text-app-text-muted font-normal">(optional)</span>
          </label>
          <select
            id="bulk-archive-reason"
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
      </form>
    </Modal>
  )
}
