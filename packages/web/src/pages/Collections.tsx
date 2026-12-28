import { useState, useMemo, useCallback, useRef } from 'react'
import { Tabs } from '@eppicenter/ui/react'
import { Link, useSearchParams, useNavigate } from 'react-router-dom'
import DataTable, { Column } from '../components/DataTable'
import CollectionEditModal from '../components/CollectionEditModal'
import EmptyCollectionDeleteDialog from '../components/EmptyCollectionDeleteDialog'
import { useUser } from '../contexts/UserContext'
import {
  filterCollections,
  getCollectionKindLabel,
  type CollectionListItem,
  type CollectionTypeFilter,
} from '../lib/collections-browse'
import { useAllCollections } from '../hooks/useCollections'
import { useFocusSearchOnSlash } from '../hooks/useHotkey'
import { AsyncPresentation, EmptyState, PageError, fromQuery, getQueryErrorMessage } from '../ui'
import '../styles/subject-specimen.css'
import { EMPTY_LIST } from '../lib/empty-list'

const PAGE_SIZE = 50
const TYPE_TABS: { value: CollectionTypeFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'micronix_plate', label: 'Micronix Plates' },
  { value: 'cryovial_box', label: 'Cryovial Boxes' },
  { value: 'box', label: 'Boxes' },
  { value: 'bag', label: 'Bags' },
]

function getCollectionDetailUrl(c: CollectionListItem): string {
  switch (c.type) {
    case 'micronix_plate':
      return `/collections/micronix-plates/${c.id}`
    case 'cryovial_box':
      return `/collections/cryovial-boxes/${c.id}`
    case 'box':
      return `/collections/boxes/${c.id}`
    case 'bag':
      return `/collections/bags/${c.id}`
    default:
      return '#'
  }
}

function getTypeLabel(type: CollectionListItem['type']): string {
  const tab = TYPE_TABS.find((t) => t.value === type)
  return tab?.label ?? type
}

function getCollectionRowKey(row: CollectionListItem): string {
  return `${row.type}:${row.id}`
}

