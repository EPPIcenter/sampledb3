import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Routes, Route } from 'react-router-dom'
import userEvent from '@testing-library/user-event'
import { render, screen, waitFor } from '../../__tests__/helpers/render'
import { AppContent } from '../../App'
import { DateFilterProvider } from '../../contexts/DateFilterContext'
import { HotkeyProvider } from '../../contexts/HotkeyContext'
import AuthGuard from '../../components/AuthGuard'
import Login from '../Login'
import OAuthAuthorize from '../OAuthAuthorize'
import { authApi } from '../../lib/api/auth'
import { oauthApi, type OAuthAuthorizeContext } from '../../lib/api/oauth'
import { setupApi } from '../../lib/api/settings'

vi.mock('../../lib/api/auth', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('auth', {
    authApi: {
      getCurrentUser: vi.fn(),
      login: vi.fn(),
    },
  })
})

vi.mock('../../lib/api/oauth', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('oauth', {
    oauthApi: {
      getAuthorizeContext: vi.fn(),
      submitDecision: vi.fn(),
    },
  })
})

vi.mock('../../lib/api/settings', async () => {
  const { createMockedDomainModule } = await import('../../__tests__/helpers/mock-api')
  return createMockedDomainModule('settings', {
    setupApi: {
      status: vi.fn(),
    },
  })
})

const SAMPLE_QUERY =
  '?response_type=code&client_id=client_claude&redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcallback&code_challenge=challenge12345678901234567890123456789012345&code_challenge_method=S256&resource=https%3A%2F%2Fsampledb.lab.org%2Fapi%2Fmcp&scope=mcp&state=state-xyz'

const MEMBER_CONTEXT: OAuthAuthorizeContext = {
  client: {
    id: 'client_claude',
    name: 'Claude Code',
  },
  redirectUri: 'http://127.0.0.1:43210/callback',
  scope: 'mcp',
  resource: 'https://sampledb.lab.org/api/mcp',
  state: 'state-xyz',
  user: {
    id: 1,
    name: 'Alice Researcher',
    email: 'alice@lab.org',
    role: 'admin',
    effectiveRole: 'member',
    canWrite: true,
  },
}

