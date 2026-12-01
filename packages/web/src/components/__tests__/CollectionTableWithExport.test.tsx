import { describe, it, expect, vi } from 'vitest'
import { useState } from 'react'
import userEvent from '@testing-library/user-event'
import { render, screen, within } from '../../__tests__/helpers/render'
import CollectionTableWithExport from '../CollectionTableWithExport'
import * as csv from '../../lib/csv'

const columns = [
  { key: 'position', label: 'Position' },
  { key: 'barcode', label: 'Barcode' },
]
const rows = [
  { position: 'A01', barcode: 'MT-1' },
  { position: 'A02', barcode: '' },
  { position: 'A03', barcode: 'MT-3' },
]

function SelectableTable({ onChange }: { onChange: (ids: number[]) => void }) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<number>>(new Set())
  return (
    <CollectionTableWithExport
      columns={columns}
      rows={rows}
      exportFilename="plate.csv"
      selection={{
        rowContainerIds: [11, null, 13],
        selectedIds,
        onChange: (ids) => {
          setSelectedIds(ids)
          onChange([...ids].sort((a, b) => a - b))
        },
      }}
    />
  )
}

describe('CollectionTableWithExport', () => {
  it('has no selection column unless asked', async () => {
    await render(<CollectionTableWithExport columns={columns} rows={rows} exportFilename="plate.csv" />)
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('selects rows that hold a Container, one at a time or all at once', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    await render(<SelectableTable onChange={onChange} />)

    const table = screen.getByRole('table')
    // The empty cell has no checkbox.
    expect(within(table).getAllByRole('checkbox')).toHaveLength(3)

    await user.click(screen.getByRole('checkbox', { name: 'Select MT-1' }))
    expect(onChange).toHaveBeenLastCalledWith([11])

    await user.click(screen.getByRole('checkbox', { name: 'Select all containers' }))
    expect(onChange).toHaveBeenLastCalledWith([11, 13])
    expect(screen.getByRole('checkbox', { name: 'Select MT-3' })).toBeChecked()

    await user.click(screen.getByRole('checkbox', { name: 'Select all containers' }))
    expect(onChange).toHaveBeenLastCalledWith([])
  })

  it('keeps the selection column out of the CSV export', async () => {
    const download = vi.spyOn(csv, 'downloadCsv').mockImplementation(() => {})
    const user = userEvent.setup()
    await render(<SelectableTable onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: 'Export CSV' }))

    const [text] = download.mock.calls[0]
    // The export starts with a byte order mark so spreadsheets read it as UTF-8.
    expect(text.split(/\r?\n/)[0]).toBe('\ufeffPosition,Barcode')
    download.mockRestore()
  })
})
