import type { ArchiveReason, ContainerWriteInput } from '@sampledb/contract'
import type { ContainerLastPlacementWire } from '@sampledb/contract/wire'
import { api } from './client'
import type { Study, StudySubject, Specimen } from './types'

type WithSpecimensContainerWriteInput = ContainerWriteInput & {
  mode?: 'create' | 'link' | 'skip'
  containerId?: number
  unitId?: number
  totalQuantity?: number
  remainingQuantity?: number
}

export interface SubjectSummarySpecimen {
  id: number
  specimenTypeId: number
  specimenTypeName: string
  collectionDate?: string
  created: string
  lastUpdated: string
  containerCount: number
  totalRemainingQuantity?: number
  containerBreakdown: Record<string, number>
  unitBreakdown?: Record<string, number>
  containers?: Array<{
    id: number
    type: string
    remainingQuantity: number
    unit: string
    comment?: string | null
    collectionName?: string
    position?: string
    collectionId?: number
    locationPath?: string
    archivedAt?: string
    archiveReason?: ArchiveReason
    lastPlacement?: ContainerLastPlacementWire
  }>
}

export interface InventoryItem {
  type: string
  unit: string
  totalQuantity: number
  remainingQuantity: number
  containerCount: number
  collections?: string[]
  locationPaths?: string[]
}

export interface SubjectSummary {
  totalSpecimens: number
  totalContainers: number
  totalRemainingQuantity?: number
  inventory?: InventoryItem[]
  specimenTypes: Array<{ name: string; count: number }>
  containerTypes?: Record<string, number>
  collectionDateRange: { earliest: string; latest: string } | null
  timeline: Array<{
    id: number
    date: string
    specimenTypeName: string
    specimenTypeId: number
  }>
}

export interface SubjectSummaryResponse {
  subject: StudySubject & { study?: { id: number; title: string; shortCode: string } }
  specimens: SubjectSummarySpecimen[]
  summary: SubjectSummary
}

type SubjectResponse = { subject: StudySubject }

type SubjectsListResponse = {
  subjects: StudySubject[]
  pagination?: { page: number; limit: number; total: number; totalPages: number }
}

export const subjectsApi = {
  list: (params?: { page?: number; limit?: number; created_from?: string; created_to?: string }) =>
    api.get<SubjectsListResponse>('/subjects', { params }),
  get: (id: number) => api.get<SubjectResponse>(`/subjects/${id}`),
  getSummary: (id: number) => api.get<SubjectSummaryResponse>(`/subjects/${id}/summary`),
  create: (data: { studyId?: number; studyShortCode?: string; name: string }) =>
    api.post<SubjectResponse>('/subjects', data),
  update: (id: number, data: { name: string }) => api.put<SubjectResponse>(`/subjects/${id}`, data),
  createBulk: (data: { fileName?: string; subjects: Array<{ studyShortCode: string; name: string }> }) =>
    api.post<{ subjects: StudySubject[]; created: number; errors?: Array<{ index: number; error: string }> }>(
      '/subjects/bulk',
      data
    ),
  validateBulk: (data: { subjects: Array<{ studyShortCode: string; name: string }> }) =>
    api.post<{ valid: boolean; errors: Array<{ index: number; message: string }> }>(
      '/subjects/bulk/validate',
      data
    ),
  createWithSpecimens: (data: {
    studyShortCode: string
    subjectName: string
    /** Refuse a name the study already has (409) instead of adding to that subject. */
    newSubjectOnly?: boolean
    specimens: Array<{
      specimenTypeName: string
      collectionDate?: string
      container?: WithSpecimensContainerWriteInput
    }>
  }) =>
    api.post<{
      subject: StudySubject
      subjectCreated: boolean
      specimens: Array<Specimen & { containerCreated: boolean; containerId?: number }>
      summary: {
        subjectsCreated: number
        subjectsUpdated: number
        specimensCreated: number
        containersCreated: number
      }
    }>('/subjects/with-specimens', data),
  merge: (targetId: number, sourceId: number) =>
    api.post<{
      success: boolean
      specimensTransferred: number
      specimensMerged: number
      containersMerged: number
      totalContainersTransferred: number
      targetSubject: StudySubject
    }>(`/subjects/${targetId}/merge`, { sourceId }),
}
