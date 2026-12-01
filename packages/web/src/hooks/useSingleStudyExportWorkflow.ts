import { useCallback, useEffect, useRef, useState } from 'react'
import { exportApi, type ExportFilters } from '../lib/api/export'
import { subjectDateSelections, type SubjectDateFilter } from '@sampledb/contract'
import { parseExportModalCsv, type SingleStudyExportCsvRow } from '../lib/export-filter-csv'
import { formatLocalDateTime } from '../lib/date-utils'
import { toggleArrayFilterValue } from '../lib/filter-array-toggle'

export type SingleStudyExportSummary = {
  total_containers: number
  subjects_with_results: Array<{ name: string; count: number }>
  subjects_no_results: string[]
  subjects_not_found: string[]
  errors?: string[]
}

/**
 * What the modal does after a submit: close once the file downloads, stay open to show the
 * summary of a CSV-upload export, or stay open to show the error.
 */
export type SingleStudyExportOutcome = 'summary' | 'close' | 'error'

export type SingleStudyExportSubmitParams = {
  columns: string[]
}

/**
 * Per-subject date filters for the API from the uploaded CSV. Subjects whose rows select
 * all dates are left out: the API matches every date for a listed subject with no entry.
 */
export function buildSubjectDatesFromCsv(csvData: SingleStudyExportCsvRow[]) {
  const subjectDates: { [key: string]: SubjectDateFilter[] } = {}
  for (const [name, selection] of subjectDateSelections(csvData)) {
    if (selection.kind === 'dates') subjectDates[name] = selection.filters
  }
  return Object.keys(subjectDates).length > 0 ? subjectDates : undefined
}

