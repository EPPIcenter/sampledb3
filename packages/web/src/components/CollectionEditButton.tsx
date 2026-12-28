import { useState } from 'react'
import { useUser } from '../contexts/UserContext'
import CollectionEditModal, { type EditableCollection } from './CollectionEditModal'

/**
 * Edit control on a Collection detail page. Renaming a Collection is an ordinary edit, so members and
 * admins see it whether or not the Collection is empty; viewers see nothing (CONTEXT.md, Roles).
 */
export default function CollectionEditButton({ collection }: { collection: EditableCollection }) {
  const { canWrite } = useUser()
  const [open, setOpen] = useState(false)
  if (!canWrite) return null
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="shrink-0 px-3 py-1.5 text-sm rounded border border-app-border bg-app-card hover:bg-app-surface focus:outline-none focus:ring-2 focus:ring-app-accent"
      >
        Edit…
      </button>
      {open && <CollectionEditModal isOpen onClose={() => setOpen(false)} collection={collection} />}
    </>
  )
}
