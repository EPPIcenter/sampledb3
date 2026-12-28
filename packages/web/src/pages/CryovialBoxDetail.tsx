import { useEffect, useMemo, useState } from 'react'
import { useParams, useNavigate, useSearchParams } from 'react-router-dom'
import EntityBreadcrumbs from '../components/EntityBreadcrumbs'
import OffSiteBadge from '../components/OffSiteBadge'
import RecordAuthorship from '../components/RecordAuthorship'
import RecordHistoryPanel from '../components/RecordHistoryPanel'
import CollectionGrid from '../components/CollectionGrid'
import CollectionTableWithExport from '../components/CollectionTableWithExport'
import { useCryovialBox } from '../hooks/useCollections'
import { DetailPageSkeleton, PageError, fromQuery, getQueryErrorMessage } from '../ui'
import {
  COLLECTION_GRID_TABLE_COLUMNS,
  COLLECTION_GRID_TABLE_ROW_KEYS,
  buildCollectionTableRow,
  getTableColumnsFromExportConfig,
  type CollectionTableEntry,
} from '../lib/collection-table-columns'
import { useTableViewConfigurations } from '../hooks/useTableViewConfigurations'
import { Link } from 'react-router-dom'
import CollectionDeleteDialog from '../components/CollectionDeleteDialog'
import EmptyCollectionDeleteDialog from '../components/EmptyCollectionDeleteDialog'
import UnplacedContainersSection from '../components/UnplacedContainersSection'
import { gridAxes } from '@sampledb/contract'
import CollectionDeleteButton from '../components/CollectionDeleteButton'
import CollectionEditButton from '../components/CollectionEditButton'
import CollectionBulkArchiveActions from '../components/CollectionBulkArchiveActions'
import { useUser } from '../contexts/UserContext'
import { getCollectionKindLabel } from '../lib/collections-browse'
import '../styles/storage.css'

