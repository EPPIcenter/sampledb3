import type { Database } from '../../db/client'
import { specimen } from '../../db/schema'
import { formatSimpleCSV } from './format'
import type { CSVExportOptions } from './types'

export const INVENTORY_CSV_COLUMNS = ['source_type', 'count']

export interface InventoryCsvExportResult {
  csv: string
  rowCount: number
  columns: string[]
}

export async function runInventoryCsvExport(
  database: Database,
  csvOptions: CSVExportOptions,
): Promise<InventoryCsvExportResult> {
  const allSpecimens = await database
    .select({
      studySubjectId: specimen.studySubjectId,
      controlBatchId: specimen.controlBatchId,
    })
    .from(specimen)

  const counts: Record<string, number> = {
    subject: 0,
    control: 0,
    unknown: 0,
  }

  for (const spec of allSpecimens) {
    if (spec.studySubjectId) {
      counts.subject++
    } else if (spec.controlBatchId) {
      counts.control++
    } else {
      counts.unknown++
    }
  }

  const rows = Object.entries(counts).map(([type, count]) => [type, count])
  return {
    csv: formatSimpleCSV(INVENTORY_CSV_COLUMNS, rows, csvOptions),
    rowCount: rows.length,
    columns: [...INVENTORY_CSV_COLUMNS],
  }
}

export async function exportInventoryCsv(
  database: Database,
  csvOptions: CSVExportOptions
): Promise<string> {
  const result = await runInventoryCsvExport(database, csvOptions)
  return result.csv
}
