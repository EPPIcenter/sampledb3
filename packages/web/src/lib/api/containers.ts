import {
  bulkArchivePreviewSchema,
  bulkArchiveResultSchema,
  type ArchiveContainerRequest,
  type BulkArchivePreview,
  type BulkArchivePreviewRequest,
  type BulkArchiveRequest,
  type BulkArchiveResult,
  type RestoreContainerRequest,
} from '@sampledb/contract'
import type { EnrichedContainerWire, SpecimenSummaryWire } from '@sampledb/contract/wire'
import type { CustodyStatus } from '../custody'
import { api } from './client'
import {
  parseContainerArchive,
  parseContainerDetailWire,
  parseContainerRestore,
  parseContainerUpdate,
  parseContainersList,
  parseWithSchema,
  type ParsedContainerDetailWire,
} from './parse-response'

export type { EnrichedContainerWire as EnrichedContainer }

export type ContainerCollectionInfo = NonNullable<EnrichedContainerWire['collection']>

export type ContainerSpecimenSummary = SpecimenSummaryWire

export type ContainerSourceInfo =
  | {
      type: 'subject'
      id: number
      name: string
      study: { id: number; title: string; code: string }
    }
  | {
      type: 'control'
      id: number
      name: string
      productionDate?: string | null
      /** Absent when the batch has no definition (the API omits null fields). */
      definition?: { id: number; name: string }
    }

/** Stable container detail shape for GET /containers/:id (normalized on the client). */
export type ContainerDetail = {
  container: EnrichedContainerWire
  specimen: ContainerSpecimenSummary | null
  source: ContainerSourceInfo | null
}

/** Legacy wire body: nested fields plus duplicated enriched keys at the top level. */
type LegacyContainerDetailWire = Partial<ContainerDetail> &
  Partial<EnrichedContainerWire> & {
    container?: EnrichedContainerWire
  }

function containerFromWireBody(
  body: ParsedContainerDetailWire | LegacyContainerDetailWire,
): EnrichedContainerWire | undefined {
  if (body.container?.id != null) {
    return body.container
  }
  if ('id' in body && typeof body.id === 'number') {
    return body as EnrichedContainerWire
  }
  return undefined
}

export function normalizeContainerDetail(
  body: ParsedContainerDetailWire | LegacyContainerDetailWire,
): ContainerDetail {
  const container = containerFromWireBody(body)
  if (!container?.id) {
    throw new Error('Invalid container detail response: missing container')
  }
  return {
    container,
    specimen: body.specimen ?? null,
    source: (body.source as ContainerSourceInfo | null) ?? null,
  }
}

export type ContainersListParams = {
  specimen_id?: number | string
  location_id?: string
  tag_ids?: string[]
  custody?: CustodyStatus[]
  page?: number
  limit?: number
}

/** Fields PATCH /containers/:id accepts. Omit a field to leave it unchanged. */
export type ContainerUpdate = {
  comment?: string
  remainingQuantity?: number
  unitId?: number
  /** Replaces the Container's Tags. */
  tagIds?: number[]
  /** Micronix or cryovial tube barcode; null clears a cryovial barcode. */
  barcode?: string | null
  /** Paper sublabel; null clears it. */
  sublabel?: string | null
}

export const containersApi = {
  list: async (params?: ContainersListParams) => {
    const body = await api.get<unknown>('/containers', { params })
    return parseContainersList(body)
  },

  get: async (id: number): Promise<ContainerDetail> => {
    const body = await api.get<unknown>(`/containers/${id}`)
    return normalizeContainerDetail(parseContainerDetailWire(body))
  },

  update: async (id: number, data: ContainerUpdate): Promise<EnrichedContainerWire> => {
    const body = await api.patch<unknown>(`/containers/${id}`, data)
    return parseContainerUpdate(body)
  },

  /** Archive a Container: it leaves its Collection and Grid position and keeps its record (ADR 0015). */
  archive: async (id: number, data: ArchiveContainerRequest): Promise<EnrichedContainerWire> => {
    const body = await api.post<unknown>(`/containers/${id}/archive`, data)
    return parseContainerArchive(body)
  },

  /** Return an Archived container to an existing Collection (ADR 0015). */
  restore: async (id: number, data: RestoreContainerRequest): Promise<EnrichedContainerWire> => {
    const body = await api.post<unknown>(`/containers/${id}/restore`, data)
    return parseContainerRestore(body)
  },

  /** What a bulk archive would archive and skip (ADR 0015). Changes nothing. */
  previewBulkArchive: async (data: BulkArchivePreviewRequest): Promise<BulkArchivePreview> => {
    const body = await api.post<unknown>('/containers/archive/preview', data)
    return parseWithSchema(bulkArchivePreviewSchema, body, 'POST /containers/archive/preview')
  },

  /** Archive every archivable Container in a selection, in one transaction. */
  bulkArchive: async (data: BulkArchiveRequest): Promise<BulkArchiveResult> => {
    const body = await api.post<unknown>('/containers/archive', data)
    return parseWithSchema(bulkArchiveResultSchema, body, 'POST /containers/archive')
  },
}
