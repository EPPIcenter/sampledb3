import { useState } from 'react'
import type { BulkArchiveCollectionType, BulkArchiveResult, BulkArchiveSelection } from '@sampledb/contract'
import { useUser } from '../contexts/UserContext'
import { useToast } from '../contexts/ToastContext'
import { COLLECTION_TYPE_LABELS } from '../lib/container-custody'
import BulkContainerArchiveModal from './BulkContainerArchiveModal'

type Props = {
  collection: { type: BulkArchiveCollectionType; id: number; name: string }
  /** Containers the Collection holds, Unplaced containers included. */
  containerCount: number
  /** Unplaced containers on a plate or cryovial box. A Sheet has none. */
  unplacedCount?: number
  /** Containers picked in the Collection table, in table order. */
  selectedContainerIds?: readonly number[]
  onArchived?: (result: BulkArchiveResult) => void
}

type Pending = { selection: BulkArchiveSelection; scopeLabel: string }

const BUTTON_CLASS =
  'shrink-0 px-3 py-1.5 text-sm rounded border border-app-border bg-app-card hover:bg-app-surface focus:outline-none focus:ring-2 focus:ring-app-accent'

function plural(n: number, singular: string, pluralForm: string): string {
  return `${n} ${n === 1 ? singular : pluralForm}`
}

/**
 * Archive actions on a Collection detail page (ADR 0015): the selected rows, the Unplaced containers,
 * or every Container in the Collection, each after a preview. Members and Admins only.
 */
export default function CollectionBulkArchiveActions({
  collection,
  containerCount,
  unplacedCount = 0,
  selectedContainerIds = [],
  onArchived,
}: Props) {
  const { canWrite } = useUser()
  const toast = useToast()
  const [pending, setPending] = useState<Pending | null>(null)

  if (!canWrite || containerCount === 0) return null

  const collectionLabel = `${COLLECTION_TYPE_LABELS[collection.type]} ${collection.name}`
  const collectionRef = { type: collection.type, id: collection.id }
  const offerUnplaced = collection.type !== 'sheet' && unplacedCount > 0

  const archived = (result: BulkArchiveResult) => {
    toast.success(`Archived ${plural(result.archivedCount, 'container', 'containers')}`)
    onArchived?.(result)
  }

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Archive containers">
      {selectedContainerIds.length > 0 && (
        <button
          type="button"
          className={BUTTON_CLASS}
          onClick={() =>
            setPending({
              selection: { kind: 'containers', containerIds: [...selectedContainerIds] },
              scopeLabel: `${plural(selectedContainerIds.length, 'selected container', 'selected containers')} on ${collectionLabel}`,
            })
          }
        >
          Archive selected ({selectedContainerIds.length})…
        </button>
      )}
      {offerUnplaced && (
        <button
          type="button"
          className={BUTTON_CLASS}
          onClick={() =>
            setPending({
              selection: { kind: 'collection', collection: { ...collectionRef, scope: 'unplaced' } },
              scopeLabel: `Unplaced containers on ${collectionLabel}`,
            })
          }
        >
          Archive Unplaced ({unplacedCount})…
        </button>
      )}
      <button
        type="button"
        className={BUTTON_CLASS}
        onClick={() =>
          setPending({
            selection: { kind: 'collection', collection: { ...collectionRef, scope: 'all' } },
            scopeLabel: `Every container on ${collectionLabel}`,
          })
        }
      >
        Archive all containers…
      </button>
      {pending && (
        <BulkContainerArchiveModal
          isOpen
          onClose={() => setPending(null)}
          selection={pending.selection}
          scopeLabel={pending.scopeLabel}
          onArchived={archived}
        />
      )}
    </div>
  )
}
