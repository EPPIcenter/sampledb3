import { useEffect, useState, useRef } from 'react'
import { useParams, Link, useNavigate, useSearchParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { api } from '../lib/api/client'
import { containersApi, type ContainerDetail } from '../lib/api/containers'
import { qpcrResultsUploadMessage } from '../lib/qpcr-results-upload-message'
import { qpcrExperimentsApi } from '../lib/api/qpcr'
import type { QpcrExperimentDetailResponse, QpcrExperimentWell } from '../lib/api/qpcr'
import EntityBreadcrumbs from '../components/EntityBreadcrumbs'
import {
  invalidateQpcrExperimentQueries,
  useQpcrExperiment,
  useQpcrScannerConfigurations,
} from '../hooks/useQpcrExperiments'
import { DetailPageSkeleton, PageError, fromQuery, getQueryErrorMessage } from '../ui'
import QpcrWellPlate from '../components/qpcr/QpcrWellPlate'
import { getContainerTypeIcon, getContainerTypeName, getSpecimenTypeIcon } from '../lib/icons'
import { useUser } from '../contexts/UserContext'
import { useToast } from '../contexts/ToastContext'
import '../styles/qpcr.css'
import { bytesToBase64 } from '../lib/base64'
import { defaultScannerConfiguration } from '../lib/scanner-configurations'
import { EMPTY_LIST } from '../lib/empty-list'

const PLATE_ROWS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const
const PLATE_COLS = 12
function allPlatePositions(): string[] {
  const positions: string[] = []
  for (const row of PLATE_ROWS) {
    for (let col = 1; col <= PLATE_COLS; col++) {
      positions.push(`${row}${col.toString().padStart(2, '0')}`)
    }
  }
  return positions
}

const INSTRUMENTS = [
  { id: 'biorad' as const, label: 'Bio-Rad CFX 96', ext: 'csv', format: 'biorad' },
  { id: 'quant_studio' as const, label: 'Quant Studio', ext: 'txt', format: 'quant_studio' },
]

const QPCR_RESULTS_UPLOAD_ENABLED = false

const DEFAULT_TARGET_NAME = 'varATS'
const DEFAULT_FLUOROPHORE = 'FAM'
const DEFAULT_REPORTER = 'FAM'
const DEFAULT_INSTRUMENT_TYPE = 'QuantStudio 5 Real-Time PCR System'

const FLUOROPHORE_OPTIONS = ['FAM', 'HEX', 'VIC', 'TET', 'NED', 'CY5', 'ROX', 'SYBR']

export interface TargetRow {
  key: string
  targetName: string
  fluorophore: string
  reporter: string
}

function fluorophoreOptions(current: string): string[] {
  const set = new Set([...FLUOROPHORE_OPTIONS, current].filter(Boolean))
  return [...set]
}

function orDefault(value: string | null | undefined, defaultVal: string): string {
  const t = value?.trim()
  if (!t) return defaultVal
  const lower = t.toLowerCase()
  if (lower === 'fluorophore' || lower === 'reporter' || lower === 'instrument_type') return defaultVal
  return t
}

function targetsFromExperiment(experiment: { targets?: Array<{ id: number; targetName: string; fluorophore: string | null; reporter: string | null }> }): TargetRow[] {
  const list = experiment.targets ?? []
  if (list.length === 0) return [{ key: '1', targetName: DEFAULT_TARGET_NAME, fluorophore: DEFAULT_FLUOROPHORE, reporter: DEFAULT_REPORTER }]
  return list.map((t, i) => ({
    key: `t-${t.id}-${i}`,
    targetName: t.targetName || DEFAULT_TARGET_NAME,
    fluorophore: t.fluorophore ?? DEFAULT_FLUOROPHORE,
    reporter: t.reporter ?? DEFAULT_REPORTER,
  }))
}

function getStatusLabel(status: string): string {
  switch (status) {
    case 'setup':
      return 'Setup'
    case 'in_progress':
      return 'In progress'
    case 'results_uploaded':
      return 'Results imported'
    default:
      return status
  }
}

function getStatusPillClass(status: string): string {
  switch (status) {
    case 'setup':
      return 'qpcr-pill-setup'
    case 'in_progress':
      return 'qpcr-pill-template'
    case 'results_uploaded':
      return 'qpcr-pill-results'
    default:
      return 'qpcr-pill-unknown'
  }
}

const STEPS = [
  { id: 1, label: 'Plate', short: '1. Plate' },
  { id: 2, label: 'Template', short: '2. Template' },
  { id: 3, label: 'Run', short: '3. Run' },
  { id: 4, label: 'Import', short: '4. Import' },
]

function getCurrentStep(status: string, hasPlate: boolean): number {
  if (status === 'results_uploaded') return 4
  if (status === 'in_progress' || hasPlate) return 2
  return 1
}

/** Normalize well param (e.g. A1 or A01 -> A01) for URL and display. */
function normalizeWellParam(value: string | null): string | null {
  const trimmed = value?.trim()
  if (!trimmed || !/^[A-Ha-h](0?[1-9]|1[0-2])$/.test(trimmed)) return null
  const row = trimmed.charAt(0).toUpperCase()
  const col = parseInt(trimmed.slice(1), 10)
  if (col < 1 || col > 12) return null
  return `${row}${col.toString().padStart(2, '0')}`
}

export default function QpcrExperimentDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [searchParams, setSearchParams] = useSearchParams()
  const { canWrite } = useUser()
  const { error: showError, success: showSuccess } = useToast()
  const [wellsUpdating, setWellsUpdating] = useState(false)
  const experimentId = id != null ? parseInt(id, 10) : NaN
  const experimentQuery = useQpcrExperiment(experimentId)
  const experimentStatus = fromQuery(experimentQuery)
  const scannerConfigsQuery = useQpcrScannerConfigurations()
  const scannerConfigs = scannerConfigsQuery.data ?? EMPTY_LIST
  const [data, setData] = useState<QpcrExperimentDetailResponse | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [selectedConfigId, setSelectedConfigId] = useState<string | null>(null)
  const [plateUploading, setPlateUploading] = useState(false)
  const [plateError, setPlateError] = useState<string | null>(null)
  const [resultsUploading, setResultsUploading] = useState(false)
  const [resultsError, setResultsError] = useState<string | null>(null)
  const [resultsMessage, setResultsMessage] = useState<string | null>(null)
  const [templateDownloading, setTemplateDownloading] = useState<'biorad' | 'quant_studio' | null>(null)
  const instrumentSelectRef = useRef<HTMLSelectElement>(null)
  const [targets, setTargets] = useState<TargetRow[]>(() => [{ key: '1', targetName: DEFAULT_TARGET_NAME, fluorophore: DEFAULT_FLUOROPHORE, reporter: DEFAULT_REPORTER }])
  const [instrumentType, setInstrumentType] = useState(DEFAULT_INSTRUMENT_TYPE)
  const [savingSettings, setSavingSettings] = useState(false)
  const selectedWellPosition = normalizeWellParam(searchParams.get('well'))
  const [wellDetails, setWellDetails] = useState<ContainerDetail | null>(null)
  const [wellDetailsLoading, setWellDetailsLoading] = useState(false)
  const [wellDetailsError, setWellDetailsError] = useState<string | null>(null)
  const prevExperimentSyncRef = useRef<{ id: number; targetsSig: string; instrumentType: string } | null>(null)

  const loadData = () => {
    void experimentQuery.refetch()
  }

  useEffect(() => {
    if (experimentQuery.data) {
      setData(experimentQuery.data)
    }
  }, [experimentQuery.data])

  useEffect(() => {
    if (selectedConfigId !== null) return
    const defaultConfig = defaultScannerConfiguration(scannerConfigs)
    if (defaultConfig) setSelectedConfigId(defaultConfig.id)
  }, [scannerConfigs, selectedConfigId])

  // Sync form state from data.experiment when it changes (during render to avoid extra pass)
   
  if (data?.experiment) {
    const exp = data.experiment
    const nextTargets = targetsFromExperiment(exp)
    const nextInstrument = orDefault(exp.instrumentType ?? null, DEFAULT_INSTRUMENT_TYPE)
    const targetsSig = JSON.stringify(exp.targets ?? [])
    const prev = prevExperimentSyncRef.current
    if (
      prev === null ||
      prev.id !== exp.id ||
      prev.targetsSig !== targetsSig ||
      prev.instrumentType !== nextInstrument
    ) {
      prevExperimentSyncRef.current = { id: exp.id, targetsSig, instrumentType: nextInstrument }
      setTargets(nextTargets)
      setInstrumentType(nextInstrument)
    }
  }

  // When URL well param or wells data changes, fetch container details for that well (must run before any early return)
  useEffect(() => {
    if (!selectedWellPosition || !data?.wells) {
      setWellDetails(null)
      setWellDetailsError(null)
      setWellDetailsLoading(false)
      return
    }
    const well = data.wells.find((w) => w.wellPosition === selectedWellPosition)
    const containerId = well?.storageContainerId
    setWellDetailsError(null)
    // Ignore a response that arrives after the user picked another well.
    let ignore = false
    if (containerId != null) {
      setWellDetailsLoading(true)
      setWellDetails(null)
      containersApi
        .get(containerId)
        .then((res) => {
          if (ignore) return
          setWellDetails(res)
          setWellDetailsError(null)
        })
        .catch((err: { response?: { data?: { error?: string } } }) => {
          if (ignore) return
          setWellDetailsError(err.response?.data?.error ?? 'Failed to load container details')
          setWellDetails(null)
        })
        .finally(() => {
          if (!ignore) setWellDetailsLoading(false)
        })
    } else {
      setWellDetails(null)
      setWellDetailsLoading(false)
    }
    return () => {
      ignore = true
    }
  }, [selectedWellPosition, data?.wells])

  if (!id || Number.isNaN(experimentId)) {
    return (
      <div className="qpcr-theme qpcr-page-bg">
        <div className="container mx-auto px-4 py-8 max-w-7xl">
          <div className="text-center py-12 text-app-danger-text font-medium">Invalid experiment ID</div>
          <Link to="/qpcr-experiments" className="text-app-accent hover:underline text-sm font-medium">
            Back to qPCR experiments
          </Link>
        </div>
      </div>
    )
  }

  if (experimentStatus === 'loading') {
    return (
      <div className="qpcr-theme qpcr-page-bg">
        <DetailPageSkeleton sections={1} />
      </div>
    )
  }

  if (experimentStatus === 'error') {
    return (
      <div className="qpcr-theme qpcr-page-bg">
        <div className="container mx-auto px-4 py-8 max-w-7xl">
          <PageError
            title="Could not load experiment"
            message={getQueryErrorMessage(experimentQuery.error, 'Failed to load experiment')}
            onRetry={() => void experimentQuery.refetch()}
          />
          <Link to="/qpcr-experiments" className="text-app-accent hover:underline text-sm font-medium mt-4 inline-block">
            Back to qPCR experiments
          </Link>
        </div>
      </div>
    )
  }

  if (!data) {
    return (
      <div className="qpcr-theme qpcr-page-bg">
        <div className="container mx-auto px-4 py-8 max-w-7xl">
          <div className="text-center py-12 text-app-danger-text font-medium">Experiment not found</div>
          <Link to="/qpcr-experiments" className="text-app-accent hover:underline text-sm font-medium">
            Back to qPCR experiments
          </Link>
        </div>
      </div>
    )
  }

  const { experiment, wells } = data
  const hasPlate = wells.length > 0
  const currentStep = getCurrentStep(experiment.status, hasPlate)

  const breadcrumbItems = [
    { label: 'qPCR Experiments', to: '/qpcr-experiments' },
    { label: experiment.name ?? `Experiment ${experiment.id}`, to: undefined },
  ]

  const apiBase = '/api'
  const templateBase = `${apiBase}/qpcr-experiments/${experiment.id}/template`
  const hasTargets = targets.length > 0 && targets.some((t) => t.targetName.trim() !== '')
  const formTargetsSig = JSON.stringify(
    targets.map((t) => ({
      targetName: t.targetName.trim() || DEFAULT_TARGET_NAME,
      fluorophore: t.fluorophore.trim() || null,
      reporter: t.reporter.trim() || null,
    }))
  )
   
   
  const serverTargetsSig = JSON.stringify(
    (experiment.targets ?? []).map((t) => ({
      targetName: t.targetName || DEFAULT_TARGET_NAME,
      fluorophore: t.fluorophore ?? null,
      reporter: t.reporter ?? null,
    }))
  )
  const formInstrument = instrumentType.trim() || null
  const serverInstrument = experiment.instrumentType ?? null
  const templateSettingsDirty = formTargetsSig !== serverTargetsSig || formInstrument !== serverInstrument

  const templateUrl = (format: 'biorad' | 'quant_studio') => {
    const params = new URLSearchParams({ format })
    if (format === 'quant_studio') {
      params.set('instrumentType', instrumentType.trim() || DEFAULT_INSTRUMENT_TYPE)
    }
    return `${templateBase}?${params.toString()}`
  }

  const handleDownloadTemplate = async (inst: (typeof INSTRUMENTS)[number]) => {
    if (!hasPlate || !hasTargets) return
    const format = inst.format as 'biorad' | 'quant_studio'
    setTemplateDownloading(format)
    try {
      const url = templateUrl(format)
      const res = await fetch(url, { credentials: 'include' })
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        const message = typeof body?.error === 'string' ? body.error : `Template download failed (${res.status})`
        showError(message)
        return
      }
      const blob = await res.blob()
      const disposition = res.headers.get('Content-Disposition')
      const match = disposition?.match(/filename="?([^";\n]+)"?/)
      const filename = match?.[1] ?? `qpcr-experiment-${experiment.id}-${inst.id}-template.${inst.ext}`
      const objectUrl = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = objectUrl
      a.download = filename
      a.click()
      URL.revokeObjectURL(objectUrl)
      showSuccess(`${inst.label} template downloaded`)
    } finally {
      setTemplateDownloading(null)
    }
  }

  const handleSaveSettings = async () => {
    if (!id) return
    setSavingSettings(true)
    try {
      await qpcrExperimentsApi.update(parseInt(id), {
        targets: targets.map((t) => ({
          targetName: t.targetName.trim() || DEFAULT_TARGET_NAME,
          fluorophore: t.fluorophore.trim() || null,
          reporter: t.reporter.trim() || null,
        })),
        instrumentType: instrumentType.trim() || null,
      })
      invalidateQpcrExperimentQueries(queryClient)
      loadData()
    } catch (err: unknown) {
      const msg =
        err && typeof err === 'object' && 'response' in err && typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === 'string'
          ? (err as { response: { data: { error: string } } }).response.data.error
          : 'Failed to save template settings'
      showError(msg)
    } finally {
      setSavingSettings(false)
    }
  }

  const addTarget = () => {
    setTargets((prev) => [
      ...prev,
      { key: `new-${Date.now()}`, targetName: DEFAULT_TARGET_NAME, fluorophore: DEFAULT_FLUOROPHORE, reporter: DEFAULT_REPORTER },
    ])
  }
  const removeTarget = (key: string) => {
    setTargets((prev) => (prev.length <= 1 ? prev : prev.filter((t) => t.key !== key)))
  }
  const updateTarget = (key: string, field: keyof TargetRow, value: string) => {
    setTargets((prev) => prev.map((t) => (t.key === key ? { ...t, [field]: value } : t)))
  }
  const targetsLocked = experiment.status === 'results_uploaded'

  const handleDelete = async () => {
    if (!id || !window.confirm('Delete this experiment and all its plate layout, template, and results? This cannot be undone.')) return
    setDeleting(true)
    try {
      await qpcrExperimentsApi.delete(parseInt(id))
      invalidateQpcrExperimentQueries(queryClient)
      navigate('/qpcr-experiments', { replace: true })
    } catch (err: unknown) {
      const message = err && typeof err === 'object' && 'response' in err && typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === 'string'
        ? (err as { response: { data: { error: string } } }).response.data.error
        : 'Failed to delete experiment'
      showError(message)
    } finally {
      setDeleting(false)
    }
  }

  const handleWellSelect = (position: string, _well: QpcrExperimentWell | undefined) => {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev)
        next.set('well', position)
        return next
      },
      { replace: false }
    )
  }

  const wellsEditable = canWrite && (experiment.status === 'setup' || experiment.status === 'in_progress')
  const wellMap = new Map(wells.map((w) => [w.wellPosition, w]))
  const selectedWell = selectedWellPosition != null ? wellMap.get(selectedWellPosition) : undefined
  const isSelectedWellEmpty = selectedWellPosition != null && wellDetails == null && !wellDetailsLoading && !wellDetailsError
  const isSelectedWellNTC = selectedWell != null && (selectedWell.barcode == null || selectedWell.barcode.trim() === '') && selectedWell.contentType === 'negative'

  const emptyWellPositions = allPlatePositions().filter((pos) => {
    const w = wellMap.get(pos)
    return w == null || w.barcode == null || w.barcode.trim() === ''
  })
  const ntcWellPositions = emptyWellPositions.filter((pos) => {
    const w = wellMap.get(pos)
    return w != null && w.contentType === 'negative'
  })

  /** Show the server's wells and refresh the cached experiment, or revisiting the page shows the old wells. */
  const applyUpdatedWells = (wells: QpcrExperimentWell[]) => {
    setData((prev) => (prev ? { ...prev, wells } : null))
    invalidateQpcrExperimentQueries(queryClient)
  }

  const handleSetWellContentType = async (contentType: 'empty' | 'negative') => {
    if (!id || !selectedWellPosition) return
    setWellsUpdating(true)
    try {
      const res = await qpcrExperimentsApi.updateWells(parseInt(id), { wellPosition: selectedWellPosition, contentType })
      applyUpdatedWells(res.wells)
      showSuccess(contentType === 'negative' ? 'Well set as NTC' : 'Well set as empty')
    } catch (err: unknown) {
      const msg = err && typeof err === 'object' && 'response' in err && typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === 'string'
        ? (err as { response: { data: { error: string } } }).response.data.error
        : 'Failed to update well'
      showError(msg)
    } finally {
      setWellsUpdating(false)
    }
  }

  const handleSetAllEmptyToNTC = async () => {
    if (!id || emptyWellPositions.length === 0) return
    setWellsUpdating(true)
    try {
      const res = await qpcrExperimentsApi.updateWells(parseInt(id), { positions: emptyWellPositions, contentType: 'negative' })
      applyUpdatedWells(res.wells)
      showSuccess(`Set ${emptyWellPositions.length} well(s) to NTC`)
    } catch (err: unknown) {
      const msg = err && typeof err === 'object' && 'response' in err && typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === 'string'
        ? (err as { response: { data: { error: string } } }).response.data.error
        : 'Failed to update wells'
      showError(msg)
    } finally {
      setWellsUpdating(false)
    }
  }

  const handleSetAllNTCToEmpty = async () => {
    if (!id || ntcWellPositions.length === 0) return
    setWellsUpdating(true)
    try {
      const res = await qpcrExperimentsApi.updateWells(parseInt(id), { positions: ntcWellPositions, contentType: 'empty' })
      applyUpdatedWells(res.wells)
      showSuccess(`Set ${ntcWellPositions.length} well(s) to empty`)
    } catch (err: unknown) {
      const msg = err && typeof err === 'object' && 'response' in err && typeof (err as { response?: { data?: { error?: string } } }).response?.data?.error === 'string'
        ? (err as { response: { data: { error: string } } }).response.data.error
        : 'Failed to update wells'
      showError(msg)
    } finally {
      setWellsUpdating(false)
    }
  }

  return (
    <div className="qpcr-theme qpcr-page-bg">
      <div className="container mx-auto px-4 py-8 max-w-7xl">
        <div className="mb-8">
          <EntityBreadcrumbs items={breadcrumbItems} />
          <div className="mt-3 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h1 className="text-2xl font-semibold text-app-text tracking-tight">
                {experiment.name ?? `qPCR Experiment ${experiment.id}`}
              </h1>
              <div className="mt-1.5 flex flex-wrap items-center gap-3 text-sm">
                <span className={getStatusPillClass(experiment.status)}>
                  {getStatusLabel(experiment.status)}
                </span>
                {experiment.plateBarcode && (
                  <span className="text-app-text-muted">Plate: {experiment.plateBarcode}</span>
                )}
              </div>
            </div>
            {canWrite && (
              <button
                type="button"
                onClick={handleDelete}
                disabled={deleting}
                className="qpcr-btn-danger"
              >
                {deleting ? 'Deleting…' : 'Delete experiment'}
              </button>
            )}
          </div>
        </div>

        {/* Step indicator */}
        <nav aria-label="Workflow steps" className="mb-8">
          <ol className="flex flex-wrap items-center gap-2 sm:gap-4">
            {STEPS.map((step, index) => {
              const isActive = currentStep === step.id
              const isPast = currentStep > step.id
              return (
                <li key={step.id} className="flex items-center gap-2 sm:gap-4">
                  <span
                    className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-medium transition-colors ${
                      isActive
                        ? 'bg-app-accent text-app-on-accent'
                        : isPast
                          ? 'bg-app-accent-muted text-app-accent-on-tint'
                          : 'bg-app-surface text-app-text-muted'
                    }`}
                  >
                    {step.id}
                  </span>
                  <span
                    className={`text-sm font-medium hidden sm:inline ${
                      isActive ? 'text-app-text' : isPast ? 'text-app-text-muted' : 'text-app-text-muted'
                    }`}
                  >
                    {step.label}
                  </span>
                  {index < STEPS.length - 1 && (
                    <span className="h-px w-4 bg-app-border sm:w-8" aria-hidden />
                  )}
                </li>
              )
            })}
          </ol>
        </nav>

        {/* Step 1: Plate layout */}
        <section className="qpcr-card p-6 mb-6">
          <h2 className="text-lg font-semibold text-app-text mb-1">1. Plate layout</h2>
          <p className="text-sm text-app-text-muted mb-4">
            Upload a CSV with micronix barcodes and well positions. Use the same scanner configuration as for container move.
          </p>
          {canWrite && (
            <div className="space-y-3">
              {plateError && (
                <p className="text-sm text-app-danger-text rounded-lg bg-app-trend-down/10 px-3 py-2" role="alert">
                  {plateError}
                </p>
              )}
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label className="block text-xs font-medium text-app-text-muted mb-1">Scanner config</label>
                  <select
                    value={selectedConfigId ?? ''}
                    onChange={(e) => setSelectedConfigId(e.target.value || null)}
                    className="qpcr-select w-auto min-w-[140px]"
                  >
                    {scannerConfigs.map((c) => (
                      <option key={c.id} value={c.id}>{c.name}</option>
                    ))}
                  </select>
                </div>
                <label className="file-input-label">
                  <input
                    type="file"
                    accept=".csv"
                    className="sr-only"
                    onChange={async (e) => {
                      const file = e.target.files?.[0]
                      if (!file || !id || !selectedConfigId) return
                      setPlateError(null)
                      setPlateUploading(true)
                      try {
                        const csvText = await file.text()
                        const res = await qpcrExperimentsApi.uploadPlate(parseInt(id), { csvText, scannerConfigurationId: selectedConfigId })
                        if (res.unresolved && res.unresolved.length > 0) { // eslint-disable-line @typescript-eslint/no-unnecessary-condition -- show error when unresolved present
                          setPlateError(`${res.unresolved.length} unresolved barcode(s): ${res.unresolved.map((u) => `${u.wellPosition}:${u.barcode}`).join(', ')}`)
                        }
                        invalidateQpcrExperimentQueries(queryClient)
                        loadData()
                      } catch (err: unknown) {
                        const msg = err && typeof err === 'object' && 'response' in err
                          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
                          : 'Upload failed'
                        setPlateError(msg ?? 'Upload failed')
                      } finally {
                        setPlateUploading(false)
                        e.target.value = ''
                      }
                    }}
                    disabled={plateUploading || !selectedConfigId}
                  />
                  {plateUploading ? 'Uploading…' : 'Choose CSV'}
                </label>
              </div>
            </div>
          )}

          {hasPlate && (
            <div className="mt-6 pt-6 border-t border-app-border grid grid-cols-1 lg:grid-cols-[auto_1fr] gap-x-6 gap-y-3 items-start">
              <div className="lg:col-span-2">
                <h3 className="text-sm font-medium text-app-text">96-well plate</h3>
                <p className="text-xs text-app-text-muted mt-1">Click a well to view container, specimen, and subject details.</p>
              </div>
              <div className="shrink-0">
                <QpcrWellPlate
                  wells={wells}
                  selectedWellPosition={selectedWellPosition}
                  onWellSelect={handleWellSelect}
                />
                {/* eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- show buttons when plate and editable */}
                {wellsEditable && hasPlate && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={handleSetAllEmptyToNTC}
                      disabled={wellsUpdating || emptyWellPositions.length === 0}
                      className="qpcr-btn-secondary text-xs py-1.5 px-2"
                    >
                      Set all empty to NTC
                    </button>
                    <button
                      type="button"
                      onClick={handleSetAllNTCToEmpty}
                      disabled={wellsUpdating || ntcWellPositions.length === 0}
                      className="qpcr-btn-secondary text-xs py-1.5 px-2"
                    >
                      Set all NTC to empty
                    </button>
                  </div>
                )}
              </div>
              <div className="qpcr-well-panel qpcr-card min-w-0 lg:min-w-[280px] lg:max-w-md p-4">
                {selectedWellPosition == null ? (
                  <p className="text-sm text-app-text-muted">Click a well to view container, specimen, and subject details.</p>
                ) : (
                  <>
                    <div className="mb-3">
                      <span className="inline-flex items-center rounded-full bg-app-surface px-2.5 py-0.5 text-xs font-medium text-app-text">
                        Well {selectedWellPosition}
                      </span>
                    </div>
                    {wellDetailsLoading && (
                      <p className="text-sm text-app-text-muted">Loading…</p>
                    )}
                    {wellDetailsError && (
                      <p className="text-sm text-app-danger-text rounded-lg bg-app-trend-down/10 px-3 py-2" role="alert">
                        {wellDetailsError}
                      </p>
                    )}
                    {!wellDetailsLoading && !wellDetailsError && wellDetails == null && (
                      <>
                        <p className="text-sm text-app-text-muted">No container in this well.</p>
                        {wellsEditable && isSelectedWellEmpty && (
                          <div className="mt-3 flex flex-col gap-2 rounded-lg border border-app-border bg-app-surface/80 p-3">
                            <p className="text-xs font-medium text-app-text-muted">
                              Type: {isSelectedWellNTC ? 'NTC' : 'Empty'}
                            </p>
                            <div className="flex flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => handleSetWellContentType('negative')}
                                disabled={wellsUpdating || isSelectedWellNTC}
                                className="qpcr-btn-secondary text-xs py-1.5 px-2"
                              >
                                Set as NTC
                              </button>
                              <button
                                type="button"
                                onClick={() => handleSetWellContentType('empty')}
                                disabled={wellsUpdating || !isSelectedWellNTC}
                                className="qpcr-btn-secondary text-xs py-1.5 px-2"
                              >
                                Set as empty
                              </button>
                            </div>
                          </div>
                        )}
                      </>
                    )}
                    {!wellDetailsLoading && !wellDetailsError && wellDetails != null && (
                      <div className="qpcr-reveal flex flex-col gap-4">
                        <div className="flex gap-3 rounded-lg border border-app-border bg-app-surface/80 p-3">
                          <span className="text-app-text-muted mt-0.5 shrink-0" aria-hidden>
                            {getContainerTypeIcon(wellDetails.container.containerType)}
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-medium text-app-text-muted">Container</p>
                            <p className="text-sm font-medium text-app-text truncate">
                              {getContainerTypeName(wellDetails.container.containerType)}
                              {wellDetails.container.collection?.name != null && (
                                <> · {wellDetails.container.collection.name}</>
                              )}
                            </p>
                            {wellDetails.container.collection &&
                              'position' in wellDetails.container.collection &&
                              wellDetails.container.collection.position != null && (
                              <p className="text-xs text-app-text-muted">Position: {wellDetails.container.collection.position}</p>
                            )}
                            {wellDetails.container.id != null ? ( // eslint-disable-line @typescript-eslint/no-unnecessary-condition -- optional container id
                              <Link
                                to={`/containers/${wellDetails.container.id}`}
                                className="qpcr-well-panel-link text-sm mt-1 inline-block"
                              >
                                View container →
                              </Link>
                            ) : null}
                          </div>
                        </div>
                        <div className="flex gap-3 rounded-lg border border-app-border bg-app-surface/80 p-3">
                          <span className="text-app-text-muted mt-0.5 shrink-0" aria-hidden>
                            {wellDetails.specimen?.specimenType?.name != null
                              ? getSpecimenTypeIcon(wellDetails.specimen.specimenType.name)
                              : null}
                          </span>
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-medium text-app-text-muted">Specimen</p>
                            <p className="text-sm font-medium text-app-text truncate">
                              {wellDetails.specimen?.specimenType?.name != null ? wellDetails.specimen.specimenType.name : '—'}
                            </p>
                            {wellDetails.specimen?.collectionDate != null && (
                              <p className="text-xs text-app-text-muted">Collected: {wellDetails.specimen.collectionDate}</p>
                            )}
                            {wellDetails.specimen?.id != null && (
                              <Link
                                to={`/specimens/${wellDetails.specimen.id}`}
                                className="qpcr-well-panel-link text-sm mt-1 inline-block"
                              >
                                View specimen →
                              </Link>
                            )}
                          </div>
                        </div>
                        <div className="flex gap-3 rounded-lg border border-app-border bg-app-surface/80 p-3">
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-medium text-app-text-muted">
                              {wellDetails.source?.type === 'subject' ? 'Subject' : 'Control'}
                            </p>
                            <p className="text-sm font-medium text-app-text truncate">
                              {wellDetails.source?.name ?? '—'}
                            </p>
                            { }
                            {/* eslint-disable @typescript-eslint/no-unnecessary-condition -- runtime discriminator for source */}
                            {wellDetails.source?.type === 'subject' && wellDetails.source.study != null && (
                              <p className="text-xs text-app-text-muted">
                                Study: {wellDetails.source.study.code}
                                {wellDetails.source.study.title != null ? ` — ${wellDetails.source.study.title}` : ''}
                              </p>
                            )}
                            {wellDetails.source?.type === 'control' && wellDetails.source.definition != null && (
                              <p className="text-xs text-app-text-muted">{wellDetails.source.definition.name}</p>
                            )}
                            {wellDetails.source?.type === 'subject' && wellDetails.source.id != null && (
                              <Link
                                to={`/subjects/${wellDetails.source.id}`}
                                className="qpcr-well-panel-link text-sm mt-1 inline-block"
                              >
                                View subject →
                              </Link>
                            )}
                            {wellDetails.source?.type === 'control' && wellDetails.source.id != null && (
                              <Link
                                to={`/blood-controls/batches/${wellDetails.source.id}`}
                                className="qpcr-well-panel-link text-sm mt-1 inline-block"
                              >
                                View batch →
                              </Link>
                            )}
                            {/* eslint-enable @typescript-eslint/no-unnecessary-condition */}
                          </div>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          )}
        </section>

        {/* Step 2: Template */}
        <section className={`qpcr-card p-6 mb-6 ${!hasPlate ? 'opacity-75' : ''}`}>
          <h2 className="text-lg font-semibold text-app-text mb-1">2. Template settings and download</h2>
          <p className="text-sm text-app-text-muted mb-4">
            Templates use study subject names for samples and parasite density for standard controls. Add one or more targets (multiplex); each target can have its own fluorophore/reporter.
          </p>
          <div className="space-y-4">
            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <span className="text-xs font-medium text-app-text-muted">Targets</span>
                {canWrite && !targetsLocked && (
                  <button type="button" onClick={addTarget} className="qpcr-btn-secondary text-xs py-1.5 px-2">
                    Add target
                  </button>
                )}
              </div>
              <ul className="space-y-3">
                {targets.map((t) => (
                  <li key={t.key} className="flex flex-wrap items-end gap-3 rounded-lg border border-app-border bg-app-surface/80 p-3">
                    <div className="min-w-[100px] flex-1">
                      <label className="block text-xs font-medium text-app-text-muted mb-1">Target name</label>
                      <input
                        type="text"
                        value={t.targetName}
                        onChange={(e) => updateTarget(t.key, 'targetName', e.target.value)}
                        className="qpcr-input text-sm"
                        placeholder="e.g. varATS"
                        disabled={targetsLocked}
                        readOnly={targetsLocked}
                      />
                    </div>
                    <div className="min-w-[90px]">
                      <label className="block text-xs font-medium text-app-text-muted mb-1">Fluorophore (Bio-Rad)</label>
                      <select
                        value={t.fluorophore}
                        onChange={(e) => updateTarget(t.key, 'fluorophore', e.target.value)}
                        className="qpcr-select text-sm"
                        disabled={targetsLocked}
                      >
                        {fluorophoreOptions(t.fluorophore).map((opt) => (
                          <option key={opt} value={opt}>{opt}</option>
                        ))}
                      </select>
                    </div>
                    <div className="min-w-[90px]">
                      <label className="block text-xs font-medium text-app-text-muted mb-1">Reporter (Quant Studio)</label>
                      <select
                        value={t.reporter}
                        onChange={(e) => updateTarget(t.key, 'reporter', e.target.value)}
                        className="qpcr-select text-sm"
                        disabled={targetsLocked}
                      >
                        {fluorophoreOptions(t.reporter).map((opt) => (
                          <option key={opt} value={opt}>{opt}</option>
                        ))}
                      </select>
                    </div>
                    {canWrite && !targetsLocked && targets.length > 1 && (
                      <button
                        type="button"
                        onClick={() => removeTarget(t.key)}
                        className="qpcr-btn-danger text-xs py-1.5 px-2"
                        aria-label={`Remove target ${t.targetName}`}
                      >
                        Remove
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-xs text-app-text-muted">Quencher (Quant Studio): SYBR → None, others → NFQ-MGB.</p>
            </div>
            <div>
              <label className="block text-xs font-medium text-app-text-muted mb-1">Instrument type (Quant Studio)</label>
              <input
                type="text"
                value={instrumentType}
                onChange={(e) => setInstrumentType(e.target.value)}
                className="qpcr-input text-sm max-w-md"
                placeholder="e.g. QuantStudio 5 Real-Time PCR System"
                disabled={targetsLocked}
                readOnly={targetsLocked}
              />
            </div>
            {canWrite && !targetsLocked && (
              <button
                type="button"
                onClick={handleSaveSettings}
                disabled={savingSettings}
                className="qpcr-btn-secondary text-sm"
              >
                {savingSettings ? 'Saving…' : 'Save settings'}
              </button>
            )}
          </div>
          {templateSettingsDirty && canWrite && !targetsLocked && (
            <div className="mt-4 rounded-lg border border-app-standard/30 bg-app-standard-muted px-4 py-3 text-sm text-app-warning-text" role="alert">
              <strong>Unsaved template settings.</strong> Save your settings before downloading a template.
            </div>
          )}
          <div className="mt-4 flex flex-wrap gap-3">
            {!hasTargets ? (
              <span className="text-sm text-app-text-muted">Add at least one target to download template.</span>
            ) : (
              <>
                {/* eslint-disable @typescript-eslint/no-unnecessary-condition -- template download button state */}
                {INSTRUMENTS.map((inst) => (
                  <button
                    key={inst.id}
                    type="button"
                    disabled={!hasPlate || !hasTargets || templateSettingsDirty || templateDownloading !== null}
                    onClick={() => handleDownloadTemplate(inst)}
                    className={hasPlate && !templateSettingsDirty && (templateDownloading == null) ? 'qpcr-btn-primary' : 'qpcr-btn-primary opacity-50 cursor-not-allowed'}
                    aria-disabled={!hasPlate || !hasTargets || templateSettingsDirty || templateDownloading !== null}
                    title={templateSettingsDirty ? 'Save your settings before downloading' : undefined}
                  >
                    {templateDownloading === (inst.format as 'biorad' | 'quant_studio') ? 'Downloading…' : `Download ${inst.label} (${inst.ext.toUpperCase()})`}
                  </button>
                ))}
                {/* eslint-enable @typescript-eslint/no-unnecessary-condition */}
              </>
            )}
          </div>
          {!hasPlate && hasTargets && (
            <p className="mt-2 text-xs text-app-text-muted">Upload a plate layout above to enable template download.</p>
          )}
        </section>

        {/* Bridge */}
        <p className="text-sm text-app-text-muted mb-6 py-3 px-4 rounded-xl bg-app-surface border border-app-border">
          <strong>3. Run.</strong> Load the downloaded template on your qPCR instrument and run the assay. Then return here to import results.
        </p>

        {/* Step 4: Import results */}
        <section className="qpcr-card p-6">
          <h2 className="text-lg font-semibold text-app-text mb-1">4. Import results</h2>
          <p className="text-sm text-app-text-muted mb-4">
            Upload the result file from your instrument (Bio-Rad CSV or Quant Studio XLS).
          </p>
          {/* eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- feature flag and permission */}
          {QPCR_RESULTS_UPLOAD_ENABLED && canWrite && (
            <div className="space-y-3">
              {resultsError && (
                <p className="text-sm text-app-danger-text rounded-lg bg-app-trend-down/10 px-3 py-2" role="alert">
                  {resultsError}
                </p>
              )}
              {resultsMessage && (
                <p className="text-sm text-app-text rounded-lg bg-app-surface px-3 py-2" role="status">
                  {resultsMessage}
                </p>
              )}
              <div className="flex flex-wrap items-end gap-3">
                <div>
                  <label className="block text-xs font-medium text-app-text-muted mb-1">Instrument</label>
                  <select
                    ref={instrumentSelectRef}
                    className="qpcr-select w-auto min-w-[180px]"
                    defaultValue="Biorad_CFX"
                  >
                    <option value="Biorad_CFX">Bio-Rad CFX (CSV)</option>
                    <option value="QuantStudio">Quant Studio (XLS)</option>
                  </select>
                </div>
                <label className="file-input-label">
                  <input
                    type="file"
                    accept=".csv,.xls,.xlsx"
                    className="sr-only"
                    onChange={async (e) => {
                      const file = e.target.files?.[0]
                      if (!file || !id) return
                      setResultsError(null)
                      setResultsMessage(null)
                      setResultsUploading(true)
                      try {
                        const buf = await file.arrayBuffer()
                        const base64 = bytesToBase64(new Uint8Array(buf))
                        const resultInstrument = (instrumentSelectRef.current?.value as 'Biorad_CFX' | 'QuantStudio' | undefined) ?? 'Biorad_CFX'
                        const uploaded = await qpcrExperimentsApi.uploadResults(parseInt(id), { fileContent: base64, fileName: file.name, instrumentType: resultInstrument })
                        setResultsMessage(qpcrResultsUploadMessage(uploaded))
                        invalidateQpcrExperimentQueries(queryClient)
                        loadData()
                      } catch (err: unknown) {
                        const msg = err && typeof err === 'object' && 'response' in err
                          ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
                          : 'Upload failed'
                        setResultsError(msg ?? 'Upload failed')
                      } finally {
                        setResultsUploading(false)
                        e.target.value = ''
                      }
                    }}
                    disabled={resultsUploading}
                  />
                  {resultsUploading ? 'Uploading…' : 'Choose file'}
                </label>
              </div>
            </div>
          )}
          {/* eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- feature flag may be enabled later */}
          {!QPCR_RESULTS_UPLOAD_ENABLED && (
            <p className="text-sm text-app-text-muted rounded-lg bg-app-surface px-3 py-2">
              Result import is temporarily unavailable.
            </p>
          )}
        </section>
      </div>
    </div>
  )
}
