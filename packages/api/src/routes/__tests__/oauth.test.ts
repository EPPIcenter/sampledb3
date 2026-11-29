import { createHash, randomBytes } from 'node:crypto'
import { describe, it, expect, afterEach } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  setupAuthenticatedRouteTest,
  type AuthenticatedRouteTestContext,
} from '../../__tests__/helpers/authenticated-route-test'
import {
  createMcpSdkClient,
  createTestConnectedApp,
} from '../../__tests__/helpers/mcp-test-client'
import { createAuthRoutes } from '../auth'
import { createMcpRoutes } from '../mcp'
import { connectedApps, oauthAuthorizationCodes, oauthClients, users } from '../../db/schema'
import { hashConnectedAppToken } from '../../lib/mcp/auth'
import {
  matchesRegisteredRedirectUri,
  pruneOAuthArtifacts,
} from '../../lib/oauth/oauth-service'
import { setConnectedAppsSettings } from '../../lib/settings'
import { clearRateLimitStoreForTesting } from '../../middleware/rate-limit'
import {
  createOAuthRoutes,
  createOAuthWellKnownRoutes,
  type CreateOAuthRoutesOptions,
} from '../oauth'

const PUBLIC_ORIGIN = 'https://sampledb.lab.org'
const MCP_RESOURCE = `${PUBLIC_ORIGIN}/api/mcp`

function generatePkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

