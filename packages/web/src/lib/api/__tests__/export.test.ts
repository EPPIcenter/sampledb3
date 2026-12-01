import { describe, it, expect, vi, afterEach } from 'vitest'
import { exportApi } from '../export'
import * as exportDownload from '../../export-download'
import { api } from '../client'

vi.mock('../client', () => ({
  api: { get: vi.fn().mockResolvedValue({}), post: vi.fn().mockResolvedValue({}) },
}))

vi.mock('../../export-download', () => ({
  downloadPostExportEnvelope: vi.fn(),
  downloadGetExportResponse: vi.fn(),
  downloadExportFile: vi.fn(),
}))

describe('exportApi download helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('downloadEnvelope delegates to downloadPostExportEnvelope', () => {
    exportApi.downloadEnvelope(
      { data: btoa('csv'), format: 'csv', filename: 'study.csv' },
      { defaultFilename: 'fallback.csv' }
    )

    expect(exportDownload.downloadPostExportEnvelope).toHaveBeenCalledWith({
      data: btoa('csv'),
      format: 'csv',
      filename: 'study.csv',
      defaultFilename: 'fallback.csv',
    })
  })

  it('downloadGetResponse delegates to downloadGetExportResponse', () => {
    const blob = new Blob(['csv'], { type: 'text/csv' })
    exportApi.downloadGetResponse({ response: blob, format: 'csv', filename: 'export.csv' })

    expect(exportDownload.downloadGetExportResponse).toHaveBeenCalledWith({
      response: blob,
      format: 'csv',
      filename: 'export.csv',
    })
  })

  it('downloadBlob delegates to downloadExportFile', () => {
    const blob = new Blob(['csv'], { type: 'text/csv' })
    exportApi.downloadBlob(blob, 'specimens.csv')

    expect(exportDownload.downloadExportFile).toHaveBeenCalledWith({
      kind: 'blob',
      blob,
      filename: 'specimens.csv',
    })
  })
})

describe('exportApi custody (ADR 0015)', () => {
  it('sends custody on a Study export and its count, and leaves it out when unset', async () => {
    await exportApi.containers({ study: 'ST1', custody: ['on_site', 'archived'] }, 'csv')
    await exportApi.containersCount({ study: 'ST1', custody: ['archived'] })
    await exportApi.containersCount({ study: 'ST1' })

    const calls = vi.mocked(api.get).mock.calls
    expect(calls[0]?.[1]?.params).toMatchObject({ study: 'ST1', custody: ['on_site', 'archived'] })
    expect(calls[1]?.[1]?.params).toMatchObject({ study: 'ST1', custody: ['archived'], count_only: 'true' })
    expect(calls[2]?.[1]?.params).not.toHaveProperty('custody')
  })
})
