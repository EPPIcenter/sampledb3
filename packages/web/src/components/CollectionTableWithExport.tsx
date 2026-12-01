import { buildCsv, downloadCsv } from '../lib/csv'

export interface CollectionTableColumn {
  key: string
  label: string
}

/** Row selection for acting on Containers, such as archiving them. Not part of the CSV export. */
export interface CollectionTableSelection {
  /** The Container on each row, by row index, or null for an empty cell. Only rows with a Container get a checkbox. */
  rowContainerIds: readonly (number | null)[]
  selectedIds: ReadonlySet<number>
  onChange: (selectedIds: Set<number>) => void
}

export interface CollectionTableWithExportProps {
  columns: CollectionTableColumn[]
  rows: Record<string, string | number | null>[]
  exportFilename: string
  className?: string
  selection?: CollectionTableSelection
}

const CELL_CLASS = 'border border-app-border px-2 py-1 align-top'

/** What a row's checkbox is called: its barcode or sublabel, else its position. */
function rowName(row: Record<string, string | number | null>, index: number): string {
  for (const key of ['barcode', 'sublabel', 'position']) {
    const value = row[key]
    if (value != null && value !== '') return String(value)
  }
  return `row ${index + 1}`
}

export default function CollectionTableWithExport({
  columns,
  rows,
  exportFilename,
  className,
  selection,
}: CollectionTableWithExportProps) {
  const selectableIds = selection ? selection.rowContainerIds.filter((id): id is number => id != null) : []
  const allSelected = selection != null && selectableIds.length > 0 && selectableIds.every((id) => selection.selectedIds.has(id))
  const toggle = (id: number) => {
    if (!selection) return
    const next = new Set(selection.selectedIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    selection.onChange(next)
  }

  const handleExportCsv = () => {
    const header = columns.map((c) => c.label)
    const rowArrays = rows.map((row) => columns.map((col) => row[col.key] ?? ''))
    const csv = buildCsv(header, rowArrays, { neutralizeFormulas: true })
    downloadCsv(csv, exportFilename)
  }

  return (
    <div className={className}>
      <div className="flex justify-end mb-2">
        <button
          type="button"
          onClick={handleExportCsv}
          className="px-3 py-1.5 text-sm border rounded-md border-app-border bg-app-card hover:bg-app-surface focus:outline-none focus:ring-2 focus:ring-offset-1 focus:ring-app-accent"
          style={{ color: 'rgb(var(--app-text))' }}
        >
          Export CSV
        </button>
      </div>
      <div className="overflow-x-auto">
        <table className="storage-grid-table min-w-full border-collapse text-xs md:text-sm">
          <thead>
            <tr>
              {selection && (
                <th className="border border-app-border bg-app-surface px-2 py-1 w-8">
                  <input
                    type="checkbox"
                    aria-label="Select all containers"
                    checked={allSelected}
                    disabled={selectableIds.length === 0}
                    onChange={() => selection.onChange(allSelected ? new Set() : new Set(selectableIds))}
                  />
                </th>
              )}
              {columns.map((col) => (
                <th
                  key={col.key}
                  className="border border-app-border bg-app-surface px-2 py-1 text-left text-[11px] font-semibold text-app-text-muted"
                >
                  {col.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => {
              const containerId = selection?.rowContainerIds[idx] ?? null
              return (
                <tr key={idx}>
                  {selection && (
                    <td className={CELL_CLASS}>
                      {containerId != null && (
                        <input
                          type="checkbox"
                          aria-label={`Select ${rowName(row, idx)}`}
                          checked={selection.selectedIds.has(containerId)}
                          onChange={() => toggle(containerId)}
                        />
                      )}
                    </td>
                  )}
                  {columns.map((col) => (
                    <td key={col.key} className={CELL_CLASS}>
                      {row[col.key] ?? ''}
                    </td>
                  ))}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}
