import { useState, type FormEvent } from 'react'
import { archiveZeroesRemainingQuantityByDefault, type ArchiveReason } from '@sampledb/contract'
import { useArchiveContainer } from '../hooks/useContainers'
import { ARCHIVE_REASON_OPTIONS } from '../lib/container-custody'
import { Button, Modal, getQueryErrorMessage } from '../ui'

interface ContainerArchiveModalProps {
  isOpen: boolean
  onClose: () => void
  container: {
    id: number
    /** Shown in the dialog so the user can confirm which Container leaves storage. */
    label: string
    remainingQuantity?: number
    unitSymbol?: string
  }
}

const FIELD_CLASS =
  'w-full px-3 py-2 border border-app-border rounded-md shadow-sm focus:ring-app-accent focus:border-app-accent'

/**
 * Archive one Container (ADR 0015). The reason is optional; choosing it sets the default for zeroing
 * remaining quantity (consumed zeroes it, shipped, lost and damaged keep it), which the user can change.
 */
export default function ContainerArchiveModal({ isOpen, onClose, container }: ContainerArchiveModalProps) {
  const archive = useArchiveContainer()
  const [reason, setReason] = useState<ArchiveReason | ''>('')
  const [zeroRemainingQuantity, setZeroRemainingQuantity] = useState(false)

  const close = () => {
    if (!archive.isPending) onClose()
  }

  const chooseReason = (value: ArchiveReason | '') => {
    setReason(value)
    setZeroRemainingQuantity(archiveZeroesRemainingQuantityByDefault(value === '' ? undefined : value))
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    try {
      await archive.mutateAsync({
        id: container.id,
        data: { ...(reason !== '' ? { reason } : {}), zeroRemainingQuantity },
      })
      onClose()
    } catch {
      // The error is shown in the dialog from the mutation state.
    }
  }

  const remaining =
    container.remainingQuantity != null
      ? `${container.remainingQuantity.toLocaleString()}${container.unitSymbol ? ` ${container.unitSymbol}` : ''}`
      : null

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title="Archive container"
      size="sm"
      closeDisabled={archive.isPending}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={archive.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="container-archive-form" loading={archive.isPending}>
            Archive container
          </Button>
        </>
      }
    >
      <form id="container-archive-form" onSubmit={submit} className="space-y-4">
        <p className="text-sm text-app-text">
          <span className="font-mono font-medium">{container.label}</span> leaves its collection and grid position.
          Its barcode, Specimen, Derivations, Tags and notes are kept, and you can return it to storage later.
        </p>

        {archive.isError && (
          <div className="bg-app-trend-down/10 border border-app-trend-down text-app-danger-text px-4 py-3 rounded text-sm">
            {getQueryErrorMessage(archive.error, 'Failed to archive container')}
          </div>
        )}

        <div>
          <label htmlFor="archive-reason" className="block text-sm font-medium text-app-text mb-1">
            Reason <span className="text-app-text-muted font-normal">(optional)</span>
          </label>
          <select
            id="archive-reason"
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

        <div>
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
          {remaining && (
            <p className="mt-1 text-xs text-app-text-muted">Remaining now: {remaining}</p>
          )}
        </div>
      </form>
    </Modal>
  )
}
