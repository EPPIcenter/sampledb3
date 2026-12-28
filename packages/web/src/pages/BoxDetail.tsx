import { useMemo, useState } from 'react'
import { useParams, Link, useNavigate } from 'react-router-dom'
import EntityBreadcrumbs from '../components/EntityBreadcrumbs'
import OffSiteBadge from '../components/OffSiteBadge'
import RecordAuthorship from '../components/RecordAuthorship'
import RecordHistoryPanel from '../components/RecordHistoryPanel'
import CollectionTableWithExport from '../components/CollectionTableWithExport'
import { useBox } from '../hooks/useCollections'
import { DetailPageSkeleton, PageError, fromQuery, getQueryErrorMessage } from '../ui'
import {
  COLLECTION_SHEET_TABLE_COLUMNS,
  COLLECTION_SHEET_TABLE_ROW_KEYS,
  buildSheetPaperTableRow,
  getTableColumnsFromExportConfig,
  type CollectionTableEntry,
} from '../lib/collection-table-columns'
import { useTableViewConfigurations } from '../hooks/useTableViewConfigurations'
import { useCollectionSheets } from '../hooks/useCollectionSheets'
import CollectionDeleteDialog from '../components/CollectionDeleteDialog'
import EmptyCollectionDeleteDialog from '../components/EmptyCollectionDeleteDialog'
import CollectionDeleteButton from '../components/CollectionDeleteButton'
import CollectionEditButton from '../components/CollectionEditButton'
import { getCollectionKindLabel } from '../lib/collections-browse'
import '../styles/storage.css'

