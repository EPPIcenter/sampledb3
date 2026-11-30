import { useState, useEffect, useRef } from 'react'
import { containerQuantityBoundsError } from '@sampledb/contract'
import { tagsApi } from '../lib/api/reference-data';
import type { Tag } from '../lib/api/reference-data';
import { settingsApi } from '../lib/api/settings';
import type { Unit } from '../lib/api/types';
import type { ContainerUpdate } from '../lib/api/containers'
import { useUpdateContainer } from '../hooks/useContainers'
import { useHotkey, useModifierHotkey } from '../hooks/useHotkey'
import { Modal } from '../ui'

interface ContainerEditModalProps {
  isOpen: boolean
  onClose: () => void
  container: {
    id: number
    comment?: string | null
    remainingQuantity?: number
    /** Upper bound for remaining quantity. */
    totalQuantity?: number
    tags?: Array<{ id: number; name: string }>
    unit?: { id: number; symbol: string }
    containerType?: string
    /** Tube barcode; editable for micronix_tube and cryovial_tube */
    barcode?: string | null
    /** Paper sublabel; editable for paper */
    sublabel?: string | null
  }
  onSuccess: () => void
}

type ContainerForEdit = ContainerEditModalProps['container']

function canEditBarcode(containerType: string | undefined): boolean {
  return containerType === 'micronix_tube' || containerType === 'cryovial_tube'
}

function errorMessageOf(err: unknown): string {
  if (err && typeof err === 'object' && 'response' in err) {
    const message = (err as { response?: { data?: { error?: unknown } } }).response?.data?.error
    if (typeof message === 'string' && message.length > 0) return message
  }
  return err instanceof Error && err.message ? err.message : 'Failed to update container'
}