describe('OAuthAuthorize Page', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(authApi.getCurrentUser).mockResolvedValue({
      user: {
        id: 1,
        email: 'alice@lab.org',
        name: 'Alice Researcher',
        role: 'admin',
      },
    })
  })

  it('shows a loading state while fetching authorization details', async () => {
    vi.mocked(oauthApi.getAuthorizeContext).mockReturnValue(new Promise(() => {}))

    await render(<OAuthAuthorize />, {
      initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`],
    })

    expect(screen.getByRole('status')).toHaveTextContent(/loading/i)
    expect(screen.queryByRole('button', { name: /allow/i })).not.toBeInTheDocument()
  })

  it('shows a not-found error state when Connected apps is disabled (404)', async () => {
    vi.mocked(oauthApi.getAuthorizeContext).mockRejectedValue({
      response: { status: 404, data: { error: 'Not found' } },
    })

    await render(<OAuthAuthorize />, {
      initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`],
    })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/not found|not enabled|disabled/i)
    expect(screen.queryByRole('button', { name: /allow/i })).not.toBeInTheDocument()
  })

  it('shows an inline error when the authorization request is invalid (400)', async () => {
    vi.mocked(oauthApi.getAuthorizeContext).mockRejectedValue({
      response: {
        status: 400,
        data: { error: 'invalid_client', error_description: 'Unknown client_id' },
      },
    })

    await render(<OAuthAuthorize />, {
      initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`],
    })

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Unknown client_id/i)
    expect(screen.queryByRole('button', { name: /allow/i })).not.toBeInTheDocument()
  })

  it('shows client name, loopback redirect address, signed-in user, and member capabilities (capped for admins)', async () => {
    vi.mocked(oauthApi.getAuthorizeContext).mockResolvedValue(MEMBER_CONTEXT)

    await render(<OAuthAuthorize />, {
      initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`],
    })

    expect(await screen.findByRole('heading', { level: 1, name: /Claude Code/i })).toBeInTheDocument()
    expect(screen.getByText('http://127.0.0.1:43210/callback')).toBeInTheDocument()
    expect(screen.getByText(/Alice Researcher/)).toBeInTheDocument()
    expect(screen.getByText(/alice@lab\.org/)).toBeInTheDocument()
    expect(screen.getByText(/capped at Member/i)).toBeInTheDocument()
    expect(screen.getByText(/import/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /allow/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /deny/i })).toBeEnabled()
  })

  it('shows read-only capabilities when signed in as a viewer', async () => {
    vi.mocked(oauthApi.getAuthorizeContext).mockResolvedValue({
      ...MEMBER_CONTEXT,
      user: {
        id: 2,
        name: 'Bob Viewer',
        email: 'bob@lab.org',
        role: 'viewer',
        effectiveRole: 'viewer',
        canWrite: false,
      },
    })

    await render(<OAuthAuthorize />, {
      initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`],
    })

    expect(await screen.findByRole('heading', { level: 1, name: /Claude Code/i })).toBeInTheDocument()
    expect(screen.getByText(/Bob Viewer/)).toBeInTheDocument()
    expect(screen.getByText(/read-only/i)).toBeInTheDocument()
  })

  it('submits Allow and redirects to the loopback callback URL carrying the code', async () => {
    const user = userEvent.setup()
    const onRedirect = vi.fn()
    vi.mocked(oauthApi.getAuthorizeContext).mockResolvedValue(MEMBER_CONTEXT)
    vi.mocked(oauthApi.submitDecision).mockResolvedValue({
      redirectUrl: 'http://127.0.0.1:43210/callback?code=one-time-code&state=state-xyz',
    })

    await render(<OAuthAuthorize onRedirect={onRedirect} />, {
      initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`],
    })

    await user.click(await screen.findByRole('button', { name: /allow/i }))

    await waitFor(() => {
      expect(oauthApi.submitDecision).toHaveBeenCalledWith({
        decision: 'allow',
        response_type: 'code',
        client_id: 'client_claude',
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: 'challenge12345678901234567890123456789012345',
        code_challenge_method: 'S256',
        resource: 'https://sampledb.lab.org/api/mcp',
        scope: 'mcp',
        state: 'state-xyz',
      })
    })
    expect(onRedirect).toHaveBeenCalledWith(
      'http://127.0.0.1:43210/callback?code=one-time-code&state=state-xyz',
    )
  })

  it('submits Deny and redirects to the loopback callback URL carrying access_denied', async () => {
    const user = userEvent.setup()
    const onRedirect = vi.fn()
    vi.mocked(oauthApi.getAuthorizeContext).mockResolvedValue(MEMBER_CONTEXT)
    vi.mocked(oauthApi.submitDecision).mockResolvedValue({
      redirectUrl: 'http://127.0.0.1:43210/callback?error=access_denied&state=state-xyz',
    })

    await render(<OAuthAuthorize onRedirect={onRedirect} />, {
      initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`],
    })

    await user.click(await screen.findByRole('button', { name: /deny/i }))

    await waitFor(() => {
      expect(oauthApi.submitDecision).toHaveBeenCalledWith(
        expect.objectContaining({
          decision: 'deny',
          client_id: 'client_claude',
          state: 'state-xyz',
        }),
      )
    })
    expect(onRedirect).toHaveBeenCalledWith(
      'http://127.0.0.1:43210/callback?error=access_denied&state=state-xyz',
    )
  })

  it('shows an inline error when submitting a decision fails', async () => {
    const user = userEvent.setup()
    const onRedirect = vi.fn()
    vi.mocked(oauthApi.getAuthorizeContext).mockResolvedValue(MEMBER_CONTEXT)
    vi.mocked(oauthApi.submitDecision).mockRejectedValue({
      response: { status: 400, data: { error_description: 'Request expired' } },
    })

    await render(<OAuthAuthorize onRedirect={onRedirect} />, {
      initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`],
    })

    await user.click(await screen.findByRole('button', { name: /allow/i }))

    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Request expired/i)
    expect(onRedirect).not.toHaveBeenCalled()
  })

  it('redirects through Login when unauthenticated and returns to the full approval address with query string', async () => {
    const user = userEvent.setup()
    vi.mocked(authApi.getCurrentUser).mockRejectedValueOnce(new Error('Unauthorized'))
    vi.mocked(authApi.login).mockResolvedValueOnce({
      user: {
        id: 1,
        email: 'alice@lab.org',
        name: 'Alice Researcher',
        role: 'admin',
      },
    })
    vi.mocked(oauthApi.getAuthorizeContext).mockResolvedValue(MEMBER_CONTEXT)

    await render(
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route
          path="/oauth/authorize"
          element={
            <AuthGuard>
              <OAuthAuthorize />
            </AuthGuard>
          }
        />
      </Routes>,
      { initialEntries: [`/oauth/authorize${SAMPLE_QUERY}`] },
    )

    // AuthGuard redirects to /login after its 100ms timer
    const emailInput = await screen.findByLabelText(/email or username/i)
    const passwordInput = screen.getByLabelText(/password/i)
    await user.type(emailInput, 'alice@lab.org')
    await user.type(passwordInput, 'password123')
    await user.click(screen.getByRole('button', { name: /sign in/i }))

    // Returns to /oauth/authorize with the full query string intact and loads the approval page
    expect(await screen.findByRole('heading', { level: 1, name: /Claude Code/i })).toBeInTheDocument()
    expect(oauthApi.getAuthorizeContext).toHaveBeenCalledWith({
      response_type: 'code',
      client_id: 'client_claude',
      redirect_uri: 'http://127.0.0.1:43210/callback',
      code_challenge: 'challenge12345678901234567890123456789012345',
      code_challenge_method: 'S256',
      resource: 'https://sampledb.lab.org/api/mcp',
      scope: 'mcp',
      state: 'state-xyz',
    })
  })

  it('renders OAuthAuthorize standalone (without sidebar) when visited with a trailing slash /oauth/authorize/ (A11)', async () => {
    vi.mocked(setupApi.status).mockResolvedValue({ initialized: true })
    vi.mocked(oauthApi.getAuthorizeContext).mockResolvedValue(MEMBER_CONTEXT)

    await render(
      <DateFilterProvider>
        <HotkeyProvider>
          <AppContent />
        </HotkeyProvider>
      </DateFilterProvider>,
      { initialEntries: [`/oauth/authorize/${SAMPLE_QUERY}`] },
    )

    expect(await screen.findByRole('heading', { level: 1, name: /Claude Code/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /allow/i })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /open menu/i })).not.toBeInTheDocument()
  })
})
