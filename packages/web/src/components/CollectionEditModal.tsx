import { useState, type FormEvent } from 'react'
import { useToast } from '../contexts/ToastContext'
import { useUpdateCollection, type EditableCollectionType } from '../hooks/useCollections'
import { getCollectionKindLabel } from '../lib/collections-browse'
import { Button, Modal, getQueryErrorMessage } from '../ui'

export type EditableCollection = {
  type: EditableCollectionType
  id: number
  name: string
  /** Plates and cryovial boxes only; other types have no barcode. */
  barcode?: string | null
}

type Props = {
  isOpen: boolean
  onClose: () => void
  collection: EditableCollection
}

const FIELD_CLASS =
  'w-full px-3 py-2 border border-app-border rounded-md shadow-sm focus:ring-app-accent focus:border-app-accent'

/**
 * Rename a Collection and, for a plate or cryovial box, change its barcode. Only changed fields are
 * sent. The API refuses a name or barcode another Collection has; its message shows in the dialog.
 */
export default function CollectionEditModal({ isOpen, onClose, collection }: Props) {
  const update = useUpdateCollection()
  const toast = useToast()
  const [name, setName] = useState(collection.name)
  const [barcode, setBarcode] = useState(collection.barcode ?? '')

  const kindLabel = getCollectionKindLabel(collection.type)
  const noun = kindLabel.toLowerCase()
  const hasBarcode = collection.type === 'micronix_plate' || collection.type === 'cryovial_box'

  const nameChanged = name !== collection.name
  const barcodeChanged = hasBarcode && barcode.trim() !== (collection.barcode ?? '').trim()
  const canSave = name.trim() !== '' && (nameChanged || barcodeChanged)

  const close = () => {
    if (!update.isPending) onClose()
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!canSave || update.isPending) return
    try {
      await update.mutateAsync({
        collectionType: collection.type,
        id: collection.id,
        data: {
          ...(nameChanged ? { name: name.trim() } : {}),
          ...(barcodeChanged ? { barcode: barcode.trim() || null } : {}),
        },
      })
      toast.success(`${kindLabel} updated`)
      onClose()
    } catch {
      // The error is shown in the dialog from the mutation state.
    }
  }

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title={`Edit ${noun}`}
      size="sm"
      closeDisabled={update.isPending}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={update.isPending}>
            Cancel
          </Button>
          <Button type="submit" form="collection-edit-form" loading={update.isPending} disabled={!canSave}>
            Save changes
          </Button>
        </>
      }
    >
      <form id="collection-edit-form" onSubmit={submit} className="space-y-4">
        {update.isError && (
          <div
            role="alert"
            className="bg-app-trend-down/10 border border-app-trend-down text-app-danger-text px-4 py-3 rounded text-sm"
          >
            {getQueryErrorMessage(update.error, `Failed to update ${noun}`)}
          </div>
        )}

        <div>
          <label htmlFor="collection-edit-name" className="block text-sm font-medium text-app-text mb-1">
            Name
          </label>
          <input
            id="collection-edit-name"
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={FIELD_CLASS}
            disabled={update.isPending}
            maxLength={255}
            autoComplete="off"
            required
            aria-describedby="collection-edit-name-hint"
          />
          <p id="collection-edit-name-hint" className="mt-1 text-xs text-app-text-muted">
            Contents and location stay the same. Import files that use the old name will no longer match this {noun}.
          </p>
        </div>

        {hasBarcode && (
          <div>
            <label htmlFor="collection-edit-barcode" className="block text-sm font-medium text-app-text mb-1">
              Barcode <span className="text-app-text-muted font-normal">(optional)</span>
            </label>
            <input
              id="collection-edit-barcode"
              type="text"
              value={barcode}
              onChange={(e) => setBarcode(e.target.value)}
              className={`${FIELD_CLASS} font-mono`}
              disabled={update.isPending}
              maxLength={255}
              autoComplete="off"
            />
          </div>
        )}
      </form>
    </Modal>
  )
}
