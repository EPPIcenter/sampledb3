import { useMemo, useState, type FormEvent } from 'react'
import {
  containerQuantityBoundsError,
  gridPositionRange,
  parseGridPosition,
  type RestoreCollectionType,
} from '@sampledb/contract'
import type { ContainerLastPlacementWire } from '@sampledb/contract/wire'
import { useCollectionsByType } from '../hooks/useCollections'
import { useRestoreContainer } from '../hooks/useContainers'
import { describeLastPlacement } from '../lib/container-custody'
import { Button, Modal, SectionMessage, getQueryErrorMessage } from '../ui'
import CollectionSelectOrCreate, { type CollectionOption, type CollectionSelectValue } from './CollectionSelectOrCreate'

export type RestorableContainerType = 'micronix_tube' | 'cryovial_tube' | 'static_well' | 'paper'

interface ContainerRestoreModalProps {
  isOpen: boolean
  onClose: () => void
  container: {
    id: number
    containerType: RestorableContainerType
    /** Shown in the dialog so the user can confirm which Container returns to storage. */
    label: string
    remainingQuantity?: number
    totalQuantity?: number
    unitSymbol?: string
    lastPlacement?: ContainerLastPlacementWire
  }
}

const TARGET_COLLECTION_TYPE: Record<RestorableContainerType, RestoreCollectionType> = {
  micronix_tube: 'micronix_plate',
  static_well: 'micronix_plate',
  cryovial_tube: 'cryovial_box',
  paper: 'sheet',
}

const COLLECTION_COPY: Record<
  RestoreCollectionType,
  { label: string; placeholder: string; loading: string; empty: string }
> = {
  micronix_plate: {
    label: 'Micronix plate *',
    placeholder: 'Type to search micronix plates…',
    loading: 'Loading micronix plates…',
    empty: 'No existing micronix plates found. Create one in Storage first.',
  },
  cryovial_box: {
    label: 'Cryovial box *',
    placeholder: 'Type to search cryovial boxes…',
    loading: 'Loading cryovial boxes…',
    empty: 'No existing cryovial boxes found. Create one in Storage first.',
  },
  sheet: {
    label: 'Sheet *',
    placeholder: 'Type to search Sheets…',
    loading: 'Loading Sheets…',
    empty: 'No existing Sheets found. Create one in Storage first.',
  },
}

const FIELD_CLASS =
  'w-full px-3 py-2 border border-app-border rounded-md shadow-sm focus:ring-app-accent focus:border-app-accent'

/**
 * Return an Archived container to an existing compatible Collection (ADR 0015).
 * Grid Collections (micronix plates and cryovial boxes) take an optional Grid position; paper
 * containers return to an existing Sheet by ID.
 */
