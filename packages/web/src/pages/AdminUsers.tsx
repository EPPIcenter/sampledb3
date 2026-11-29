import { useRef, useState, useMemo } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { adminApi } from '../lib/api/admin'
import type { User, UserSession } from '../lib/api/auth'
import { adminKeys, useAdminUsers } from '../hooks/useAdmin'
import { activityKeys } from '../hooks/useActivity'
import {
  connectedAppsKeys,
  useDisconnectUserConnectedApp,
  useUserConnectedApps,
} from '../hooks/useConnectedApps'
import { useFocusSearchOnSlash } from '../hooks/useHotkey'
import { Modal, PageError, SectionMessage, fromQuery, getQueryErrorMessage } from '../ui'
import '../styles/admin.css'
import { EMPTY_LIST } from '../lib/empty-list'
import { formatDateTime, parseDisplayDate } from '../lib/date-utils'

interface CreateUserData {
  email: string
  name: string
  password: string
  role: 'admin' | 'member' | 'viewer'
}

interface EditUserData {
  name?: string
  email?: string
  role?: 'admin' | 'member' | 'viewer'
}

export default function AdminUsers() {
  const queryClient = useQueryClient()
  const [mutationError, setMutationError] = useState<string | null>(null)
  /** Error from the open modal's request, shown inside that modal. */
  const [modalError, setModalError] = useState<string | null>(null)
  const [modalPending, setModalPending] = useState(false)
  // State updates land after the click handler returns, so a ref blocks a second click in the same tick.
  const modalPendingRef = useRef(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [showDeleted, setShowDeleted] = useState(false)
  const [showCreateModal, setShowCreateModal] = useState(false)
  const [showEditModal, setShowEditModal] = useState(false)
  const [showDeleteModal, setShowDeleteModal] = useState(false)
  const [showPasswordModal, setShowPasswordModal] = useState(false)
  const [showSessionsModal, setShowSessionsModal] = useState(false)
  const [selectedUser, setSelectedUser] = useState<User | null>(null)
  const [sessions, setSessions] = useState<UserSession[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  useFocusSearchOnSlash(searchInputRef)

  // Form states
  const [createForm, setCreateForm] = useState<CreateUserData>({
    email: '',
    name: '',
    password: '',
    role: 'member',
  })
  const [editForm, setEditForm] = useState<EditUserData>({})
  const [passwordForm, setPasswordForm] = useState({ password: '', confirmPassword: '' })
  const [showPassword, setShowPassword] = useState(false)

  const usersQuery = useAdminUsers(showDeleted)
  const users = usersQuery.data ?? EMPTY_LIST
  const listStatus = fromQuery(usersQuery, {
    isEmpty: usersQuery.isSuccess && users.length === 0,
  })
  const userConnectedAppsQuery = useUserConnectedApps(selectedUser?.id ?? null, {
    enabled: showSessionsModal && selectedUser != null,
  })
  const disconnectConnectedAppMutation = useDisconnectUserConnectedApp()

  const refreshUsers = () => {
    void queryClient.invalidateQueries({ queryKey: adminKeys.users(showDeleted) })
    void queryClient.invalidateQueries({ queryKey: activityKeys.all })
  }

  const filteredUsers = useMemo(() => {
    if (!searchQuery.trim()) return users
    const query = searchQuery.toLowerCase()
    return users.filter(
      (user) =>
        user.name.toLowerCase().includes(query) ||
        user.email.toLowerCase().includes(query) ||
        user.role.toLowerCase().includes(query)
    )
  }, [users, searchQuery])

  /**
   * Runs a modal's request once: ignores clicks while one is pending and shows a failure inside the modal.
   */
  const runModalRequest = async (fallbackMessage: string, request: () => Promise<void>) => {
    if (modalPendingRef.current) return
    modalPendingRef.current = true
    setModalPending(true)
    setModalError(null)
    try {
      await request()
    } catch (err: unknown) {
      setModalError(apiErrorMessage(err, fallbackMessage))
    } finally {
      modalPendingRef.current = false
      setModalPending(false)
    }
  }

  const handleCreate = async () => {
    if (!createForm.email || !createForm.name || !createForm.password) {
      setModalError('All fields are required')
      return
    }

    if (createForm.password.length < 8) {
      setModalError('Password must be at least 8 characters')
      return
    }

    await runModalRequest('Failed to create user', async () => {
      await adminApi.createUser(createForm)
      closeCreateModal()
      refreshUsers()
    })
  }

  const handleEdit = async () => {
    if (!selectedUser) return

    await runModalRequest('Failed to update user', async () => {
      await adminApi.updateUser(selectedUser.id, editForm)
      closeEditModal()
      refreshUsers()
    })
  }

  const handleDelete = async () => {
    if (!selectedUser) return

    await runModalRequest('Failed to delete user', async () => {
      const targetUserId = selectedUser.id
      await adminApi.deleteUser(targetUserId)
      void queryClient.invalidateQueries({ queryKey: connectedAppsKeys.forUser(targetUserId) })
      closeDeleteModal()
      refreshUsers()
    })
  }

  const handleApprove = async (user: User) => {
    try {
      await adminApi.approveUser(user.id)
      refreshUsers()
    } catch (err: unknown) {
      const message = err && typeof err === 'object' && 'response' in err
        ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
        : null
      setMutationError(message || 'Failed to approve user')
    }
  }

  const handleRestore = async (user: User) => {
    try {
      await adminApi.restoreUser(user.id)
      refreshUsers()
    } catch (err: unknown) {
      const message = err && typeof err === 'object' && 'response' in err
        ? (err as { response?: { data?: { error?: string } } }).response?.data?.error
        : null
      setMutationError(message || 'Failed to restore user')
    }
  }

  const handleResetPassword = async () => {
    if (!selectedUser) return

    if (!passwordForm.password || passwordForm.password !== passwordForm.confirmPassword) {
      setModalError('Passwords do not match')
      return
    }

    if (passwordForm.password.length < 8) {
      setModalError('Password must be at least 8 characters')
      return
    }

    await runModalRequest('Failed to reset password', async () => {
      const targetUserId = selectedUser.id
      await adminApi.resetPassword(targetUserId, passwordForm.password)
      void queryClient.invalidateQueries({ queryKey: connectedAppsKeys.forUser(targetUserId) })
      closePasswordModal()
    })
  }

  const loadSessions = async (userId: number) => {
    try {
      setSessionsLoading(true)
      const response = await adminApi.getUserSessions(userId)
      setSessions(response.sessions)
    } catch (err: unknown) {
      setModalError(apiErrorMessage(err, 'Failed to load sessions'))
    } finally {
      setSessionsLoading(false)
    }
  }

  const handleRevokeSession = async (sessionId: string) => {
    await runModalRequest('Failed to revoke session', async () => {
      await adminApi.revokeSession(sessionId)
      if (selectedUser) {
        await loadSessions(selectedUser.id)
      }
    })
  }

  const handleDisconnectConnectedApp = async (connectionId: string) => {
    if (!selectedUser) return
    const targetUserId = selectedUser.id
    await runModalRequest('Failed to disconnect connected app', async () => {
      await disconnectConnectedAppMutation.mutateAsync({ id: connectionId, userId: targetUserId })
    })
  }

  const openCreateModal = () => {
    setModalError(null)
    setShowCreateModal(true)
  }

  const closeCreateModal = () => {
    setShowCreateModal(false)
    setCreateForm({ email: '', name: '', password: '', role: 'member' })
    setModalError(null)
  }

  const closeEditModal = () => {
    setShowEditModal(false)
    setSelectedUser(null)
    setEditForm({})
    setModalError(null)
  }

  const closeDeleteModal = () => {
    setShowDeleteModal(false)
    setSelectedUser(null)
    setModalError(null)
  }

  const closePasswordModal = () => {
    setShowPasswordModal(false)
    setSelectedUser(null)
    setPasswordForm({ password: '', confirmPassword: '' })
    setModalError(null)
  }

  const closeSessionsModal = () => {
    setShowSessionsModal(false)
    setSelectedUser(null)
    setSessions([])
    setModalError(null)
  }

  const openEditModal = (user: User) => {
    setModalError(null)
    setSelectedUser(user)
    setEditForm({
      name: user.name,
      email: user.email,
      role: user.role,
    })
    setShowEditModal(true)
  }

  const openDeleteModal = (user: User) => {
    setModalError(null)
    setSelectedUser(user)
    setShowDeleteModal(true)
  }

  const openPasswordModal = (user: User) => {
    setModalError(null)
    setSelectedUser(user)
    setPasswordForm({ password: '', confirmPassword: '' })
    setShowPasswordModal(true)
  }

  const openSessionsModal = async (user: User) => {
    setModalError(null)
    setSelectedUser(user)
    setShowSessionsModal(true)
    await loadSessions(user.id)
  }

  if (listStatus === 'loading') {
    return (
      <div className="admin-page">
        <div className="relative z-10 p-6">
          <div className="max-w-7xl mx-auto">
            <h1 className="text-2xl font-bold mb-6" style={{ color: 'rgb(var(--app-text))' }}>User Management</h1>
            <div className="admin-card p-6">
              <div className="animate-pulse space-y-4">
                {[1, 2, 3, 4, 5].map((i) => (
                  <div key={i} className="h-12 admin-skeleton rounded" />
                ))}
              </div>
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (listStatus === 'error') {
    return (
      <div className="admin-page">
        <div className="relative z-10 p-6">
          <div className="max-w-7xl mx-auto">
            <h1 className="text-2xl font-bold mb-6" style={{ color: 'rgb(var(--app-text))' }}>User Management</h1>
            <PageError
              title="Could not load users"
              message={getQueryErrorMessage(usersQuery.error, 'Failed to load users')}
              onRetry={() => void usersQuery.refetch()}
            />
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="admin-page">
      <div className="relative z-10 p-6">
        <div className="max-w-7xl mx-auto">
          <div className="flex items-center justify-between mb-6">
            <div>
              <h1 className="text-2xl font-bold">User Management</h1>
              <p className="text-[rgb(var(--app-text-muted))] mt-1">Manage users, roles, and permissions</p>
            </div>
            <button
              onClick={openCreateModal}
              className="admin-btn-primary px-4 py-2 flex items-center gap-2"
            >
              <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
              </svg>
              Add User
            </button>
          </div>

          {mutationError && (
            <div className="mb-4 bg-app-trend-down/10 border border-app-trend-down rounded-lg p-4">
              <div className="flex items-center justify-between">
                <p className="text-app-danger-text">{mutationError}</p>
                <button type="button" onClick={() => setMutationError(null)} aria-label="Dismiss error" className="text-app-danger-text hover:text-app-danger-text">
                  <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
            </div>
          )}

          {/* Filters */}
          <div className="admin-card p-4 mb-6 flex items-center gap-4">
            <div className="flex-1 relative">
              <svg className="absolute left-3 top-1/2 transform -translate-y-1/2 h-5 w-5 text-[rgb(var(--app-text-muted))]" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
              <input
                ref={searchInputRef}
                type="text"
                placeholder="Search users..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-10 pr-4 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input"
              />
            </div>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={showDeleted}
                onChange={(e) => setShowDeleted(e.target.checked)}
                className="rounded border-[rgb(var(--app-border))]"
              />
              <span className="text-sm text-[rgb(var(--app-text))]">Show deleted users</span>
            </label>
          </div>

          {/* Users Table */}
          <div className="admin-card overflow-hidden">
            <table className="admin-table min-w-full">
              <thead>
                <tr>
                  <th className="px-6 py-3 text-left">
                  Name
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">
                  Email
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">
                  Role
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">
                  Status
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">
                  Created
                </th>
                <th className="px-6 py-3 text-left text-xs font-medium text-app-text-muted uppercase tracking-wider">
                  Last Login
                </th>
                <th className="px-6 py-3 text-right text-xs font-medium text-app-text-muted uppercase tracking-wider">
                  Actions
                </th>
              </tr>
            </thead>
            <tbody className="bg-app-card divide-y divide-app-border">
              {filteredUsers.map((user) => (
                <tr
                  key={user.id}
                  className={user.deletedAt ? 'bg-app-surface opacity-60' : ''}
                >
                  <td className="px-6 py-4 whitespace-nowrap">
                    <div className="flex items-center">
                      <div className="text-sm font-medium dashboard-stat-value">{user.name}</div>
                      {user.deletedAt && (
                        <span className="ml-2 px-2 py-1 text-xs bg-app-trend-down/10 text-app-danger-text rounded">
                          Deleted
                        </span>
                      )}
                      {!user.deletedAt && !user.approvedAt && (
                        <span className="ml-2 px-2 py-1 text-xs bg-app-standard/12 text-app-warning-text rounded">
                          Pending
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm dashboard-stat-muted">
                    {user.email}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap">
                    <span
                      className={`px-2 py-1 text-xs font-medium rounded ${
                        user.role === 'admin'
                          ? 'bg-purple-100 text-purple-800'
                          : user.role === 'member'
                          ? 'bg-app-accent-muted text-app-accent-on-tint'
                          : 'bg-app-surface text-app-text'
                      }`}
                    >
                      {user.role}
                    </span>
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap">
                    {user.approvedAt ? (
                      <span className="text-sm text-app-success-text">Approved</span>
                    ) : (
                      <span className="text-sm text-app-warning-text">Pending</span>
                    )}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm dashboard-stat-muted">
                    {user.createdAt
                      ? parseDisplayDate(user.createdAt).toLocaleDateString()
                      : 'N/A'}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm dashboard-stat-muted">
                    {user.lastLogin
                      ? parseDisplayDate(user.lastLogin).toLocaleDateString()
                      : 'Never'}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-right text-sm font-medium">
                    <div className="flex items-center justify-end gap-2">
                      {user.deletedAt ? (
                        <button
                          onClick={() => handleRestore(user)}
                          className="text-app-success-text hover:text-app-text flex items-center gap-1"
                          title="Restore user"
                        >
                          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                          </svg>
                        </button>
                      ) : (
                        <>
                          {!user.approvedAt && (
                            <button
                              onClick={() => handleApprove(user)}
                              className="text-app-success-text hover:text-app-text"
                              title="Approve user"
                            >
                              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                              </svg>
                            </button>
                          )}
                          <button
                            onClick={() => openSessionsModal(user)}
                            className="text-app-accent hover:text-app-accent-hover"
                            title="View sessions and connected apps"
                          >
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                            </svg>
                          </button>
                          <button
                            onClick={() => openEditModal(user)}
                            className="text-indigo-600 hover:text-indigo-900"
                            title="Edit user"
                          >
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                            </svg>
                          </button>
                          <button
                            onClick={() => openPasswordModal(user)}
                            className="text-app-warning-text hover:text-app-text"
                            title="Reset password"
                          >
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 7a2 2 0 012 2m4 0a6 6 0 01-7.743 5.743L11 17H9v2H7v2H4a1 1 0 01-1-1v-2.586a1 1 0 01.293-.707l5.964-5.964A6 6 0 1121 9z" />
                            </svg>
                          </button>
                          <button
                            onClick={() => openDeleteModal(user)}
                            className="text-app-danger-text hover:text-app-danger-text"
                            title="Delete user"
                          >
                            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                            </svg>
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {filteredUsers.length === 0 && (
            <div className="text-center py-12 text-[rgb(var(--app-text-muted))]">
              {showDeleted ? 'No deleted users found' : 'No users found'}
            </div>
          )}
        </div>

        {/* Create User Modal */}
        <Modal
          isOpen={showCreateModal}
          onClose={closeCreateModal}
          closeDisabled={modalPending}
          showCloseButton={false}
          ariaLabel="Create New User"
          backdropClassName="fixed inset-0 bg-black/50 backdrop-blur-sm admin-modal-overlay"
          panelClassName="admin-card p-6 max-w-md w-full mx-4 border border-[rgb(var(--app-border))]"
          contentClassName="p-0"
        >
              <h2 className="text-xl font-bold mb-4">Create New User</h2>
              <ModalError message={modalError} />
              <div className="space-y-4">
                <div>
                  <label htmlFor="create-user-name" className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1">
                    Name
                  </label>
                  <input
                    id="create-user-name"
                    type="text"
                    value={createForm.name}
                    onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })}
                    className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input"
                  />
                </div>
                <div>
                  <label htmlFor="create-user-email" className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1">
                    Email
                  </label>
                  <input
                    id="create-user-email"
                    type="email"
                    value={createForm.email}
                    onChange={(e) => setCreateForm({ ...createForm, email: e.target.value })}
                    className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input"
                  />
                </div>
                <div>
                  <label htmlFor="create-user-password" className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1">
                    Password
                  </label>
                  <div className="relative">
                    <input
                      id="create-user-password"
                      type={showPassword ? 'text' : 'password'}
                      value={createForm.password}
                      onChange={(e) => setCreateForm({ ...createForm, password: e.target.value })}
                      className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3 top-1/2 transform -translate-y-1/2 text-app-text-muted hover:text-app-text-muted"
                    >
                      {showPassword ? (
                        <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.29 3.29m0 0L9.88 9.88m-3.59-3.59l3.29 3.29M12 12l.879.879m-6.562-6.562l3.29 3.29M21 21l-3.29-3.29m0 0L15.12 14.12m3.59 3.59l-3.29-3.29M12 12l-.879-.879m6.562 6.562l-3.29-3.29" />
                        </svg>
                      ) : (
                        <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                        </svg>
                      )}
                    </button>
                  </div>
                </div>
                <div>
                  <label htmlFor="create-user-role" className="block text-sm font-medium text-app-text mb-1">
                    Role
                  </label>
                  <select
                    id="create-user-role"
                    value={createForm.role}
                    onChange={(e) =>
                      setCreateForm({
                        ...createForm,
                        role: e.target.value as 'admin' | 'member' | 'viewer',
                      })
                    }
                    className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input"
                  >
                    <option value="viewer">Viewer</option>
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
              </div>
              <div className="flex gap-3 mt-6">
                <button onClick={handleCreate} disabled={modalPending} className="flex-1 admin-btn-primary px-4 py-2 disabled:opacity-50">
                  Create
                </button>
                <button
                  onClick={closeCreateModal}
                  disabled={modalPending}
                  className="flex-1 admin-btn-secondary px-4 py-2"
                >
                  Cancel
                </button>
              </div>
        </Modal>

        {/* Edit User Modal */}
        <Modal
          isOpen={showEditModal && selectedUser != null}
          onClose={closeEditModal}
          closeDisabled={modalPending}
          showCloseButton={false}
          ariaLabel="Edit User"
          backdropClassName="fixed inset-0 bg-black/50 backdrop-blur-sm admin-modal-overlay"
          panelClassName="admin-card p-6 max-w-md w-full mx-4 border border-[rgb(var(--app-border))]"
          contentClassName="p-0"
        >
              <h2 className="text-xl font-bold mb-4">Edit User</h2>
              <ModalError message={modalError} />
              <div className="space-y-4">
                <div>
                  <label htmlFor="edit-user-name" className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1">
                    Name
                  </label>
                  <input
                    id="edit-user-name"
                    type="text"
                    value={editForm.name || ''}
                    onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                    className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input"
                  />
                </div>
                <div>
                  <label htmlFor="edit-user-email" className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1">
                    Email
                  </label>
                  <input
                    id="edit-user-email"
                    type="email"
                    value={editForm.email || ''}
                    onChange={(e) => setEditForm({ ...editForm, email: e.target.value })}
                    className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input"
                  />
                </div>
                <div>
                  <label htmlFor="edit-user-role" className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1">
                    Role
                  </label>
                  <select
                    id="edit-user-role"
                    value={editForm.role || 'member'}
                    onChange={(e) =>
                      setEditForm({
                        ...editForm,
                        role: e.target.value as 'admin' | 'member' | 'viewer',
                      })
                    }
                    className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input"
                  >
                    <option value="viewer">Viewer</option>
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                  </select>
                </div>
              </div>
              <div className="flex gap-3 mt-6">
                <button onClick={handleEdit} disabled={modalPending} className="flex-1 admin-btn-primary px-4 py-2 disabled:opacity-50">
                  Save
                </button>
                <button
                  onClick={closeEditModal}
                  disabled={modalPending}
                  className="flex-1 admin-btn-secondary px-4 py-2"
                >
                  Cancel
                </button>
              </div>
        </Modal>

        {/* Delete Confirmation Modal */}
        {selectedUser && (
        <Modal
          isOpen={showDeleteModal}
          onClose={closeDeleteModal}
          closeDisabled={modalPending}
          showCloseButton={false}
          ariaLabel="Delete User"
          backdropClassName="fixed inset-0 bg-black/50 backdrop-blur-sm admin-modal-overlay"
          panelClassName="admin-card p-6 max-w-md w-full mx-4 border border-[rgb(var(--app-border))]"
          contentClassName="p-0"
        >
              <h2 className="text-xl font-bold mb-4">Delete User</h2>
              <ModalError message={modalError} />
              <p className="text-[rgb(var(--app-text-muted))] mb-4">
                Are you sure you want to soft delete <strong>{selectedUser.name}</strong>? This
                action can be undone by restoring the user.
              </p>
              <div className="flex gap-3">
                <button
                  onClick={handleDelete}
                  disabled={modalPending}
                  className="flex-1 px-4 py-2 bg-app-danger text-app-on-danger rounded-lg hover:bg-app-danger-hover disabled:opacity-50"
                >
                  Delete
                </button>
                <button
                  onClick={closeDeleteModal}
                  disabled={modalPending}
                  className="flex-1 admin-btn-secondary px-4 py-2"
                >
                  Cancel
                </button>
              </div>
        </Modal>
        )}

        {/* Password Reset Modal */}
        {selectedUser && (
        <Modal
          isOpen={showPasswordModal}
          onClose={closePasswordModal}
          closeDisabled={modalPending}
          showCloseButton={false}
          ariaLabel="Reset Password"
          backdropClassName="fixed inset-0 bg-black/50 backdrop-blur-sm admin-modal-overlay"
          panelClassName="admin-card p-6 max-w-md w-full mx-4 border border-[rgb(var(--app-border))]"
          contentClassName="p-0"
        >
              <h2 className="text-xl font-bold mb-4">Reset Password</h2>
              <ModalError message={modalError} />
              <p className="text-[rgb(var(--app-text-muted))] mb-4">Reset password for {selectedUser.name}</p>
              <div className="space-y-4">
                <div>
                  <label htmlFor="reset-password-new" className="block text-sm font-medium text-[rgb(var(--app-text))] mb-1">
                    New Password
                  </label>
                  <div className="relative">
                    <input
                      id="reset-password-new"
                      type={showPassword ? 'text' : 'password'}
                      value={passwordForm.password}
                      onChange={(e) =>
                        setPasswordForm({ ...passwordForm, password: e.target.value })
                      }
                      className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input pr-10"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3 top-1/2 transform -translate-y-1/2 text-app-text-muted hover:text-app-text-muted"
                    >
                      {showPassword ? (
                        <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.29 3.29m0 0L9.88 9.88m-3.59-3.59l3.29 3.29M12 12l.879.879m-6.562-6.562l3.29 3.29M21 21l-3.29-3.29m0 0L15.12 14.12m3.59 3.59l-3.29-3.29M12 12l-.879-.879m6.562 6.562l-3.29-3.29" />
                        </svg>
                      ) : (
                        <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                        </svg>
                      )}
                    </button>
                  </div>
                </div>
                <div>
                  <label htmlFor="reset-password-confirm" className="block text-sm font-medium text-app-text mb-1">
                    Confirm Password
                  </label>
                  <input
                    id="reset-password-confirm"
                    type={showPassword ? 'text' : 'password'}
                    value={passwordForm.confirmPassword}
                    onChange={(e) =>
                      setPasswordForm({ ...passwordForm, confirmPassword: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-[rgb(var(--app-border))] rounded-lg form-input"
                  />
                </div>
              </div>
              <div className="flex gap-3 mt-6">
                <button onClick={handleResetPassword} disabled={modalPending} className="flex-1 admin-btn-primary px-4 py-2 disabled:opacity-50">
                  Reset Password
                </button>
                <button
                  onClick={closePasswordModal}
                  disabled={modalPending}
                  className="flex-1 admin-btn-secondary px-4 py-2"
                >
                  Cancel
                </button>
              </div>
        </Modal>
        )}

        {/* Sessions & Connected Apps Modal */}
        {selectedUser && (
        <Modal
          isOpen={showSessionsModal}
          onClose={closeSessionsModal}
          showCloseButton={false}
          ariaLabel={`Sessions & Connected apps for ${selectedUser.name}`}
          backdropClassName="fixed inset-0 bg-black/50 backdrop-blur-sm admin-modal-overlay"
          panelClassName="admin-card p-6 max-w-2xl w-full mx-4 max-h-[80vh] overflow-y-auto border border-[rgb(var(--app-border))]"
          contentClassName="p-0"
        >
              <h2 className="text-xl font-bold mb-4">
                Sessions &amp; Connected apps for {selectedUser.name}
              </h2>
              <ModalError message={modalError} />

              <div className="space-y-6">
                <section>
                  <h3 className="text-sm font-semibold uppercase tracking-wider dashboard-stat-muted mb-2">
                    Active Sessions
                  </h3>
                  {sessionsLoading ? (
                    <div className="text-center py-6 dashboard-stat-muted">Loading sessions...</div>
                  ) : sessions.length === 0 ? (
                    <div className="text-center py-6 dashboard-stat-muted">No active sessions</div>
                  ) : (
                    <div className="space-y-2">
                      {sessions.map((session) => (
                        <div
                          key={session.id}
                          className="flex items-center justify-between p-4 bg-app-surface rounded-lg"
                        >
                          <div>
                            <p className="text-sm font-medium dashboard-stat-value">Session ID</p>
                            <p className="text-xs dashboard-stat-muted font-mono">{session.id}</p>
                            <p className="text-xs dashboard-stat-muted mt-1">
                              Expires: {new Date(session.expiresAt * 1000).toLocaleString()}
                            </p>
                          </div>
                          <button
                            onClick={() => handleRevokeSession(session.id)}
                            disabled={modalPending}
                            className="px-3 py-1 text-sm bg-app-danger text-app-on-danger rounded hover:bg-app-danger-hover disabled:opacity-50"
                          >
                            Revoke
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="pt-4 border-t border-[rgb(var(--app-border))]">
                  <h3 className="text-sm font-semibold uppercase tracking-wider dashboard-stat-muted mb-2">
                    Connected apps
                  </h3>
                  {userConnectedAppsQuery.isLoading ? (
                    <SectionMessage variant="loading" message="Loading connected apps..." />
                  ) : userConnectedAppsQuery.isError ? (
                    <div className="text-center space-y-2">
                      <SectionMessage
                        variant="error"
                        message={getQueryErrorMessage(
                          userConnectedAppsQuery.error,
                          'Failed to load connected apps',
                        )}
                      />
                      <button
                        type="button"
                        onClick={() => void userConnectedAppsQuery.refetch()}
                        className="admin-btn-secondary px-3 py-1 text-sm"
                      >
                        Retry
                      </button>
                    </div>
                  ) : !userConnectedAppsQuery.data || userConnectedAppsQuery.data.length === 0 ? (
                    <div className="text-center py-6 dashboard-stat-muted">No connected apps</div>
                  ) : (
                    <div className="space-y-2">
                      {userConnectedAppsQuery.data.map((app) => (
                        <div
                          key={app.id}
                          className="flex items-center justify-between p-4 bg-app-surface rounded-lg"
                        >
                          <div>
                            <p className="text-sm font-medium dashboard-stat-value">
                              {app.clientName}
                            </p>
                            <p className="text-xs dashboard-stat-muted mt-1">
                              Connected: {formatDateTime(app.createdAt)}
                            </p>
                            <p className="text-xs dashboard-stat-muted">
                              Last used: {app.lastUsedAt ? formatDateTime(app.lastUsedAt) : 'Never'}
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleDisconnectConnectedApp(app.id)}
                            disabled={modalPending}
                            className="px-3 py-1 text-sm bg-app-danger text-app-on-danger rounded hover:bg-app-danger-hover disabled:opacity-50"
                          >
                            Disconnect
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>

              <div className="mt-6">
                <button
                  onClick={closeSessionsModal}
                  className="w-full admin-btn-secondary px-4 py-2"
                >
                  Close
                </button>
              </div>
        </Modal>
        )}
        </div>
      </div>
    </div>
  )
}

/** The API's `error` (or `details`) message from a failed request, else the fallback. */
function apiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'response' in err) {
    const data = (err as { response?: { data?: { error?: string; details?: string } } }).response?.data
    if (data?.error) return data.error
    if (data?.details) return data.details
  }
  return fallback
}

function ModalError({ message }: { message: string | null }) {
  if (!message) return null
  return (
    <div role="alert" className="mb-4 bg-app-trend-down/10 border border-app-trend-down rounded-lg p-3 text-app-danger-text">
      {message}
    </div>
  )
}
