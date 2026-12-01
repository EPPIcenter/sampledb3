import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  ArchiveContainerRequest,
  BulkArchiveRequest,
  BulkArchiveSelection,
  RestoreContainerRequest,
} from '@sampledb/contract'
import { containersApi, type ContainerDetail, type ContainerUpdate } from '../lib/api/containers'
import { derivationsApi, type CreateDerivationPayload } from '../lib/api/derivations'
import { specimensApi, type AddContainerData } from '../lib/api/specimens'
import { invalidateAfterBulkWrite } from '../lib/query-client'

export const containerKeys = {
  all: ['containers'] as const,
  detail: (id: number) => [...containerKeys.all, 'detail', id] as const,
  derivations: (id: number) => [...containerKeys.all, id, 'derivations'] as const,
  source: (id: number) => [...containerKeys.all, id, 'source'] as const,
  bulkArchivePreview: (selection: BulkArchiveSelection) => [...containerKeys.all, 'bulk-archive-preview', selection] as const,
}

export function useContainer(id: number) {
  return useQuery({
    queryKey: containerKeys.detail(id),
    queryFn: () => containersApi.get(id),
    enabled: Number.isFinite(id) && id > 0,
  })
}

export function useContainerDerivations(containerId: number) {
  return useQuery({
    queryKey: containerKeys.derivations(containerId),
    queryFn: async () => {
      const response = await derivationsApi.listFromContainer(containerId)
      return response.derivations
    },
    enabled: Number.isFinite(containerId) && containerId > 0,
  })
}

export function useContainerSource(containerId: number) {
  return useQuery({
    queryKey: containerKeys.source(containerId),
    queryFn: async () => {
      try {
        return await derivationsApi.getSource(containerId)
      } catch (err: unknown) {
        const status =
          err && typeof err === 'object' && 'response' in err
            ? (err as { response?: { status?: number } }).response?.status
            : undefined
        if (status === 404) return null
        throw err
      }
    },
    enabled: Number.isFinite(containerId) && containerId > 0,
  })
}

export function useContainerDerivationTree(containerId: number) {
  return useQuery({
    queryKey: [...containerKeys.derivations(containerId), 'tree'] as const,
    queryFn: async () => {
      const response = await derivationsApi.listFromContainer(containerId)
      const derivations = response.derivations
      const childContainers = new Map<number, ContainerDetail>()
      await Promise.all(
        derivations.map(async (derivation) => {
          if (!derivation.childContainerId) return
          try {
            const detail = await containersApi.get(derivation.childContainerId)
            childContainers.set(derivation.childContainerId, detail)
          } catch {
            // omit failed child loads
          }
        }),
      )
      return { derivations, childContainers }
    },
    enabled: Number.isFinite(containerId) && containerId > 0,
  })
}

/**
 * Save a Container edit. Collection grids, the Specimen's Containers, derivation trees, exports and
 * dashboard statistics show a Container's quantity, Tags and identifier, so every query is invalidated.
 * Shows no toast; the caller reports the error.
 */
export function useUpdateContainer() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: ContainerUpdate }) => containersApi.update(id, data),
    onSuccess: () => invalidateAfterBulkWrite(queryClient),
  })
}

/**
 * Archive a Container (ADR 0015). It leaves its Collection grid, which changes the Collection, the
 * Specimen's and Subject's Containers, Location counts and dashboard statistics, so every query is
 * invalidated, `dashboardKeys` included. Shows no toast; the caller reports the error.
 */
export function useArchiveContainer() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: ArchiveContainerRequest }) => containersApi.archive(id, data),
    onSuccess: () => invalidateAfterBulkWrite(queryClient),
  })
}

/**
 * Return an Archived container to storage (ADR 0015). It re-enters a Collection, which changes the
 * Collection, the Specimen's and Subject's Containers, Location counts and dashboard statistics,
 * so every query is invalidated, `dashboardKeys` included. Shows no toast; the caller reports the error.
 */
export function useRestoreContainer() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id, data }: { id: number; data: RestoreContainerRequest }) => containersApi.restore(id, data),
    onSuccess: () => invalidateAfterBulkWrite(queryClient),
  })
}

/**
 * Preview a bulk archive of `selection` (ADR 0015): what it would archive and skip. Reads only; pass
 * `null` to skip. Always refetched, so the confirm step reflects current storage.
 */
export function useBulkArchivePreview(selection: BulkArchiveSelection | null) {
  return useQuery({
    queryKey: selection ? containerKeys.bulkArchivePreview(selection) : [...containerKeys.all, 'bulk-archive-preview'],
    queryFn: () => {
      if (!selection) throw new Error('No selection to preview')
      return containersApi.previewBulkArchive({ selection })
    },
    enabled: selection != null,
    staleTime: 0,
    gcTime: 0,
  })
}

/**
 * Archive many Containers at once. They leave Collection grids and Unplaced lists, and Specimen,
 * Subject and dashboard counts change, so every query is invalidated.
 */
export function useBulkArchiveContainers() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (data: BulkArchiveRequest) => containersApi.bulkArchive(data),
    onSuccess: () =>
      invalidateAfterBulkWrite(queryClient, {
        deleted: [[...containerKeys.all, 'bulk-archive-preview']],
      }),
  })
}

/**
 * Derive a Specimen and Container from a parent Container. The write adds a Specimen and a Container
 * to a Collection and can reduce the parent's quantity, which Collection grids, Specimen lists, study
 * and Subject summaries and the dashboard show, so every query is invalidated.
 * Shows no toast; the caller reports the error.
 */
export function useCreateDerivation() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ parentContainerId, payload }: { parentContainerId: number; payload: CreateDerivationPayload }) =>
      derivationsApi.createFromContainer(parentContainerId, payload),
    onSuccess: () => invalidateAfterBulkWrite(queryClient),
  })
}

/**
 * Add a Container to an existing Specimen. The Container lands in a Collection's grid and counts on
 * the Specimen, study, Subject and dashboard, so every query is invalidated.
 * Shows no toast; the caller reports the error.
 */
export function useAddSpecimenContainer() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ specimenId, container }: { specimenId: number; container: AddContainerData }) =>
      specimensApi.addContainer(specimenId, container),
    onSuccess: () => invalidateAfterBulkWrite(queryClient),
  })
}