export function useSingleStudyExportWorkflow(options: {
  studyCode: string
  isOpen: boolean
}) {
  const { studyCode, isOpen } = options

  const [filters, setFilters] = useState<ExportFilters>({ study: studyCode })
  const [count, setCount] = useState<number | null>(null)
  const [loadingCount, setLoadingCount] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportFormat, setExportFormat] = useState<'csv' | 'xlsx' | 'json'>('csv')
  const [error, setError] = useState<string | null>(null)
  const [csvDelimiter, setCsvDelimiter] = useState<',' | ';' | '\t'>(',')
  const [csvBOM, setCsvBOM] = useState(true)
  const [csvLineEnding, setCsvLineEnding] = useState<'LF' | 'CRLF'>('CRLF')
  const [uploadMode, setUploadMode] = useState<'manual' | 'csv'>('manual')
  const [csvFile, setCsvFile] = useState<File | null>(null)
  const [csvData, setCsvData] = useState<SingleStudyExportCsvRow[]>([])
  const [csvError, setCsvError] = useState<string | null>(null)
  const [dateTolerance, setDateTolerance] = useState(0)
  const [exportSummary, setExportSummary] = useState<SingleStudyExportSummary | null>(null)
  const [summaryExpanded, setSummaryExpanded] = useState(false)

  const countDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const updateCountRef = useRef<() => Promise<void>>(() => Promise.resolve())

  // Each count request takes the next number; only the latest one may update state.
  const countRequestSeqRef = useRef(0)

  const updateCount = useCallback(async () => {
    const requestSeq = ++countRequestSeqRef.current
    const isLatest = () => requestSeq === countRequestSeqRef.current

    if (uploadMode === 'csv' && csvData.length === 0) {
      setCount(null)
      setLoadingCount(false)
      return
    }

    try {
      setLoadingCount(true)
      setError(null)

      const response =
        uploadMode === 'csv'
          ? await exportApi.containersCountByNames({
              study: studyCode,
              subject_names: csvData.map((row) => row.subject_name),
              subject_dates: buildSubjectDatesFromCsv(csvData),
              date_tolerance: dateTolerance,
              specimen_type_ids: filters.specimen_type_ids,
              container_types: filters.container_types,
              tag_ids: filters.tag_ids,
              custody: filters.custody,
              date_from: filters.date_from,
              date_to: filters.date_to,
              created_from: filters.created_from,
              created_to: filters.created_to,
            })
          : await exportApi.containersCount(filters)
      if (!isLatest()) return
      setCount(response.count)
    } catch (err: unknown) {
      if (!isLatest()) return
      console.error('Failed to get count:', err)
      const message =
        err && typeof err === 'object' && 'response' in err
          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
          : undefined
      setError(message || 'Failed to get count')
      setCount(null)
    } finally {
      if (isLatest()) setLoadingCount(false)
    }
  }, [filters, uploadMode, csvData, dateTolerance, studyCode])

  updateCountRef.current = updateCount

  const scheduleUpdateCount = useCallback(() => {
    if (countDebounceTimerRef.current) {
      clearTimeout(countDebounceTimerRef.current)
      countDebounceTimerRef.current = null
    }
    countDebounceTimerRef.current = setTimeout(() => {
      void updateCountRef.current()
      countDebounceTimerRef.current = null
    }, 500)
  }, [])

  const handleCSVUpload = useCallback(
    async (file: File) => {
      try {
        setCsvError(null)
        const data = await parseExportModalCsv(file)
        setCsvData(data)
        setCsvFile(file)
        setExportSummary(null)
        setSummaryExpanded(false)
        scheduleUpdateCount()
      } catch (err: unknown) {
        setCsvError(err instanceof Error ? err.message : 'Failed to parse CSV')
        setCsvData([])
        setCsvFile(null)
      }
    },
    [scheduleUpdateCount]
  )

  const switchUploadMode = useCallback(
    (mode: 'manual' | 'csv') => {
      setUploadMode(mode)
      scheduleUpdateCount()
    },
    [scheduleUpdateCount]
  )

  const updateDateTolerance = useCallback(
    (value: number) => {
      setDateTolerance(Math.max(0, value))
      scheduleUpdateCount()
    },
    [scheduleUpdateCount]
  )

  useEffect(() => {
    if (!isOpen) {
      if (countDebounceTimerRef.current) {
        clearTimeout(countDebounceTimerRef.current)
        countDebounceTimerRef.current = null
      }
      return
    }

    setError(null)
    setFilters({ study: studyCode })
    setUploadMode('manual')
    setCsvFile(null)
    setCsvData([])
    setCsvError(null)
    setDateTolerance(0)
    setExportSummary(null)
    setSummaryExpanded(false)
    void updateCountRef.current()
  }, [isOpen, studyCode])

  const updateFilter = useCallback(
    <K extends keyof ExportFilters>(key: K, value: ExportFilters[K]) => {
      setFilters((prev) => ({ ...prev, [key]: value }))
      scheduleUpdateCount()
    },
    [scheduleUpdateCount]
  )

  const toggleArrayFilter = useCallback(
    <K extends keyof ExportFilters>(key: K, value: number | string) => {
      setFilters((prev) => toggleArrayFilterValue(prev, key, value))
      scheduleUpdateCount()
    },
    [scheduleUpdateCount]
  )

  const clearFilters = useCallback(() => {
    setFilters({ study: studyCode })
    scheduleUpdateCount()
  }, [studyCode, scheduleUpdateCount])

  const hasActiveFilters = useCallback(() => {
    return !!(
      filters.specimen_type_ids?.length ||
      filters.container_types?.length ||
      filters.date_from ||
      filters.date_to ||
      filters.created_from ||
      filters.created_to ||
      filters.tag_ids?.length ||
      filters.subject_ids?.length ||
      filters.custody?.length
    )
  }, [filters])

  const submitExport = useCallback(
    async (params: SingleStudyExportSubmitParams): Promise<SingleStudyExportOutcome> => {
      try {
        setExporting(true)
        setError(null)
        setExportSummary(null)

        if (uploadMode === 'csv') {
          const response = await exportApi.containersByNames({
            study: studyCode,
            subject_names: csvData.map((row) => row.subject_name),
            subject_dates: buildSubjectDatesFromCsv(csvData),
            date_tolerance: dateTolerance,
            format: exportFormat,
            columns: params.columns,
            specimen_type_ids: filters.specimen_type_ids,
            container_types: filters.container_types,
            tag_ids: filters.tag_ids,
            custody: filters.custody,
            date_from: filters.date_from,
            date_to: filters.date_to,
            created_from: filters.created_from,
            created_to: filters.created_to,
            csv_delimiter: exportFormat === 'csv' ? csvDelimiter : undefined,
            csv_bom: exportFormat === 'csv' ? csvBOM : undefined,
            csv_line_ending: exportFormat === 'csv' ? csvLineEnding : undefined,
          })

          setExportSummary(response.summary)
          exportApi.downloadEnvelope(response, {
            defaultFilename: `study_${studyCode}_export_${formatLocalDateTime()}.${exportFormat}`,
          })
          setSummaryExpanded(true)
          return 'summary'
        }

        const csvOptions =
          exportFormat === 'csv'
            ? {
                delimiter: csvDelimiter,
                bom: csvBOM,
                lineEnding: csvLineEnding === 'LF' ? ('lf' as const) : ('crlf' as const),
              }
            : undefined

        const response = await exportApi.containers(
          filters,
          exportFormat,
          params.columns,
          csvOptions
        )

        const timestamp = formatLocalDateTime()
        const extension = exportFormat === 'json' ? 'json' : exportFormat === 'xlsx' ? 'xlsx' : 'csv'
        exportApi.downloadGetResponse({
          response,
          format: exportFormat,
          filename: `study_${studyCode}_export_${timestamp}.${extension}`,
        })
        return 'close'
      } catch (err: unknown) {
        console.error('Export failed:', err)
        const message =
          err && typeof err === 'object' && 'response' in err
            ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
            : undefined
        setError(message || 'Export failed')
        return 'error'
      } finally {
        setExporting(false)
      }
    },
    [
      uploadMode,
      studyCode,
      csvData,
      dateTolerance,
      exportFormat,
      csvDelimiter,
      csvBOM,
      csvLineEnding,
      filters,
    ]
  )

  return {
    filters,
    count,
    loadingCount,
    exporting,
    exportFormat,
    setExportFormat,
    error,
    csvDelimiter,
    setCsvDelimiter,
    csvBOM,
    setCsvBOM,
    csvLineEnding,
    setCsvLineEnding,
    uploadMode,
    switchUploadMode,
    csvFile,
    csvData,
    csvError,
    dateTolerance,
    updateDateTolerance,
    exportSummary,
    summaryExpanded,
    setSummaryExpanded,
    handleCSVUpload,
    updateFilter,
    toggleArrayFilter,
    clearFilters,
    hasActiveFilters,
    submitExport,
    refreshCount: updateCount,
  }
}
