import { useState, useRef, useMemo } from 'react'
import type { Specimen } from '../../lib/api/types';
import { useNavigate } from 'react-router-dom'
import StudyPicker from '../StudyPicker'
import ContainerRegistration, { type ContainerData } from '../ContainerRegistration'
import { useModifierHotkey } from '../../hooks/useHotkey'
import {
  useCreateSpecimen,
  useCreateSpecimenWithNewSubject,
  type CreateSpecimenInput,
} from '../../hooks/useSpecimens'
import {
  useSpecimenFormCatalogs,
  type SpecimenFormSourceType,
} from '../../hooks/useSpecimenFormCatalogs'
import { getQueryErrorMessage } from '../../ui'

function getApiErrorMessage(err: unknown, fallback: string): string {
  if (
    err &&
    typeof err === 'object' &&
    'response' in err &&
    err.response &&
    typeof (err.response as { data?: { error?: string } }).data?.error === 'string'
  ) {
    return (err.response as { data: { error: string } }).data.error
  }
  return fallback
}

interface SpecimenFormProps {
  specimen?: Specimen
  subjectId?: number
  studyId?: number
  studyShortCode?: string
  subjectName?: string
  controlBatchId?: number
  controlBatchName?: string
  onSuccess?: () => void
  onCancel: () => void
}