function ContainerEditModalForm({
  container,
  onClose,
  onSuccess,
}: {
  container: ContainerForEdit
  onClose: () => void
  onSuccess: () => void
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [availableTags, setAvailableTags] = useState<Tag[]>([])
  const [availableUnits, setAvailableUnits] = useState<Unit[]>([])
  const [loadingTags, setLoadingTags] = useState(false)
  const [loadingUnits, setLoadingUnits] = useState(false)
  const formRef = useRef<HTMLFormElement>(null)
  const updateContainer = useUpdateContainer()

  const [formData, setFormData] = useState({
    comment: container.comment || '',
    remainingQuantity: container.remainingQuantity?.toString() || '',
    unitId: container.unit?.id || undefined,
    tagIds: container.tags?.map(t => t.id) || [],
    barcode: container.barcode ?? '',
    sublabel: container.sublabel ?? '',
  })

  // Load tags and units when form mounts (key={container.id} resets form per container)
  useEffect(() => {
    loadTags()
    if (container.containerType) {
      loadUnits(container.containerType)
    }
  }, [container.id, container.containerType])

  const loadTags = async () => {
    try {
      setLoadingTags(true)
      const response = await tagsApi.list()
      setAvailableTags(response.data)
    } catch (err: any) {
      console.error('Failed to load tags:', err)
      // Don't block form if tags fail to load
    } finally {
      setLoadingTags(false)
    }
  }

  const loadUnits = async (containerType: string) => {
    try {
      setLoadingUnits(true)
      const response = await settingsApi.getContainerTypeUnits(containerType)
      setAvailableUnits(response.units)
    } catch (err: any) {
      console.error('Failed to load units:', err)
      // Don't block form if units fail to load
    } finally {
      setLoadingUnits(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setLoading(true)
    setError(null)

    try {
      const updateData: ContainerUpdate = {}

      // Only include fields that have changed
      if (formData.comment !== (container.comment || '')) {
        // Send '' rather than undefined, which JSON drops, so clearing the comment is saved.
        updateData.comment = formData.comment
      }

      // Check if remainingQuantity changed
      const currentQuantity = container.remainingQuantity?.toString() || ''
      if (formData.remainingQuantity !== currentQuantity) {
        if (formData.remainingQuantity === '') {
          // Empty string - don't update (keep current value)
        } else {
          const quantity = parseFloat(formData.remainingQuantity)
          if (isNaN(quantity)) {
            throw new Error('Remaining quantity must be a number')
          }
          const boundsError = containerQuantityBoundsError({ totalQuantity: container.totalQuantity, remainingQuantity: quantity })
          if (boundsError) {
            throw new Error(boundsError)
          }
          updateData.remainingQuantity = quantity
        }
      }

      // Check if unit changed
      if (formData.unitId !== undefined && formData.unitId !== container.unit?.id) {
        updateData.unitId = formData.unitId
      }

      // Check if tags changed
      const currentTagIds = container.tags?.map(t => t.id).sort() || []
      const newTagIds = [...formData.tagIds].sort()
      const tagsChanged = 
        currentTagIds.length !== newTagIds.length ||
        currentTagIds.some((id, idx) => id !== newTagIds[idx])

      if (tagsChanged) {
        updateData.tagIds = formData.tagIds
      }

      if (canEditBarcode(container.containerType)) {
        const t = formData.barcode.trim()
        const previous = (container.barcode && container.barcode.trim()) || null
        if (container.containerType === 'micronix_tube') {
          if (t.length === 0) {
            throw new Error('Barcode is required for this container type')
          }
          if (t !== (container.barcode ?? '').trim()) {
            updateData.barcode = t
          }
        } else {
          const next = t.length > 0 ? t : null
          if (next !== previous) {
            updateData.barcode = next
          }
        }
      }

      if (container.containerType === 'paper') {
        const t = formData.sublabel.trim()
        const next = t.length > 0 ? t : null
        const previous = container.sublabel?.trim() || null
        if (next !== previous) {
          updateData.sublabel = next
        }
      }

      // Only send request if there are changes
      if (Object.keys(updateData).length === 0) {
        onClose()
        return
      }

      await updateContainer.mutateAsync({ id: container.id, data: updateData })

      onSuccess()
      onClose()
    } catch (err: unknown) {
      setError(errorMessageOf(err))
    } finally {
      setLoading(false)
    }
  }

  // Cmd/Ctrl+Enter to submit
  useModifierHotkey('enter', (e) => {
    if (!loading && formRef.current) {
      e.preventDefault()
      formRef.current.requestSubmit()
    }
  }, { preventDefault: true, enableOnFormTags: true })

  // Escape to close (only when not loading)
  useHotkey('escape', () => {
    if (!loading) {
      onClose()
    }
  }, { enableOnFormTags: true })

  return (
        <div className="w-full">
          <div className="bg-app-card px-4 pt-5 pb-4 sm:p-6 sm:pb-4">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-xl font-semibold text-app-text">Edit Container</h2>
              <button
                type="button"
                onClick={onClose}
                disabled={loading}
                aria-label="Close"
                className="text-app-text-muted hover:text-app-text focus:outline-none disabled:opacity-50"
              >
                <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {error && (
              <div className="mb-4 bg-app-trend-down/10 border border-app-trend-down text-app-danger-text px-4 py-3 rounded">
                {error}
              </div>
            )}

            {/* noValidate: the quantity bounds message comes from the shared rule, not the browser. */}
            <form ref={formRef} onSubmit={handleSubmit} noValidate className="space-y-4">
              {canEditBarcode(container.containerType) && (
                <div>
                  <label htmlFor="barcode" className="block text-sm font-medium text-app-text mb-1">
                    Barcode
                    {container.containerType === 'micronix_tube' && (
                      <span className="text-app-danger-text text-xs font-normal ml-1">(required)</span>
                    )}
                  </label>
                  <input
                    type="text"
                    id="barcode"
                    value={formData.barcode}
                    onChange={(e) => setFormData({ ...formData, barcode: e.target.value })}
                    className="w-full px-3 py-2 border border-app-border rounded-md shadow-sm font-mono focus:ring-app-accent focus:border-app-accent"
                    disabled={loading}
                    autoComplete="off"
                    placeholder="Scan or type barcode"
                  />
                  <p className="mt-1 text-xs text-app-text-muted">To change grid position, use Move containers in the app menu.</p>
                </div>
              )}

              {container.containerType === 'paper' && (
                <div>
                  <label htmlFor="sublabel" className="block text-sm font-medium text-app-text mb-1">
                    Sublabel
                  </label>
                  <input
                    type="text"
                    id="sublabel"
                    value={formData.sublabel}
                    onChange={(e) => setFormData({ ...formData, sublabel: e.target.value })}
                    className="w-full px-3 py-2 border border-app-border rounded-md shadow-sm font-mono focus:ring-app-accent focus:border-app-accent"
                    disabled={loading}
                    autoComplete="off"
                    placeholder="Spot identifier on the sheet"
                  />
                  <p className="mt-1 text-xs text-app-text-muted">To move it to another sheet, use Move Papers in the app menu.</p>
                </div>
              )}

              {/* Unit */}
              {container.containerType && (
                <div>
                  <label htmlFor="unitId" className="block text-sm font-medium text-app-text mb-1">
                    Unit
                  </label>
                  {loadingUnits ? (
                    <div className="text-sm text-app-text-muted py-2">Loading units...</div>
                  ) : (
                    <select
                      id="unitId"
                      value={formData.unitId || ''}
                      onChange={(e) => setFormData({ ...formData, unitId: e.target.value ? parseInt(e.target.value) : undefined })}
                      className="w-full px-3 py-2 border border-app-border rounded-md shadow-sm focus:ring-app-accent focus:border-app-accent"
                      disabled={loading}
                    >
                      <option value="">Select unit...</option>
                      {availableUnits.map((unit) => (
                        <option key={unit.id} value={unit.id}>
                          {unit.symbol} ({unit.name})
                        </option>
                      ))}
                    </select>
                  )}
                  <p className="mt-1 text-xs text-app-text-muted">
                    Change the unit type for this container
                  </p>
                </div>
              )}

              {/* Remaining Quantity */}
              <div>
                <label htmlFor="remainingQuantity" className="block text-sm font-medium text-app-text mb-1">
                  Remaining Quantity
                  {container.unit && (
                    <span className="text-app-text-muted font-normal ml-1">({container.unit.symbol})</span>
                  )}
                </label>
                <input
                  type="number"
                  id="remainingQuantity"
                  step="0.01"
                  min="0"
                  max={container.totalQuantity}
                  value={formData.remainingQuantity}
                  onChange={(e) => setFormData({ ...formData, remainingQuantity: e.target.value })}
                  className="w-full px-3 py-2 border border-app-border rounded-md shadow-sm focus:ring-app-accent focus:border-app-accent"
                  disabled={loading}
                />
                <p className="mt-1 text-xs text-app-text-muted">
                  {container.totalQuantity != null
                    ? `Between 0 and the total quantity, ${container.totalQuantity}`
                    : 'Update the remaining quantity for this container'}
                </p>
              </div>

              {/* Comment */}
              <div>
                <label htmlFor="comment" className="block text-sm font-medium text-app-text mb-1">
                  Comment
                </label>
                <textarea
                  id="comment"
                  rows={4}
                  value={formData.comment}
                  onChange={(e) => setFormData({ ...formData, comment: e.target.value })}
                  className="w-full px-3 py-2 border border-app-border rounded-md shadow-sm focus:ring-app-accent focus:border-app-accent"
                  disabled={loading}
                  placeholder="Add a comment or notes about this container..."
                />
              </div>

              {/* Tags */}
              <div>
                <label htmlFor="tags" className="block text-sm font-medium text-app-text mb-1">
                  Tags
                </label>
                {loadingTags ? (
                  <div className="text-sm text-app-text-muted py-2">Loading tags...</div>
                ) : (
                  <div className="space-y-2 max-h-48 overflow-y-auto border border-app-border rounded-md p-3">
                    {availableTags.length === 0 ? (
                      <p className="text-sm text-app-text-muted">No tags available. Create tags in Reference Data.</p>
                    ) : (
                      availableTags.map((tag) => (
                        <label key={tag.id} className="flex items-center space-x-2 cursor-pointer hover:bg-app-surface p-2 rounded">
                          <input
                            type="checkbox"
                            checked={formData.tagIds.includes(tag.id)}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setFormData({
                                  ...formData,
                                  tagIds: [...formData.tagIds, tag.id],
                                })
                              } else {
                                setFormData({
                                  ...formData,
                                  tagIds: formData.tagIds.filter(id => id !== tag.id),
                                })
                              }
                            }}
                            disabled={loading}
                            className="rounded border-app-border text-app-accent focus:ring-app-accent"
                          />
                          <span className="text-sm text-app-text">{tag.name}</span>
                        </label>
                      ))
                    )}
                  </div>
                )}
              </div>

              {/* Form Actions */}
              <div className="flex justify-end gap-3 pt-4 border-t border-app-border">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={loading}
                  className="px-4 py-2 text-sm font-medium text-app-text bg-app-card border border-app-border rounded-md hover:bg-app-surface focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-app-accent disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="px-4 py-2 text-sm font-medium text-app-on-accent bg-app-accent border border-transparent rounded-md hover:bg-app-accent-hover focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-app-accent disabled:opacity-50"
                >
                  {loading ? (
                    <span className="flex items-center gap-2">
                      <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                      </svg>
                      Saving...
                    </span>
                  ) : (
                    'Save Changes'
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
  )
}

export default function ContainerEditModal({
  isOpen,
  onClose,
  container,
  onSuccess,
}: ContainerEditModalProps) {
  return (
    <Modal isOpen={isOpen} onClose={onClose} showCloseButton={false} ariaLabel="Edit Container" size="sm" contentClassName="p-0 sm:p-0">
      <ContainerEditModalForm
        key={container.id}
        container={container}
        onClose={onClose}
        onSuccess={onSuccess}
      />
    </Modal>
  )
}
