import type { UserAttributionWire } from '@sampledb/contract/wire'

export type { UserAttributionWire }

export interface Study {
  id: number
  title: string
  description?: string
  shortCode: string
  isLongitudinal: boolean
  leadPerson: string
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
}

export interface StudySubject {
  id: number
  studyId: number
  name: string
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
  specimenCount?: number
}

export interface Specimen {
  id: number
  studySubjectId?: number
  /** Present on create responses when the specimen source is a study subject. */
  studyId?: number
  controlBatchId?: number
  specimenTypeId: number
  collectionDate?: string
  created: string
  lastUpdated: string
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
  specimenType?: { id: number; name: string }
  sourceType?: 'subject' | 'control' | 'reagent' | 'cell_line' | 'plasmid' | 'standard'
  sourceId?: number
}

export interface SpecimenType {
  id: number
  name: string
  created: string
  lastUpdated: string
}


export interface Location {
  id: number
  parentId: number | null
  name: string
  storageTypeId: string | null  // Only root locations have storage_type_id
  storageTypeName?: string | null  // Storage type name (for root locations)
  effectiveStorageTypeId?: string | null  // Effective storage type ID (from root)
  effectiveStorageTypeName?: string | null  // Effective storage type name (from root)
  description?: string
  canContainCollections: boolean
  isExternal?: boolean  // Set only on a root Location: an External Location (off-site storage)
  effectiveIsExternal?: boolean  // True when the root is an External Location, so this Location is off-site
  path?: string  // Full path string
  created: string
  lastUpdated: string
}


export interface Unit {
  id: number
  symbol: string
  name: string
  category: string
}
