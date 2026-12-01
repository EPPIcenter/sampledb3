import { describe, it, expect, vi, beforeEach } from 'vitest'
import { containersApi, normalizeContainerDetail } from '../containers'
import { ApiContractError } from '../parse-response'
import { api } from '../client'

vi.mock('../client', () => ({
  api: {
    get: vi.fn(),
    patch: vi.fn(),
    post: vi.fn(),
  },
}))

describe('normalizeContainerDetail', () => {
  const enriched = {
    id: 42,
    specimenId: 1,
    containerType: 'micronix_tube' as const,
    barcode: 'MTX-001',
    locationPath: '/Freezer/Plate',
    collection: { type: 'micronix_plate' as const, id: 2, name: 'Plate1', position: 'A01' },
  }
  const specimen = {
    id: 1,
    specimenTypeId: 1,
    collectionDate: null,
    created: '2024-01-01',
    lastUpdated: '2024-01-01',
    specimenType: { id: 1, name: 'Blood' },
  }

  it('normalizes nested wire shape', () => {
    const result = normalizeContainerDetail({
      container: enriched,
      specimen,
      source: null,
    })
    expect(result.container.id).toBe(42)
    expect(result.container.containerType).toBe('micronix_tube')
    if (result.container.containerType === 'micronix_tube') {
      expect(result.container.barcode).toBe('MTX-001')
    }
    expect(result.specimen?.specimenType?.name).toBe('Blood')
  })

  it('normalizes legacy flattened wire shape', () => {
    const result = normalizeContainerDetail({
      container: enriched,
      specimen,
      source: null,
      ...enriched,
    })
    expect(result.container.id).toBe(42)
  })
})