export default function SpecimenForm({
  specimen,
  subjectId,
  studyId,
  studyShortCode,
  subjectName,
  controlBatchId,
  controlBatchName,
  onSuccess,
  onCancel
}: SpecimenFormProps) {
  const navigate = useNavigate()
  const createSpecimen = useCreateSpecimen({ silent: true })
  const createSpecimenWithNewSubject = useCreateSpecimenWithNewSubject({ silent: true })
  const loading = createSpecimen.isPending || createSpecimenWithNewSubject.isPending
  const [error, setError] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const [formData, setFormData] = useState({
    sourceType: (subjectId ? 'subject' : (controlBatchId ? 'control' : (specimen?.sourceType || 'subject'))) as 'subject' | 'control' | 'reagent' | 'cell_line' | 'plasmid' | 'standard',
    sourceId: subjectId || controlBatchId || specimen?.sourceId || 0,
    studyId: studyId || 0,
    studyShortCode: studyShortCode || '',
    subjectName: subjectName || controlBatchName || '',
    createNewSubject: false,
    specimenTypeId: specimen?.specimenTypeId || 0,
    specimenTypeName: '',
    collectionDate: specimen?.collectionDate || '',
  })
  const [containerData, setContainerData] = useState<ContainerData | null>(null)
  const [containerValid, setContainerValid] = useState(true)

  const effectiveStudyId = (formData.studyId || studyId) ?? 0
  const catalogs = useSpecimenFormCatalogs({
    studyId: effectiveStudyId,
    sourceType: formData.sourceType as SpecimenFormSourceType,
  })
  const {
    studies,
    specimenTypes,
    subjects,
    controls,
    reagents,
    cellLines,
    plasmids,
    standards,
    studiesQuery,
    specimenTypesQuery,
    subjectsQuery,
    controlsQuery,
    reagentsQuery,
    cellLinesQuery,
    plasmidsQuery,
    standardsQuery,
  } = catalogs

  const readError = useMemo(() => {
    if (studiesQuery.isError) {
      return getQueryErrorMessage(studiesQuery.error, 'Failed to load studies')
    }
    if (specimenTypesQuery.isError) {
      return getQueryErrorMessage(specimenTypesQuery.error, 'Failed to load specimen types')
    }
    if (formData.sourceType === 'subject' && effectiveStudyId > 0 && subjectsQuery.isError) {
      return getQueryErrorMessage(subjectsQuery.error, 'Failed to load subjects')
    }
    if (formData.sourceType === 'control' && controlsQuery.isError) {
      return getQueryErrorMessage(controlsQuery.error, 'Failed to load controls')
    }
    if (formData.sourceType === 'reagent' && reagentsQuery.isError) {
      return getQueryErrorMessage(reagentsQuery.error, 'Failed to load reagents')
    }
    if (formData.sourceType === 'cell_line' && cellLinesQuery.isError) {
      return getQueryErrorMessage(cellLinesQuery.error, 'Failed to load cell lines')
    }
    if (formData.sourceType === 'plasmid' && plasmidsQuery.isError) {
      return getQueryErrorMessage(plasmidsQuery.error, 'Failed to load plasmids')
    }
    if (formData.sourceType === 'standard' && standardsQuery.isError) {
      return getQueryErrorMessage(standardsQuery.error, 'Failed to load standards')
    }
    return null
  }, [
    studiesQuery.isError,
    studiesQuery.error,
    specimenTypesQuery.isError,
    specimenTypesQuery.error,
    subjectsQuery.isError,
    subjectsQuery.error,
    controlsQuery.isError,
    controlsQuery.error,
    reagentsQuery.isError,
    reagentsQuery.error,
    cellLinesQuery.isError,
    cellLinesQuery.error,
    plasmidsQuery.isError,
    plasmidsQuery.error,
    standardsQuery.isError,
    standardsQuery.error,
    formData.sourceType,
    effectiveStudyId,
  ])

  const retryCatalogs = () => {
    void studiesQuery.refetch()
    void specimenTypesQuery.refetch()
    if (formData.sourceType === 'subject' && effectiveStudyId > 0) {
      void subjectsQuery.refetch()
    }
    if (formData.sourceType === 'control') void controlsQuery.refetch()
    if (formData.sourceType === 'reagent') void reagentsQuery.refetch()
    if (formData.sourceType === 'cell_line') void cellLinesQuery.refetch()
    if (formData.sourceType === 'plasmid') void plasmidsQuery.refetch()
    if (formData.sourceType === 'standard') void standardsQuery.refetch()
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    try {
      if (specimen) {
        setError('Update not yet implemented')
        return
      }

      const navigateToCreated = (created: Specimen) => {
        if (onSuccess) {
          onSuccess()
        } else if (created.id) {
          navigate(`/specimens/${created.id}`)
        } else {
          navigate('/statistics')
        }
      }

      // A new subject is created with its specimen in one request, so a specimen that fails
      // (e.g. a duplicate barcode) leaves no subject behind and a retry starts clean.
      if (formData.sourceType === 'subject' && formData.createNewSubject) {
        const studyShortCode =
          formData.studyShortCode || studies.find((s) => s.id === formData.studyId)?.shortCode || ''
        if (!formData.studyId || !studyShortCode || !formData.subjectName.trim()) {
          setError('Please select a study and enter a subject name')
          return
        }
        const specimenTypeName =
          formData.specimenTypeName || specimenTypes.find((t) => t.id === formData.specimenTypeId)?.name
        if (!specimenTypeName) {
          setError('Please select a specimen type')
          return
        }
        const created = await createSpecimenWithNewSubject.mutateAsync({
          studyShortCode,
          subjectName: formData.subjectName.trim(),
          specimenTypeName,
          ...(formData.collectionDate ? { collectionDate: formData.collectionDate } : {}),
          ...(containerData ? { container: containerData } : {}),
        })
        navigateToCreated(created)
        return
      }

      const data: CreateSpecimenInput = {
        sourceType: formData.sourceType,
      }

      const effectiveStudyId = formData.studyId || studyId

      if (formData.sourceType === 'subject') {
        if (subjectId) {
          data.sourceId = subjectId
        } else if (formData.sourceId) {
          data.sourceId = formData.sourceId
        } else if (formData.studyShortCode && formData.subjectName) {
          data.studyShortCode = formData.studyShortCode
          data.subjectName = formData.subjectName
        } else {
          setError('Please select or create a subject')
          return
        }
        if (effectiveStudyId) {
          data.studyId = effectiveStudyId
        }
      } else if (formData.sourceType === 'control') {
        data.sourceId = controlBatchId || formData.sourceId
      } else {
        data.sourceId = formData.sourceId
      }

      if (formData.specimenTypeName) {
        data.specimenTypeName = formData.specimenTypeName
      } else if (formData.specimenTypeId) {
        data.specimenTypeId = formData.specimenTypeId
      } else {
        setError('Please select a specimen type')
        return
      }

      if (formData.collectionDate) {
        data.collectionDate = formData.collectionDate
      }

      if (containerData) {
        data.container = containerData
      }

      const created = await createSpecimen.mutateAsync(data)
      navigateToCreated(created)
    } catch (err: unknown) {
      setError(getApiErrorMessage(err, 'Failed to save specimen'))
    }
  }

  // Cmd/Ctrl+Enter to submit
  useModifierHotkey('enter', (e) => {
    if (!loading && containerValid && formRef.current) {
      e.preventDefault()
      formRef.current.requestSubmit()
    }
  }, { preventDefault: true, enableOnFormTags: true })

  return (
    <form ref={formRef} onSubmit={handleSubmit} className="space-y-6">
      {readError && (
        <div className="bg-app-trend-down/10 border border-app-trend-down text-app-danger-text px-4 py-3 rounded space-y-2">
          <p>{readError}</p>
          <button
            type="button"
            onClick={retryCatalogs}
            className="text-sm underline hover:no-underline"
          >
            Retry loading options
          </button>
        </div>
      )}

      {error && (
        <div role="alert" className="bg-app-trend-down/10 border border-app-trend-down text-app-danger-text px-4 py-3 rounded">
          {error}
        </div>
      )}

      {!subjectId && !controlBatchId && (
        <div className="space-y-4">
          <h2 className="text-lg font-semibold text-app-text">Source & Study</h2>
          <div>
            <label htmlFor="specimen-source-type" className="block text-sm font-medium text-app-text mb-2">
              Source Type *
            </label>
            <select
              id="specimen-source-type"
              value={formData.sourceType}
              onChange={(e) => setFormData({ ...formData, sourceType: e.target.value as any, sourceId: 0 })}
              required
              className="form-select"
            >
              <option value="subject">Subject</option>
              <option value="control">Control</option>
              <option value="reagent">Reagent</option>
              <option value="cell_line">Cell Line</option>
              <option value="plasmid">Plasmid</option>
              <option value="standard">Standard</option>
            </select>
          </div>

          {formData.sourceType === 'control' && (
            <div>
              <label htmlFor="specimen-source" className="block text-sm font-medium text-app-text mb-2">
                Control *
              </label>
              <select
                id="specimen-source"
                value={formData.sourceId || 0}
                onChange={(e) => setFormData({ ...formData, sourceId: parseInt(e.target.value) || 0 })}
                required
                className="form-select"
              >
                <option value={0}>Select a control</option>
                {controls.map((control) => (
                  <option key={control.id} value={control.id}>
                    {control.name} ({control.controlType})
                  </option>
                ))}
              </select>
            </div>
          )}

          {formData.sourceType === 'reagent' && (
            <div>
              <label htmlFor="specimen-source" className="block text-sm font-medium text-app-text mb-2">
                Reagent *
              </label>
              <select
                id="specimen-source"
                value={formData.sourceId || 0}
                onChange={(e) => setFormData({ ...formData, sourceId: parseInt(e.target.value) || 0 })}
                required
                className="form-select"
              >
                <option value={0}>Select a reagent</option>
                {reagents.map((reagent) => (
                  <option key={reagent.id} value={reagent.id}>
                    {reagent.name} ({reagent.reagentType})
                    {reagent.catalogNumber && ` - ${reagent.catalogNumber}`}
                    {reagent.lotNumber && ` Lot: ${reagent.lotNumber}`}
                  </option>
                ))}
              </select>
            </div>
          )}

          {formData.sourceType === 'cell_line' && (
            <div>
              <label htmlFor="specimen-source" className="block text-sm font-medium text-app-text mb-2">
                Cell Line *
              </label>
              <select
                id="specimen-source"
                value={formData.sourceId || 0}
                onChange={(e) => setFormData({ ...formData, sourceId: parseInt(e.target.value) || 0 })}
                required
                className="form-select"
              >
                <option value={0}>Select a cell line</option>
                {cellLines.map((cellLine) => (
                  <option key={cellLine.id} value={cellLine.id}>
                    {cellLine.name} ({cellLine.species}
                    {cellLine.strain && ` - ${cellLine.strain}`})
                  </option>
                ))}
              </select>
            </div>
          )}

          {formData.sourceType === 'plasmid' && (
            <div>
              <label htmlFor="specimen-source" className="block text-sm font-medium text-app-text mb-2">
                Plasmid *
              </label>
              <select
                id="specimen-source"
                value={formData.sourceId || 0}
                onChange={(e) => setFormData({ ...formData, sourceId: parseInt(e.target.value) || 0 })}
                required
                className="form-select"
              >
                <option value={0}>Select a plasmid</option>
                {plasmids.map((plasmid) => (
                  <option key={plasmid.id} value={plasmid.id}>
                    {plasmid.name}
                    {plasmid.insertName && ` - ${plasmid.insertName}`}
                    {plasmid.backbone && ` (${plasmid.backbone})`}
                  </option>
                ))}
              </select>
            </div>
          )}

          {formData.sourceType === 'standard' && (
            <div>
              <label htmlFor="specimen-source" className="block text-sm font-medium text-app-text mb-2">
                Standard *
              </label>
              <select
                id="specimen-source"
                value={formData.sourceId || 0}
                onChange={(e) => setFormData({ ...formData, sourceId: parseInt(e.target.value) || 0 })}
                required
                className="form-select"
              >
                <option value={0}>Select a standard</option>
                {standards.map((standard) => (
                  <option key={standard.id} value={standard.id}>
                    {standard.name} ({standard.standardType})
                    {standard.manufacturer && ` - ${standard.manufacturer}`}
                    {standard.catalogNumber && ` ${standard.catalogNumber}`}
                  </option>
                ))}
              </select>
            </div>
          )}

          {formData.sourceType === 'subject' && (
            <div className="space-y-4">
              <div>
                <label htmlFor="specimen-study" className="block text-sm font-medium text-app-text mb-2">
                  Study *
                </label>
                <StudyPicker
                  value={formData.studyId || undefined}
                  onChange={(id) => {
                    const selectedStudy = studies.find(s => s.id === id)
                    setFormData({
                      ...formData,
                      studyId: id,
                      studyShortCode: selectedStudy?.shortCode || '',
                      sourceId: 0,
                      createNewSubject: false,
                    })
                  }}
                />
              </div>

              {formData.studyId > 0 && (
                <div className="space-y-4">
                  <div className="flex items-center space-x-2">
                    <input
                      type="checkbox"
                      id="create-new-subject"
                      checked={formData.createNewSubject}
                      onChange={(e) =>
                        setFormData({
                          ...formData,
                          createNewSubject: e.target.checked,
                          sourceId: 0,
                          subjectName: '',
                        })
                      }
                      className="h-4 w-4 text-app-accent focus:ring-app-accent border-app-border rounded"
                    />
                    <label htmlFor="create-new-subject" className="text-sm font-medium text-app-text cursor-pointer">
                      Create New Subject
                    </label>
                  </div>

                  {formData.createNewSubject ? (
                    <div>
                      <label htmlFor="new-subject-name" className="block text-sm font-medium text-app-text mb-2">
                        Subject Name *
                      </label>
                      <input
                        id="new-subject-name"
                        type="text"
                        value={formData.subjectName}
                        onChange={(e) =>
                          setFormData({ ...formData, subjectName: e.target.value })
                        }
                        required
                        className="form-input"
                        placeholder="Enter subject name"
                      />
                    </div>
                  ) : (
                    <div>
                      <label htmlFor="specimen-subject" className="block text-sm font-medium text-app-text mb-2">
                        Subject *
                      </label>
                      <select
                        id="specimen-subject"
                        value={formData.sourceId}
                        onChange={(e) => {
                          const selectedSubject = subjects.find(s => s.id === parseInt(e.target.value))
                          setFormData({
                            ...formData,
                            sourceId: parseInt(e.target.value),
                            subjectName: selectedSubject?.name || '',
                          })
                        }}
                        required
                        className="form-select"
                      >
                        <option value={0}>Select a subject</option>
                        {subjects
                          .slice()
                          .sort((a, b) => a.name.localeCompare(b.name))
                          .map((subject) => (
                            <option key={subject.id} value={subject.id}>
                              {subject.name}
                              {typeof subject.specimenCount === 'number'
                                ? ` (${subject.specimenCount} specimens)`
                                : ''}
                            </option>
                          ))}
                      </select>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="space-y-4">
        <h2 className="text-lg font-semibold text-app-text">Specimen Details</h2>
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <label htmlFor="specimen-type" className="block text-sm font-medium text-app-text mb-2">
              Specimen Type *
            </label>
            <select
              id="specimen-type"
              value={formData.specimenTypeName || formData.specimenTypeId || 0}
              onChange={(e) => {
                const selectedType = specimenTypes.find(t => t.id === parseInt(e.target.value) || t.name === e.target.value)
                setFormData({
                  ...formData,
                  specimenTypeId: selectedType?.id || 0,
                  specimenTypeName: selectedType?.name || '',
                })
              }}
              required
              className="form-select"
            >
              <option value={0}>Select a specimen type</option>
              {specimenTypes.map((type) => (
                <option key={type.id} value={type.name}>
                  {type.name}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="collection-date" className="block text-sm font-medium text-app-text mb-2">
              Collection Date
            </label>
            <input
              id="collection-date"
              type="date"
              value={formData.collectionDate}
              onChange={(e) => setFormData({ ...formData, collectionDate: e.target.value })}
              className="form-input"
            />
          </div>
        </div>
      </div>

      <ContainerRegistration
        mode="optional"
        defaultValue={containerData || undefined}
        onChange={(data) => setContainerData(data)}
        onValidationChange={(isValid) => setContainerValid(isValid)}
      />

      <div className="flex justify-end space-x-3 pt-4 border-t border-app-border">
        <button
          type="button"
          onClick={onCancel}
          className="px-4 py-2 border border-app-border rounded-lg text-app-text hover:bg-app-surface transition-colors"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={loading || !containerValid}
          className="px-4 py-2 bg-app-accent text-app-on-accent rounded-lg hover:bg-app-accent-hover disabled:opacity-50 transition-colors"
        >
          {loading ? 'Saving...' : specimen ? 'Update' : 'Create'}
        </button>
      </div>
    </form>
  )
}
