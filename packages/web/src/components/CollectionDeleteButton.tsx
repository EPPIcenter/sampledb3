import { useUser } from '../contexts/UserContext'

type Props = {
  onClick: () => void
  /** True when the Collection holds no items (containers or sheets), so members may delete it. */
  isEmpty?: boolean
}

/**
 * Trigger for deleting a Collection. Admins may delete any Collection (with contents or empty);
 * members may delete an empty Collection; viewers see nothing (CONTEXT.md, Roles).
 */
export default function CollectionDeleteButton({ onClick, isEmpty = false }: Props) {
  const { isAdmin, canWrite } = useUser()
  if (!isAdmin && !(canWrite && isEmpty)) return null
  return (
    <button
      type="button"
      onClick={onClick}
      className="shrink-0 px-3 py-1.5 text-sm rounded border text-app-danger-text border-app-trend-down/50 hover:bg-app-trend-down/10"
    >
      Delete collection…
    </button>
  )
}
