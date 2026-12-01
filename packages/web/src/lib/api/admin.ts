import { api } from './client'
import type { User, UserSession } from './auth'
export interface AdminSystemStats {
  users: {
    total: number
    active: number
    deleted: number
    byRole: Record<string, number>
    recentLogins: number
  }
  sessions: {
    active: number
  }
  entities: {
    studies: number
    subjects: number
    specimens: number
    containers: number
  }
  containers: {
    micronixTubes: number
    cryovialTubes: number
    papers: number
    staticWells: number
  }
  collections: {
    micronixPlates: number
    cryovialBoxes: number
    boxes: number
    bags: number
  }
  referenceData: {
    specimenTypes: number
    storageTypes: number
    tags: number
    units: number
    strains: number
  }
  locations: {
    total: number
  }
}
export const adminApi = {
  getUsers: (includeDeleted = false) =>
    api.get<{ users: User[] }>('/auth/users', { params: { includeDeleted } }),
  createUser: (data: { email: string; name: string; password: string; role?: 'admin' | 'member' | 'viewer' }) =>
    api.post<{ user: User }>('/auth/register', data),
  updateUser: (id: number, data: { name?: string; email?: string; role?: 'admin' | 'member' | 'viewer' }) =>
    api.put<{ user: User }>(`/auth/users/${id}`, data),
  deleteUser: (id: number) =>
    api.delete<{ message: string }>(`/auth/users/${id}`),
  restoreUser: (id: number) =>
    api.post<{ user: User }>(`/auth/users/${id}/restore`),
  resetPassword: (id: number, password: string) =>
    api.patch<{ message: string }>(`/auth/users/${id}/password`, { password }),
  getUserSessions: (userId: number) =>
    api.get<{ sessions: UserSession[] }>(`/auth/users/${userId}/sessions`),
  /** Revoke a session by its public id (`UserSession.id`). */
  revokeSession: (publicSessionId: string) =>
    api.delete<{ message: string }>(`/auth/sessions/${encodeURIComponent(publicSessionId)}`),
  approveUser: (id: number) =>
    api.patch<{ user: User }>(`/auth/users/${id}/approve`),
  getSystemStats: () =>
    api.get<AdminSystemStats>('/statistics/admin'),
  getEmptyCollections: () =>
    api.get<{ collections: EmptyCollectionItem[] }>('/admin/data-audit/empty-collections'),
  deleteEmptyCollections: (ids: EmptyCollectionsDeleteIds) =>
    api.post<{ deleted: number; errors?: string[] }>('/admin/data-audit/empty-collections/delete', { ids }),
  getIntegrityReport: () =>
    api.get<IntegrityReport>('/admin/data-audit/integrity-report'),
}
/** Tubes whose barcodes are equal ignoring case and surrounding whitespace. */
export interface DuplicateBarcodeItem {
  barcode: string
  /** Every stored spelling in the group; more than one means case or whitespace variants. */
  variants: string[]
  containerTypes: Array<'micronix_tube' | 'cryovial_tube'>
  ids: number[]
}

export interface LocationPathInconsistencyItem {
  id: number
  name: string
  storedPath: string | null
  expectedPath: string
}

export interface ContainerWithNoGridPositionItem {
  id: number
  containerType: 'micronix_tube' | 'cryovial_tube' | 'static_well'
  collectionId: number
}

export interface SpecimenWithNonIsoCollectionDateItem {
  id: number
  collectionDate: string
}

export interface ContainerWithInvalidGridPositionItem {
  id: number
  containerType: 'micronix_tube' | 'cryovial_tube' | 'static_well'
  collectionId: number
  /** The stored position, as stored. */
  position: string
}

/** Subject Specimens sharing a Subject, Specimen type and collection date (CONTEXT.md, Specimen identity). */
export interface DuplicateSpecimenIdentityItem {
  studyId: number
  studyShortCode: string
  subjectId: number
  subjectName: string
  specimenTypeId: number
  specimenTypeName: string
  /** Absent for undated Specimens. */
  collectionDate?: string
  specimenIds: number[]
}

export interface CaseVariantSubjectNameItem {
  studyId: number
  studyShortCode: string
  subjects: Array<{ id: number; name: string }>
}

export interface CaseVariantCollectionNameItem {
  type: CollectionType | 'sheet'
  /** The box or bag holding the sheets; absent for other Collection types. */
  parent?: { type: 'box' | 'bag'; id: number }
  collections: Array<{ id: number; name: string }>
}

export interface ContainerInDisallowedContainerTypeItem {
  id: number
  containerType: 'micronix_tube' | 'cryovial_tube' | 'paper' | 'static_well'
  specimenId: number
  specimenTypeId: number
  specimenTypeName: string
}

