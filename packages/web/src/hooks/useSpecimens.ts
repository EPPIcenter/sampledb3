import { useQuery, useMutation, useQueryClient, keepPreviousData, type QueryClient } from '@tanstack/react-query'
import { specimensApi, type SpecimenListParams } from '../lib/api/specimens'
import { containersApi } from '../lib/api/containers'
import { subjectsApi } from '../lib/api/subjects'
import { studiesApi } from '../lib/api/studies'
import { controlsApi } from '../lib/api/controls'
import type { Specimen } from '../lib/api/types'
import type { ContainerData } from '../components/ContainerRegistration'
import {
  flatContainerRegistrationToWriteInput,
  isFlatContainerRegistration,
  type SpecimenContainerWriteInput,
} from '../lib/specimen-container-payload'
import { useToast } from '../contexts/ToastContext'
import { invalidateDashboardQueries } from './useDashboard'
import { activityKeys } from './useActivity'
import { studyKeys } from './useStudies'
import { subjectKeys } from './useSubjects'
import { controlKeys } from './useControls'

export type SpecimenSourceInfo = {
  type: string
  id: number
  name: string
  study?: {
    id: number
    title: string
    code: string
  }
  definition?: {
    id: number
    name: string
  }
}

export const specimenKeys = {
  all: ['specimens'] as const,
  lists: () => [...specimenKeys.all, 'list'] as const,
  list: (filters?: SpecimenListParams) => [...specimenKeys.lists(), filters] as const,
  details: () => [...specimenKeys.all, 'detail'] as const,
  detail: (id: number) => [...specimenKeys.details(), id] as const,
  sourceInfo: (id: number) => [...specimenKeys.detail(id), 'source-info'] as const,
  containers: (specimenId: string | number) => ['containers', 'specimen', specimenId] as const,
}

export type CreateSpecimenInput = {
  sourceType: 'subject' | 'control' | 'reagent' | 'cell_line' | 'plasmid' | 'standard'
  sourceId?: number
  studyShortCode?: string
  subjectName?: string
  specimenTypeId?: number
  specimenTypeName?: string
  collectionDate?: string
  /** Flat form state; mapped to write shape before API call. */
  container?: ContainerData | SpecimenContainerWriteInput
  /** When known before create (e.g. form state); API response studyId takes precedence. */
  studyId?: number
}

