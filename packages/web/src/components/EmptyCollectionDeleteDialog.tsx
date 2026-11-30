import { useCallback, useState } from 'react'
import { useDeleteEmptyCollection, type DeletableCollectionType } from '../hooks/useCollections'
import { Modal, getQueryErrorMessage } from '../ui'

type Props = {
  isOpen: boolean
  onClose: () => void
  collectionType: DeletableCollectionType
  id: number
  collectionName: string
  /** e.g. "Micronix plate" for the prompt (human-readable, title case) */
  kindLabel: string
  onDeleted: () => void
}

export default function EmptyCollectionDeleteDialog({
  isOpen,
  onClose,
  collectionType,
  id,
  collectionName,
  kindLabel,
  onDeleted,
}: Props) {
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const deleteMutation = useDeleteEmptyCollection()
  const deleting = deleteMutation.isPending

  const handleClose = useCallback(() => {
    if (!deleting) {
      setErrorMessage(null)
      onClose()
    }
  }, [deleting, onClose])

  const handleConfirm = async () => {
    setErrorMessage(null)
    try {
      await deleteMutation.mutateAsync({ collectionType, id })
      onClose()
      onDeleted()
    } catch (error: unknown) {
      setErrorMessage(getQueryErrorMessage(error, 'Failed to delete collection'))
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      showCloseButton={false}
      ariaLabel={`Delete ${kindLabel}`}
      size="sm"
      panelClassName="sm:max-w-md"
    >
      <h2 className="text-lg font-semibold text-app-danger-text">Delete {kindLabel}?</h2>
      <p className="mt-2 text-sm text-app-text">
        Are you sure you want to delete the empty {kindLabel.toLowerCase()} <strong>{collectionName}</strong>?
      </p>
      <p className="mt-2 text-sm text-app-text-muted">This action cannot be undone.</p>
      {errorMessage && (
        <div
          role="alert"
          className="mt-4 p-3 rounded text-sm border border-app-trend-down/40 bg-app-trend-down/10 text-app-danger-text"
        >
          {errorMessage}
        </div>
      )}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={handleClose}
          disabled={deleting}
          className="px-3 py-1.5 text-sm border border-app-border rounded hover:bg-app-surface disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={handleConfirm}
          disabled={deleting}
          className="px-3 py-1.5 text-sm rounded font-medium bg-app-danger text-app-on-danger hover:bg-app-danger-hover disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {deleting ? 'Deleting…' : 'Delete collection'}
        </button>
      </div>
    </Modal>
  )
}