export interface ExhaustedContainerWithRemainingQuantityItem {
  id: number
  comment: string
  remainingQuantity: number
}

export interface SpecimenCollectionDateItem {
  id: number
  collectionDate: string
}

export interface ArchivedContainerWithPlacementItem {
  id: number
  containerType: 'micronix_tube' | 'cryovial_tube' | 'paper' | 'static_well'
  archivedAt: string
  collectionId?: number
  position?: string
}

export interface UnarchivedContainerWithoutCollectionItem {
  id: number
  containerType: 'micronix_tube' | 'cryovial_tube' | 'paper' | 'static_well'
}

export type ArchiveMetadataField =
  | 'archived_by'
  | 'archive_reason'
  | 'archived_from_collection_type'
  | 'archived_from_collection_id'
  | 'archived_from_collection_name'
  | 'archived_from_position'
  | 'archived_from_location_path'

export interface UnarchivedContainerWithArchiveMetadataItem {
  id: number
  populatedFields: ArchiveMetadataField[]
}

export interface NonRootExternalLocationItem {
  id: number
  name: string
  parentId: number
  path?: string
}

export interface IntegrityReport {
  emptyCollections: EmptyCollectionItem[]
  collectionsWithMissingLocation: CollectionWithMissingLocationItem[]
  containersWithMissingSpecimen: ContainerWithMissingSpecimenItem[]
  subtypeOrphans: SubtypeOrphanItem[]
  sheetsWithMissingBoxOrBag: SheetWithMissingBoxOrBagItem[]
  specimensWithMissingSubjectOrBatch: SpecimenWithMissingSubjectOrBatchItem[]
  studySubjectsWithMissingStudy: StudySubjectWithMissingStudyItem[]
  derivationBrokenRefs: DerivationBrokenRefItem[]
  storageContainerTagOrphans: StorageContainerTagOrphanItem[]
  duplicateBarcodes: DuplicateBarcodeItem[]
  locationPathInconsistencies: LocationPathInconsistencyItem[]
  containersWithNoGridPosition: ContainerWithNoGridPositionItem[]
  specimensWithNonIsoCollectionDate: SpecimenWithNonIsoCollectionDateItem[]
  containersWithInvalidGridPosition: ContainerWithInvalidGridPositionItem[]
  duplicateSpecimenIdentities: DuplicateSpecimenIdentityItem[]
  caseVariantSubjectNames: CaseVariantSubjectNameItem[]
  caseVariantCollectionNames: CaseVariantCollectionNameItem[]
  containersInDisallowedContainerType: ContainerInDisallowedContainerTypeItem[]
  exhaustedContainersWithRemainingQuantity: ExhaustedContainerWithRemainingQuantityItem[]
  specimensWithPlaceholderCollectionDate: SpecimenCollectionDateItem[]
  specimensWithFutureCollectionDate: SpecimenCollectionDateItem[]
  archivedContainersWithPlacement: ArchivedContainerWithPlacementItem[]
  unarchivedContainersWithoutCollection: UnarchivedContainerWithoutCollectionItem[]
  unarchivedContainersWithArchiveMetadata: UnarchivedContainerWithArchiveMetadataItem[]
  nonRootExternalLocations: NonRootExternalLocationItem[]
}

export interface CollectionWithMissingLocationItem {
  type: EmptyCollectionItem['type']
  id: number
  name: string
  locationId: number
}

export interface ContainerWithMissingSpecimenItem {
  id: number
  specimenId: number
}

export interface SubtypeOrphanItem {
  id: number
}

export interface SheetWithMissingBoxOrBagItem {
  id: number
  name: string
  boxId: number | null
  bagId: number | null
}

export interface SpecimenWithMissingSubjectOrBatchItem {
  id: number
  studySubjectId: number | null
  controlBatchId: number | null
}

export interface StudySubjectWithMissingStudyItem {
  id: number
  studyId: number
  name: string
}

export interface DerivationBrokenRefItem {
  id: number
  parentContainerId: number
  childContainerId: number
}

export interface StorageContainerTagOrphanItem {
  storageContainerId: number
  tagId: number
}

export type CollectionType = 'micronix_plate' | 'cryovial_box' | 'box' | 'bag'

export interface EmptyCollectionItem {
  type: CollectionType
  id: number
  name: string
  locationId?: number
  locationPath?: string | null
}

export interface EmptyCollectionsDeleteIds {
  micronix_plate?: number[]
  cryovial_box?: number[]
  box?: number[]
  bag?: number[]
}
