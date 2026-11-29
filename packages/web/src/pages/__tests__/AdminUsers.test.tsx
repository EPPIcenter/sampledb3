import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import AdminUsers from '../AdminUsers'
import { adminApi } from '../../lib/api/admin'
import { connectedAppsApi, type ConnectedApp } from '../../lib/api/connected-apps'
import userEvent from '@testing-library/user-event'

vi.mock('../../lib/api/admin', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('admin', {
  adminApi: {
    getUsers: vi.fn().mockResolvedValue({ users: [] }),
    createUser: vi.fn().mockResolvedValue(undefined),
    updateUser: vi.fn().mockResolvedValue(undefined),
    deleteUser: vi.fn().mockResolvedValue(undefined),
    restoreUser: vi.fn().mockResolvedValue(undefined),
    resetPassword: vi.fn().mockResolvedValue(undefined),
    getUserSessions: vi.fn().mockResolvedValue({ sessions: [] }),
    revokeSession: vi.fn().mockResolvedValue({ message: 'Session revoked successfully' }),
  }
  })
})

vi.mock('../../lib/api/connected-apps', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('connected-apps', {
    connectedAppsApi: {
      listMine: vi.fn().mockResolvedValue({ connectedApps: [] }),
      disconnectMine: vi.fn().mockResolvedValue({ message: 'Connected app disconnected' }),
      listForUser: vi.fn().mockResolvedValue({ connectedApps: [] }),
      disconnectForAdmin: vi.fn().mockResolvedValue({ message: 'Connected app disconnected' }),
    },
  })
})