export default function ContainerRestoreModal({ isOpen, onClose, container }: ContainerRestoreModalProps) {
  const targetType = TARGET_COLLECTION_TYPE[container.containerType]
  const copy = COLLECTION_COPY[targetType]
  const isGridCollection = targetType !== 'sheet'

  const collectionsQuery = useCollectionsByType(targetType, isOpen)
  const restore = useRestoreContainer()

  const [selectedCollection, setSelectedCollection] = useState<CollectionSelectValue | null>(null)
  const [position, setPosition] = useState('')
  const [remainingQuantityText, setRemainingQuantityText] = useState(
    container.remainingQuantity != null ? String(container.remainingQuantity) : '',
  )
  const [validationError, setValidationError] = useState<string | null>(null)

  const collectionOptions = useMemo<CollectionOption[]>(() => {
    return (collectionsQuery.data ?? []).map((c) => ({
      id: c.id,
      name: c.name,
      locationPath: c.location?.path ?? null,
    }))
  }, [collectionsQuery.data])

  const close = () => {
    if (!restore.isPending) onClose()
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setValidationError(null)

    if (selectedCollection?.id == null) {
      setValidationError('Select an existing collection.')
      return
    }

    let normalizedPosition: string | undefined
    if (isGridCollection) {
      const trimmedPosition = position.trim()
      if (trimmedPosition !== '') {
        const parsed = parseGridPosition(trimmedPosition, targetType)
        if (!parsed.ok) {
          setValidationError(parsed.error)
          return
        }
        normalizedPosition = parsed.position
      }
    }

    let remainingQuantity: number | undefined
    const trimmedQty = remainingQuantityText.trim()
    if (trimmedQty !== '') {
      const parsedQty = Number(trimmedQty)
      if (!Number.isFinite(parsedQty)) {
        setValidationError('Remaining quantity must be a number.')
        return
      }
      const boundsError = containerQuantityBoundsError({
        totalQuantity: container.totalQuantity,
        remainingQuantity: parsedQty,
      })
      if (boundsError) {
        setValidationError(boundsError)
        return
      }
      if (parsedQty !== container.remainingQuantity) {
        remainingQuantity = parsedQty
      }
    }

    try {
      await restore.mutateAsync({
        id: container.id,
        data: {
          collection: { type: targetType, id: selectedCollection.id },
          ...(normalizedPosition !== undefined ? { position: normalizedPosition } : {}),
          ...(remainingQuantity !== undefined ? { remainingQuantity } : {}),
        },
      })
      onClose()
    } catch {
      // The error is shown in the dialog from the mutation state.
    }
  }

  const submitDisabled =
    selectedCollection?.id == null || collectionsQuery.isPending || collectionsQuery.isError

  const errorText =
    validationError ?? (restore.isError ? getQueryErrorMessage(restore.error, 'Failed to return container to storage') : null)

  return (
    <Modal
      isOpen={isOpen}
      onClose={close}
      title="Return to storage"
      size="sm"
      closeDisabled={restore.isPending}
      footer={
        <>
          <Button variant="secondary" onClick={close} disabled={restore.isPending}>
            Cancel
          </Button>
          <Button
            type="submit"
            form="container-restore-form"
            loading={restore.isPending}
            disabled={submitDisabled}
          >
            Return to storage
          </Button>
        </>
      }
    >
      <form id="container-restore-form" onSubmit={submit} className="space-y-4">
        <p className="text-sm text-app-text">
          Place <span className="font-mono font-medium">{container.label}</span> back into an existing collection to end
          its archive.
        </p>

        {container.lastPlacement && (
          <p className="text-xs text-app-text-muted">
            Last placement: {describeLastPlacement(container.lastPlacement)}
            {container.lastPlacement.locationPath ? ` (${container.lastPlacement.locationPath})` : ''}
          </p>
        )}

        {errorText && (
          <div
            role="alert"
            className="bg-app-trend-down/10 border border-app-trend-down text-app-danger-text px-4 py-3 rounded text-sm"
          >
            {errorText}
          </div>
        )}

        <div>
          {collectionsQuery.isPending ? (
            <SectionMessage variant="loading" message={copy.loading} />
          ) : collectionsQuery.isError ? (
            <div className="space-y-2">
              <SectionMessage
                variant="error"
                message={getQueryErrorMessage(collectionsQuery.error, 'Failed to load collections')}
              />
              <Button variant="secondary" size="sm" onClick={() => void collectionsQuery.refetch()}>
                Try again
              </Button>
            </div>
          ) : (
            <>
              <CollectionSelectOrCreate
                id="restore-collection"
                collectionType={targetType}
                collections={collectionOptions}
                value={selectedCollection}
                onChange={(val) => {
                  setSelectedCollection(val)
                  setValidationError(null)
                }}
                allowCreate={false}
                label={copy.label}
                placeholder={copy.placeholder}
                disabled={restore.isPending}
              />
              {collectionOptions.length === 0 && (
                <p className="mt-1 text-xs text-app-text-muted">{copy.empty}</p>
              )}
            </>
          )}
        </div>

        {isGridCollection && (
          <div>
            <label htmlFor="restore-position" className="block text-sm font-medium text-app-text mb-1">
              Position <span className="text-app-text-muted font-normal">(optional)</span>
            </label>
            <input
              id="restore-position"
              type="text"
              value={position}
              onChange={(e) => {
                setPosition(e.target.value)
                setValidationError(null)
              }}
              placeholder="e.g. A01"
              className={FIELD_CLASS}
              disabled={restore.isPending}
            />
            <p className="mt-1 text-xs text-app-text-muted">
              Leave blank to leave unplaced ({gridPositionRange(targetType)}).
            </p>
          </div>
        )}

        <div>
          <label htmlFor="restore-remaining-quantity" className="block text-sm font-medium text-app-text mb-1">
            Remaining quantity{container.unitSymbol ? ` (${container.unitSymbol})` : ''}{' '}
            <span className="text-app-text-muted font-normal">(optional)</span>
          </label>
          <input
            id="restore-remaining-quantity"
            type="number"
            step="any"
            value={remainingQuantityText}
            onChange={(e) => {
              setRemainingQuantityText(e.target.value)
              setValidationError(null)
            }}
            className={FIELD_CLASS}
            disabled={restore.isPending}
          />
          {container.totalQuantity != null && (
            <p className="mt-1 text-xs text-app-text-muted">
              Total: {container.totalQuantity.toLocaleString()}
              {container.unitSymbol ? ` ${container.unitSymbol}` : ''}
            </p>
          )}
        </div>
      </form>
    </Modal>
  )
}