export default function Collections() {
  const navigate = useNavigate()
  const { canWrite } = useUser()
  const [searchParams, setSearchParams] = useSearchParams()
  const tabFromUrl = (searchParams.get('tab') as CollectionTypeFilter | null) ?? 'all'
  const emptyOnly = searchParams.get('empty') === '1'
  const [page, setPage] = useState(1)
  const [collectionToDelete, setCollectionToDelete] = useState<CollectionListItem | null>(null)
  const [collectionToEdit, setCollectionToEdit] = useState<CollectionListItem | null>(null)
  const prevTabRef = useRef(tabFromUrl)
  const prevEmptyRef = useRef(emptyOnly)

  // Reset page when tab or empty-only filter changes (e.g. back/forward or toggle); URL is source of truth
  if (prevTabRef.current !== tabFromUrl || prevEmptyRef.current !== emptyOnly) {
    prevTabRef.current = tabFromUrl
    prevEmptyRef.current = emptyOnly
    setPage(1)
  }

  const setTypeTab = useCallback(
    (tab: CollectionTypeFilter) => {
      setPage(1)
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev)
        if (tab === 'all') {
          next.delete('tab')
        } else {
          next.set('tab', tab)
        }
        return next
      })
    },
    [setSearchParams]
  )

  const setEmptyOnly = useCallback(
    (checked: boolean) => {
      setPage(1)
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev)
        if (checked) {
          next.set('empty', '1')
        } else {
          next.delete('empty')
        }
        return next
      })
    },
    [setSearchParams]
  )

  const collectionsQuery = useAllCollections()
  const collections = collectionsQuery.data ?? EMPTY_LIST
  const listStatus = fromQuery(collectionsQuery, {
    isEmpty: collectionsQuery.isSuccess && collections.length === 0,
  })
  const listErrorMessage = getQueryErrorMessage(
    collectionsQuery.error,
    'Failed to load collections'
  )

  const [search, setSearch] = useState('')
  const searchInputRef = useRef<HTMLInputElement>(null)
  useFocusSearchOnSlash(searchInputRef)

  const filteredCollections = useMemo(
    () => filterCollections(collections, search, tabFromUrl, { emptyOnly }),
    [collections, search, tabFromUrl, emptyOnly]
  )
  const totalPages = Math.max(1, Math.ceil(filteredCollections.length / PAGE_SIZE))
  const effectivePage = Math.min(page, totalPages)

  const columns: Column<CollectionListItem>[] = [
    {
      key: 'name',
      label: 'Name',
      sortType: 'text',
      render: (_, row) => (
        <Link to={getCollectionDetailUrl(row)} className="dashboard-link font-medium hover:underline">
          {row.name}
        </Link>
      ),
    },
    {
      key: 'type',
      label: 'Type',
      sortType: 'text',
      render: (_, row) => getTypeLabel(row.type),
    },
    {
      key: 'barcode',
      label: 'Barcode',
      render: (value) => (value ? String(value) : '—'),
    },
    {
      key: 'location',
      label: 'Location',
      render: (_, row) => row.location?.path ?? '—',
    },
    {
      key: 'itemCount',
      label: 'Items',
      sortType: 'number',
      render: (value) => (typeof value === 'number' ? value : '—'),
    },
    ...(canWrite
      ? [
          {
            key: 'actions',
            label: 'Actions',
            render: (_: unknown, row: CollectionListItem) => (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    setCollectionToEdit(row)
                  }}
                  aria-label={`Edit ${getCollectionKindLabel(row.type)} ${row.name}`}
                  className="px-2 py-1 text-xs rounded border border-app-border hover:bg-app-surface"
                >
                  Edit
                </button>
                {row.itemCount === 0 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      setCollectionToDelete(row)
                    }}
                    aria-label={`Delete ${getCollectionKindLabel(row.type)} ${row.name}`}
                    className="px-2 py-1 text-xs rounded border text-app-danger-text border-app-trend-down/50 hover:bg-app-trend-down/10"
                  >
                    Delete
                  </button>
                )}
              </div>
            ),
          } satisfies Column<CollectionListItem>,
        ]
      : []),
  ]

  const emptyMessage =
    search.trim() || tabFromUrl !== 'all'
      ? 'No collections match your search.'
      : emptyOnly
        ? 'No empty collections found.'
        : 'No collections in the system.'

  return (
    <div className="subject-specimen-page">
      <div className="container mx-auto px-4 py-8 relative z-[1]">
        <div className="subject-specimen-reveal subject-specimen-reveal-1 mb-6">
          <h1 className="text-3xl font-bold">Collections</h1>
          <p className="mt-1 text-sm" style={{ color: 'rgb(var(--app-text-muted))' }}>
            Browse and search plates, boxes, and bags. Use the search box to find by name, barcode, or location.
          </p>
        </div>

        <div className="dashboard-card rounded-xl overflow-hidden subject-specimen-reveal subject-specimen-reveal-3">
          <Tabs
            className="px-4 pt-2"
            label="Collection types"
            value={tabFromUrl}
            onChange={setTypeTab}
            tabs={TYPE_TABS}
          />

          <div className="p-4">
            <div className="mb-4 flex flex-wrap items-center gap-4">
              <div className="flex-1 min-w-[16rem] max-w-md">
                <label htmlFor="collections-search" className="sr-only">
                  Search by name, barcode, or location
                </label>
                <div className="relative">
                  <div
                    className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none"
                    style={{ color: 'rgb(var(--app-text-muted))' }}
                  >
                    <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                    </svg>
                  </div>
                  <input
                    id="collections-search"
                    ref={searchInputRef}
                    type="search"
                    placeholder="Search by name, barcode, or location"
                    className="block w-full pl-10 pr-3 py-2 border rounded-lg text-sm"
                    style={{ borderColor: 'rgb(var(--app-border))' }}
                    value={search}
                    onChange={(e) => {
                      setSearch(e.target.value)
                      setPage(1)
                    }}
                  />
                </div>
              </div>
              <label className="inline-flex items-center gap-2 text-sm cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={emptyOnly}
                  onChange={(e) => setEmptyOnly(e.target.checked)}
                />
                <span>Empty only</span>
              </label>
            </div>

            <AsyncPresentation
              status={listStatus}
              loadingFallback={
                <DataTable
                  data={[]}
                  columns={columns}
                  loading
                  density="compact"
                  emptyMessage={emptyMessage}
                />
              }
              errorFallback={
                <PageError
                  message={listErrorMessage}
                  onRetry={() => void collectionsQuery.refetch()}
                />
              }
              emptyFallback={
                <EmptyState title="No collections" description={emptyMessage} />
              }
            >
              <DataTable
                key={tabFromUrl}
                data={filteredCollections}
                columns={columns}
                getRowKey={getCollectionRowKey}
                loading={false}
                density="compact"
                onRowClick={(row) => navigate(getCollectionDetailUrl(row))}
                emptyMessage={emptyMessage}
                pagination={{
                  page: effectivePage,
                  pageSize: PAGE_SIZE,
                  onPageChange: setPage,
                  showPagination: true,
                }}
              />
            </AsyncPresentation>
          </div>
        </div>

        {listStatus === 'ready' && filteredCollections.length > 0 && (
          <p className="mt-2 text-sm subject-specimen-reveal subject-specimen-reveal-4" style={{ color: 'rgb(var(--app-text-muted))' }}>
            Showing {Math.min((effectivePage - 1) * PAGE_SIZE + 1, filteredCollections.length)}–
            {Math.min(effectivePage * PAGE_SIZE, filteredCollections.length)} of {filteredCollections.length} collections
            {filteredCollections.length < collections.length && ' (filtered)'}.
          </p>
        )}
      </div>
      {collectionToEdit && (
        <CollectionEditModal
          isOpen
          onClose={() => setCollectionToEdit(null)}
          collection={collectionToEdit}
        />
      )}
      {collectionToDelete && (
        <EmptyCollectionDeleteDialog
          isOpen
          onClose={() => setCollectionToDelete(null)}
          collectionType={collectionToDelete.type}
          id={collectionToDelete.id}
          collectionName={collectionToDelete.name}
          kindLabel={getCollectionKindLabel(collectionToDelete.type)}
          onDeleted={() => {
            setCollectionToDelete(null)
            // Restore focus to the search box since the deleted row's button is gone.
            requestAnimationFrame(() => searchInputRef.current?.focus())
          }}
        />
      )}
    </div>
  )
}