export default function BoxDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const boxId = id != null ? parseInt(id, 10) : NaN
  const dataQuery = useBox(boxId)
  const data = dataQuery.data ?? null
  const detailStatus = fromQuery(dataQuery)
  const [viewMode, setViewMode] = useState<'sheets' | 'table'>('sheets')
  const [deleteMode, setDeleteMode] = useState<'empty' | 'cascade' | null>(null)
  const {
    configurations: viewConfigurations,
    selectedConfigId,
    setSelectedConfigId,
    loading: loadingConfigs,
  } = useTableViewConfigurations()

  const { sheets, expandedSheets, toggleSheet } = useCollectionSheets(boxId, data?.contents)

  const tableRows = useMemo(() => {
    const box = data?.box
    const context = box
      ? { collectionName: box.name, locationPath: box.locationPath ?? undefined }
      : undefined
    const list: ReturnType<typeof buildSheetPaperTableRow>[] = []
    sheets.forEach((sheet: { id: number; name?: string; papers?: CollectionTableEntry[] }) => {
      (sheet.papers || []).forEach((p: CollectionTableEntry) => {
        list.push(
          buildSheetPaperTableRow(
            {
              position: p.position,
              sublabel: p.sublabel ?? undefined,
              barcode: p.barcode ?? undefined,
              containerType: 'paper',
              container: p.container ?? undefined,
              context,
            },
            sheet.name ?? String(sheet.id)
          )
        )
      })
    })
    return list
  }, [sheets, data?.box])

  const tableColumns = useMemo(() => {
    if (viewMode !== 'table' || loadingConfigs || viewConfigurations.length === 0) {
      return COLLECTION_SHEET_TABLE_COLUMNS
    }
    const config = viewConfigurations.find((c) => c.name === selectedConfigId)
    const configKeys = config?.columns ?? []
    const resolved = getTableColumnsFromExportConfig(configKeys, COLLECTION_SHEET_TABLE_ROW_KEYS)
    return resolved.length > 0 ? resolved : COLLECTION_SHEET_TABLE_COLUMNS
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
            title="Could not load box"
            message={getQueryErrorMessage(dataQuery.error, 'Failed to load box')}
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
          <div className="text-center py-8 text-app-danger-text">Box not found</div>
        </div>
      </div>
    )
  }

  const { box, contents } = data

  const breadcrumbItems = [
    { label: 'Locations', to: '/locations' },
    box.location?.id
      ? { label: box.locationPath, to: `/locations/${box.location.id}` }
      : undefined,
    { label: `Box ${box.name}` },
  ].filter(Boolean) as Array<{ label: string; to?: string }>

  const tubes = (contents as { tubes?: unknown[] } | undefined)?.tubes || []

  // Calculate statistics
  const totalSpots = sheets.reduce((sum: number, sheet: any) => 
    sum + (sheet.papers?.reduce((s: number, p: any) => s + (p.container?.totalQuantity || 0), 0) || 0), 0
  )
  const activeTubes = tubes.filter((t: any) => t.container?.remainingQuantity > 0).length
  const activeSpots = sheets.reduce((sum: number, sheet: any) => 
    sum + (sheet.papers?.filter((p: any) => p.container?.remainingQuantity > 0).length || 0), 0
  )

  return (
    <div className="storage-page">
      <div className="container mx-auto px-4 py-8 relative z-10">
      <div className="mb-4 storage-reveal storage-reveal-1">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
          <div>
        <EntityBreadcrumbs items={breadcrumbItems} />
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-bold">
            Box {box.name}
          </h1>
          <OffSiteBadge offSite={box.location?.effectiveIsExternal} />
        </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            <CollectionEditButton collection={{ type: 'box', id: box.id, name: String(box.name) }} />
            <CollectionDeleteButton
              isEmpty={sheets.length === 0}
              onClick={() => setDeleteMode(sheets.length === 0 ? 'empty' : 'cascade')}
            />
          </div>
        </div>
        {box.locationPath && (
          <p className="mt-1 text-xs font-mono" style={{ color: 'rgb(var(--app-text-muted))' }}>{box.locationPath}</p>
        )}
        <RecordAuthorship
          created={box.created}
          lastUpdated={box.lastUpdated}
          createdByUser={box.createdByUser}
          updatedByUser={box.updatedByUser}
          className="mt-1"
        />
      </div>

      {/* Summary Statistics Bar */}
      <div className="storage-card p-3 mb-4 storage-reveal storage-reveal-2">
        <div className="flex flex-wrap items-center gap-4 text-xs">
          <div className="flex items-center gap-2">
            <span className="font-semibold" style={{ color: 'rgb(var(--app-text-muted))' }}>Sheets:</span>
            <span style={{ color: 'rgb(var(--app-text))' }}>{sheets.length}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="font-semibold" style={{ color: 'rgb(var(--app-text-muted))' }}>Spots:</span>
            <span style={{ color: 'rgb(var(--app-text))' }}>{totalSpots}</span>
            {activeSpots > 0 && (
              <span style={{ color: 'rgb(var(--app-accent))' }}>({activeSpots} active)</span>
            )}
          </div>
        </div>
      </div>

      <div className="space-y-4 storage-reveal storage-reveal-3">
        <div className="space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-base font-semibold storage-section-title">Sheets in this Box</h2>
            <div className="flex rounded-md border border-app-border overflow-hidden" role="group" aria-label="View mode">
              <button
                type="button"
                onClick={() => setViewMode('sheets')}
                className={`px-2 py-1 text-xs font-medium ${viewMode === 'sheets' ? 'bg-app-surface border-app-border' : 'bg-app-card hover:bg-app-surface'} border-r border-app-border`}
                aria-pressed={viewMode === 'sheets'}
              >
                Sheets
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
                <label htmlFor="box-table-column-config" className="text-xs font-medium text-app-text-muted whitespace-nowrap">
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
                    id="box-table-column-config"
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
          {viewMode === 'table' && (
            <div className="storage-card p-4">
              <CollectionTableWithExport
                columns={tableColumns}
                rows={tableRows}
                exportFilename={`box-${box.name || 'unnamed'}.csv`}
              />
            </div>
          )}
          {viewMode === 'sheets' && sheets.length === 0 && (
            <p className="text-xs" style={{ color: 'rgb(var(--app-text-muted))' }}>No sheets in this box.</p>
          )}
          {viewMode === 'sheets' && sheets.map((sheet: any) => {
            const isExpanded = expandedSheets.has(sheet.id)
            const sheetSpots = sheet.papers?.reduce((sum: number, p: any) => sum + (p.container?.totalQuantity || 0), 0) || 0
            const activeSheetSpots = sheet.papers?.filter((p: any) => p.container?.remainingQuantity > 0).length || 0
            
            return (
              <div key={sheet.id} className="storage-card overflow-hidden">
                <button
                  type="button"
                  onClick={() => toggleSheet(sheet.id)}
                  className="bg-app-surface px-3 py-2 border-b border-app-border flex justify-between items-center w-full hover:bg-app-surface transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <svg
                      className={`w-4 h-4 text-app-text-muted transition-transform ${isExpanded ? 'rotate-90' : ''}`}
                      fill="none"
                      stroke="currentColor"
                      viewBox="0 0 24 24"
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                    </svg>
                    <Link 
                      to={`/collections/sheets/${sheet.id}`} 
                      onClick={(e) => e.stopPropagation()}
                      className="font-semibold text-app-accent hover:text-app-accent-hover hover:underline"
                    >
                      Sheet: {sheet.name}
                    </Link>
                  </div>
                  <span className="text-xs text-app-text-muted">
                    {sheetSpots} spots{activeSheetSpots > 0 && ` (${activeSheetSpots} active)`}
                  </span>
                </button>
                {isExpanded && (
                  <div className="p-3">
                    <div className="grid grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-1.5">
                      {sheet.papers?.map((p: any, pIdx: number) => {
                        const hasContainer = !!p.container
                        const isClickable = hasContainer && !!p.id
                        const source = p.container?.source
                        const cardLabel = p.barcode || source?.name || p.container?.specimenTypeName || `Spot ${pIdx + 1}`
                        
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => {
                              if (p.id) navigate(`/containers/${p.id}`)
                            }}
                            disabled={!isClickable}
                            className={`px-1.5 py-1 flex items-center justify-between text-left transition-colors border border-app-border rounded ${
                              isClickable
                                ? 'hover:bg-app-accent-muted hover:border-app-accent/50 cursor-pointer'
                                : 'bg-app-surface opacity-50'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="font-medium text-[10px] text-app-text truncate">
                                {p.position ? `Pos: ${p.position}` : cardLabel}
                              </div>
                            </div>
                            <div className="flex flex-col items-end gap-0.5 flex-shrink-0 ml-1">
                              <div className={`px-1 py-0.5 rounded text-[8px] font-bold ${p.container?.remainingQuantity > 0 ? 'bg-app-trend-up/10 text-app-success-text' : 'bg-app-trend-down/10 text-app-danger-text'}`}>
                                {p.container?.remainingQuantity > 0 ? 'ACTIVE' : 'EMPTY'}
                              </div>
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
      <RecordHistoryPanel
        entityType="box"
        entityId={box.id}
        variant="storage"
        className="mt-6"
      />
      </div>
      {deleteMode === 'empty' && (
        <EmptyCollectionDeleteDialog
          isOpen
          onClose={() => setDeleteMode(null)}
          collectionType="box"
          id={parseInt(id || '0', 10)}
          collectionName={String(box.name)}
          kindLabel={getCollectionKindLabel('box')}
          onDeleted={() => navigate('/collections')}
        />
      )}
      {deleteMode === 'cascade' && (
        <CollectionDeleteDialog
          isOpen
          onClose={() => setDeleteMode(null)}
          collectionType="box"
          id={parseInt(id || '0', 10)}
          collectionName={String(box.name)}
          kindLabel={getCollectionKindLabel('box')}
          onDeleted={() => navigate('/collections')}
        />
      )}
    </div>
  )
}


