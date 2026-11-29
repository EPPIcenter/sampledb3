import { useState } from 'react'
import {
  useConnectedAppsSetting,
  useDisconnectMyConnectedApp,
  useMyConnectedApps,
} from '../hooks/useConnectedApps'
import type { ConnectedApp } from '../lib/api/connected-apps'
import { formatDateTime } from '../lib/date-utils'
import { buildClaudeMcpSetupCommand } from '../lib/mcp-setup-command'
import { Modal, SectionMessage, getQueryErrorMessage } from '../ui'

export interface ConnectedAppsSectionProps {
  /** Override the instance origin (defaults to where the web app is served). */
  origin?: string
}

function getMutationErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'response' in err) {
    const data = (err as { response?: { data?: { error?: string; details?: string } } }).response?.data
    if (data?.error) return data.error
    if (data?.details) return data.details
  }
  return getQueryErrorMessage(err, fallback)
}

export default function ConnectedAppsSection({ origin }: ConnectedAppsSectionProps) {
  const [copied, setCopied] = useState(false)
  const [pendingDisconnect, setPendingDisconnect] = useState<ConnectedApp | null>(null)
  const [disconnectError, setDisconnectError] = useState<string | null>(null)

  const settingQuery = useConnectedAppsSetting()
  const isEnabled = settingQuery.data?.enabled === true
  const appsQuery = useMyConnectedApps({ enabled: settingQuery.isSuccess && isEnabled })
  const disconnectMutation = useDisconnectMyConnectedApp()

  const resolvedTarget =
    settingQuery.data?.mcpUrl ??
    origin ??
    (typeof window !== 'undefined' ? window.location.origin : '')
  const setupCommand = buildClaudeMcpSetupCommand(resolvedTarget)

  const handleCopyCommand = async () => {
    try {
      await navigator.clipboard.writeText(setupCommand)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard API may be unavailable in non-secure contexts
    }
  }

  const openDisconnectModal = (app: ConnectedApp) => {
    setDisconnectError(null)
    setPendingDisconnect(app)
  }

  const closeDisconnectModal = () => {
    if (disconnectMutation.isPending) return
    setPendingDisconnect(null)
    setDisconnectError(null)
  }

  const handleConfirmDisconnect = async () => {
    if (!pendingDisconnect) return
    setDisconnectError(null)
    try {
      await disconnectMutation.mutateAsync(pendingDisconnect.id)
      setPendingDisconnect(null)
    } catch (err: unknown) {
      setDisconnectError(getMutationErrorMessage(err, 'Failed to disconnect app'))
    }
  }

  return (
    <div className="profile-card profile-reveal profile-reveal-4">
      <div className="px-6 py-4 border-b border-app-border">
        <h2 className="text-lg font-medium dashboard-stat-value">Connected apps</h2>
        <p className="mt-1 text-sm dashboard-stat-muted profile-description">
          Connect Claude Code or other MCP clients to SampleDB and manage active access
        </p>
      </div>

      <div className="px-6 py-4 space-y-6">
        {settingQuery.isLoading ? (
          <SectionMessage variant="loading" message="Loading connected apps..." />
        ) : settingQuery.isError ? (
          <div className="text-center space-y-3">
            <SectionMessage
              variant="error"
              message={getQueryErrorMessage(
                settingQuery.error,
                'Failed to load Connected apps setting',
              )}
            />
            <button
              type="button"
              onClick={() => void settingQuery.refetch()}
              className="px-3 py-1.5 text-sm font-medium rounded-md border border-app-border text-app-text hover:bg-app-surface"
            >
              Retry
            </button>
          </div>
        ) : !isEnabled ? (
          <p className="text-sm dashboard-stat-muted">
            Connected apps are currently turned off for this instance. An administrator must turn on
            Connected apps in Settings before you can connect an app.
          </p>
        ) : (
          <>
            <div className="space-y-2">
              <h3 className="text-sm font-medium text-app-text">Connect Claude Code</h3>
              <p className="text-xs dashboard-stat-muted">
                Run this command once in your terminal to add this SampleDB instance for all
                projects, then open Claude Code and run <code>/mcp</code> to sign in through your
                browser.
              </p>
              <div className="flex items-start gap-2 rounded-md border border-app-border bg-app-surface p-3">
                <code className="flex-1 text-xs font-mono text-app-text break-all select-all">
                  {setupCommand}
                </code>
                <button
                  type="button"
                  onClick={() => void handleCopyCommand()}
                  className="shrink-0 px-2.5 py-1 text-xs font-medium rounded border border-app-border text-app-text hover:bg-app-card"
                >
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="text-sm font-medium text-app-text">Your connected apps</h3>
              {appsQuery.isLoading ? (
                <SectionMessage variant="loading" message="Loading connected apps..." />
              ) : appsQuery.isError ? (
                <div className="text-center space-y-3">
                  <SectionMessage
                    variant="error"
                    message={getQueryErrorMessage(
                      appsQuery.error,
                      'Failed to load connected apps',
                    )}
                  />
                  <button
                    type="button"
                    onClick={() => void appsQuery.refetch()}
                    className="px-3 py-1.5 text-sm font-medium rounded-md border border-app-border text-app-text hover:bg-app-surface"
                  >
                    Retry
                  </button>
                </div>
              ) : !appsQuery.data || appsQuery.data.length === 0 ? (
                <p className="text-sm dashboard-stat-muted">
                  No connected apps yet.
                </p>
              ) : (
                <ul className="divide-y divide-app-border rounded-md border border-app-border">
                  {appsQuery.data.map((app) => (
                    <li
                      key={app.id}
                      className="flex items-center justify-between gap-4 px-4 py-3"
                    >
                      <div className="min-w-0">
                        <p className="text-sm font-medium dashboard-stat-value truncate">
                          {app.clientName}
                        </p>
                        <p className="text-xs dashboard-stat-muted mt-0.5">
                          Connected: {formatDateTime(app.createdAt)}
                        </p>
                        <p className="text-xs dashboard-stat-muted">
                          Last used: {app.lastUsedAt ? formatDateTime(app.lastUsedAt) : 'Never'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => openDisconnectModal(app)}
                        className="shrink-0 px-3 py-1.5 text-sm font-medium rounded-md bg-app-danger text-app-on-danger hover:bg-app-danger-hover"
                      >
                        Disconnect
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>

      {pendingDisconnect && (
        <Modal
          isOpen
          onClose={closeDisconnectModal}
          closeDisabled={disconnectMutation.isPending}
          showCloseButton={false}
          ariaLabel={`Disconnect ${pendingDisconnect.clientName}?`}
          backdropClassName="fixed inset-0 bg-black/50 backdrop-blur-sm"
          panelClassName="bg-app-card p-6 max-w-md w-full mx-4 rounded-lg border border-app-border shadow-xl"
          contentClassName="p-0"
        >
          <h3 className="text-lg font-semibold text-app-text mb-2">
            Disconnect {pendingDisconnect.clientName}?
          </h3>
          {disconnectError && (
            <div
              role="alert"
              className="mb-4 rounded-md border border-app-trend-down bg-app-trend-down/10 px-3 py-2 text-sm text-app-danger-text"
            >
              {disconnectError}
            </div>
          )}
          <p className="text-sm text-app-text-muted mb-6">
            <strong>{pendingDisconnect.clientName}</strong> will immediately lose access to
            SampleDB until you sign in again.
          </p>
          <div className="flex justify-end gap-3">
            <button
              type="button"
              onClick={closeDisconnectModal}
              disabled={disconnectMutation.isPending}
              className="px-4 py-2 text-sm font-medium rounded-md border border-app-border text-app-text hover:bg-app-surface disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void handleConfirmDisconnect()}
              disabled={disconnectMutation.isPending}
              className="px-4 py-2 text-sm font-medium rounded-md bg-app-danger text-app-on-danger hover:bg-app-danger-hover disabled:opacity-50"
            >
              {disconnectMutation.isPending ? 'Disconnecting...' : 'Disconnect'}
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}