function getMutationErrorMessage(err: unknown, fallback: string): string {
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

/** Refresh list, dashboard, and contextual detail queries after specimen writes. */
export function invalidateSpecimenQueries(
  queryClient: QueryClient,
  ctx: {
    specimen: Specimen
    studyId?: number
  }
) {
  void queryClient.invalidateQueries({ queryKey: specimenKeys.lists() })
  invalidateDashboardQueries(queryClient)
  void queryClient.invalidateQueries({ queryKey: activityKeys.all })

  const studyId = ctx.specimen.studyId ?? ctx.studyId
  const subjectId = ctx.specimen.studySubjectId
  if (subjectId != null) {
    void queryClient.invalidateQueries({ queryKey: subjectKeys.detail(subjectId) })
    void queryClient.invalidateQueries({ queryKey: subjectKeys.summary(subjectId) })
  }
  if (studyId != null) {
    void queryClient.invalidateQueries({ queryKey: [...studyKeys.detail(studyId), 'subjects'] })
    void queryClient.invalidateQueries({ queryKey: [...studyKeys.detail(studyId), 'summary'] })
  }
  const controlBatchId = ctx.specimen.controlBatchId
  if (controlBatchId != null) {
    void queryClient.invalidateQueries({ queryKey: controlKeys.batchSummary(controlBatchId) })
    void queryClient.invalidateQueries({ queryKey: controlKeys.overview() })
  }
}

export type CreateSpecimenWithNewSubjectInput = {
  studyShortCode: string
  subjectName: string
  specimenTypeName: string
  collectionDate?: string
  /** Flat form state; mapped to write shape before API call. */
  container?: ContainerData | SpecimenContainerWriteInput
}

/**
 * Create a subject and its first specimen in one request (`POST /subjects/with-specimens`).
 * The API writes both in one transaction, so a specimen that fails leaves no subject behind.
 * It sends `newSubjectOnly`, so a name the study already has is refused (409) rather than reused.
 */
export function useCreateSpecimenWithNewSubject(options?: { silent?: boolean }) {
  const queryClient = useQueryClient()
  const { success, error: showError } = useToast()

  return useMutation({
    mutationFn: async ({ studyShortCode, subjectName, container, ...specimen }: CreateSpecimenWithNewSubjectInput) => {
      const res = await subjectsApi.createWithSpecimens({
        studyShortCode,
        subjectName,
        newSubjectOnly: true,
        specimens: [
          {
            ...specimen,
            ...(container
              ? {
                  container: isFlatContainerRegistration(container)
                    ? flatContainerRegistrationToWriteInput(container)
                    : container,
                }
              : {}),
          },
        ],
      })
      if (res.specimens.length === 0) throw new Error('The API created no specimen')
      return { ...res.specimens[0], studyId: res.subject.studyId }
    },
    onError: (err: unknown) => {
      if (options?.silent) return
      showError(getMutationErrorMessage(err, 'Failed to create specimen'))
    },
    onSuccess: (specimen) => {
      invalidateSpecimenQueries(queryClient, { specimen })
      success('Specimen created successfully')
    },
  })
}

/**
 * One page of specimens and the pagination totals. The previous page stays on screen while
 * the next page, sort, or filter loads.
 */
export function useSpecimens(params: SpecimenListParams) {
  return useQuery({
    queryKey: specimenKeys.list(params),
    queryFn: () => specimensApi.search(params),
    placeholderData: keepPreviousData,
  })
}

export function useSpecimen(id: number) {
  return useQuery({
    queryKey: specimenKeys.detail(id),
    queryFn: async () => {
      const res = await specimensApi.get(id)
      return res.specimen
    },
    enabled: !!id,
  })
}

export function useSpecimenSourceInfo(specimen: Specimen | null | undefined) {
  return useQuery({
    queryKey: specimenKeys.sourceInfo(specimen?.id ?? 0),
    queryFn: async (): Promise<SpecimenSourceInfo | null> => {
      if (!specimen) return null
      if (specimen.studySubjectId) {
        const subjectRes = await subjectsApi.get(specimen.studySubjectId)
        const subject = subjectRes.subject
        const studyRes = await studiesApi.get(subject.studyId)
        const study = studyRes.study
        return {
          type: 'subject',
          id: specimen.studySubjectId,
          name: subject.name,
          study: { id: study.id, title: study.title, code: study.shortCode },
        }
      }
      if (specimen.controlBatchId) {
        const batchRes = await controlsApi.getBatch(specimen.controlBatchId)
        const batch = batchRes.batch
        const defRes = await controlsApi.get(batch.controlDefinitionId)
        const control = defRes.control
        return {
          type: 'control',
          id: specimen.controlBatchId,
          name: batch.name,
          definition: { id: control.id, name: control.name },
        }
      }
      return null
    },
    enabled: !!specimen && (!!specimen.studySubjectId || !!specimen.controlBatchId),
  })
}

export function useContainersForSpecimen(specimenId: string | number | undefined) {
  return useQuery({
    queryKey: specimenKeys.containers(specimenId!),
    queryFn: async () => {
      const res = await containersApi.list({ specimen_id: specimenId })
      return res.containers
    },
    enabled: !!specimenId,
  })
}

export function useCreateSpecimen(options?: { silent?: boolean }) {
  const queryClient = useQueryClient()
  const { success, error: showError } = useToast()

  return useMutation({
    mutationFn: async ({ studyId: _studyIdHint, container, ...data }: CreateSpecimenInput) => {
      const payload = {
        ...data,
        ...(container
          ? {
              container: isFlatContainerRegistration(container)
                ? flatContainerRegistrationToWriteInput(container)
                : container,
            }
          : {}),
      }
      const res = await specimensApi.create(payload)
      return res.specimen
    },
    onError: (err: unknown) => {
      if (options?.silent) return
      showError(getMutationErrorMessage(err, 'Failed to create specimen'))
    },
    onSuccess: (specimen, variables) => {
      invalidateSpecimenQueries(queryClient, {
        specimen,
        studyId: variables.studyId,
      })
      success('Specimen created successfully')
    },
  })
}