describe('AdminUsers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(adminApi.getUsers).mockResolvedValue({ users: [] })
    vi.mocked(adminApi.getUserSessions).mockResolvedValue({ sessions: [] })
    vi.mocked(connectedAppsApi.listForUser).mockResolvedValue({ connectedApps: [] })
    vi.mocked(connectedAppsApi.disconnectForAdmin).mockResolvedValue({
      message: 'Connected app disconnected',
    })
  })

  it('shows User Management heading', async () => {
    await render(<AdminUsers />)
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /user management/i })).toBeInTheDocument()
    })
  })

  it('calls getUsers on mount', async () => {
    await render(<AdminUsers />)
    await waitFor(() => {
      expect(adminApi.getUsers).toHaveBeenCalled()
    })
  })

  it('shows user rows when getUsers returns users', async () => {
    vi.mocked(adminApi.getUsers).mockResolvedValue({
      users: [
        { id: 1, name: 'Admin User', email: 'admin@test.com', role: 'admin' },
      ],
    })
    await render(<AdminUsers />)
    await waitFor(() => {
      expect(screen.getByText('admin@test.com')).toBeInTheDocument()
      expect(screen.getByText('Admin User')).toBeInTheDocument()
    }, { timeout: 3000 })
  })

  it('lists a user\'s sessions by public id and revokes one by that id', async () => {
    const user = userEvent.setup()
    vi.mocked(adminApi.getUsers).mockResolvedValue({
      users: [{ id: 7, name: 'Member User', email: 'member@test.com', role: 'member', approvedAt: '2026-01-01' }],
    })
    vi.mocked(adminApi.getUserSessions)
      .mockResolvedValueOnce({ sessions: [{ id: 'pub_abc', expiresAt: 2_000_000_000 }] })
      .mockResolvedValueOnce({ sessions: [] })
    await render(<AdminUsers />)

    await user.click(await screen.findByRole('button', { name: /view sessions/i }))
    expect(await screen.findByText('pub_abc')).toBeInTheDocument()
    expect(adminApi.getUserSessions).toHaveBeenCalledWith(7)

    await user.click(screen.getByRole('button', { name: /revoke/i }))
    await waitFor(() => expect(adminApi.revokeSession).toHaveBeenCalledWith('pub_abc'))
    expect(await screen.findByText(/no active sessions/i)).toBeInTheDocument()
  })

  describe('modal mutations', () => {
    const member = { id: 7, name: 'Member User', email: 'member@test.com', role: 'member' as const, approvedAt: '2026-01-01' }

    function apiError(status: number, error: string) {
      return Object.assign(new Error(`Request failed with status code ${status}`), {
        response: { status, data: { error } },
      })
    }

    /** A promise the test settles by hand, to hold a request pending. */
    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((r) => { resolve = r })
      return { promise, resolve }
    }

    async function openCreateDialog(user: ReturnType<typeof userEvent.setup>) {
      await user.click(await screen.findByRole('button', { name: /add user/i }))
      const dialog = await screen.findByRole('dialog')
      await user.type(within(dialog).getByLabelText('Name'), 'New Person')
      await user.type(within(dialog).getByLabelText('Email'), 'new@test.com')
      await user.type(within(dialog).getByLabelText('Password'), 'longenough')
      return dialog
    }

    beforeEach(() => {
      vi.mocked(adminApi.getUsers).mockResolvedValue({ users: [member] })
    })

    it('shows a failed create inside the create dialog', async () => {
      const user = userEvent.setup()
      vi.mocked(adminApi.createUser).mockRejectedValueOnce(apiError(409, 'Email already registered'))
      await render(<AdminUsers />)

      const dialog = await openCreateDialog(user)
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))

      expect(await within(dialog).findByRole('alert')).toHaveTextContent('Email already registered')
    })

    it('shows a create validation error inside the create dialog', async () => {
      const user = userEvent.setup()
      await render(<AdminUsers />)

      await user.click(await screen.findByRole('button', { name: /add user/i }))
      const dialog = await screen.findByRole('dialog')
      await user.click(within(dialog).getByRole('button', { name: 'Create' }))

      expect(await within(dialog).findByRole('alert')).toHaveTextContent('All fields are required')
      expect(adminApi.createUser).not.toHaveBeenCalled()
    })

    it('shows a failed edit inside the edit dialog', async () => {
      const user = userEvent.setup()
      vi.mocked(adminApi.updateUser).mockRejectedValueOnce(apiError(409, 'Email already in use'))
      await render(<AdminUsers />)

      await user.click(await screen.findByRole('button', { name: /edit user/i }))
      const dialog = await screen.findByRole('dialog')
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))

      expect(await within(dialog).findByRole('alert')).toHaveTextContent('Email already in use')
    })

    it('shows a failed delete inside the delete dialog', async () => {
      const user = userEvent.setup()
      vi.mocked(adminApi.deleteUser).mockRejectedValueOnce(apiError(400, 'Cannot delete the last admin'))
      await render(<AdminUsers />)

      await user.click(await screen.findByRole('button', { name: /delete user/i }))
      const dialog = await screen.findByRole('dialog')
      await user.click(within(dialog).getByRole('button', { name: 'Delete' }))

      expect(await within(dialog).findByRole('alert')).toHaveTextContent('Cannot delete the last admin')
    })

    it('shows a failed password reset inside the reset dialog', async () => {
      const user = userEvent.setup()
      vi.mocked(adminApi.resetPassword).mockRejectedValueOnce(apiError(500, 'Could not reset password'))
      await render(<AdminUsers />)

      await user.click(await screen.findByRole('button', { name: /reset password/i }))
      const dialog = await screen.findByRole('dialog')
      await user.type(within(dialog).getByLabelText('New Password'), 'longenough')
      await user.type(within(dialog).getByLabelText('Confirm Password'), 'longenough')
      await user.click(within(dialog).getByRole('button', { name: 'Reset Password' }))

      expect(await within(dialog).findByRole('alert')).toHaveTextContent('Could not reset password')
    })

    it('clears a dialog error when the dialog is reopened', async () => {
      const user = userEvent.setup()
      vi.mocked(adminApi.updateUser).mockRejectedValueOnce(apiError(409, 'Email already in use'))
      await render(<AdminUsers />)

      await user.click(await screen.findByRole('button', { name: /edit user/i }))
      let dialog = await screen.findByRole('dialog')
      await user.click(within(dialog).getByRole('button', { name: 'Save' }))
      await within(dialog).findByRole('alert')
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())

      await user.click(screen.getByRole('button', { name: /edit user/i }))
      dialog = await screen.findByRole('dialog')
      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
    })

    it('disables Create while the request is pending and sends one request on a double click', async () => {
      const user = userEvent.setup()
      const pending = deferred<{ user: typeof member }>()
      vi.mocked(adminApi.createUser).mockReturnValueOnce(pending.promise)
      await render(<AdminUsers />)

      const dialog = await openCreateDialog(user)
      const create = within(dialog).getByRole('button', { name: 'Create' })
      await user.dblClick(create)

      expect(create).toBeDisabled()
      expect(adminApi.createUser).toHaveBeenCalledTimes(1)
      pending.resolve({ user: { ...member, id: 8, name: 'New Person', email: 'new@test.com' } })
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(adminApi.createUser).toHaveBeenCalledTimes(1)
    })

    it('disables Save while the edit is pending and sends one request on a double click', async () => {
      const user = userEvent.setup()
      const pending = deferred<{ user: typeof member }>()
      vi.mocked(adminApi.updateUser).mockReturnValueOnce(pending.promise)
      await render(<AdminUsers />)

      await user.click(await screen.findByRole('button', { name: /edit user/i }))
      const dialog = await screen.findByRole('dialog')
      const save = within(dialog).getByRole('button', { name: 'Save' })
      await user.dblClick(save)

      expect(save).toBeDisabled()
      expect(adminApi.updateUser).toHaveBeenCalledTimes(1)
      pending.resolve({ user: member })
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(adminApi.updateUser).toHaveBeenCalledTimes(1)
    })

    it('disables Delete while the request is pending and sends one request on a double click', async () => {
      const user = userEvent.setup()
      const pending = deferred<{ message: string }>()
      vi.mocked(adminApi.deleteUser).mockReturnValueOnce(pending.promise)
      await render(<AdminUsers />)

      await user.click(await screen.findByRole('button', { name: /delete user/i }))
      const dialog = await screen.findByRole('dialog')
      const del = within(dialog).getByRole('button', { name: 'Delete' })
      await user.dblClick(del)

      expect(del).toBeDisabled()
      expect(adminApi.deleteUser).toHaveBeenCalledTimes(1)
      pending.resolve({ message: 'User deleted' })
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    })

    it('disables Reset Password while the request is pending and sends one request on a double click', async () => {
      const user = userEvent.setup()
      const pending = deferred<{ message: string }>()
      vi.mocked(adminApi.resetPassword).mockReturnValueOnce(pending.promise)
      await render(<AdminUsers />)

      await user.click(await screen.findByRole('button', { name: /reset password/i }))
      const dialog = await screen.findByRole('dialog')
      await user.type(within(dialog).getByLabelText('New Password'), 'longenough')
      await user.type(within(dialog).getByLabelText('Confirm Password'), 'longenough')
      const reset = within(dialog).getByRole('button', { name: 'Reset Password' })
      await user.dblClick(reset)

      expect(reset).toBeDisabled()
      expect(adminApi.resetPassword).toHaveBeenCalledTimes(1)
      pending.resolve({ message: 'Password reset' })
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    })
  })

  describe('user Connected apps beside sessions', () => {
    const member = {
      id: 7,
      name: 'Member User',
      email: 'member@test.com',
      role: 'member' as const,
      approvedAt: '2026-01-01',
    }
    const sampleApp: ConnectedApp = {
      id: 'conn_42',
      clientId: 'client_1',
      clientName: 'Claude Code',
      createdAt: '2026-11-20 10:00:00',
      lastUsedAt: '2026-11-28 11:00:00',
    }

    function deferred<T>() {
      let resolve!: (value: T) => void
      const promise = new Promise<T>((r) => {
        resolve = r
      })
      return { promise, resolve }
    }

    beforeEach(() => {
      vi.mocked(adminApi.getUsers).mockResolvedValue({ users: [member] })
      vi.mocked(adminApi.getUserSessions).mockResolvedValue({
        sessions: [{ id: 'pub_sess_1', expiresAt: 2_000_000_000 }],
      })
    })

    it('shows a loading state while loading the user\'s Connected apps', async () => {
      const user = userEvent.setup()
      const pending = deferred<{ connectedApps: ConnectedApp[] }>()
      vi.mocked(connectedAppsApi.listForUser).mockReturnValueOnce(pending.promise)

      await render(<AdminUsers />)
      await user.click(await screen.findByRole('button', { name: /view sessions/i }))

      const dialog = await screen.findByRole('dialog')
      expect(
        within(dialog).getByRole('heading', { level: 3, name: /^connected apps$/i }),
      ).toBeInTheDocument()
      expect(within(dialog).getByRole('status')).toHaveTextContent(/loading connected apps/i)

      pending.resolve({ connectedApps: [] })
      expect(await within(dialog).findByText(/no connected apps/i)).toBeInTheDocument()
    })

    it('shows an inline error with retry if loading Connected apps fails', async () => {
      const user = userEvent.setup()
      vi.mocked(connectedAppsApi.listForUser)
        .mockRejectedValueOnce(new Error('Connected apps unavailable'))
        .mockResolvedValueOnce({ connectedApps: [sampleApp] })

      await render(<AdminUsers />)
      await user.click(await screen.findByRole('button', { name: /view sessions/i }))

      const dialog = await screen.findByRole('dialog')
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(/connected apps unavailable/i)

      await user.click(within(dialog).getByRole('button', { name: /retry/i }))
      expect(await within(dialog).findByText('Claude Code')).toBeInTheDocument()
    })

    it('lists a user\'s Connected apps beside their sessions and lets the admin disconnect one', async () => {
      const user = userEvent.setup()
      vi.mocked(connectedAppsApi.listForUser)
        .mockResolvedValueOnce({ connectedApps: [sampleApp] })
        .mockResolvedValueOnce({ connectedApps: [] })

      await render(<AdminUsers />)
      await user.click(await screen.findByRole('button', { name: /view sessions/i }))

      const dialog = await screen.findByRole('dialog')
      expect(await within(dialog).findByText('pub_sess_1')).toBeInTheDocument()
      expect(await within(dialog).findByText('Claude Code')).toBeInTheDocument()
      expect(connectedAppsApi.listForUser).toHaveBeenCalledWith(7)

      await user.click(within(dialog).getByRole('button', { name: /^disconnect$/i }))
      await waitFor(() => {
        expect(connectedAppsApi.disconnectForAdmin).toHaveBeenCalledWith('conn_42')
      })
      expect(await within(dialog).findByText(/no connected apps/i)).toBeInTheDocument()
    })

    it('shows an error inside the modal when disconnecting a Connected app fails', async () => {
      const user = userEvent.setup()
      vi.mocked(connectedAppsApi.listForUser).mockResolvedValue({ connectedApps: [sampleApp] })
      vi.mocked(connectedAppsApi.disconnectForAdmin).mockRejectedValueOnce({
        response: { data: { error: 'Connected app already disconnected' } },
      })

      await render(<AdminUsers />)
      await user.click(await screen.findByRole('button', { name: /view sessions/i }))

      const dialog = await screen.findByRole('dialog')
      await user.click(await within(dialog).findByRole('button', { name: /^disconnect$/i }))

      expect(await within(dialog).findByRole('alert')).toHaveTextContent(
        'Connected app already disconnected',
      )
    })
  })
})
