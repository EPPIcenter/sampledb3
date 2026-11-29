import { describe, it, expect, beforeEach, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { connectedAppsApi, type ConnectedApp } from '../../lib/api/connected-apps'
import { settingsApi } from '../../lib/api/settings'
import {
  connectedAppsKeys,
  useConnectedAppsSetting,
  useMyConnectedApps,
  useUserConnectedApps,
  useDisconnectMyConnectedApp,
  useDisconnectUserConnectedApp,
} from '../useConnectedApps'
import { activityKeys } from '../useActivity'

vi.mock('../../lib/api/connected-apps', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('connected-apps', {
    connectedAppsApi: {
      listMine: vi.fn(),
      disconnectMine: vi.fn(),
      listForUser: vi.fn(),
      disconnectForAdmin: vi.fn(),
    },
  })
})

vi.mock('../../lib/api/settings', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('settings', {
    settingsApi: {
      getValue: vi.fn(),
    },
  })
})

function createQuerySetup() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  })
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  )
  return { queryClient, wrapper }
}

const sampleApp: ConnectedApp = {
  id: 'conn_1',
  clientId: 'client_1',
  clientName: 'Claude Code',
  createdAt: '2026-11-28 10:00:00',
  lastUsedAt: '2026-11-28 12:00:00',
}

describe('useConnectedApps hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('useConnectedAppsSetting', () => {
    it('reads the connected_apps setting via settingsApi.getValue', async () => {
      vi.mocked(settingsApi.getValue).mockResolvedValue({ enabled: true })
      const { wrapper } = createQuerySetup()

      const { result } = renderHook(() => useConnectedAppsSetting(), { wrapper })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(settingsApi.getValue).toHaveBeenCalledWith('connected_apps')
      expect(result.current.data).toEqual({ enabled: true })
    })
  })

  describe('useMyConnectedApps', () => {
    it('fetches the current user\'s Connected apps', async () => {
      vi.mocked(connectedAppsApi.listMine).mockResolvedValue({ connectedApps: [sampleApp] })
      const { wrapper } = createQuerySetup()

      const { result } = renderHook(() => useMyConnectedApps(), { wrapper })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(connectedAppsApi.listMine).toHaveBeenCalledTimes(1)
      expect(result.current.data).toEqual([sampleApp])
    })

    it('does not fetch when enabled is false', () => {
      const { wrapper } = createQuerySetup()
      renderHook(() => useMyConnectedApps({ enabled: false }), { wrapper })
      expect(connectedAppsApi.listMine).not.toHaveBeenCalled()
    })
  })

  describe('useUserConnectedApps', () => {
    it('fetches Connected apps for the given user id', async () => {
      vi.mocked(connectedAppsApi.listForUser).mockResolvedValue({ connectedApps: [sampleApp] })
      const { wrapper } = createQuerySetup()

      const { result } = renderHook(() => useUserConnectedApps(7), { wrapper })
      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(connectedAppsApi.listForUser).toHaveBeenCalledWith(7)
      expect(result.current.data).toEqual([sampleApp])
    })

    it('does not fetch when userId is null', () => {
      const { wrapper } = createQuerySetup()
      renderHook(() => useUserConnectedApps(null), { wrapper })
      expect(connectedAppsApi.listForUser).not.toHaveBeenCalled()
    })
  })

  describe('useDisconnectMyConnectedApp', () => {
    it('disconnects the connection and invalidates the current user\'s connection list', async () => {
      vi.mocked(connectedAppsApi.disconnectMine).mockResolvedValue({
        message: 'Connected app disconnected',
      })
      const { queryClient, wrapper } = createQuerySetup()
      queryClient.setQueryData(connectedAppsKeys.mine(), [sampleApp])
      queryClient.setQueryData(connectedAppsKeys.setting(), { enabled: true })
      queryClient.setQueryData(activityKeys.lists(), { events: [] })

      const { result } = renderHook(() => useDisconnectMyConnectedApp(), { wrapper })
      result.current.mutate('conn_1')

      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(connectedAppsApi.disconnectMine).toHaveBeenCalledWith('conn_1')
      expect(queryClient.getQueryState(connectedAppsKeys.mine())?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(activityKeys.lists())?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(connectedAppsKeys.setting())?.isInvalidated).toBe(false)
    })
  })

  describe('useDisconnectUserConnectedApp', () => {
    it('disconnects a user\'s connection as admin and invalidates that user\'s list and own list', async () => {
      vi.mocked(connectedAppsApi.disconnectForAdmin).mockResolvedValue({
        message: 'Connected app disconnected',
      })
      const { queryClient, wrapper } = createQuerySetup()
      queryClient.setQueryData(connectedAppsKeys.forUser(7), [sampleApp])
      queryClient.setQueryData(connectedAppsKeys.forUser(9), [sampleApp])
      queryClient.setQueryData(connectedAppsKeys.mine(), [sampleApp])
      queryClient.setQueryData(activityKeys.lists(), { events: [] })

      const { result } = renderHook(() => useDisconnectUserConnectedApp(), { wrapper })
      result.current.mutate({ id: 'conn_1', userId: 7 })

      await waitFor(() => expect(result.current.isSuccess).toBe(true))

      expect(connectedAppsApi.disconnectForAdmin).toHaveBeenCalledWith('conn_1')
      expect(queryClient.getQueryState(connectedAppsKeys.forUser(7))?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(connectedAppsKeys.mine())?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(activityKeys.lists())?.isInvalidated).toBe(true)
      expect(queryClient.getQueryState(connectedAppsKeys.forUser(9))?.isInvalidated).toBe(false)
    })
  })
})
