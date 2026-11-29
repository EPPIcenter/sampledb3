import { describe, it, expect, beforeEach, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor, within } from '../../__tests__/helpers/render'
import ConnectedAppsSection from '../ConnectedAppsSection'
import { connectedAppsApi, type ConnectedApp } from '../../lib/api/connected-apps'
import { settingsApi } from '../../lib/api/settings'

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

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const sampleApps: ConnectedApp[] = [
  {
    id: 'conn_1',
    clientId: 'client_1',
    clientName: 'Claude Code',
    createdAt: '2026-11-20 14:30:00',
    lastUsedAt: '2026-11-28 09:15:00',
  },
  {
    id: 'conn_2',
    clientId: 'client_2',
    clientName: 'Lab Notebook Client',
    createdAt: '2026-11-25 08:00:00',
    lastUsedAt: null,
  },
]

describe('ConnectedAppsSection', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(settingsApi.getValue).mockResolvedValue({ enabled: true })
    vi.mocked(connectedAppsApi.listMine).mockResolvedValue({ connectedApps: [] })
    vi.mocked(connectedAppsApi.disconnectMine).mockResolvedValue({
      message: 'Connected app disconnected',
    })
  })

  it('shows a loading state while checking the Connected apps setting', async () => {
    const pendingSetting = deferred<{ enabled: boolean }>()
    vi.mocked(settingsApi.getValue).mockReturnValueOnce(pendingSetting.promise as never)

    await render(<ConnectedAppsSection origin="https://sampledb.eppicenter.org" />)

    expect(screen.getByRole('heading', { name: /connected apps/i })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(/loading/i)
    expect(screen.queryByText(/claude mcp add/i)).not.toBeInTheDocument()

    pendingSetting.resolve({ enabled: false })
    await waitFor(() => {
      expect(screen.getByText(/an administrator must turn/i)).toBeInTheDocument()
    })
  })

  it('shows a loading state while the connections list is loading', async () => {
    const pendingApps = deferred<{ connectedApps: ConnectedApp[] }>()
    vi.mocked(connectedAppsApi.listMine).mockReturnValueOnce(pendingApps.promise)

    await render(<ConnectedAppsSection origin="https://sampledb.eppicenter.org" />)

    expect(await screen.findByRole('status')).toHaveTextContent(/loading/i)

    pendingApps.resolve({ connectedApps: [] })
    expect(await screen.findByText(/no connected apps/i)).toBeInTheDocument()
  })

  it('shows an inline error with retry when reading the setting fails', async () => {
    const user = userEvent.setup()
    vi.mocked(settingsApi.getValue)
      .mockRejectedValueOnce(new Error('Network down'))
      .mockResolvedValueOnce({ enabled: true })

    await render(<ConnectedAppsSection origin="https://sampledb.eppicenter.org" />)

    expect(await screen.findByRole('alert')).toHaveTextContent(/network down/i)
    expect(screen.queryByText(/claude mcp add/i)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: /retry/i }))
    expect(
      await screen.findByText(
        'claude mcp add --transport http --scope user sampledb-eppicenter-org https://sampledb.eppicenter.org/api/mcp',
      ),
    ).toBeInTheDocument()
  })

  it('shows an inline error with retry when loading connections fails', async () => {
    const user = userEvent.setup()
    vi.mocked(connectedAppsApi.listMine)
      .mockRejectedValueOnce(new Error('Could not fetch apps'))
      .mockResolvedValueOnce({ connectedApps: sampleApps })

    await render(<ConnectedAppsSection origin="https://sampledb.eppicenter.org" />)

    expect(await screen.findByRole('alert')).toHaveTextContent(/could not fetch apps/i)

    await user.click(screen.getByRole('button', { name: /retry/i }))
    expect(await screen.findByText('Claude Code')).toBeInTheDocument()
  })

  it('tells the user an admin must turn Connected apps on and shows no setup command when disabled', async () => {
    vi.mocked(settingsApi.getValue).mockResolvedValue({ enabled: false })

    await render(<ConnectedAppsSection origin="https://sampledb.eppicenter.org" />)

    expect(await screen.findByText(/an administrator must turn/i)).toBeInTheDocument()
    expect(screen.queryByText(/claude mcp add/i)).not.toBeInTheDocument()
    expect(connectedAppsApi.listMine).not.toHaveBeenCalled()
  })

  it('builds the setup command from the API-returned mcpUrl instead of window.location.origin', async () => {
    vi.mocked(settingsApi.getValue).mockResolvedValue({
      enabled: true,
      mcpUrl: 'https://sampledb.eppicenter.org/api/mcp',
    })

    await render(<ConnectedAppsSection />)

    const expectedCommand =
      'claude mcp add --transport http --scope user sampledb-eppicenter-org https://sampledb.eppicenter.org/api/mcp'
    expect(await screen.findByText(expectedCommand)).toBeInTheDocument()
  })

  it('shows the setup command with the instance address, user scope, and hostname server name', async () => {
    await render(<ConnectedAppsSection origin="https://sampledb.lab.edu" />)

    const expectedCommand =
      'claude mcp add --transport http --scope user sampledb-lab-edu https://sampledb.lab.edu/api/mcp'
    expect(await screen.findByText(expectedCommand)).toBeInTheDocument()
  })

  it('lists each connection with its app name, connected date, and last used date', async () => {
    vi.mocked(connectedAppsApi.listMine).mockResolvedValue({ connectedApps: sampleApps })

    await render(<ConnectedAppsSection origin="https://sampledb.lab.edu" />)

    const items = await screen.findAllByRole('listitem')
    expect(items).toHaveLength(2)

    expect(within(items[0]).getByText('Claude Code')).toBeInTheDocument()
    expect(within(items[0]).getByText(/connected:/i)).toBeInTheDocument()
    expect(within(items[0]).getByText(/last used:/i)).toBeInTheDocument()
    expect(within(items[0]).queryByText(/never/i)).not.toBeInTheDocument()

    expect(within(items[1]).getByText('Lab Notebook Client')).toBeInTheDocument()
    expect(within(items[1]).getByText(/connected:/i)).toBeInTheDocument()
    expect(within(items[1]).getByText(/last used:\s*never/i)).toBeInTheDocument()
  })

  it('asks for confirmation before disconnecting and only disconnects after confirm', async () => {
    const user = userEvent.setup()
    vi.mocked(connectedAppsApi.listMine)
      .mockResolvedValueOnce({ connectedApps: [sampleApps[0]] })
      .mockResolvedValueOnce({ connectedApps: [] })

    await render(<ConnectedAppsSection origin="https://sampledb.lab.edu" />)

    const disconnectBtn = await screen.findByRole('button', { name: /disconnect/i })
    await user.click(disconnectBtn)

    const dialog = await screen.findByRole('dialog')
    expect(
      within(dialog).getByRole('heading', { name: /disconnect claude code/i }),
    ).toBeInTheDocument()
    expect(connectedAppsApi.disconnectMine).not.toHaveBeenCalled()

    // Cancel keeps the connection
    await user.click(within(dialog).getByRole('button', { name: /cancel/i }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(connectedAppsApi.disconnectMine).not.toHaveBeenCalled()

    // Confirm disconnects and refetches the invalidated list
    await user.click(screen.getByRole('button', { name: /disconnect/i }))
    const confirmDialog = await screen.findByRole('dialog')
    await user.click(within(confirmDialog).getByRole('button', { name: /^disconnect$/i }))

    await waitFor(() => {
      expect(connectedAppsApi.disconnectMine).toHaveBeenCalledWith('conn_1')
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(await screen.findByText(/no connected apps/i)).toBeInTheDocument()
  })

  it('shows an error inside the confirmation dialog if disconnect fails', async () => {
    const user = userEvent.setup()
    vi.mocked(connectedAppsApi.listMine).mockResolvedValue({ connectedApps: [sampleApps[0]] })
    vi.mocked(connectedAppsApi.disconnectMine).mockRejectedValueOnce({
      response: { data: { error: 'Connected app not found' } },
    })

    await render(<ConnectedAppsSection origin="https://sampledb.lab.edu" />)

    await user.click(await screen.findByRole('button', { name: /disconnect/i }))
    const dialog = await screen.findByRole('dialog')
    await user.click(within(dialog).getByRole('button', { name: /^disconnect$/i }))

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Connected app not found')
  })
})
