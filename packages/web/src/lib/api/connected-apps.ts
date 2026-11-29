import { api } from './client'

export interface ConnectedApp {
  /** Public connection id for listing and disconnecting; never a bearer token. */
  id: string
  clientId: string
  clientName: string
  createdAt: string
  lastUsedAt?: string | null
}

export const connectedAppsApi = {
  listMine: () =>
    api.get<{ connectedApps: ConnectedApp[] }>('/auth/me/connected-apps'),
  disconnectMine: (id: string) =>
    api.delete<{ message: string }>(`/auth/me/connected-apps/${encodeURIComponent(id)}`),
  listForUser: (userId: number) =>
    api.get<{ connectedApps: ConnectedApp[] }>(`/auth/users/${userId}/connected-apps`),
  disconnectForAdmin: (id: string) =>
    api.delete<{ message: string }>(`/auth/connected-apps/${encodeURIComponent(id)}`),
}
