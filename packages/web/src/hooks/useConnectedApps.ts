import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { connectedAppsApi } from '../lib/api/connected-apps'
import { settingsApi } from '../lib/api/settings'
import { activityKeys } from './useActivity'

export const connectedAppsKeys = {
  all: ['connected-apps'] as const,
  setting: () => [...connectedAppsKeys.all, 'setting'] as const,
  mine: () => [...connectedAppsKeys.all, 'mine'] as const,
  forUser: (userId: number) => [...connectedAppsKeys.all, 'user', userId] as const,
}

export function useConnectedAppsSetting() {
  return useQuery({
    queryKey: connectedAppsKeys.setting(),
    queryFn: () => settingsApi.getValue('connected_apps'),
  })
}

export function useMyConnectedApps(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: connectedAppsKeys.mine(),
    queryFn: async () => {
      const res = await connectedAppsApi.listMine()
      return res.connectedApps
    },
    enabled: options?.enabled ?? true,
  })
}

export function useUserConnectedApps(userId: number | null, options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: connectedAppsKeys.forUser(userId ?? 0),
    queryFn: async () => {
      const res = await connectedAppsApi.listForUser(userId!)
      return res.connectedApps
    },
    enabled: userId != null && (options?.enabled ?? true),
  })
}

export function useDisconnectMyConnectedApp() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (id: string) => connectedAppsApi.disconnectMine(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: connectedAppsKeys.mine() })
      void queryClient.invalidateQueries({ queryKey: activityKeys.all })
    },
  })
}

export function useDisconnectUserConnectedApp() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ id }: { id: string; userId: number }) =>
      connectedAppsApi.disconnectForAdmin(id),
    onSuccess: (_data, { userId }) => {
      void queryClient.invalidateQueries({ queryKey: connectedAppsKeys.forUser(userId) })
      void queryClient.invalidateQueries({ queryKey: connectedAppsKeys.mine() })
      void queryClient.invalidateQueries({ queryKey: activityKeys.all })
    },
  })
}