export default function CryovialBoxDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const boxId = id != null ? parseInt(id, 10) : NaN
  const dataQuery = useCryovialBox(boxId)
  const data = dataQuery.data ?? null
  const detailStatus = fromQuery(dataQuery)
  const [viewMode, setViewMode] = useState<'grid' | 'table'>('grid')
  const [deleteMode, setDeleteMode] = useState<'empty' | 'cascade' | null>(null)
  const { canWrite } = useUser()
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(() => new Set())
  const {
    configurations: viewConfigurations,
    selectedConfigId,
    setSelectedConfigId,
    loading: loadingConfigs,
  } = useTableViewConfigurations()

  // Get target position from URL query params
  const targetPosition = searchParams.get('position')

  // Scroll to highlighted container when page loads
  useEffect(() => {
    if (targetPosition && data?.positions) {
      // Small delay to ensure DOM is rendered
      setTimeout(() => {
        const highlightedElement = document.querySelector('[data-highlighted-position="true"]')
        if (highlightedElement) {
          highlightedElement.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      }, 100)
    }
  }, [targetPosition, data])

  // The grid always shows the whole box (rows A–J, columns 1–10), whatever it holds.
  const layout = useMemo(
    () => {
      const { rows, columns } = gridAxes('cryovial_box')
      return { rows, cols: columns.map((column) => String(column)) }
    },
    [],
  )

  const legend = useMemo(() => {
    if (!data?.positions) return { tags: [] as string[], statuses: [] as string[] }
    const values = Object.values<any[]>(data.positions)
    const tagLabels = new Set<string>()
    const statusLabels = new Set<string>()
    values.forEach((entries) => {
      entries.forEach((entry: any) => {
        const container = entry?.container
        if (container?.tags?.length) {
          for (const tag of container.tags) {
            tagLabels.add(tag.name)
          }
        }
        if (container) {
          statusLabels.add(container.remainingQuantity > 0 ? 'In Use' : 'Exhausted')
        }
      })
    })
    return {
      tags: Array.from(tagLabels).sort(),
      statuses: Array.from(statusLabels).sort(),
    }
  }, [data])

  const { rows: tableRows, containerIds: tableContainerIds } = useMemo(() => {
    const containerIds: number[] = []
    if (!data?.positions) return { rows: [], containerIds }
    const positions = data.positions as Record<string, (CollectionTableEntry & { kind?: string; id: number })[]>
    const box = data.box
    const context = { collectionName: box.name, locationPath: box.locationPath ?? undefined }
    const rows: ReturnType<typeof buildCollectionTableRow>[] = []
    layout.rows.forEach((row) => {
      layout.cols.forEach((col) => {
        const key = `${row}${col.padStart(2, '0')}`
        const entries = positions[key] ?? []
        entries.forEach((entry) => {
          containerIds.push(entry.id)
          rows.push(
            buildCollectionTableRow({
              position: entry.position,
              barcode: entry.barcode,
              containerType: entry.kind ?? undefined,
              container: entry.container ?? undefined,
              context,
            })
          )
        })
      })
    })
    // Unplaced Containers follow the grid, labelled with their stored position.
    for (const entry of data.unplaced as Array<CollectionTableEntry & { kind?: string; id: number }>) {
      containerIds.push(entry.id)
      rows.push(
        buildCollectionTableRow({
          position: entry.position ?? '',
          barcode: entry.barcode,
          containerType: entry.kind ?? undefined,
          container: entry.container ?? undefined,
          context,
        })
      )
    }
    return { rows, containerIds }
  }, [data, layout])

  const tableColumns = useMemo(() => {
     
    if (viewMode !== 'table' || loadingConfigs || viewConfigurations.length === 0) {
      return COLLECTION_GRID_TABLE_COLUMNS
    }
    const config = viewConfigurations.find((c) => c.name === selectedConfigId)
    const configKeys = config?.columns ?? []
    const resolved = getTableColumnsFromExportConfig(configKeys, COLLECTION_GRID_TABLE_ROW_KEYS)
    return resolved.length > 0 ? resolved : COLLECTION_GRID_TABLE_COLUMNS
  }, [viewMode, loadingConfigs, viewConfigurations, selectedConfigId])

  if (detailStatus === 'loading') {
    return (
      <div className="storage-page">
        <div className="container mx-auto px-4 py-8 relative z-10">
          <DetailPageSkeleton sections={1} />
        </div>
      </div>
    )
  }

  if (detailStatus === 'error') {
    return (
      <div className="storage-page">
        <div className="container mx-auto px-4 py-8 relative z-10">
          <PageError
            title="Could not load cryovial box"
            message={getQueryErrorMessage(dataQuery.error, 'Failed to load cryovial box')}
            onRetry={() => void dataQuery.refetch()}
          />
        </div>
      </div>
    )
  }

  if (!data?.box) {
    return (
      <div className="storage-page">
        <div className="container mx-auto px-4 py-8 relative z-10">
          <div className="text-center py-8 text-app-danger-text">Cryovial box not found</div>
        </div>
      </div>
    )
  }

  const { box, positions, unplaced } = data
  const isEmpty =
    Object.values(positions).every((list) => list.length === 0) && unplaced.length === 0
  const selectedContainerIds = tableContainerIds.filter((id) => selectedIds.has(id))

  const breadcrumbItems = [
    { label: 'Locations', to: '/locations' },
    box.location?.id
      ? { label: box.locationPath, to: `/locations/${box.location.id}` }
      : undefined,
    { label: `Cryovial Box ${box.name}` },
  ].filter(Boolean) as Array<{ label: string; to?: string }>

  return (
    <div className="storage-page">
      <div className="container mx-auto px-4 py-8 relative z-10">
      <div className="mb-6 storage-reveal storage-reveal-1">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div>
        <EntityBreadcrumbs items={breadcrumbItems} />
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-3xl font-bold">
            Cryovial Box {box.name}
          </h1>
          <OffSiteBadge offSite={box.location?.effectiveIsExternal} />
        </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            <CollectionBulkArchiveActions
              collection={{ type: 'cryovial_box', id: box.id, name: String(box.name) }}
              containerCount={tableContainerIds.length}
              unplacedCount={unplaced.length}
              selectedContainerIds={viewMode === 'table' ? selectedContainerIds : []}
              onArchived={() => setSelectedIds(new Set())}
            />
            <CollectionEditButton
              collection={{ type: 'cryovial_box', id: box.id, name: String(box.name), barcode: box.barcode }}
            />
            <CollectionDeleteButton isEmpty={isEmpty} onClick={() => setDeleteMode(isEmpty ? 'empty' : 'cascade')} />
          </div>
        </div>
        {box.barcode && (
          <p className="mt-1 text-sm font-mono" style={{ color: 'rgb(var(--app-text-muted))' }}>Barcode: {box.barcode}</p>
        )}
        {box.locationPath && (
          <p className="mt-1 text-sm font-mono" style={{ color: 'rgb(var(--app-text-muted))' }}>{box.locationPath}</p>
        )}
        <RecordAuthorship
          created={box.created}
          lastUpdated={box.lastUpdated}
          createdByUser={box.createdByUser}
          updatedByUser={box.updatedByUser}
          className="mt-1"
        />
      </div>

      <div className="storage-card p-4 mb-6 storage-reveal storage-reveal-2">
          <div className="flex items-start justify-between mb-3 gap-4 flex-wrap">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-lg font-semibold storage-section-title">Box Layout</h2>
              <div className="flex rounded-md border border-app-border overflow-hidden" role="group" aria-label="View mode">
                <button
                  type="button"
                  onClick={() => setViewMode('grid')}
                  className={`px-2 py-1 text-xs font-medium ${viewMode === 'grid' ? 'bg-app-surface border-app-border' : 'bg-app-card hover:bg-app-surface'} border-r border-app-border`}
                  aria-pressed={viewMode === 'grid'}
                >
                  Grid
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('table')}
                  className={`px-2 py-1 text-xs font-medium ${viewMode === 'table' ? 'bg-app-surface border-app-border' : 'bg-app-card hover:bg-app-surface'}`}
                  aria-pressed={viewMode === 'table'}
                >
                  Table
                </button>
              </div>
              {viewMode === 'table' && (
                <div className="flex items-center gap-2">
                  <label htmlFor="cryovial-box-table-column-config" className="text-xs font-medium text-app-text-muted whitespace-nowrap">
                    Columns:
                  </label>
                  {loadingConfigs ? (
                    <span className="text-xs text-app-text-muted">Loading…</span>
                  ) : viewConfigurations.length === 0 ? (
                    <span className="text-xs text-app-text-muted">
                      <Link to="/settings?category=data-management&section=table-view-configurations" className="underline">
                        Add in Settings
                      </Link>
                    </span>
                  ) : (
                    <select
                      id="cryovial-box-table-column-config"
                      value={selectedConfigId}
                      onChange={(e) => setSelectedConfigId(e.target.value)}
                      className="text-xs border border-app-border rounded px-2 py-1 bg-app-card min-w-[140px]"
                      style={{ color: 'rgb(var(--app-text))' }}
                      aria-label="Column configuration for table view"
                    >
                      {viewConfigurations.map((config) => (
                        <option key={config.name} value={config.name}>
                          {config.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}
            </div>
            {((legend.tags.length > 0) || legend.statuses.length > 0) && viewMode === 'grid' && (
              <div className="flex flex-wrap items-center gap-3 text-[11px]" style={{ color: 'rgb(var(--app-text-muted))' }}>
                <span className="font-semibold" style={{ color: 'rgb(var(--app-text))' }}>Legend:</span>
                {legend.tags.map((name) => (
                  <span key={`tag-${name}`} className="inline-flex items-center gap-1">
                    <span className="inline-block w-2 h-2 rounded-full bg-app-text-muted" />
                    <span>{name}</span>
                  </span>
                ))}
                {legend.statuses.map((name) => (
                  <span key={`status-${name}`} className="inline-flex items-center gap-1">
                    <span
                      className={`inline-block w-2 h-2 rounded-full ${
                        name === 'In Use' ? 'bg-app-trend-up/100' : 'bg-app-trend-down/100'
                      }`}
                    />
                    <span>{name}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
          {viewMode === 'grid' && (
          <CollectionGrid
            theme="storage"
            rows={layout.rows}
            columns={layout.cols}
            getKey={(row, col) => `${row}${col.padStart(2, '0')}`}
            getCell={(row, col) => {
              const key = `${row}${col.padStart(2, '0')}`
              return (positions[key] as (typeof positions)[string] | undefined) ?? []
            }}
            renderCell={(value, coords) => {
              const entries: any[] = Array.isArray(value) ? value : value ? [value as any] : []
              if (entries.length === 0) {
                return (
                  <div className="h-16 w-16 mx-auto flex items-center justify-center rounded border border-dashed border-app-border text-[11px] text-app-border">
                    Empty
                  </div>
                )
              }

              // For now show the first entry prominently; additional entries could be surfaced via tooltip later.
              const entry = entries[0]
              const hasContainer = !!entry.container
              const tagNames =
                entry.container?.tags?.map((tag: { name: string }) => tag.name).sort() ?? []
              const statusName = hasContainer ? (entry.container.remainingQuantity > 0 ? 'In Use' : 'Exhausted') : null
              const specimenId = entry.container?.specimenId
              const source = entry.container?.source
              const subjectName = source?.type === 'subject' ? source.name : source?.type === 'control' ? source.name : null
              const containerId = entry.id
              const label = 'Cryovial'

              // Check if this cell should be highlighted
              const cellKey = `${coords.row}${coords.column.padStart(2, '0')}`
              const entryPosition = entry.position
              // Normalize position for comparison (handle both "A1" and "A01" formats)
              const normalizePosition = (pos: string | null | undefined) => {
                if (!pos) return null
                const match = pos.match(/^([A-Z]+)(\d+)$/i)
                if (match) {
                  return `${match[1].toUpperCase()}${parseInt(match[2], 10).toString().padStart(2, '0')}`
                }
                return pos.toUpperCase()
              }
              const normalizedTarget = normalizePosition(targetPosition)
              const isHighlighted = targetPosition && (
                normalizedTarget === cellKey ||
                (entryPosition && (
                  normalizedTarget === normalizePosition(entryPosition) ||
                  targetPosition.toUpperCase() === entryPosition.toUpperCase()
                ))
              )

              const isClickable = !!hasContainer && !!containerId
              const tooltipParts: string[] = []
              if (entry.position) tooltipParts.push(`Position: ${entry.position}`)
              if (entry.barcode) tooltipParts.push(`Barcode: ${entry.barcode}`)
              tooltipParts.push(`Type: ${label}`)
              tooltipParts.push(`${source?.type === 'subject' ? 'Subject' : 'Control'}: ${subjectName}`)
              if (entry.container?.specimenTypeName) tooltipParts.push(`Specimen type: ${entry.container.specimenTypeName}`)
              if (tagNames.length > 0) tooltipParts.push(`Tags: ${tagNames.join(', ')}`)
              if (statusName) tooltipParts.push(`Status: ${statusName}`)
              const title = tooltipParts.join(' • ')

              return (
                <button
                  type="button"
                  onClick={() => {
                    if (containerId) navigate(`/containers/${containerId}`)
                  }}
                  data-highlighted-position={isHighlighted ? 'true' : 'false'}
                  className={`h-16 w-16 mx-auto flex flex-col items-center justify-center rounded border text-[10px] px-1 py-1 bg-app-card space-y-0.5 transition-all
                    ${isHighlighted ? 'ring-2 ring-app-accent ring-offset-2 ring-offset-app-bg border-app-accent shadow-md bg-app-accent-muted text-app-accent-on-tint' : ''}
                    ${isClickable ? 'hover:border-app-accent/50 hover:shadow-sm cursor-pointer focus:outline-none focus:ring-2 focus:ring-app-accent' : ''}`}
                  title={title}
                >
                  {hasContainer && statusName && (
                    <div className="w-full flex items-center justify-center gap-1">
                      <span
                        className={`inline-block w-2 h-2 rounded-full ${statusName === 'In Use' ? 'bg-app-trend-up/100' : 'bg-app-trend-down/100'}`}
                        title={statusName}
                      />
                    </div>
                  )}
                  <div className="font-mono truncate w-full text-center text-[8px]">
                    {entry.barcode || label}
                  </div>
                  {(subjectName || entry.container?.specimenTypeName) && (
                    <span className="text-app-accent underline text-[9px] truncate max-w-full">
                      {subjectName || entry.container.specimenTypeName}
                    </span>
                  )}
                </button>
              )
            }}
          />
          )}
          {viewMode === 'grid' && <UnplacedContainersSection entries={unplaced} collectionLabel="box" />}
          {viewMode === 'table' && (
            <CollectionTableWithExport
              columns={tableColumns}
              rows={tableRows}
              exportFilename={`cryovial-box-${box.name || 'unnamed'}.csv`}
              selection={
                canWrite ? { rowContainerIds: tableContainerIds, selectedIds, onChange: setSelectedIds } : undefined
              }
            />
          )}
        </div>
        <RecordHistoryPanel
          entityType="cryovial_box"
          entityId={box.id}
          variant="storage"
          className="mt-6"
        />
      </div>
      {deleteMode === 'empty' && (
        <EmptyCollectionDeleteDialog
          isOpen
          onClose={() => setDeleteMode(null)}
          collectionType="cryovial_box"
          id={parseInt(id || '0', 10)}
          collectionName={String(box.name)}
          kindLabel={getCollectionKindLabel('cryovial_box')}
          onDeleted={() => navigate('/collections')}
        />
      )}
      {deleteMode === 'cascade' && (
        <CollectionDeleteDialog
          isOpen
          onClose={() => setDeleteMode(null)}
          collectionType="cryovial_box"
          id={parseInt(id || '0', 10)}
          collectionName={String(box.name)}
          kindLabel={getCollectionKindLabel('cryovial_box')}
          onDeleted={() => navigate('/collections')}
        />
      )}
    </div>
  )
}