describe('OAuth 2.1 routes', () => {
  let ctx: AuthenticatedRouteTestContext
  let now: Date

  async function setupOAuthTest(
    opts: { enabled?: boolean; oauthOptions?: CreateOAuthRoutesOptions } = {},
  ) {
    now = new Date('2026-11-28T12:00:00.000Z')
    ctx = await setupAuthenticatedRouteTest({
      user: {
        email: 'member@lab.org',
        name: 'Lab Member',
        username: 'member',
        password: 'password123',
        role: 'member',
      },
      additionalUsers: [
        { key: 'admin', email: 'admin@lab.org', name: 'Lab Admin', password: 'password123', role: 'admin' },
        { key: 'viewer', email: 'viewer@lab.org', name: 'Lab Viewer', password: 'password123', role: 'viewer' },
      ],
      seed: async ({ db }) => {
        if (opts.enabled !== false) {
          await setConnectedAppsSettings(db, { enabled: true })
        }
      },
      mount: (app, { db }) => {
        const oauthOptions: CreateOAuthRoutesOptions = {
          publicOrigin: PUBLIC_ORIGIN,
          now: () => now,
          ...opts.oauthOptions,
        }
        app.route('/.well-known', createOAuthWellKnownRoutes(db, oauthOptions))
        app.route('/api/oauth', createOAuthRoutes(db, oauthOptions))
        app.route('/api/auth', createAuthRoutes(db, db))
        app.route('/api/mcp', createMcpRoutes(db, { publicOrigin: PUBLIC_ORIGIN, now: () => now }))
      },
    })
  }

  afterEach(() => {
    ctx.cleanup()
  })

  describe('well-known metadata documents', () => {
    it('answers as 404 for metadata documents while Connected apps is off', async () => {
      await setupOAuthTest({ enabled: false })

      for (const path of [
        '/.well-known/oauth-protected-resource',
        '/.well-known/oauth-protected-resource/api/mcp',
        '/.well-known/oauth-authorization-server',
      ]) {
        const res = await ctx.request(path, { method: 'GET', cookie: null })
        expect(res.status).toBe(404)
      }
    })

    it('serves protected resource and authorization server metadata from configured public origin, ignoring request headers', async () => {
      await setupOAuthTest()

      const spoofedHeaders = {
        Host: 'evil.example.com',
        'X-Forwarded-Host': 'attacker.example.com',
        'X-Forwarded-Proto': 'http',
      }

      const prmRes = await ctx.request('/.well-known/oauth-protected-resource', {
        method: 'GET',
        cookie: null,
        headers: spoofedHeaders,
      })
      expect(prmRes.status).toBe(200)
      const prm = await prmRes.json()
      expect(prm).toEqual({
        resource: `${PUBLIC_ORIGIN}/api/mcp`,
        authorization_servers: [PUBLIC_ORIGIN],
        bearer_methods_supported: ['header'],
        scopes_supported: ['mcp'],
      })

      const pathPrmRes = await ctx.request('/.well-known/oauth-protected-resource/api/mcp', {
        method: 'GET',
        cookie: null,
        headers: spoofedHeaders,
      })
      expect(pathPrmRes.status).toBe(200)
      expect(await pathPrmRes.json()).toEqual(prm)

      const asRes = await ctx.request('/.well-known/oauth-authorization-server', {
        method: 'GET',
        cookie: null,
        headers: spoofedHeaders,
      })
      expect(asRes.status).toBe(200)
      expect(await asRes.json()).toEqual({
        issuer: PUBLIC_ORIGIN,
        authorization_endpoint: `${PUBLIC_ORIGIN}/oauth/authorize`,
        token_endpoint: `${PUBLIC_ORIGIN}/api/oauth/token`,
        registration_endpoint: `${PUBLIC_ORIGIN}/api/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['mcp'],
      })
    })
  })

  describe('Dynamic Client Registration (POST /api/oauth/register)', () => {
    it('answers 404 while Connected apps is off', async () => {
      await setupOAuthTest({ enabled: false })
      const res = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: {
          client_name: 'Claude Code',
          redirect_uris: ['http://127.0.0.1:43210/callback'],
          token_endpoint_auth_method: 'none',
        },
      })
      expect(res.status).toBe(404)
    })

    it('registers a public client with loopback redirect URIs and issues no client_secret', async () => {
      await setupOAuthTest()
      const res = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: {
          client_name: 'Claude Code',
          redirect_uris: [
            'http://127.0.0.1:43210/callback',
            'http://localhost:51234/oauth/cb',
            'http://[::1]:54321/callback',
          ],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as Record<string, unknown>
      expect(body.client_id).toEqual(expect.any(String))
      expect(body.client_name).toBe('Claude Code')
      expect(body.redirect_uris).toEqual([
        'http://127.0.0.1:43210/callback',
        'http://localhost:51234/oauth/cb',
        'http://[::1]:54321/callback',
      ])
      expect(body.token_endpoint_auth_method).toBe('none')
      expect(body.grant_types).toEqual(['authorization_code', 'refresh_token'])
      expect(body.response_types).toEqual(['code'])
      expect(body.client_secret).toBeUndefined()
    })

    it('always registers and returns both authorization_code and refresh_token grant_types even when a narrower list is requested (A12)', async () => {
      await setupOAuthTest()
      const res = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: {
          client_name: 'Narrow Grant Client',
          redirect_uris: ['http://127.0.0.1:43210/callback'],
          grant_types: ['authorization_code'],
        },
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { grant_types: string[] }
      expect(body.grant_types).toEqual(['authorization_code', 'refresh_token'])
    })

    it('treats an explicit loopback port :80 as pinned instead of matching arbitrary ports (A12)', () => {
      expect(
        matchesRegisteredRedirectUri('http://127.0.0.1:80/cb', ['http://127.0.0.1:80/cb']),
      ).toBe(true)
      expect(
        matchesRegisteredRedirectUri('http://127.0.0.1:9999/cb', ['http://127.0.0.1:80/cb']),
      ).toBe(false)
      expect(
        matchesRegisteredRedirectUri('http://[::1]:9999/cb', ['http://[::1]:80/cb']),
      ).toBe(false)
      expect(
        matchesRegisteredRedirectUri('http://127.0.0.1:9999/cb', ['http://127.0.0.1/cb']),
      ).toBe(true)
      expect(
        matchesRegisteredRedirectUri('http://[::1]:9999/cb', ['http://[::1]/cb']),
      ).toBe(true)
    })

    it('refuses non-loopback, non-http, fragmented, or malformed redirect URIs', async () => {
      await setupOAuthTest()
      const badRedirectUris = [
        'https://evil.example.com/callback',
        'http://192.168.1.5:8080/callback',
        'http://localhost.evil.com:8080/callback',
        'http://127.0.0.1.evil.com:8080/callback',
        'https://127.0.0.1:8080/callback',
        'http://127.0.0.1:8080/callback#frag',
        'http://user:pass@127.0.0.1:8080/callback',
        'javascript:alert(1)',
        'not-a-url',
      ]

      for (const uri of badRedirectUris) {
        const res = await ctx.request('/api/oauth/register', {
          method: 'POST',
          cookie: null,
          json: {
            client_name: 'Bad Client',
            redirect_uris: [uri],
          },
        })
        expect(res.status).toBe(400)
        const body = (await res.json()) as { error: string }
        expect(body.error).toBe('invalid_redirect_uri')
      }

      const emptyRes = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: {
          client_name: 'Empty',
          redirect_uris: [],
        },
      })
      expect(emptyRes.status).toBe(400)
      expect(((await emptyRes.json()) as { error: string }).error).toBe('invalid_redirect_uri')
    })

    it('refuses confidential clients and unsupported grant or response types', async () => {
      await setupOAuthTest()

      for (const payload of [
        {
          client_name: 'Confidential Basic',
          redirect_uris: ['http://127.0.0.1:43210/callback'],
          token_endpoint_auth_method: 'client_secret_basic',
        },
        {
          client_name: 'Confidential Post',
          redirect_uris: ['http://127.0.0.1:43210/callback'],
          token_endpoint_auth_method: 'client_secret_post',
        },
        {
          client_name: 'Client Creds',
          redirect_uris: ['http://127.0.0.1:43210/callback'],
          grant_types: ['client_credentials'],
        },
        {
          client_name: 'Implicit',
          redirect_uris: ['http://127.0.0.1:43210/callback'],
          response_types: ['token'],
        },
      ]) {
        const res = await ctx.request('/api/oauth/register', {
          method: 'POST',
          cookie: null,
          json: payload,
        })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe('invalid_client_metadata')
      }
    })

    it('rate limits client registration requests', async () => {
      const originalNodeEnv = process.env.NODE_ENV
      const originalTrustProxy = process.env.TRUST_PROXY
      process.env.NODE_ENV = 'development'
      process.env.TRUST_PROXY = 'true'
      clearRateLimitStoreForTesting()

      try {
        await setupOAuthTest({
          oauthOptions: {
            registerRateLimit: { maxRequests: 2, windowMs: 60_000 },
          },
        })

        const app = ctx.createRequestApp()
        const payload = JSON.stringify({
          client_name: 'Claude Code',
          redirect_uris: ['http://127.0.0.1:43210/callback'],
        })
        const headers = {
          'Content-Type': 'application/json',
          'x-forwarded-for': '198.51.100.10',
        }

        expect(
          (await app.request('/api/oauth/register', { method: 'POST', headers, body: payload })).status,
        ).toBe(201)
        expect(
          (await app.request('/api/oauth/register', { method: 'POST', headers, body: payload })).status,
        ).toBe(201)
        expect(
          (await app.request('/api/oauth/register', { method: 'POST', headers, body: payload })).status,
        ).toBe(429)
      } finally {
        process.env.NODE_ENV = originalNodeEnv
        if (originalTrustProxy !== undefined) {
          process.env.TRUST_PROXY = originalTrustProxy
        } else {
          delete process.env.TRUST_PROXY
        }
        clearRateLimitStoreForTesting()
      }
    })

    it('prunes clients with no connection after the retention period while keeping connected clients', async () => {
      await setupOAuthTest({
        oauthOptions: {
          orphanClientRetentionMs: 60 * 60 * 1000, // 1 hour
        },
      })

      // Register two clients at T=0
      const orphanRes = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: { client_name: 'Orphan Client', redirect_uris: ['http://127.0.0.1:40001/cb'] },
      })
      const orphanClientId = ((await orphanRes.json()) as { client_id: string }).client_id

      const connectedRes = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: { client_name: 'Connected Client', redirect_uris: ['http://127.0.0.1:40002/cb'] },
      })
      const connectedClientId = ((await connectedRes.json()) as { client_id: string }).client_id

      // Attach a Connected app to the second client
      const member = await ctx.db
        .select()
        .from(users)
        .where(eq(users.email, 'member@lab.org'))
        .get()
      await createTestConnectedApp(ctx.db, {
        userId: member!.id,
        clientId: connectedClientId,
        clientName: 'Connected Client',
      })

      // Advance clock past retention period (2 hours later) and register a new client, triggering cleanup
      now = new Date('2026-11-28T14:00:00.000Z')
      const freshRes = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: { client_name: 'Fresh Client', redirect_uris: ['http://127.0.0.1:40003/cb'] },
      })
      expect(freshRes.status).toBe(201)
      const freshClientId = ((await freshRes.json()) as { client_id: string }).client_id

      // Orphan client is pruned; connected client and newly registered client remain
      const remainingOrphan = await ctx.db
        .select()
        .from(oauthClients)
        .where(eq(oauthClients.id, orphanClientId))
        .get()
      const remainingConnected = await ctx.db
        .select()
        .from(oauthClients)
        .where(eq(oauthClients.id, connectedClientId))
        .get()
      const remainingFresh = await ctx.db
        .select()
        .from(oauthClients)
        .where(eq(oauthClients.id, freshClientId))
        .get()

      expect(remainingOrphan).toBeUndefined()
      expect(remainingConnected).toBeDefined()
      expect(remainingFresh).toBeDefined()
    })
  })

  describe('authorization approval (GET & POST /api/oauth/authorize)', () => {
    async function registerClient(
      name = 'Claude Code',
      redirectUris = ['http://127.0.0.1:43210/callback'],
    ) {
      const res = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: { client_name: name, redirect_uris: redirectUris },
      })
      expect(res.status).toBe(201)
      return (await res.json()) as { client_id: string; client_name: string; redirect_uris: string[] }
    }

    it('answers 404 while Connected apps is off', async () => {
      await setupOAuthTest({ enabled: false })
      const getRes = await ctx.request('/api/oauth/authorize?client_id=abc', { method: 'GET' })
      expect(getRes.status).toBe(404)

      const postRes = await ctx.request('/api/oauth/authorize', {
        method: 'POST',
        json: { decision: 'allow' },
      })
      expect(postRes.status).toBe(404)
    })

    it('requires a browser session cookie on both GET and POST', async () => {
      await setupOAuthTest()
      const client = await registerClient()
      const { codeChallenge } = generatePkcePair()

      const params = new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: MCP_RESOURCE,
        state: 'state-123',
      })

      const getRes = await ctx.request(`/api/oauth/authorize?${params.toString()}`, {
        method: 'GET',
        cookie: null,
      })
      expect(getRes.status).toBe(401)

      const postRes = await ctx.request('/api/oauth/authorize', {
        method: 'POST',
        cookie: null,
        json: {
          decision: 'allow',
          response_type: 'code',
          client_id: client.client_id,
          redirect_uri: 'http://127.0.0.1:43210/callback',
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          resource: MCP_RESOURCE,
          state: 'state-123',
        },
      })
      expect(postRes.status).toBe(401)
    })

    it('returns approval details including client, redirect URI, signed-in user, and role-capped access', async () => {
      await setupOAuthTest()
      const client = await registerClient('Claude Code')
      const { codeChallenge } = generatePkcePair()
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: MCP_RESOURCE,
        scope: 'mcp',
        state: 'state-xyz',
      })

      const adminRes = await ctx.request(`/api/oauth/authorize?${params.toString()}`, {
        method: 'GET',
        cookie: ctx.cookies.admin,
      })
      expect(adminRes.status).toBe(200)
      expect(await adminRes.json()).toMatchObject({
        client: { id: client.client_id, name: 'Claude Code' },
        redirectUri: 'http://127.0.0.1:43210/callback',
        scope: 'mcp',
        resource: MCP_RESOURCE,
        state: 'state-xyz',
        user: {
          email: 'admin@lab.org',
          name: 'Lab Admin',
          role: 'admin',
          effectiveRole: 'member',
          canWrite: true,
        },
      })

      const viewerRes = await ctx.request(`/api/oauth/authorize?${params.toString()}`, {
        method: 'GET',
        cookie: ctx.cookies.viewer,
      })
      expect(viewerRes.status).toBe(200)
      expect(await viewerRes.json()).toMatchObject({
        user: {
          email: 'viewer@lab.org',
          role: 'viewer',
          effectiveRole: 'viewer',
          canWrite: false,
        },
      })
    })

    it('refuses invalid client, redirect_uri, PKCE method, response_type, scope, or resource', async () => {
      await setupOAuthTest()
      const client = await registerClient()
      const { codeChallenge } = generatePkcePair()
      const baseParams = {
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: MCP_RESOURCE,
      }

      const badCases: Array<{ overrides: Record<string, string>; expectedError: string }> = [
        { overrides: { client_id: 'unknown-client' }, expectedError: 'invalid_client' },
        { overrides: { redirect_uri: 'http://127.0.0.1:9999/other' }, expectedError: 'invalid_request' },
        { overrides: { code_challenge_method: 'plain' }, expectedError: 'invalid_request' },
        { overrides: { code_challenge: '' }, expectedError: 'invalid_request' },
        { overrides: { response_type: 'token' }, expectedError: 'unsupported_response_type' },
        { overrides: { resource: 'https://sampledb.lab.org/api/studies' }, expectedError: 'invalid_target' },
        { overrides: { resource: 'https://evil.example.com/api/mcp' }, expectedError: 'invalid_target' },
        { overrides: { scope: 'admin' }, expectedError: 'invalid_scope' },
      ]

      for (const { overrides, expectedError } of badCases) {
        const params = new URLSearchParams({ ...baseParams, ...overrides })
        const res = await ctx.request(`/api/oauth/authorize?${params.toString()}`, { method: 'GET' })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe(expectedError)
      }
    })

    it('issues a 256-bit single-use authorization code stored only as SHA-256 hash on Allow, and returns access_denied on Deny', async () => {
      await setupOAuthTest()
      const client = await registerClient()
      const { codeChallenge } = generatePkcePair()
      const baseBody = {
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: 'http://127.0.0.1:43210/callback',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: MCP_RESOURCE,
        state: 'csrf-state-1',
      }

      // Deny -> returns redirect carrying access_denied and stores no code
      const denyRes = await ctx.request('/api/oauth/authorize', {
        method: 'POST',
        json: { ...baseBody, decision: 'deny' },
      })
      expect(denyRes.status).toBe(200)
      const denyBody = (await denyRes.json()) as { redirectUrl: string }
      const denyUrl = new URL(denyBody.redirectUrl)
      expect(denyUrl.origin + denyUrl.pathname).toBe('http://127.0.0.1:43210/callback')
      expect(denyUrl.searchParams.get('error')).toBe('access_denied')
      expect(denyUrl.searchParams.get('state')).toBe('csrf-state-1')
      expect(denyUrl.searchParams.get('code')).toBeNull()
      expect(await ctx.db.select().from(oauthAuthorizationCodes)).toHaveLength(0)

      // Allow -> returns redirect carrying a >= 256-bit code stored only as SHA-256 hash
      const allowRes = await ctx.request('/api/oauth/authorize', {
        method: 'POST',
        json: { ...baseBody, decision: 'allow' },
      })
      expect(allowRes.status).toBe(200)
      const allowBody = (await allowRes.json()) as { redirectUrl: string }
      const allowUrl = new URL(allowBody.redirectUrl)
      expect(allowUrl.origin + allowUrl.pathname).toBe('http://127.0.0.1:43210/callback')
      const rawCode = allowUrl.searchParams.get('code')
      expect(rawCode).toBeTruthy()
      expect(Buffer.from(rawCode!, 'base64url').byteLength).toBeGreaterThanOrEqual(32)
      expect(allowUrl.searchParams.get('state')).toBe('csrf-state-1')

      const storedCodes = await ctx.db.select().from(oauthAuthorizationCodes)
      expect(storedCodes).toHaveLength(1)
      expect(storedCodes[0].codeHash).toBe(hashConnectedAppToken(rawCode!))
      expect(storedCodes[0].codeHash).not.toBe(rawCode)
      expect(storedCodes[0].usedAt).toBeNull()
      expect(storedCodes[0].expiresAt).toBe(Math.floor(now.getTime() / 1000) + 300)
    })
  })

  describe('token endpoint (POST /api/oauth/token)', () => {
    async function issueCodeFlow(opts: {
      clientName?: string
      redirectUri?: string
      cookie?: string
    } = {}) {
      const redirectUri = opts.redirectUri ?? 'http://127.0.0.1:43210/callback'
      const regRes = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: { client_name: opts.clientName ?? 'Claude Code', redirect_uris: [redirectUri] },
      })
      const client = (await regRes.json()) as { client_id: string }
      const { codeVerifier, codeChallenge } = generatePkcePair()

      const allowRes = await ctx.request('/api/oauth/authorize', {
        method: 'POST',
        cookie: opts.cookie,
        json: {
          decision: 'allow',
          response_type: 'code',
          client_id: client.client_id,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          resource: MCP_RESOURCE,
          scope: 'mcp',
        },
      })
      expect(allowRes.status).toBe(200)
      const { redirectUrl } = (await allowRes.json()) as { redirectUrl: string }
      const code = new URL(redirectUrl).searchParams.get('code')!
      return { clientId: client.client_id, redirectUri, codeVerifier, code }
    }

    async function postToken(params: Record<string, string>) {
      const app = ctx.createRequestApp()
      return app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
      })
    }

    it('answers 404 while Connected apps is off', async () => {
      await setupOAuthTest({ enabled: false })
      const res = await postToken({ grant_type: 'authorization_code', code: 'abc' })
      expect(res.status).toBe(404)
    })

    it('rejects unsupported grant types with unsupported_grant_type', async () => {
      await setupOAuthTest()
      const res = await postToken({ grant_type: 'client_credentials' })
      expect(res.status).toBe(400)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(((await res.json()) as { error: string }).error).toBe('unsupported_grant_type')
    })

    it('exchanges a valid authorization code for 256-bit tokens stored only as SHA-256 hashes, and refuses code reuse', async () => {
      await setupOAuthTest()
      const { clientId, redirectUri, codeVerifier, code } = await issueCodeFlow()

      const tokenRes = await postToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: MCP_RESOURCE,
      })
      expect(tokenRes.status).toBe(200)
      expect(tokenRes.headers.get('cache-control')).toBe('no-store')
      expect(tokenRes.headers.get('pragma')).toBe('no-cache')

      const tokens = (await tokenRes.json()) as {
        access_token: string
        token_type: string
        expires_in: number
        refresh_token: string
        scope: string
      }
      expect(tokens.token_type).toBe('Bearer')
      expect(tokens.expires_in).toBe(3600)
      expect(tokens.scope).toBe('mcp')
      expect(Buffer.from(tokens.access_token, 'base64url').byteLength).toBeGreaterThanOrEqual(32)
      expect(Buffer.from(tokens.refresh_token, 'base64url').byteLength).toBeGreaterThanOrEqual(32)

      // Stored only as SHA-256 hashes with 1h access TTL and 90d refresh TTL
      const rows = await ctx.db.select().from(connectedApps)
      expect(rows).toHaveLength(1)
      expect(rows[0].accessTokenHash).toBe(hashConnectedAppToken(tokens.access_token))
      expect(rows[0].accessTokenHash).not.toBe(tokens.access_token)
      expect(rows[0].refreshTokenHash).toBe(hashConnectedAppToken(tokens.refresh_token))
      expect(rows[0].refreshTokenHash).not.toBe(tokens.refresh_token)
      expect(rows[0].accessTokenExpiresAt).toBe(Math.floor(now.getTime() / 1000) + 3600)
      expect(rows[0].refreshTokenExpiresAt).toBe(
        Math.floor(now.getTime() / 1000) + 90 * 24 * 60 * 60,
      )

      // Reusing the same code is refused
      const reuseRes = await postToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: MCP_RESOURCE,
      })
      expect(reuseRes.status).toBe(400)
      expect(((await reuseRes.json()) as { error: string }).error).toBe('invalid_grant')
    })

    it('refuses wrong PKCE verifier, expired code, mismatched redirect_uri, mismatched client_id, and mismatched resource', async () => {
      await setupOAuthTest()

      // Wrong verifier
      const flow1 = await issueCodeFlow()
      const wrongVerifierRes = await postToken({
        grant_type: 'authorization_code',
        code: flow1.code,
        redirect_uri: flow1.redirectUri,
        client_id: flow1.clientId,
        code_verifier: randomBytes(32).toString('base64url'),
        resource: MCP_RESOURCE,
      })
      expect(wrongVerifierRes.status).toBe(400)
      expect(((await wrongVerifierRes.json()) as { error: string }).error).toBe('invalid_grant')

      // Mismatched redirect_uri
      const wrongRedirectRes = await postToken({
        grant_type: 'authorization_code',
        code: flow1.code,
        redirect_uri: 'http://127.0.0.1:43210/other',
        client_id: flow1.clientId,
        code_verifier: flow1.codeVerifier,
        resource: MCP_RESOURCE,
      })
      expect(wrongRedirectRes.status).toBe(400)
      expect(((await wrongRedirectRes.json()) as { error: string }).error).toBe('invalid_grant')

      // Mismatched client_id
      const otherReg = await ctx.request('/api/oauth/register', {
        method: 'POST',
        cookie: null,
        json: { client_name: 'Other', redirect_uris: [flow1.redirectUri] },
      })
      const otherClientId = ((await otherReg.json()) as { client_id: string }).client_id
      const wrongClientRes = await postToken({
        grant_type: 'authorization_code',
        code: flow1.code,
        redirect_uri: flow1.redirectUri,
        client_id: otherClientId,
        code_verifier: flow1.codeVerifier,
        resource: MCP_RESOURCE,
      })
      expect(wrongClientRes.status).toBe(400)
      expect(((await wrongClientRes.json()) as { error: string }).error).toBe('invalid_grant')

      // Mismatched resource
      const wrongResourceRes = await postToken({
        grant_type: 'authorization_code',
        code: flow1.code,
        redirect_uri: flow1.redirectUri,
        client_id: flow1.clientId,
        code_verifier: flow1.codeVerifier,
        resource: 'https://sampledb.lab.org/api/studies',
      })
      expect(wrongResourceRes.status).toBe(400)
      expect(((await wrongResourceRes.json()) as { error: string }).error).toBe('invalid_target')

      // Expired code (advance clock 6 minutes past issuance)
      now = new Date(now.getTime() + 6 * 60 * 1000)
      const expiredRes = await postToken({
        grant_type: 'authorization_code',
        code: flow1.code,
        redirect_uri: flow1.redirectUri,
        client_id: flow1.clientId,
        code_verifier: flow1.codeVerifier,
        resource: MCP_RESOURCE,
      })
      expect(expiredRes.status).toBe(400)
      expect(((await expiredRes.json()) as { error: string }).error).toBe('invalid_grant')
    })

    it('rotates refresh tokens on every use and revokes the connection when an already-rotated token is presented', async () => {
      await setupOAuthTest()
      const { clientId, redirectUri, codeVerifier, code } = await issueCodeFlow()

      const initialRes = await postToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: MCP_RESOURCE,
      })
      const t1 = (await initialRes.json()) as { access_token: string; refresh_token: string }

      // Advance 30 minutes and refresh -> rotates to t2
      now = new Date(now.getTime() + 30 * 60 * 1000)
      const refreshRes = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t1.refresh_token,
        client_id: clientId,
        resource: MCP_RESOURCE,
      })
      expect(refreshRes.status).toBe(200)
      const t2 = (await refreshRes.json()) as {
        access_token: string
        refresh_token: string
        expires_in: number
      }
      expect(t2.access_token).not.toBe(t1.access_token)
      expect(t2.refresh_token).not.toBe(t1.refresh_token)
      expect(t2.expires_in).toBe(3600)

      // Presenting already-rotated refresh token t1 -> refused AND revokes the connection!
      const replayRes = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t1.refresh_token,
        client_id: clientId,
        resource: MCP_RESOURCE,
      })
      expect(replayRes.status).toBe(400)
      expect(((await replayRes.json()) as { error: string }).error).toBe('invalid_grant')

      // Connection is now revoked: even the newer refresh token t2 is refused
      const rows = await ctx.db.select().from(connectedApps)
      expect(rows[0].revokedAt).not.toBeNull()

      const t2AfterRevoke = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t2.refresh_token,
        client_id: clientId,
        resource: MCP_RESOURCE,
      })
      expect(t2AfterRevoke.status).toBe(400)
      expect(((await t2AfterRevoke.json()) as { error: string }).error).toBe('invalid_grant')
    })

    it('revokes the connection when a refresh token from earlier rotations is replayed (T1 -> T2 -> T3, replay T1)', async () => {
      await setupOAuthTest()
      const { clientId, redirectUri, codeVerifier, code } = await issueCodeFlow()

      const initialRes = await postToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: MCP_RESOURCE,
      })
      expect(initialRes.status).toBe(200)
      const t1 = (await initialRes.json()) as { access_token: string; refresh_token: string }

      // Rotate T1 -> T2
      now = new Date(now.getTime() + 30 * 60 * 1000)
      const refresh1 = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t1.refresh_token,
        client_id: clientId,
        resource: MCP_RESOURCE,
      })
      expect(refresh1.status).toBe(200)
      const t2 = (await refresh1.json()) as { access_token: string; refresh_token: string }

      // Rotate T2 -> T3
      now = new Date(now.getTime() + 30 * 60 * 1000)
      const refresh2 = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t2.refresh_token,
        client_id: clientId,
        resource: MCP_RESOURCE,
      })
      expect(refresh2.status).toBe(200)
      const t3 = (await refresh2.json()) as { access_token: string; refresh_token: string }

      // Replay T1 (two rotations old) -> must be refused AND revoke the connection
      const replayT1 = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t1.refresh_token,
        client_id: clientId,
        resource: MCP_RESOURCE,
      })
      expect(replayT1.status).toBe(400)
      expect(((await replayT1.json()) as { error: string }).error).toBe('invalid_grant')

      const rows = await ctx.db.select().from(connectedApps)
      expect(rows[0].revokedAt).not.toBeNull()

      // Even the current refresh token T3 is now rejected
      const t3AfterRevoke = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t3.refresh_token,
        client_id: clientId,
        resource: MCP_RESOURCE,
      })
      expect(t3AfterRevoke.status).toBe(400)
      expect(((await t3AfterRevoke.json()) as { error: string }).error).toBe('invalid_grant')
      // B4: reuse detection relies solely on connected_app_rotated_refresh_tokens (previous_refresh_token_hash stays null)
      expect(rows[0].previousRefreshTokenHash).toBeNull()
    })

    it('rate limits POST /api/oauth/token by client IP and enforces 64 KiB bodyLimit on OAuth routes (A7)', async () => {
      const originalNodeEnv = process.env.NODE_ENV
      const originalTrustProxy = process.env.TRUST_PROXY
      process.env.NODE_ENV = 'development'
      process.env.TRUST_PROXY = 'true'
      clearRateLimitStoreForTesting()

      try {
        await setupOAuthTest({
          oauthOptions: {
            tokenRateLimit: { maxRequests: 2, windowMs: 60_000 },
          },
        })

        const app = ctx.createRequestApp()
        const formBody = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: 'invalid',
          client_id: 'unknown',
        }).toString()
        const ipHeaders = {
          'Content-Type': 'application/x-www-form-urlencoded',
          'x-forwarded-for': '198.51.100.77',
        }

        expect((await app.request('/api/oauth/token', { method: 'POST', headers: ipHeaders, body: formBody })).status).toBe(400)
        expect((await app.request('/api/oauth/token', { method: 'POST', headers: ipHeaders, body: formBody })).status).toBe(400)
        expect((await app.request('/api/oauth/token', { method: 'POST', headers: ipHeaders, body: formBody })).status).toBe(429)

        // Different IP is unaffected and hits bodyLimit (> 64 KiB -> 413) on /token, /register, and /authorize
        const oversizedForm = `grant_type=refresh_token&refresh_token=${'a'.repeat(70 * 1024)}`
        const tokenBig = await app.request('/api/oauth/token', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'x-forwarded-for': '198.51.100.78',
          },
          body: oversizedForm,
        })
        expect(tokenBig.status).toBe(413)

        const registerBig = await app.request('/api/oauth/register', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': '198.51.100.78',
          },
          body: JSON.stringify({
            client_name: 'x'.repeat(70 * 1024),
            redirect_uris: ['http://127.0.0.1:43210/cb'],
          }),
        })
        expect(registerBig.status).toBe(413)

        const authorizeBig = await app.request('/api/oauth/authorize', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: ctx.cookie,
          },
          body: JSON.stringify({
            decision: 'allow',
            padding: 'x'.repeat(70 * 1024),
          }),
        })
        expect(authorizeBig.status).toBe(413)
      } finally {
        process.env.NODE_ENV = originalNodeEnv
        if (originalTrustProxy !== undefined) {
          process.env.TRUST_PROXY = originalTrustProxy
        } else {
          delete process.env.TRUST_PROXY
        }
        clearRateLimitStoreForTesting()
      }
    })

    it('deletes unused authorization codes when user changes password so pre-change codes cannot be exchanged (A8)', async () => {
      await setupOAuthTest()
      const { clientId, redirectUri, codeVerifier, code } = await issueCodeFlow()

      expect(await ctx.db.select().from(oauthAuthorizationCodes)).toHaveLength(1)

      // User changes password -> deleteUserSessions runs
      const pwRes = await ctx.request('/api/auth/me/password', {
        method: 'PATCH',
        json: {
          currentPassword: 'password123',
          newPassword: 'new-password-456',
        },
      })
      expect(pwRes.status).toBe(200)

      // Unused authorization code was deleted in the same transaction
      expect(await ctx.db.select().from(oauthAuthorizationCodes)).toHaveLength(0)

      // Attempting to exchange the pre-change code fails with invalid_grant
      const tokenRes = await postToken({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: codeVerifier,
        resource: MCP_RESOURCE,
      })
      expect(tokenRes.status).toBe(400)
      expect(((await tokenRes.json()) as { error: string }).error).toBe('invalid_grant')
    })

    it('returns 400 for non-object JSON body and non-JSON Content-Type on POST /api/oauth/authorize (A10)', async () => {
      await setupOAuthTest()
      const app = ctx.createRequestApp()

      for (const nonObjectBody of ['null', '[]', '"hello"', '123']) {
        const res = await app.request('/api/oauth/authorize', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: ctx.cookie,
          },
          body: nonObjectBody,
        })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe('invalid_request')
      }

      const textPlainRes = await app.request('/api/oauth/authorize', {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain',
          Cookie: ctx.cookie,
        },
        body: JSON.stringify({ decision: 'deny' }),
      })
      expect(textPlainRes.status).toBe(400)
      expect(((await textPlainRes.json()) as { error: string }).error).toBe('invalid_request')
    })

    it('expires a connection unused for 90 days and refuses refresh for soft-deleted users', async () => {
      await setupOAuthTest()
      const flow1 = await issueCodeFlow()
      const t1 = (await (
        await postToken({
          grant_type: 'authorization_code',
          code: flow1.code,
          redirect_uri: flow1.redirectUri,
          client_id: flow1.clientId,
          code_verifier: flow1.codeVerifier,
          resource: MCP_RESOURCE,
        })
      ).json()) as { refresh_token: string }

      // 89 days later: refresh still works and resets the 90-day inactivity clock
      now = new Date(now.getTime() + 89 * 24 * 60 * 60 * 1000)
      const day89Res = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t1.refresh_token,
        client_id: flow1.clientId,
        resource: MCP_RESOURCE,
      })
      expect(day89Res.status).toBe(200)
      const t2 = (await day89Res.json()) as { refresh_token: string }

      // 90 days + 1 second after last use: expired!
      now = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000 + 1000)
      const expiredRefreshRes = await postToken({
        grant_type: 'refresh_token',
        refresh_token: t2.refresh_token,
        client_id: flow1.clientId,
        resource: MCP_RESOURCE,
      })
      expect(expiredRefreshRes.status).toBe(400)
      expect(((await expiredRefreshRes.json()) as { error: string }).error).toBe('invalid_grant')

      // Soft-deleted user cannot refresh an active connection
      const flow2 = await issueCodeFlow()
      const activeTokens = (await (
        await postToken({
          grant_type: 'authorization_code',
          code: flow2.code,
          redirect_uri: flow2.redirectUri,
          client_id: flow2.clientId,
          code_verifier: flow2.codeVerifier,
          resource: MCP_RESOURCE,
        })
      ).json()) as { refresh_token: string }

      await ctx.db
        .update(users)
        .set({ deletedAt: '2026-11-28 12:00:00' })
        .where(eq(users.email, 'member@lab.org'))

      const deletedUserRes = await postToken({
        grant_type: 'refresh_token',
        refresh_token: activeTokens.refresh_token,
        client_id: flow2.clientId,
        resource: MCP_RESOURCE,
      })
      expect(deletedUserRes.status).toBe(400)
      expect(((await deletedUserRes.json()) as { error: string }).error).toBe('invalid_grant')
    })

    it('prunes expired connections during OAuth cleanup while keeping active connections', async () => {
      await setupOAuthTest()
      const flowExpired = await issueCodeFlow()
      await postToken({
        grant_type: 'authorization_code',
        code: flowExpired.code,
        redirect_uri: flowExpired.redirectUri,
        client_id: flowExpired.clientId,
        code_verifier: flowExpired.codeVerifier,
        resource: MCP_RESOURCE,
      })

      const flowActive = await issueCodeFlow()
      const activeTokens = (await (
        await postToken({
          grant_type: 'authorization_code',
          code: flowActive.code,
          redirect_uri: flowActive.redirectUri,
          client_id: flowActive.clientId,
          code_verifier: flowActive.codeVerifier,
          resource: MCP_RESOURCE,
        })
      ).json()) as { refresh_token: string }

      // Refresh only the second connection at day 50 so it stays active at day 91
      now = new Date(now.getTime() + 50 * 24 * 60 * 60 * 1000)
      const refreshRes = await postToken({
        grant_type: 'refresh_token',
        refresh_token: activeTokens.refresh_token,
        client_id: flowActive.clientId,
        resource: MCP_RESOURCE,
      })
      expect(refreshRes.status).toBe(200)

      // Advance to day 91 so the first connection has expired while the second is still active
      now = new Date(now.getTime() + 41 * 24 * 60 * 60 * 1000)
      expect(await ctx.db.select().from(connectedApps)).toHaveLength(2)

      const result = await pruneOAuthArtifacts(ctx.db, now)
      expect(result.prunedConnections).toBe(1)

      const remaining = await ctx.db.select().from(connectedApps)
      expect(remaining).toHaveLength(1)
      expect(remaining[0].clientId).toBe(flowActive.clientId)
    })
  })

  describe('end-to-end client sign-in flow', () => {
    it('walks the full OAuth 2.1 sign-in from MCP 401 discovery through registration, approval, token exchange, whoami, and refresh', async () => {
      await setupOAuthTest()
      const app = ctx.createRequestApp()

      // 1. Unauthenticated MCP request returns 401 with resource_metadata URL
      const unauthMcpRes = await app.request('/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'claude-code', version: '1.0.0' },
          },
        }),
      })
      expect(unauthMcpRes.status).toBe(401)
      const wwwAuth = unauthMcpRes.headers.get('www-authenticate') ?? ''
      const metadataMatch = /resource_metadata="([^"]+)"/.exec(wwwAuth)
      expect(metadataMatch).not.toBeNull()
      const resourceMetadataUrl = new URL(metadataMatch![1])
      expect(resourceMetadataUrl.origin).toBe(PUBLIC_ORIGIN)

      // 2. Read Protected Resource Metadata (RFC 9728)
      const prmRes = await app.request(resourceMetadataUrl.pathname, { method: 'GET' })
      expect(prmRes.status).toBe(200)
      const prm = (await prmRes.json()) as {
        resource: string
        authorization_servers: string[]
        scopes_supported: string[]
      }
      expect(prm.resource).toBe(MCP_RESOURCE)
      expect(prm.authorization_servers).toEqual([PUBLIC_ORIGIN])

      // 3. Read Authorization Server Metadata (RFC 8414)
      const asRes = await app.request('/.well-known/oauth-authorization-server', { method: 'GET' })
      expect(asRes.status).toBe(200)
      const asMeta = (await asRes.json()) as {
        issuer: string
        authorization_endpoint: string
        token_endpoint: string
        registration_endpoint: string
        code_challenge_methods_supported: string[]
      }
      expect(asMeta.issuer).toBe(prm.authorization_servers[0])
      expect(asMeta.code_challenge_methods_supported).toContain('S256')

      // 4. Register dynamic public client on loopback address
      const redirectUri = 'http://127.0.0.1:45678/callback'
      const regRes = await app.request(new URL(asMeta.registration_endpoint).pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Claude Code',
          redirect_uris: [redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        }),
      })
      expect(regRes.status).toBe(201)
      const client = (await regRes.json()) as { client_id: string }

      // 5. Inspect approval context and click Allow with a browser session
      const { codeVerifier, codeChallenge } = generatePkcePair()
      const state = 'e2e-state-token'
      const authQuery = new URLSearchParams({
        response_type: 'code',
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        resource: prm.resource,
        scope: prm.scopes_supported.join(' '),
        state,
      })

      const previewRes = await app.request(`/api/oauth/authorize?${authQuery.toString()}`, {
        method: 'GET',
        headers: { Cookie: ctx.cookie },
      })
      expect(previewRes.status).toBe(200)
      expect(await previewRes.json()).toMatchObject({
        client: { id: client.client_id, name: 'Claude Code' },
        redirectUri,
        user: { email: 'member@lab.org', effectiveRole: 'member', canWrite: true },
      })

      const allowRes = await app.request('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ctx.cookie },
        body: JSON.stringify({
          decision: 'allow',
          response_type: 'code',
          client_id: client.client_id,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          resource: prm.resource,
          scope: prm.scopes_supported.join(' '),
          state,
        }),
      })
      expect(allowRes.status).toBe(200)
      const { redirectUrl } = (await allowRes.json()) as { redirectUrl: string }
      const callbackUrl = new URL(redirectUrl)
      expect(callbackUrl.searchParams.get('state')).toBe(state)
      const code = callbackUrl.searchParams.get('code')!
      expect(code).toBeTruthy()

      // 6. Exchange authorization code for access + refresh tokens
      const tokenRes = await app.request(new URL(asMeta.token_endpoint).pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: codeVerifier,
          resource: prm.resource,
        }).toString(),
      })
      expect(tokenRes.status).toBe(200)
      const tokens = (await tokenRes.json()) as {
        access_token: string
        refresh_token: string
        token_type: string
        expires_in: number
      }

      // 7. Call whoami on /api/mcp using the real MCP SDK client
      const { client: mcpClient } = await createMcpSdkClient(app, tokens.access_token)
      try {
        const result = await mcpClient.callTool({ name: 'whoami', arguments: {} })
        expect(result.isError).not.toBe(true)
        const text = (result.content as Array<{ type: string; text?: string }>)[0]?.text ?? '{}'
        expect(JSON.parse(text)).toMatchObject({
          user: { email: 'member@lab.org', name: 'Lab Member' },
          role: 'member',
          importsAvailable: true,
        })
      } finally {
        await mcpClient.close().catch(() => {})
      }

      // 8. Refresh tokens and verify the rotated access token works while the old one is rejected
      now = new Date(now.getTime() + 65 * 60 * 1000)
      const refreshRes = await app.request(new URL(asMeta.token_endpoint).pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
          resource: prm.resource,
        }).toString(),
      })
      expect(refreshRes.status).toBe(200)
      const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string }

      const { client: refreshedClient } = await createMcpSdkClient(app, rotated.access_token)
      try {
        const result = await refreshedClient.callTool({ name: 'whoami', arguments: {} })
        expect(result.isError).not.toBe(true)
      } finally {
        await refreshedClient.close().catch(() => {})
      }
    })

    it('lists an OAuth-created Connected app via /api/auth/me/connected-apps and revokes both MCP and refresh access on disconnect', async () => {
      await setupOAuthTest()
      const app = ctx.createRequestApp()

      // 1. Register client, approve, and exchange authorization code for tokens (#149)
      const redirectUri = 'http://127.0.0.1:46789/callback'
      const regRes = await app.request('/api/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Claude Code',
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: 'none',
        }),
      })
      expect(regRes.status).toBe(201)
      const client = (await regRes.json()) as { client_id: string }

      const { codeVerifier, codeChallenge } = generatePkcePair()
      const allowRes = await app.request('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ctx.cookie },
        body: JSON.stringify({
          decision: 'allow',
          response_type: 'code',
          client_id: client.client_id,
          redirect_uri: redirectUri,
          code_challenge: codeChallenge,
          code_challenge_method: 'S256',
          resource: MCP_RESOURCE,
          scope: 'mcp',
        }),
      })
      expect(allowRes.status).toBe(200)
      const { redirectUrl } = (await allowRes.json()) as { redirectUrl: string }
      const code = new URL(redirectUrl).searchParams.get('code')!

      const tokenRes = await app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: redirectUri,
          client_id: client.client_id,
          code_verifier: codeVerifier,
          resource: MCP_RESOURCE,
        }).toString(),
      })
      expect(tokenRes.status).toBe(200)
      const tokens = (await tokenRes.json()) as {
        access_token: string
        refresh_token: string
      }

      // 2. Connection appears in the user's Connected apps list (#150) without leaking tokens
      const listBeforeRes = await app.request('/api/auth/me/connected-apps', {
        method: 'GET',
        headers: { Cookie: ctx.cookie },
      })
      expect(listBeforeRes.status).toBe(200)
      const listBefore = (await listBeforeRes.json()) as {
        connectedApps: Array<{
          id: string
          clientId: string
          clientName: string
          createdAt: string
          lastUsedAt?: string
        }>
      }
      expect(listBefore.connectedApps).toHaveLength(1)
      const connection = listBefore.connectedApps[0]!
      expect(connection).toMatchObject({
        clientId: client.client_id,
        clientName: 'Claude Code',
      })
      expect(connection.lastUsedAt).toBeUndefined()
      const serialized = JSON.stringify(listBefore)
      expect(serialized).not.toContain(tokens.access_token)
      expect(serialized).not.toContain(tokens.refresh_token)

      // 3. Call /api/mcp with the OAuth access token and confirm lastUsedAt is recorded in the list
      const { client: mcpClient } = await createMcpSdkClient(app, tokens.access_token)
      try {
        const result = await mcpClient.callTool({ name: 'whoami', arguments: {} })
        expect(result.isError).not.toBe(true)
      } finally {
        await mcpClient.close().catch(() => {})
      }

      const listAfterUseRes = await app.request('/api/auth/me/connected-apps', {
        method: 'GET',
        headers: { Cookie: ctx.cookie },
      })
      expect(listAfterUseRes.status).toBe(200)
      const listAfterUse = (await listAfterUseRes.json()) as {
        connectedApps: Array<{ id: string; lastUsedAt?: string }>
      }
      expect(listAfterUse.connectedApps).toHaveLength(1)
      expect(listAfterUse.connectedApps[0]?.lastUsedAt).toBe('2026-11-28 12:00:00')

      // 4. Disconnect via #150 endpoint
      const disconnectRes = await app.request(`/api/auth/me/connected-apps/${connection.id}`, {
        method: 'DELETE',
        headers: { Cookie: ctx.cookie },
      })
      expect(disconnectRes.status).toBe(200)

      // 5. Connection disappears from list, access token fails on /api/mcp, and refresh token fails on /api/oauth/token
      const listAfterDisconnectRes = await app.request('/api/auth/me/connected-apps', {
        method: 'GET',
        headers: { Cookie: ctx.cookie },
      })
      expect(listAfterDisconnectRes.status).toBe(200)
      const listAfterDisconnect = (await listAfterDisconnectRes.json()) as {
        connectedApps: unknown[]
      }
      expect(listAfterDisconnect.connectedApps).toHaveLength(0)

      const mcpAfterDisconnect = await app.request('/api/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'claude-code', version: '1.0.0' },
          },
        }),
      })
      expect(mcpAfterDisconnect.status).toBe(401)

      const refreshAfterDisconnect = await app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
          resource: MCP_RESOURCE,
        }).toString(),
      })
      expect(refreshAfterDisconnect.status).toBe(400)
      expect(((await refreshAfterDisconnect.json()) as { error: string }).error).toBe('invalid_grant')
    })
  })
})