describe('containersApi', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('archive', () => {
    it('posts the reason and zeroing choice and returns the Archived container', async () => {
      const archived = {
        id: 5,
        containerType: 'micronix_tube',
        barcode: 'MT-5',
        archivedAt: '2026-11-30 12:00:00',
        archiveReason: 'consumed',
        lastPlacement: { collectionType: 'micronix_plate', collectionName: 'Plate 1' },
      }
      vi.mocked(api.post).mockResolvedValue({ container: archived })

      const result = await containersApi.archive(5, { reason: 'consumed', zeroRemainingQuantity: true })

      expect(api.post).toHaveBeenCalledWith('/containers/5/archive', { reason: 'consumed', zeroRemainingQuantity: true })
      expect(result).toEqual(archived)
    })

    it('rejects a response whose container breaks the wire contract', async () => {
      vi.mocked(api.post).mockResolvedValue({ container: { id: 5, containerType: 'micronix_tube', barcode: 'MT-5', archivedAt: null } })

      await expect(containersApi.archive(5, {})).rejects.toBeInstanceOf(ApiContractError)
    })
  })

  describe('restore', () => {
    it('posts placement and optional quantity and returns the restored Container', async () => {
      const restored = {
        id: 5,
        containerType: 'micronix_tube',
        barcode: 'MT-5',
        remainingQuantity: 0.5,
        collection: { type: 'micronix_plate', id: 2, name: 'Plate 2', position: 'B03' },
      }
      vi.mocked(api.post).mockResolvedValue({ container: restored })

      const result = await containersApi.restore(5, {
        collection: { type: 'micronix_plate', id: 2 },
        position: 'B03',
        remainingQuantity: 0.5,
      })

      expect(api.post).toHaveBeenCalledWith('/containers/5/restore', {
        collection: { type: 'micronix_plate', id: 2 },
        position: 'B03',
        remainingQuantity: 0.5,
      })
      expect(result).toEqual(restored)
    })

    it('rejects a response whose container breaks the wire contract', async () => {
      vi.mocked(api.post).mockResolvedValue({
        container: { id: 5, containerType: 'micronix_tube', barcode: 'MT-5', archivedAt: null },
      })

      await expect(
        containersApi.restore(5, { collection: { type: 'micronix_plate', id: 2 } }),
      ).rejects.toBeInstanceOf(ApiContractError)
    })
  })

  describe('bulk archive', () => {
    const selection = { kind: 'collection', collection: { type: 'micronix_plate', id: 2, scope: 'unplaced' } } as const

    it('posts a selection for preview and returns the parsed preview', async () => {
      const preview = {
        selectedCount: 2,
        archivableCount: 1,
        containers: [{ id: 5, containerType: 'micronix_tube', identifier: 'MT-5' }],
        sourceCollections: [{ type: 'micronix_plate', id: 2, name: 'Plate 2', count: 1 }],
        problems: [{ code: 'already_archived', containerId: 6, message: 'MT-6 is already archived' }],
      }
      vi.mocked(api.post).mockResolvedValue(preview)

      const result = await containersApi.previewBulkArchive({ selection })

      expect(api.post).toHaveBeenCalledWith('/containers/archive/preview', { selection })
      expect(result).toEqual(preview)
    })

    it('posts the archive and returns the parsed result', async () => {
      const archived = {
        archivedCount: 1,
        zeroedCount: 0,
        sourceCollections: [{ type: 'micronix_plate', id: 2, name: 'Plate 2', count: 1 }],
        skipped: [],
      }
      vi.mocked(api.post).mockResolvedValue(archived)

      const result = await containersApi.bulkArchive({ selection, reason: 'discarded' })

      expect(api.post).toHaveBeenCalledWith('/containers/archive', { selection, reason: 'discarded' })
      expect(result).toEqual(archived)
    })

    it('rejects a preview that breaks the contract', async () => {
      vi.mocked(api.post).mockResolvedValue({ selectedCount: 1 })

      await expect(containersApi.previewBulkArchive({ selection })).rejects.toBeInstanceOf(ApiContractError)
    })
  })

  describe('get', () => {
    it('returns normalized detail from GET /containers/:id', async () => {
      vi.mocked(api.get).mockResolvedValue({
        container: {
          id: 1,
          specimenId: 10,
          containerType: 'cryovial_tube',
        },
        specimen: null,
        source: null,
      })

      const result = await containersApi.get(1)

      expect(api.get).toHaveBeenCalledWith('/containers/1')
      expect(result.container.id).toBe(1)
    })

    it('parses paper container with sublabel at root', async () => {
      vi.mocked(api.get).mockResolvedValue({
        container: {
          id: 94079,
          containerType: 'paper',
          sublabel: 'Spot-A',
          collection: { type: 'sheet', id: 143, name: '2058121' },
        },
        specimen: null,
        source: null,
      })

      const result = await containersApi.get(94079)

      expect(result.container.containerType).toBe('paper')
      if (result.container.containerType === 'paper') {
        expect(result.container.sublabel).toBe('Spot-A')
      }
      expect(result.container.collection).toEqual({
        type: 'sheet',
        id: 143,
        name: '2058121',
      })
    })

    it('throws ApiContractError when body lacks container id', async () => {
      vi.mocked(api.get).mockResolvedValue({ specimen: null, source: null })

      await expect(containersApi.get(1)).rejects.toThrow(ApiContractError)
    })

    it('throws ApiContractError when wire body includes explicit null placement fields', async () => {
      vi.mocked(api.get).mockResolvedValue({
        container: {
          id: 94079,
          containerType: 'paper',
          collection: {
            type: 'sheet',
            id: 143,
            name: '2058121',
            position: null,
          },
        },
        specimen: null,
        source: null,
      })

      await expect(containersApi.get(94079)).rejects.toThrow(ApiContractError)
    })
  })

  describe('list', () => {
    it('calls GET /containers with query params', async () => {
      vi.mocked(api.get).mockResolvedValue({
        containers: [],
        pagination: { page: 1, limit: 1, total: 0, totalPages: 0 },
      })

      await containersApi.list({ specimen_id: 5, limit: 1 })

      expect(api.get).toHaveBeenCalledWith('/containers', {
        params: { specimen_id: 5, limit: 1 },
      })
    })

    it('parses paper containers in list results', async () => {
      vi.mocked(api.get).mockResolvedValue({
        containers: [
          {
            id: 94079,
            containerType: 'paper',
            collection: { type: 'sheet', id: 143, name: '2058121' },
          },
        ],
      })

      const result = await containersApi.list()

      expect(result.containers[0].collection).toEqual({
        type: 'sheet',
        id: 143,
        name: '2058121',
      })
    })
  })

  describe('update', () => {
    it('PATCHes the edit and resolves to the updated container', async () => {
      const container = {
        id: 93926,
        specimenId: 1,
        containerType: 'paper' as const,
        sublabel: '2067376-B',
        collection: { type: 'sheet' as const, id: 3, name: 'Sheet 1' },
      }
      vi.mocked(api.patch).mockResolvedValue({ container })

      const result = await containersApi.update(93926, { sublabel: '2067376-B' })

      expect(api.patch).toHaveBeenCalledWith('/containers/93926', { sublabel: '2067376-B' })
      expect(result).toEqual(container)
    })

    it('throws ApiContractError when the body has no container', async () => {
      vi.mocked(api.patch).mockResolvedValue({ ok: true })

      await expect(containersApi.update(1, { comment: 'x' })).rejects.toBeInstanceOf(ApiContractError)
    })
  })
})
