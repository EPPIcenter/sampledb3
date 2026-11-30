import { useMemo, useState, type ReactNode } from 'react'
import { DataTable as AppTable, type DataTableColumn } from '@eppicenter/ui/react'
import { SkeletonTable } from '../ui'
import Pagination from './Pagination'
import { compareBySortType, type SortDirection, type SortType } from '../lib/sort-compare'

export interface Column<T> {
  key: keyof T | string
  label: string
  /** How the column sorts: text (natural order), number, or date. Omit for a column that does not sort. */
  sortType?: SortType
  render?: (value: any, row: T) => ReactNode
}

interface DataTableProps<T> {
  data: T[]
  columns: Column<T>[]
  /** Unique key per row when `row.id` is not unique across the table (e.g. mixed collection types). */
  getRowKey?: (row: T) => string | number
  onRowClick?: (row: T) => void
  loading?: boolean
  emptyMessage?: string
  initialSortColumn?: keyof T | string
  initialSortDirection?: 'asc' | 'desc'
  density?: 'normal' | 'compact'
  pagination?: {
    page: number
    pageSize: number
    onPageChange: (page: number) => void
    showPagination?: boolean
    /**
     * Rows across all pages when the server pages the list. With it, `data` is the current
     * page as the server returned it, and the table does not slice it.
     */
    totalItems?: number
  }
  /**
   * Controlled sort for a list the server sorts. With it, the table shows `sort` and reports
   * header clicks to `onChange`, and leaves `data` in the order it was given.
   */
  sort?: {
    column: string | null
    direction: SortDirection
    onChange: (column: string, direction: SortDirection) => void
  }
  /** Optional class for the root wrapper (e.g. dashboard-card for themed pages). */
  className?: string
  /** Accessible name of the table, such as "Studies". */
  label?: string
}

/**
 * SampleDB's list table: sorts and pages the rows (or follows the server's sort and paging), shows a
 * skeleton while loading, and draws the table with @eppicenter/ui's DataTable.
 */
export default function DataTable<T extends { id: number }>({
  data,
  columns,
  getRowKey,
  onRowClick,
  loading = false,
  emptyMessage = 'No data available',
  initialSortColumn,
  initialSortDirection = 'asc',
  density = 'normal',
  pagination,
  sort,
  className,
  label = 'Results',
}: DataTableProps<T>) {
  const [localSortColumn, setLocalSortColumn] = useState<string | null>(
    initialSortColumn != null ? String(initialSortColumn) : null
  )
  const [localSortDirection, setLocalSortDirection] = useState<SortDirection>(initialSortDirection)
  const sortColumn = sort ? sort.column : localSortColumn
  const sortDirection = sort ? sort.direction : localSortDirection
  const serverPaged = pagination?.totalItems !== undefined

  const sortType = columns.find((column) => String(column.key) === sortColumn)?.sortType
  // A server-sorted list arrives in order; sort locally only when the table owns the sort.
  const sortedData = useMemo(
    () =>
      !sort && sortColumn && sortType
        ? [...data].sort((a, b) =>
            compareBySortType(a[sortColumn as keyof T], b[sortColumn as keyof T], sortType, sortDirection)
          )
        : data,
    [data, sort, sortColumn, sortType, sortDirection]
  )

  // A server-paged list is already one page.
  const pageRows =
    pagination && !serverPaged
      ? sortedData.slice((pagination.page - 1) * pagination.pageSize, pagination.page * pagination.pageSize)
      : sortedData
  const totalItems = pagination?.totalItems ?? sortedData.length
  const totalPages = pagination ? Math.ceil(totalItems / pagination.pageSize) : 1

  if (loading) {
    return <SkeletonTable rows={5} columns={columns.length} density={density} />
  }

  const tableColumns: DataTableColumn<T>[] = columns.map((column) => ({
    key: String(column.key),
    label: column.label,
    sortable: Boolean(column.sortType),
    cell: column.render ? (row: T) => column.render!(row[column.key as keyof T], row) : undefined,
  }))

  const onSortChange = (column: string, direction: 'ascending' | 'descending') => {
    const next: SortDirection = direction === 'ascending' ? 'asc' : 'desc'
    if (sort) {
      sort.onChange(column, next)
      return
    }
    setLocalSortColumn(column)
    setLocalSortDirection(next)
  }

  return (
    <div className={className ?? 'bg-app-card rounded-lg shadow overflow-hidden'}>
      <AppTable
        label={label}
        columns={tableColumns}
        rows={pageRows}
        getRowKey={getRowKey ?? ((row) => row.id)}
        density={density}
        onRowClick={onRowClick}
        empty={emptyMessage}
        sort={{
          column: sortColumn,
          direction: sortDirection === 'asc' ? 'ascending' : 'descending',
          onChange: onSortChange,
        }}
      />
      {pagination && pagination.showPagination !== false && totalPages > 1 && (
        <div className="px-6 py-4 border-t border-app-border">
          <Pagination
            currentPage={pagination.page}
            totalPages={totalPages}
            onPageChange={pagination.onPageChange}
            totalItems={totalItems}
            itemsPerPage={pagination.pageSize}
          />
        </div>
      )}
    </div>
  )
}
