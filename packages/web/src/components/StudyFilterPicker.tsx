import { useEffect, useState } from 'react'
import { useStudies } from '../hooks/useStudies'
import { Button, Modal, SectionMessage, SkeletonList, getQueryErrorMessage } from '../ui'

const PICKER_PAGE_SIZE = 20

export interface SelectedStudyOption {
  id: number
  shortCode: string
  title: string
}

export interface StudyFilterPickerProps {
  id: string
  value: SelectedStudyOption | null
  onChange: (study: SelectedStudyOption | null) => void
}

/**
 * Searchable, paged Study filter picker using TanStack Query (`useStudies`) and `ui/Modal`.
 * Loads Studies on demand when opened and shows inline `SectionMessage` errors with retry (ADR 0001).
 */
export default function StudyFilterPicker({ id, value, onChange }: StudyFilterPickerProps) {
  const [open, setOpen] = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const [searchApplied, setSearchApplied] = useState('')
  const [page, setPage] = useState(1)

  useEffect(() => {
    if (!open) return
    const trimmed = searchInput.trim()
    if (trimmed === searchApplied) return
    const timer = setTimeout(() => {
      setSearchApplied(trimmed)
      setPage(1)
    }, 150)
    return () => clearTimeout(timer)
  }, [open, searchInput, searchApplied])

  const studiesQuery = useStudies(
    searchApplied || undefined,
    { page, limit: PICKER_PAGE_SIZE },
    { enabled: open },
  )

  const studies = studiesQuery.data?.studies ?? []
  const pagination = studiesQuery.data?.pagination
  const totalPages = pagination?.totalPages ?? 1
  const currentPage = pagination?.page ?? page

  const handleOpen = () => {
    setSearchInput('')
    setSearchApplied('')
    setPage(1)
    setOpen(true)
  }

  const handleSelect = (study: SelectedStudyOption | null) => {
    onChange(study)
    setOpen(false)
  }

  return (
    <div className="relative">
      <button
        id={id}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={handleOpen}
        className={`w-full form-input text-left flex items-center justify-between gap-2 ${value ? 'pr-8' : ''}`}
      >
        {value ? (
          <span className="block truncate text-[rgb(var(--app-text))]">
            {value.shortCode} ({value.title})
          </span>
        ) : (
          <span className="block truncate text-[rgb(var(--app-text-muted))]">All Studies</span>
        )}
      </button>

      {value && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onChange(null)
          }}
          aria-label="Clear Study filter"
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-[rgb(var(--app-text-muted))] hover:text-[rgb(var(--app-text))]"
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      )}

      <Modal
        isOpen={open}
        onClose={() => setOpen(false)}
        title="Select Study"
        size="lg"
        layout="centered"
      >
        <div className="space-y-4">
          <div>
            <label htmlFor={`${id}-search`} className="sr-only">
              Search Studies
            </label>
            <input
              id={`${id}-search`}
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search by title or short code…"
              className="w-full form-input"
              autoFocus
            />
          </div>

          <div className="rounded-lg border border-[rgb(var(--app-border))] bg-[rgb(var(--app-card))] max-h-80 overflow-y-auto">
            {studiesQuery.isPending ? (
              <div className="p-4">
                <SkeletonList count={4} itemHeight="h-10" />
              </div>
            ) : studiesQuery.isError ? (
              <div className="p-4 text-center space-y-2">
                <SectionMessage
                  message={getQueryErrorMessage(studiesQuery.error, 'Failed to load Studies')}
                  variant="error"
                />
                <Button variant="secondary" onClick={() => void studiesQuery.refetch()}>
                  Retry
                </Button>
              </div>
            ) : (
              <ul className="divide-y divide-[rgb(var(--app-border))]">
                {(page === 1 && !searchApplied) || value !== null ? (
                  <li>
                    <button
                      type="button"
                      onClick={() => handleSelect(null)}
                      className={`w-full px-4 py-3 text-left hover:bg-[rgb(var(--app-surface))] focus:outline-none focus:bg-[rgb(var(--app-surface))] ${
                        value === null ? 'bg-[rgb(var(--app-surface))] font-medium' : ''
                      }`}
                    >
                      <p className="text-sm text-[rgb(var(--app-text))]">All Studies</p>
                      <p className="text-xs text-[rgb(var(--app-text-muted))]">
                        Show Activity across every Study
                      </p>
                    </button>
                  </li>
                ) : null}

                {studies.length === 0 ? (
                  <li className="p-4 text-sm text-[rgb(var(--app-text-muted))]">
                    {searchApplied ? 'No Studies match your search.' : 'No Studies found.'}
                  </li>
                ) : (
                  studies.map((study) => {
                    const isSelected = value?.id === study.id
                    return (
                      <li key={study.id}>
                        <button
                          type="button"
                          onClick={() =>
                            handleSelect({
                              id: study.id,
                              shortCode: study.shortCode,
                              title: study.title,
                            })
                          }
                          className={`w-full px-4 py-3 text-left hover:bg-[rgb(var(--app-surface))] focus:outline-none focus:bg-[rgb(var(--app-surface))] ${
                            isSelected ? 'bg-[rgb(var(--app-surface))]' : ''
                          }`}
                        >
                          <p className="text-sm font-medium text-[rgb(var(--app-text))]">
                            {study.title}
                          </p>
                          <p className="text-xs text-[rgb(var(--app-text-muted))]">
                            {study.shortCode}
                            {study.leadPerson ? ` · ${study.leadPerson}` : ''}
                          </p>
                        </button>
                      </li>
                    )
                  })
                )}
              </ul>
            )}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between gap-2 text-xs text-[rgb(var(--app-text-muted))]">
              <span>
                Page {currentPage} of {totalPages}
                {pagination ? ` (${pagination.total.toLocaleString()} Studies)` : ''}
              </span>
              <div className="flex items-center gap-2">
                <Button
                  variant="secondary"
                  disabled={page <= 1 || studiesQuery.isFetching}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-2.5 py-1 text-xs"
                >
                  Previous
                </Button>
                <Button
                  variant="secondary"
                  disabled={page >= totalPages || studiesQuery.isFetching}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="px-2.5 py-1 text-xs"
                >
                  Next
                </Button>
              </div>
            </div>
          )}
        </div>
      </Modal>
    </div>
  )
}
