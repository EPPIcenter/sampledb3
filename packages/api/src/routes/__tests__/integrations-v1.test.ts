import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import { eq } from 'drizzle-orm'
import {
  MAX_RESOLVE_CANDIDATES,
  authVerifyResponseSchema,
  containersResolveResponseSchema,
  provenanceLookupResponseSchema,
  userGetResponseSchema,
} from '@sampledb/contract/integrations'
import type { Database } from '../../db/client'
import {
  activityEvents,
  connectedApps,
  oauthClients,
  qpcrExperiment,
  qpcrExperimentWell,
  qpcrRun,
  qpcrWellResult,
  sessions,
  storageContainer,
  users,
} from '../../db/schema'
import { withForeignKeysDisabled } from '../../db/apply-initial-schema'
import { setupTestDatabase, cleanupTestDatabase } from '../../__tests__/helpers/db-setup'
import {
  createTestUser,
  setupPasswordRequirements,
  setupSessionSettings,
} from '../../__tests__/helpers/auth-helpers'
import { loginAndGetCookie } from '../../__tests__/helpers/test-client'
import {
  createTestArchivedContainer,
  createTestBox,
  createTestControlBatch,
  createTestControlDefinition,
  createTestCryovialBox,
  createTestCryovialTube,
  createTestLocation,
  createTestMicronixPlate,
  createTestMicronixTube,
  createTestPaper,
  createTestSheet,
  createTestSpecimen,
  createTestSpecimenType,
  createTestStaticWell,
  createTestStorageContainer,
  createTestStorageType,
  createTestStrain,
  createTestStudy,
  createTestStudySubject,
  createTestTag,
  createTestContainerTags,
  createTestUnit,
} from '../../__tests__/helpers/factories'
import { setRequestDatabase } from '../../lib/db-context'
import { activityGuardMiddleware } from '../../lib/activity/guard'
import { handleRouteError } from '../../lib/error-handler'
import { omitOnWireMiddleware } from '../../middleware/omit-on-wire'
import { clearRateLimitStoreForTesting } from '../../middleware/rate-limit'
import { createIntegrationsV1Routes } from '../integrations-v1'
import { createAuthRoutes } from '../auth'
import { createStudiesRoutes } from '../studies'
import { createMcpRoutes } from '../mcp'
import { createServiceToken, revokeServiceToken } from '../../lib/integrations/api-tokens'
import { hashConnectedAppToken } from '../../lib/mcp/auth'
import { isIntegrationEndpointPath } from '../../lib/mcp/origin'
import { clearSettingsCache, setConnectedAppsSettings } from '../../lib/settings'
import { mergeSubjects } from '../../lib/subjects/merge'

function assertNoNullValues(value: unknown, path = '$'): void {
  if (value === null) {
    throw new Error(`Found unexpected null at ${path}`)
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoNullValues(item, `${path}[${index}]`))
  } else if (typeof value === 'object' && value !== undefined) {
    for (const [key, val] of Object.entries(value)) {
      assertNoNullValues(val, `${path}.${key}`)
    }
  }
}

describe('Integrations v1 API (/api/integrations/v1)', () => {
  let db: Database
  let sqlite: SQLiteDatabase
  let app: Hono
  let serviceToken: string
  let serviceTokenId: string
  let activeViewerId: number
  let activeMemberId: number
  let activeAdminId: number
  let pendingUserId: number
  let deletedUserId: number
  let now: Date

  function buildApp(options?: { authVerifyRateLimit?: { maxRequests: number; windowMs: number } }) {
    const a = new Hono()
    a.use('*', async (c, next) => {
      setRequestDatabase(c, db)
      await next()
    })
    a.use('*', activityGuardMiddleware())
    a.use('*', omitOnWireMiddleware)
    a.onError((err, c) => handleRouteError(err, c))
    a.route('/api/auth', createAuthRoutes(db, db))
    a.route('/api/studies', createStudiesRoutes(db, sqlite))
    a.route('/api/mcp', createMcpRoutes(db, { now: () => now }))
    a.route(
      '/api/integrations/v1',
      createIntegrationsV1Routes(db, {
        now: () => now,
        authVerifyRateLimit: options?.authVerifyRateLimit,
      }),
    )
    return a
  }

  function integrationFetch(
    path: string,
    init?: {
      method?: string
      token?: string | null
      actingUser?: string | number | null
      json?: unknown
      headers?: Record<string, string>
    },
  ) {
    const headers: Record<string, string> = { ...(init?.headers ?? {}) }
    if (init?.token !== null) {
      headers.Authorization = `Bearer ${init?.token ?? serviceToken}`
    }
    if (init?.actingUser !== undefined && init.actingUser !== null) {
      headers['X-Acting-User'] = String(init.actingUser)
    }
    let body: string | undefined
    if (init?.json !== undefined) {
      headers['Content-Type'] = 'application/json'
      body = JSON.stringify(init.json)
    }
    return app.request(`/api/integrations/v1${path}`, {
      method: init?.method ?? (init?.json !== undefined ? 'POST' : 'GET'),
      headers,
      body,
    })
  }

  beforeEach(async () => {
    now = new Date('2026-11-29T12:00:00Z')
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    await setupPasswordRequirements(db, 8)
    await setupSessionSettings(db, 604800)

    const admin = await createTestUser(db, {
      email: 'admin@test.com',
      username: 'adminuser',
      name: 'Ada Admin',
      password: 'password123',
      role: 'admin',
      approvedAt: '2026-11-01 00:00:00',
    })
    const member = await createTestUser(db, {
      email: 'member@test.com',
      username: 'memberuser',
      name: 'Mina Member',
      password: 'password123',
      role: 'member',
      approvedAt: '2026-11-02 00:00:00',
    })
    const viewer = await createTestUser(db, {
      email: 'viewer@test.com',
      username: 'vieweruser',
      name: 'Vic Viewer',
      password: 'password123',
      role: 'viewer',
      approvedAt: '2026-11-03 00:00:00',
    })
    const pending = await createTestUser(db, {
      email: 'pending@test.com',
      username: 'pendinguser',
      name: 'Pat Pending',
      password: 'password123',
      role: 'member',
      approvedAt: null,
    })
    const deleted = await createTestUser(db, {
      email: 'deleted@test.com',
      username: 'deleteduser',
      name: 'Dan Deleted',
      password: 'password123',
      role: 'member',
      approvedAt: '2026-11-01 00:00:00',
    })
    await db
      .update(users)
      .set({ deletedAt: '2026-11-10 00:00:00' })
      .where(eq(users.id, deleted.id))

    activeAdminId = admin.id
    activeMemberId = member.id
    activeViewerId = viewer.id
    pendingUserId = pending.id
    deletedUserId = deleted.id

    const minted = await createServiceToken(db, {
      name: 'commander-test',
      createdBy: admin.id,
      now,
    })
    serviceToken = minted.token
    serviceTokenId = minted.record.id

    app = buildApp()
  })

  afterEach(() => {
    clearSettingsCache()
    clearRateLimitStoreForTesting()
    cleanupTestDatabase(sqlite)
  })

  describe('service token auth, scope isolation, and 404 catch-all', () => {
    it('rejects missing, invalid, revoked, expired, and wrong-scope tokens', async () => {
      const missing = await integrationFetch(`/users/${activeViewerId}`, { token: null })
      expect(missing.status).toBe(401)
      expect(await missing.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'missing_api_token',
      })

      const invalid = await integrationFetch(`/users/${activeViewerId}`, {
        token: 'sdb_int_does-not-exist',
      })
      expect(invalid.status).toBe(401)
      expect(await invalid.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'invalid_api_token',
      })

      const wrongScope = await createServiceToken(db, {
        name: 'wrong-scope',
        scope: 'other:scope',
        now,
      })
      const forbidden = await integrationFetch(`/users/${activeViewerId}`, {
        token: wrongScope.token,
      })
      expect(forbidden.status).toBe(403)
      expect(await forbidden.json()).toMatchObject({
        errorCode: 'FORBIDDEN',
        reason: 'token_scope',
      })

      const expiring = await createServiceToken(db, {
        name: 'expiring',
        expiresAt: Math.floor(now.getTime() / 1000) + 10,
        now,
      })
      now = new Date('2026-11-29T12:00:20Z')
      const expired = await integrationFetch(`/users/${activeViewerId}`, { token: expiring.token })
      expect(expired.status).toBe(401)
      expect(await expired.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'invalid_api_token',
      })

      await revokeServiceToken(db, serviceTokenId, { now })
      const revoked = await integrationFetch(`/users/${activeViewerId}`)
      expect(revoked.status).toBe(401)
      expect(await revoked.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'invalid_api_token',
      })
    })

    it('refuses a service token outside /api/integrations/v1 (session routes and /api/mcp)', async () => {
      // Regular session-authenticated route ignores Bearer service tokens
      const studiesRes = await app.request('/api/studies', {
        method: 'GET',
        headers: { Authorization: `Bearer ${serviceToken}` },
      })
      expect(studiesRes.status).toBe(401)

      // /api/mcp refuses service tokens even when Connected apps is enabled
      await setConnectedAppsSettings(db, { enabled: true })
      const mcpRes = await app.request('/api/mcp', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${serviceToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      expect(mcpRes.status).toBe(401)
    })

    it('refuses a browser session cookie and a Connected app OAuth token inside /api/integrations/v1', async () => {
      // Browser session cookie alone -> rejected as missing_api_token
      const cookie = await loginAndGetCookie(app, 'admin@test.com', 'password123')
      const cookieRes = await integrationFetch(`/users/${activeViewerId}`, {
        token: null,
        headers: { Cookie: cookie },
      })
      expect(cookieRes.status).toBe(401)
      expect(await cookieRes.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'missing_api_token',
      })

      // Connected app OAuth access token presented as Bearer -> rejected as invalid_api_token
      const oauthAccessToken = 'oauth-access-token-secret-value'
      await db.insert(oauthClients).values({
        id: 'client-1',
        name: 'Claude Code',
        redirectUris: ['http://127.0.0.1:9999/cb'],
      })
      await db.insert(connectedApps).values({
        id: 'conn-1',
        userId: activeMemberId,
        clientId: 'client-1',
        accessTokenHash: hashConnectedAppToken(oauthAccessToken),
        accessTokenExpiresAt: Math.floor(now.getTime() / 1000) + 3600,
      })

      const mcpTokenRes = await integrationFetch(`/users/${activeViewerId}`, {
        token: oauthAccessToken,
      })
      expect(mcpTokenRes.status).toBe(401)
      expect(await mcpTokenRes.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'invalid_api_token',
      })
    })

    it('returns JSON 404 for unmatched paths under /api/integrations/v1 when authenticated, and 401 when unauthenticated', async () => {
      const unauth = await integrationFetch('/does-not-exist', { token: null })
      expect(unauth.status).toBe(401)

      const get404 = await integrationFetch('/does-not-exist', { method: 'GET' })
      expect(get404.status).toBe(404)
      expect(get404.headers.get('content-type')).toContain('application/json')
      expect(await get404.json()).toEqual({
        error: 'Integration endpoint not found',
        errorCode: 'NOT_FOUND',
        reason: 'route_not_found',
      })

      const post404 = await integrationFetch('/sequencing-runs/resolve', {
        method: 'POST',
        json: {},
      })
      expect(post404.status).toBe(404)
      expect(post404.headers.get('content-type')).toContain('application/json')
      expect(await post404.json()).toMatchObject({
        errorCode: 'NOT_FOUND',
        reason: 'route_not_found',
      })
    })

    it('grants no browser CORS headers, rejects malformed JSON with 400, and rejects >2 MiB bodies with 413', async () => {
      const corsApp = new Hono()
      const apiCors = cors({ origin: ['http://localhost:5173'], credentials: true })
      corsApp.use('*', async (c, next) => {
        setRequestDatabase(c, db)
        if (isIntegrationEndpointPath(new URL(c.req.url).pathname)) {
          return next()
        }
        return apiCors(c, next)
      })
      corsApp.use('*', omitOnWireMiddleware)
      corsApp.onError((err, c) => handleRouteError(err, c))
      corsApp.route('/api/integrations/v1', createIntegrationsV1Routes(db, { now: () => now }))

      const corsRes = await corsApp.request(`/api/integrations/v1/users/${activeViewerId}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${serviceToken}`,
          Origin: 'http://localhost:5173',
        },
      })
      expect(corsRes.status).toBe(200)
      expect(corsRes.headers.get('access-control-allow-origin')).toBeNull()

      // Malformed JSON -> 400 VALIDATION_ERROR
      const badJson = await app.request('/api/integrations/v1/auth/verify', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${serviceToken}`,
          'Content-Type': 'application/json',
        },
        body: '{not-valid-json',
      })
      expect(badJson.status).toBe(400)
      expect(await badJson.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' })

      // Oversized body (> 2 MiB) -> 413 PAYLOAD_TOO_LARGE
      const oversizedPayload = JSON.stringify({ pad: 'x'.repeat(2 * 1024 * 1024 + 64) })
      const tooLarge = await app.request('/api/integrations/v1/provenance/lookup', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${serviceToken}`,
          'X-Acting-User': String(activeViewerId),
          'Content-Type': 'application/json',
        },
        body: oversizedPayload,
      })
      expect(tooLarge.status).toBe(413)
      expect(await tooLarge.json()).toMatchObject({ errorCode: 'PAYLOAD_TOO_LARGE' })
    })
  })

  describe('POST /api/integrations/v1/auth/verify', () => {
    it('verifies email or username + password without creating a SampleDB session or cookie', async () => {
      const byEmail = await integrationFetch('/auth/verify', {
        json: { emailOrUsername: 'member@test.com', password: 'password123' },
      })
      expect(byEmail.status).toBe(200)
      expect(byEmail.headers.get('set-cookie')).toBeNull()
      const emailBody = await byEmail.json()
      assertNoNullValues(emailBody)
      expect(authVerifyResponseSchema.parse(emailBody)).toEqual({
        user: {
          id: activeMemberId,
          email: 'member@test.com',
          username: 'memberuser',
          name: 'Mina Member',
          role: 'member',
          status: 'active',
          active: true,
          approvedAt: '2026-11-02 00:00:00',
        },
      })

      const byUsername = await integrationFetch('/auth/verify', {
        json: { emailOrUsername: 'vieweruser', password: 'password123' },
      })
      expect(byUsername.status).toBe(200)
      const usernameBody = authVerifyResponseSchema.parse(await byUsername.json())
      expect(usernameBody.user.id).toBe(activeViewerId)
      expect(usernameBody.user.role).toBe('viewer')
      expect(usernameBody.user.status).toBe('active')

      // Confirm zero sessions were created, lastLogin was not mutated, and no Activity event was written on success
      const allSessions = await db.select().from(sessions)
      expect(allSessions).toHaveLength(0)

      const memberAfter = await db
        .select({ lastLogin: users.lastLogin })
        .from(users)
        .where(eq(users.id, activeMemberId))
        .get()
      expect(memberAfter?.lastLogin).toBeNull()

      const authEvents = await db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'auth.login_succeeded'))
      expect(authEvents).toHaveLength(0)
    })

    it('distinguishes invalid_credentials from pending_approval, rejects deleted users, and records auth.login_failed', async () => {
      const wrongPassword = await integrationFetch('/auth/verify', {
        json: { emailOrUsername: 'member@test.com', password: 'wrongpassword' },
      })
      expect(wrongPassword.status).toBe(401)
      expect(await wrongPassword.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'invalid_credentials',
      })

      const failedEvents = await db
        .select()
        .from(activityEvents)
        .where(eq(activityEvents.action, 'auth.login_failed'))
      expect(failedEvents.length).toBeGreaterThanOrEqual(1)

      const unknown = await integrationFetch('/auth/verify', {
        json: { emailOrUsername: 'nobody@test.com', password: 'password123' },
      })
      expect(unknown.status).toBe(401)
      expect(await unknown.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'invalid_credentials',
      })

      const deleted = await integrationFetch('/auth/verify', {
        json: { emailOrUsername: 'deleted@test.com', password: 'password123' },
      })
      expect(deleted.status).toBe(401)
      expect(await deleted.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'invalid_credentials',
      })

      const pending = await integrationFetch('/auth/verify', {
        json: { emailOrUsername: 'pending@test.com', password: 'password123' },
      })
      expect(pending.status).toBe(401)
      expect(await pending.json()).toMatchObject({
        errorCode: 'UNAUTHORIZED',
        reason: 'pending_approval',
      })
    })

    it('rate-limits by forwarded client IP in both direct and TRUST_PROXY topologies', async () => {
      const origNodeEnv = process.env.NODE_ENV
      const origTrustProxy = process.env.TRUST_PROXY
      try {
        process.env.NODE_ENV = 'development'
        delete process.env.TRUST_PROXY
        clearRateLimitStoreForTesting()
        app = buildApp({ authVerifyRateLimit: { maxRequests: 2, windowMs: 60_000 } })

        // Direct topology: Commander sends single end-user IP in X-Forwarded-For
        const hit = (xff: string) =>
          integrationFetch('/auth/verify', {
            headers: { 'X-Forwarded-For': xff },
            json: { emailOrUsername: 'member@test.com', password: 'wrongpassword' },
          })

        expect((await hit('203.0.113.10')).status).toBe(401)
        expect((await hit('203.0.113.10')).status).toBe(401)
        const limited = await hit('203.0.113.10')
        expect(limited.status).toBe(429)
        expect(await limited.json()).toMatchObject({
          errorCode: 'RATE_LIMIT_EXCEEDED',
          retryAfter: expect.any(Number),
        })
        // Different client IP is not blocked
        expect((await hit('203.0.113.11')).status).toBe(401)

        // Proxied topology: TRUST_PROXY=true, proxy appends Commander IP as last hop
        process.env.TRUST_PROXY = 'true'
        clearRateLimitStoreForTesting()
        app = buildApp({ authVerifyRateLimit: { maxRequests: 2, windowMs: 60_000 } })

        expect((await hit('198.51.100.5, 10.0.0.1')).status).toBe(401)
        expect((await hit('198.51.100.5, 10.0.0.1')).status).toBe(401)
        expect((await hit('198.51.100.5, 10.0.0.1')).status).toBe(429)
        // Different end-user IP behind the same Commander proxy hop is not blocked
        expect((await hit('198.51.100.6, 10.0.0.1')).status).toBe(401)
      } finally {
        process.env.NODE_ENV = origNodeEnv
        if (origTrustProxy === undefined) delete process.env.TRUST_PROXY
        else process.env.TRUST_PROXY = origTrustProxy
      }
    })
  })

  describe('GET /api/integrations/v1/users/:id', () => {
    it('returns active, pending_approval, and deleted users with role and status', async () => {
      const activeRes = await integrationFetch(`/users/${activeAdminId}`)
      expect(activeRes.status).toBe(200)
      const activeBody = await activeRes.json()
      assertNoNullValues(activeBody)
      expect(userGetResponseSchema.parse(activeBody)).toEqual({
        user: {
          id: activeAdminId,
          email: 'admin@test.com',
          username: 'adminuser',
          name: 'Ada Admin',
          role: 'admin',
          status: 'active',
          active: true,
          approvedAt: '2026-11-01 00:00:00',
        },
      })

      const pendingRes = await integrationFetch(`/users/${pendingUserId}`)
      expect(pendingRes.status).toBe(200)
      const pendingBody = await pendingRes.json()
      assertNoNullValues(pendingBody)
      expect(userGetResponseSchema.parse(pendingBody)).toEqual({
        user: {
          id: pendingUserId,
          email: 'pending@test.com',
          username: 'pendinguser',
          name: 'Pat Pending',
          role: 'member',
          status: 'pending_approval',
          active: false,
        },
      })

      const deletedRes = await integrationFetch(`/users/${deletedUserId}`)
      expect(deletedRes.status).toBe(200)
      const deletedBody = await deletedRes.json()
      assertNoNullValues(deletedBody)
      expect(userGetResponseSchema.parse(deletedBody)).toEqual({
        user: {
          id: deletedUserId,
          email: 'deleted@test.com',
          username: 'deleteduser',
          name: 'Dan Deleted',
          role: 'member',
          status: 'deleted',
          active: false,
          approvedAt: '2026-11-01 00:00:00',
          deletedAt: '2026-11-10 00:00:00',
        },
      })
    })

    it('returns 404 user_not_found for unknown id and 400 for invalid id', async () => {
      const notFound = await integrationFetch('/users/999999')
      expect(notFound.status).toBe(404)
      expect(await notFound.json()).toMatchObject({
        errorCode: 'NOT_FOUND',
        reason: 'user_not_found',
      })

      const badId = await integrationFetch('/users/not-a-number')
      expect(badId.status).toBe(400)
      expect(await badId.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' })

      const zeroId = await integrationFetch('/users/0')
      expect(zeroId.status).toBe(400)
    })

    it('normalizes legacy ISO timestamps, gives deleted precedence over pending_approval, omits null username, and maps unknown roles to viewer', async () => {
      const legacy = await createTestUser(db, {
        email: 'legacy@test.com',
        name: 'Legacy User',
        password: 'password123',
        role: 'member',
        approvedAt: null,
      })
      await db
        .update(users)
        .set({
          role: 'legacy_custom_role',
          approvedAt: '2025-01-15T12:34:56.789Z',
          deletedAt: null,
        })
        .where(eq(users.id, legacy.id))

      const legacyRes = await integrationFetch(`/users/${legacy.id}`)
      expect(legacyRes.status).toBe(200)
      const legacyBody = userGetResponseSchema.parse(await legacyRes.json())
      expect(legacyBody.user).toEqual({
        id: legacy.id,
        email: 'legacy@test.com',
        name: 'Legacy User',
        role: 'viewer',
        status: 'active',
        active: true,
        approvedAt: '2025-01-15 12:34:56',
      })

      // Deleted AND unapproved -> status must be 'deleted' (deletion wins over pending_approval)
      await db
        .update(users)
        .set({ approvedAt: null, deletedAt: '2026-02-03T04:05:06Z' })
        .where(eq(users.id, legacy.id))

      const deletedUnapprovedRes = await integrationFetch(`/users/${legacy.id}`)
      expect(deletedUnapprovedRes.status).toBe(200)
      const deletedUnapprovedBody = userGetResponseSchema.parse(await deletedUnapprovedRes.json())
      expect(deletedUnapprovedBody.user).toEqual({
        id: legacy.id,
        email: 'legacy@test.com',
        name: 'Legacy User',
        role: 'viewer',
        status: 'deleted',
        active: false,
        deletedAt: '2026-02-03 04:05:06',
      })
    })
  })

  describe('acting-user verification on data endpoints', () => {
    it('enforces X-Acting-User on /containers/resolve and /provenance/lookup', async () => {
      for (const path of ['/provenance/lookup', '/containers/resolve']) {
        const body =
          path === '/provenance/lookup'
            ? {}
            : { rows: [{ rowKey: 'A01', identifier: { type: 'container_id', containerId: 1 } }] }

        // Missing header -> 400
        const missing = await integrationFetch(path, { json: body })
        expect(missing.status).toBe(400)
        expect(await missing.json()).toMatchObject({
          errorCode: 'VALIDATION_ERROR',
          reason: 'missing_acting_user',
        })

        // Malformed header -> 400
        const malformed = await integrationFetch(path, { actingUser: 'abc', json: body })
        expect(malformed.status).toBe(400)
        expect(await malformed.json()).toMatchObject({
          errorCode: 'VALIDATION_ERROR',
          reason: 'invalid_acting_user',
        })

        // Unknown, unapproved, and deleted users -> 403 acting_user_inactive
        for (const badUserId of [999999, pendingUserId, deletedUserId]) {
          const res = await integrationFetch(path, { actingUser: badUserId, json: body })
          expect(res.status).toBe(403)
          expect(await res.json()).toMatchObject({
            errorCode: 'FORBIDDEN',
            reason: 'acting_user_inactive',
            actingUserId: badUserId,
          })
        }

        // Viewer, member, and admin are all allowed on reads
        for (const okUserId of [activeViewerId, activeMemberId, activeAdminId]) {
          const res = await integrationFetch(path, { actingUser: okUserId, json: body })
          expect(res.status).toBe(200)
        }
      }
    })
  })

  describe('POST /api/integrations/v1/containers/resolve', () => {
    it('resolves barcode, paper sheet/sublabel, static well & tube positions, container_id, subject, and controls in one call', async () => {
      const storageTypeRow = await createTestStorageType(db, { name: 'Freezer' })
      const loc = await createTestLocation(db, {
        name: 'F1',
        storageTypeId: String(storageTypeRow.id),
        canContainCollections: true,
      })
      const unitUl = await createTestUnit(db, {
        symbol: 'uL',
        name: 'microliter',
        category: 'volume',
      })
      const dnaType = await createTestSpecimenType(db, { name: 'DNA' })
      const dbsType = await createTestSpecimenType(db, { name: 'DBS' })
      const qcTag = await createTestTag(db, { name: 'QC' })

      const studyRow = await createTestStudy(db, {
        title: 'Malaria Cohort',
        shortCode: 'MAL',
        leadPerson: 'Dr. Lead',
      })
      const subj = await createTestStudySubject(db, { studyId: studyRow.id, name: 'SUBJ-001' })
      const specDna = await createTestSpecimen(db, dnaType.id, {
        studySubjectId: subj.id,
        collectionDate: '2026-05-01',
      })
      const specDbs = await createTestSpecimen(db, dbsType.id, {
        studySubjectId: subj.id,
        collectionDate: '2026-05-02',
      })

      // Positive blood control
      const strainRow = await createTestStrain(db, { name: '3D7' })
      const controlDef = await createTestControlDefinition(db, {
        name: '3D7 1000p/uL',
        controlType: 'blood',
        properties: {
          strains: [{ id: strainRow.id, name: '3D7', percentage: 100 }],
          targetDensity: 1000,
          targetDensityUnitId: unitUl.id,
        },
      })
      const controlBatchRow = await createTestControlBatch(db, controlDef.id, {
        name: 'CTRL-B1',
        productionDate: '2026-04-15',
      })
      const controlSpec = await createTestSpecimen(db, dnaType.id, {
        controlBatchId: controlBatchRow.id,
      })

      const plate = await createTestMicronixPlate(db, { name: 'Plate-A', locationId: loc.id })
      const cryoBox = await createTestCryovialBox(db, { name: 'Box-C1', locationId: loc.id })
      const paperBox = await createTestBox(db, { name: 'PaperBox-1', locationId: loc.id })
      const sheetOne = await createTestSheet(db, { name: 'Sheet-One', boxId: paperBox.id })
      const sheetTwo = await createTestSheet(db, { name: 'Sheet-Two', boxId: paperBox.id })

      // 1. Micronix tube (subject specimen, with tag)
      const cMicronix = await createTestStorageContainer(db, {
        specimenId: specDna.id,
        unitId: unitUl.id,
      })
      await createTestMicronixTube(db, {
        containerId: cMicronix.id,
        collectionId: plate.id,
        barcode: 'MX-1001',
        position: 'A01',
      })
      await createTestContainerTags(db, cMicronix.id, [qcTag.id])

      // 2. Static well (control specimen, exhausted)
      const cStatic = await createTestStorageContainer(db, {
        specimenId: controlSpec.id,
        unitId: unitUl.id,
      })
      await db
        .update(storageContainer)
        .set({ remainingQuantity: 0 })
        .where(eq(storageContainer.id, cStatic.id))
      await createTestStaticWell(db, {
        containerId: cStatic.id,
        collectionId: plate.id,
        position: 'B02',
      })

      // 3. Single paper on sheetOne (resolvable by sheetId alone)
      const cPaperSingle = await createTestStorageContainer(db, {
        specimenId: specDbs.id,
        unitId: unitUl.id,
      })
      await createTestPaper(db, {
        containerId: cPaperSingle.id,
        sheetId: sheetOne.id,
        sublabel: 'SPOT-1',
      })

      // 4. Two papers on sheetTwo (ambiguous by sheetId alone, unique with sublabel)
      const cPaperTwoA = await createTestStorageContainer(db, {
        specimenId: specDbs.id,
        unitId: unitUl.id,
      })
      await createTestPaper(db, {
        containerId: cPaperTwoA.id,
        sheetId: sheetTwo.id,
        sublabel: 'S2-A',
      })
      const cPaperTwoB = await createTestStorageContainer(db, {
        specimenId: specDbs.id,
        unitId: unitUl.id,
      })
      await createTestPaper(db, {
        containerId: cPaperTwoB.id,
        sheetId: sheetTwo.id,
        sublabel: 'S2-B',
      })

      // 5. Ambiguous barcode across two cryovial tubes
      const cCryo1 = await createTestStorageContainer(db, {
        specimenId: specDna.id,
        unitId: unitUl.id,
      })
      await createTestCryovialTube(db, {
        containerId: cCryo1.id,
        collectionId: cryoBox.id,
        barcode: 'DUP-CRYO',
        position: 'A01',
      })
      const cCryo2 = await createTestStorageContainer(db, {
        specimenId: specDna.id,
        unitId: unitUl.id,
      })
      await createTestCryovialTube(db, {
        containerId: cCryo2.id,
        collectionId: cryoBox.id,
        barcode: 'DUP-CRYO',
        position: 'A02',
      })

      const res = await integrationFetch('/containers/resolve', {
        actingUser: activeViewerId,
        json: {
          rows: [
            { rowKey: 'r-barcode', identifier: { type: 'barcode', barcode: 'MX-1001' } },
            {
              rowKey: 'r-static-well',
              identifier: { type: 'position', collectionName: 'Plate-A', position: 'b2' },
            },
            { rowKey: 'r-paper-sheet', identifier: { type: 'paper', sheetId: sheetOne.id } },
            {
              rowKey: 'r-paper-sublabel',
              identifier: { type: 'paper', sheetId: sheetTwo.id, sublabel: 'S2-B' },
            },
            {
              rowKey: 'r-paper-ambig',
              identifier: { type: 'paper', sheetId: sheetTwo.id },
            },
            { rowKey: 'r-barcode-ambig', identifier: { type: 'barcode', barcode: 'DUP-CRYO' } },
            { rowKey: 'r-missing', identifier: { type: 'barcode', barcode: 'NO-SUCH-BARCODE' } },
            {
              rowKey: 'r-bad-pos',
              identifier: { type: 'position', collectionName: 'Plate-A', position: 'Z99' },
            },
            {
              rowKey: 'r-dup-container',
              identifier: { type: 'container_id', containerId: cMicronix.id },
            },
            {
              rowKey: 'r-subject',
              identifier: {
                type: 'subject',
                studyShortCode: 'MAL',
                subjectName: 'subj-001',
                specimenTypeName: 'DNA',
                collectionDate: '2026-05-01',
              },
            },
          ],
        },
      })

      expect(res.status).toBe(200)
      const rawBody = await res.json()
      assertNoNullValues(rawBody)
      const body = containersResolveResponseSchema.parse(rawBody)

      expect(body.valid).toBe(false)
      expect(body.summary).toMatchObject({
        total: 10,
        resolved: 5,
        notFound: 2,
        ambiguous: 3, // r-paper-ambig, r-barcode-ambig, r-subject (specDna has 3 containers)
        subjectSpecimens: 4,
        controlSpecimens: 1,
      })

      const byKey = new Map(body.rows.map((r) => [r.rowKey, r]))

      // Micronix barcode resolved with Subject/Study source and duplicate_container warning
      const rBarcode = byKey.get('r-barcode')!
      expect(rBarcode.status).toBe('resolved')
      if (rBarcode.status === 'resolved') {
        expect(rBarcode.match.container.id).toBe(cMicronix.id)
        expect(rBarcode.match.container.containerType).toBe('micronix_tube')
        expect(rBarcode.match.source).toEqual({
          type: 'subject',
          id: subj.id,
          name: 'SUBJ-001',
          study: {
            id: studyRow.id,
            title: 'Malaria Cohort',
            code: 'MAL',
            leadPerson: 'Dr. Lead',
          },
        })
        expect(rBarcode.issues?.map((i) => i.code)).toContain('duplicate_container')
      }

      // Static well resolved via normalized grid position 'b2' -> 'B02', control source & exhausted warning
      const rStatic = byKey.get('r-static-well')!
      expect(rStatic.status).toBe('resolved')
      if (rStatic.status === 'resolved') {
        expect(rStatic.match.container.id).toBe(cStatic.id)
        expect(rStatic.match.container.containerType).toBe('static_well')
        expect(rStatic.match.source).toMatchObject({
          type: 'control',
          id: controlBatchRow.id,
          name: 'CTRL-B1',
          controlType: 'blood',
          targetDensity: 1000,
          targetDensityUnit: 'uL',
          targetDensityUnitId: unitUl.id,
          strainComposition: '3D7 (100%)',
          strains: [{ strainId: strainRow.id, name: '3D7', percentage: 100 }],
        })
        expect(rStatic.issues?.map((i) => i.code)).toContain('container_exhausted')
      }

      // Paper resolved by sheetId alone and by sheetId + sublabel
      const rPaperSheet = byKey.get('r-paper-sheet')!
      expect(rPaperSheet.status).toBe('resolved')
      if (rPaperSheet.status === 'resolved') {
        expect(rPaperSheet.match.container.id).toBe(cPaperSingle.id)
        expect(rPaperSheet.match.container.containerType).toBe('paper')
      }
      const rPaperSub = byKey.get('r-paper-sublabel')!
      expect(rPaperSub.status).toBe('resolved')
      if (rPaperSub.status === 'resolved') {
        expect(rPaperSub.match.container.id).toBe(cPaperTwoB.id)
      }

      // Ambiguous paper sheet and ambiguous cryovial barcode returned per-row, never whole-request error
      const rPaperAmbig = byKey.get('r-paper-ambig')!
      expect(rPaperAmbig.status).toBe('ambiguous')
      if (rPaperAmbig.status === 'ambiguous') {
        expect(rPaperAmbig.totalCandidates).toBe(2)
        expect(rPaperAmbig.candidates.map((c) => c.container.id)).toEqual([
          cPaperTwoA.id,
          cPaperTwoB.id,
        ])
      }

      const rBarcodeAmbig = byKey.get('r-barcode-ambig')!
      expect(rBarcodeAmbig.status).toBe('ambiguous')
      if (rBarcodeAmbig.status === 'ambiguous') {
        expect(rBarcodeAmbig.totalCandidates).toBe(2)
        expect(rBarcodeAmbig.candidates.map((c) => c.container.id)).toEqual([cCryo1.id, cCryo2.id])
      }

      // Not found and invalid position
      const rMissing = byKey.get('r-missing')!
      expect(rMissing.status).toBe('not_found')
      expect(rMissing.issues?.[0]?.code).toBe('not_found')

      const rBadPos = byKey.get('r-bad-pos')!
      expect(rBadPos.status).toBe('not_found')
      expect(rBadPos.issues?.[0]?.code).toBe('invalid_position')
    })

    it('includes latest qPCR results (container match and specimen fallback) when includeQpcr is true', async () => {
      const storageTypeRow = await createTestStorageType(db, { name: 'FreezerQ' })
      const loc = await createTestLocation(db, {
        name: 'FQ1',
        storageTypeId: String(storageTypeRow.id),
        canContainCollections: true,
      })
      const unitUl = await createTestUnit(db, { symbol: 'uL', name: 'uL', category: 'volume' })
      const dnaType = await createTestSpecimenType(db, { name: 'DNA' })
      const studyRow = await createTestStudy(db, { title: 'QStudy', shortCode: 'QS' })
      const subj = await createTestStudySubject(db, { studyId: studyRow.id, name: 'Q-1' })
      const specWithQpcr = await createTestSpecimen(db, dnaType.id, { studySubjectId: subj.id })
      const specNoQpcr = await createTestSpecimen(db, dnaType.id, {
        studySubjectId: subj.id,
        collectionDate: '2026-06-01',
      })
      const plate = await createTestMicronixPlate(db, { name: 'QPlate', locationId: loc.id })

      const cDirect = await createTestStorageContainer(db, {
        specimenId: specWithQpcr.id,
        unitId: unitUl.id,
      })
      await createTestMicronixTube(db, {
        containerId: cDirect.id,
        collectionId: plate.id,
        barcode: 'Q-DIRECT',
        position: 'A01',
      })

      const cSibling = await createTestStorageContainer(db, {
        specimenId: specWithQpcr.id,
        unitId: unitUl.id,
      })
      await createTestMicronixTube(db, {
        containerId: cSibling.id,
        collectionId: plate.id,
        barcode: 'Q-SIBLING',
        position: 'A02',
      })

      const cNone = await createTestStorageContainer(db, {
        specimenId: specNoQpcr.id,
        unitId: unitUl.id,
      })
      await createTestMicronixTube(db, {
        containerId: cNone.id,
        collectionId: plate.id,
        barcode: 'Q-NONE',
        position: 'A03',
      })

      const [exp] = await db
        .insert(qpcrExperiment)
        .values({ name: 'Exp1', templateFormat: 'biorad', status: 'results_uploaded' })
        .returning()
      await db.insert(qpcrExperimentWell).values({
        qpcrExperimentId: exp!.id,
        wellPosition: 'A01',
        storageContainerId: cDirect.id,
        specimenId: specWithQpcr.id,
      })
      const [run1] = await db
        .insert(qpcrRun)
        .values({
          qpcrExperimentId: exp!.id,
          instrumentType: 'Biorad_CFX',
          created: '2026-06-01 10:00:00',
        })
        .returning()
      const [run2] = await db
        .insert(qpcrRun)
        .values({
          qpcrExperimentId: exp!.id,
          instrumentType: 'Biorad_CFX',
          created: '2026-06-02 10:00:00',
        })
        .returning()
      await db.insert(qpcrWellResult).values([
        { qpcrRunId: run1!.id, wellPosition: 'A01', targetName: 'varATS', cq: 31.2, quantity: 10 },
        {
          qpcrRunId: run2!.id,
          wellPosition: 'A01',
          targetName: 'varATS',
          cq: 24.5,
          quantity: 500,
          ampStatus: 'AMP',
        },
        {
          qpcrRunId: run2!.id,
          wellPosition: 'A01',
          targetName: 'Pf18S',
          cq: 22.1,
          quantity: 900,
          ampStatus: 'AMP',
        },
      ])

      const res = await integrationFetch('/containers/resolve', {
        actingUser: activeViewerId,
        json: {
          includeQpcr: true,
          rows: [
            { rowKey: 'direct', identifier: { type: 'barcode', barcode: 'Q-DIRECT' } },
            { rowKey: 'sibling', identifier: { type: 'barcode', barcode: 'Q-SIBLING' } },
            { rowKey: 'none', identifier: { type: 'barcode', barcode: 'Q-NONE' } },
          ],
        },
      })
      expect(res.status).toBe(200)
      const body = containersResolveResponseSchema.parse(await res.json())
      expect(body.valid).toBe(true)

      const byKey = new Map(body.rows.map((r) => [r.rowKey, r]))
      const direct = byKey.get('direct')!
      const sibling = byKey.get('sibling')!
      const none = byKey.get('none')!

      if (direct.status === 'resolved') {
        expect(direct.match.latestQpcr).toEqual({
          matchedBy: 'container',
          qpcrExperimentId: exp!.id,
          qpcrRunId: run2!.id,
          qpcrRunCreated: '2026-06-02 10:00:00',
          wellPosition: 'A01',
          // Deterministically sorted by targetName ('Pf18S' before 'varATS')
          results: [
            { targetName: 'Pf18S', cq: 22.1, quantity: 900, ampStatus: 'AMP' },
            { targetName: 'varATS', cq: 24.5, quantity: 500, ampStatus: 'AMP' },
          ],
        })
      }
      if (sibling.status === 'resolved') {
        expect(sibling.match.latestQpcr?.matchedBy).toBe('specimen')
        expect(sibling.match.latestQpcr?.qpcrRunId).toBe(run2!.id)
      }
      if (none.status === 'resolved') {
        expect(none.match.latestQpcr).toBeUndefined()
        expect(none.issues?.map((i) => i.code)).toContain('no_qpcr_result')
      }
    })

    it('handles >20 candidate truncation, same-name plate/box disambiguation, null paper sublabel, and orphan records without 500', async () => {
      const storageTypeRow = await createTestStorageType(db, { name: 'FreezerEdge' })
      const loc = await createTestLocation(db, {
        name: 'FEdge',
        storageTypeId: String(storageTypeRow.id),
        canContainCollections: true,
      })
      const unitUl = await createTestUnit(db, { symbol: 'uL', name: 'uL', category: 'volume' })
      const dnaType = await createTestSpecimenType(db, { name: 'DNA' })
      const studyRow = await createTestStudy(db, { title: 'Edge Study', shortCode: 'EDGE' })
      const subj = await createTestStudySubject(db, { studyId: studyRow.id, name: 'E-1' })
      const spec = await createTestSpecimen(db, dnaType.id, { studySubjectId: subj.id })

      // 1. Plate and cryovial box sharing the same name "SHARED-01" at A01
      const sharedPlate = await createTestMicronixPlate(db, { name: 'SHARED-01', locationId: loc.id })
      const sharedBox = await createTestCryovialBox(db, { name: 'SHARED-01', locationId: loc.id })
      const cPlate = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unitUl.id })
      await createTestStaticWell(db, { containerId: cPlate.id, collectionId: sharedPlate.id, position: 'A01' })
      const cBox = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unitUl.id })
      await createTestCryovialTube(db, {
        containerId: cBox.id,
        collectionId: sharedBox.id,
        barcode: 'CRYO-SHARED',
        position: 'A01',
      })

      // 2. Paper with sublabel: null on its sheet
      const paperBox = await createTestBox(db, { name: 'EdgePaperBox', locationId: loc.id })
      const nullSublabelSheet = await createTestSheet(db, { name: 'NullSublabelSheet', boxId: paperBox.id })
      const cNullPaper = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unitUl.id })
      await createTestPaper(db, { containerId: cNullPaper.id, sheetId: nullSublabelSheet.id, sublabel: null })

      // 3. 22 cryovial tubes sharing barcode 'MANY-DUP' (> MAX_RESOLVE_CANDIDATES = 20)
      const manyBox = await createTestCryovialBox(db, { name: 'ManyBox', locationId: loc.id })
      for (let i = 0; i < 22; i++) {
        const c = await createTestStorageContainer(db, { specimenId: spec.id, unitId: unitUl.id })
        await createTestCryovialTube(db, {
          containerId: c.id,
          collectionId: manyBox.id,
          barcode: 'MANY-DUP',
        })
      }

      // 4. Orphan storage_container (missing specimen) + orphan subtype row in barcode lookup
      const cGoodWithOrphanDup = await createTestStorageContainer(db, {
        specimenId: spec.id,
        unitId: unitUl.id,
      })
      await createTestCryovialTube(db, {
        containerId: cGoodWithOrphanDup.id,
        collectionId: manyBox.id,
        barcode: 'ORPHAN-PAIR',
      })
      withForeignKeysDisabled(sqlite, () => {
        sqlite.exec(
          `INSERT INTO storage_container (id, specimen_id, unit_id, total_quantity, remaining_quantity) VALUES (999001, 999999, ${unitUl.id}, 1, 1)`,
        )
        sqlite.exec(
          `INSERT INTO cryovial_tube (id, collection_id, barcode) VALUES (999001, ${manyBox.id}, 'ORPHAN-PAIR')`,
        )
      })

      const res = await integrationFetch('/containers/resolve', {
        actingUser: activeViewerId,
        json: {
          rows: [
            { rowKey: 'pos-ambig', identifier: { type: 'position', collectionName: 'SHARED-01', position: 'A01' } },
            {
              rowKey: 'pos-plate',
              identifier: {
                type: 'position',
                collectionName: 'SHARED-01',
                collectionType: 'micronix_plate',
                position: 'A01',
              },
            },
            {
              rowKey: 'pos-box',
              identifier: {
                type: 'position',
                collectionName: 'SHARED-01',
                collectionType: 'cryovial_box',
                position: 'A01',
              },
            },
            { rowKey: 'paper-null', identifier: { type: 'paper', sheetId: nullSublabelSheet.id } },
            { rowKey: 'many-dup', identifier: { type: 'barcode', barcode: 'MANY-DUP' } },
            { rowKey: 'orphan-direct', identifier: { type: 'container_id', containerId: 999001 } },
            { rowKey: 'orphan-pair', identifier: { type: 'barcode', barcode: 'ORPHAN-PAIR' } },
          ],
        },
      })
      expect(res.status).toBe(200)
      const rawBody = await res.json()
      assertNoNullValues(rawBody)
      const body = containersResolveResponseSchema.parse(rawBody)
      const byKey = new Map(body.rows.map((r) => [r.rowKey, r]))

      expect(byKey.get('pos-ambig')?.status).toBe('ambiguous')
      const posPlate = byKey.get('pos-plate')!
      expect(posPlate.status).toBe('resolved')
      if (posPlate.status === 'resolved') expect(posPlate.match.container.id).toBe(cPlate.id)

      const posBox = byKey.get('pos-box')!
      expect(posBox.status).toBe('resolved')
      if (posBox.status === 'resolved') expect(posBox.match.container.id).toBe(cBox.id)

      const paperNull = byKey.get('paper-null')!
      expect(paperNull.status).toBe('resolved')
      if (paperNull.status === 'resolved') expect(paperNull.match.container.id).toBe(cNullPaper.id)

      const manyDup = byKey.get('many-dup')!
      expect(manyDup.status).toBe('ambiguous')
      if (manyDup.status === 'ambiguous') {
        expect(manyDup.candidates).toHaveLength(MAX_RESOLVE_CANDIDATES)
        expect(manyDup.totalCandidates).toBe(22)
      }

      // Orphan container is treated as not_found (no 500); ORPHAN-PAIR resolves cleanly to the 1 valid container
      expect(byKey.get('orphan-direct')?.status).toBe('not_found')
      const orphanPair = byKey.get('orphan-pair')!
      expect(orphanPair.status).toBe('resolved')
      if (orphanPair.status === 'resolved') {
        expect(orphanPair.match.container.id).toBe(cGoodWithOrphanDup.id)
      }
    })

    it('resolves Archived containers by barcode, container_id, and subject with archive metadata, omitted collection, and container_archived warning while position and paper sheet lookups miss them', async () => {
      const storageTypeRow = await createTestStorageType(db, { name: 'FreezerArch' })
      const loc = await createTestLocation(db, {
        name: 'FArch',
        storageTypeId: String(storageTypeRow.id),
        canContainCollections: true,
      })
      const unitUl = await createTestUnit(db, { symbol: 'uL', name: 'uL', category: 'volume' })
      const dnaType = await createTestSpecimenType(db, { name: 'DNA' })
      const dbsType = await createTestSpecimenType(db, { name: 'DBS' })
      const studyRow = await createTestStudy(db, { title: 'Archive Study', shortCode: 'ARCH' })
      const subj = await createTestStudySubject(db, { studyId: studyRow.id, name: 'ARCH-SUBJ-1' })
      const specShipped = await createTestSpecimen(db, dnaType.id, {
        studySubjectId: subj.id,
        collectionDate: '2026-07-01',
      })
      const specConsumed = await createTestSpecimen(db, dnaType.id, {
        studySubjectId: subj.id,
        collectionDate: '2026-07-02',
      })
      const specPaper = await createTestSpecimen(db, dbsType.id, {
        studySubjectId: subj.id,
        collectionDate: '2026-07-03',
      })

      const plate = await createTestMicronixPlate(db, { name: 'ArchPlate-1', locationId: loc.id })
      const paperBox = await createTestBox(db, { name: 'ArchPaperBox', locationId: loc.id })
      const formerSheet = await createTestSheet(db, { name: 'ArchSheet-1', boxId: paperBox.id })

      // 1. Archived micronix tube with remaining quantity > 0 (only container_archived, not container_exhausted)
      const archivedMicronix = await createTestArchivedContainer(db, {
        containerType: 'micronix_tube',
        barcode: 'MX-ARCH-1',
        specimenId: specShipped.id,
        unitId: unitUl.id,
        remainingQuantity: 5,
        archivedAt: '2026-11-28 15:30:00',
        archivedBy: activeMemberId,
        archiveReason: 'shipped',
        lastPlacement: {
          collectionType: 'micronix_plate',
          collectionId: plate.id,
          collectionName: plate.name,
          position: 'C04',
          locationPath: 'FArch',
        },
      })

      // 2. Archived cryovial tube with remaining quantity = 0 (both container_archived and container_exhausted)
      const archivedExhausted = await createTestArchivedContainer(db, {
        containerType: 'cryovial_tube',
        barcode: 'CV-ARCH-0',
        specimenId: specConsumed.id,
        unitId: unitUl.id,
        remainingQuantity: 0,
        archivedAt: '2026-11-28 16:00:00',
        archivedBy: activeAdminId,
        archiveReason: 'consumed',
        lastPlacement: {
          collectionType: 'cryovial_box',
          collectionName: 'Deleted-Box',
          position: 'A01',
        },
      })

      // 3. Archived paper container formerly on formerSheet
      const archivedPaper = await createTestArchivedContainer(db, {
        containerType: 'paper',
        sublabel: 'SPOT-ARCH',
        specimenId: specPaper.id,
        unitId: unitUl.id,
        remainingQuantity: 1,
        archivedAt: '2026-11-28 17:00:00',
        lastPlacement: {
          collectionType: 'sheet',
          collectionId: formerSheet.id,
          collectionName: formerSheet.name,
          locationPath: 'FArch',
        },
      })

      // Batch 1: all rows resolve (warnings must keep valid = true)
      const resolveRes = await integrationFetch('/containers/resolve', {
        actingUser: activeViewerId,
        json: {
          rows: [
            { rowKey: 'by-barcode', identifier: { type: 'barcode', barcode: 'MX-ARCH-1' } },
            {
              rowKey: 'by-id-exhausted',
              identifier: { type: 'container_id', containerId: archivedExhausted.id },
            },
            {
              rowKey: 'by-subject',
              identifier: {
                type: 'subject',
                studyShortCode: 'ARCH',
                subjectName: 'ARCH-SUBJ-1',
                specimenTypeName: 'DBS',
                collectionDate: '2026-07-03',
              },
            },
          ],
        },
      })

      expect(resolveRes.status).toBe(200)
      const rawResolve = await resolveRes.json()
      assertNoNullValues(rawResolve)
      const resolveBody = containersResolveResponseSchema.parse(rawResolve)

      expect(resolveBody.valid).toBe(true)
      expect(resolveBody.summary).toEqual({
        total: 3,
        resolved: 3,
        notFound: 0,
        ambiguous: 0,
        subjectSpecimens: 3,
        controlSpecimens: 0,
        // by-barcode: container_archived (1)
        // by-id-exhausted: container_exhausted + container_archived (2)
        // by-subject: container_archived (1)
        warnings: 4,
      })

      const byKey = new Map(resolveBody.rows.map((r) => [r.rowKey, r]))

      const rBarcode = byKey.get('by-barcode')!
      expect(rBarcode.status).toBe('resolved')
      if (rBarcode.status === 'resolved') {
        expect(rBarcode.match.container.id).toBe(archivedMicronix.id)
        expect(rBarcode.match.container.containerType).toBe('micronix_tube')
        expect(rBarcode.match.container.archivedAt).toBe('2026-11-28 15:30:00')
        expect(rBarcode.match.container.archiveReason).toBe('shipped')
        expect(rBarcode.match.container.archivedByUser).toEqual({
          id: activeMemberId,
          name: 'Mina Member',
        })
        expect(rBarcode.match.container.lastPlacement).toEqual({
          collectionType: 'micronix_plate',
          collectionId: plate.id,
          collectionName: 'ArchPlate-1',
          position: 'C04',
          locationPath: 'FArch',
        })
        expect('collection' in rBarcode.match.container).toBe(false)
        expect('location' in rBarcode.match.container).toBe(false)
        expect(rBarcode.issues).toEqual([
          {
            code: 'container_archived',
            message: `Container ${archivedMicronix.id} is archived.`,
            rowIndex: 0,
            storageContainerId: archivedMicronix.id,
          },
        ])
      }

      const rExhausted = byKey.get('by-id-exhausted')!
      expect(rExhausted.status).toBe('resolved')
      if (rExhausted.status === 'resolved') {
        expect(rExhausted.match.container.id).toBe(archivedExhausted.id)
        expect(rExhausted.match.container.archivedAt).toBe('2026-11-28 16:00:00')
        expect(rExhausted.match.container.archiveReason).toBe('consumed')
        expect(rExhausted.match.container.archivedByUser).toEqual({
          id: activeAdminId,
          name: 'Ada Admin',
        })
        expect(rExhausted.match.container.lastPlacement).toEqual({
          collectionType: 'cryovial_box',
          collectionName: 'Deleted-Box',
          position: 'A01',
        })
        expect('collection' in rExhausted.match.container).toBe(false)
        expect(rExhausted.issues?.map((i) => i.code)).toEqual([
          'container_exhausted',
          'container_archived',
        ])
      }

      const rSubject = byKey.get('by-subject')!
      expect(rSubject.status).toBe('resolved')
      if (rSubject.status === 'resolved') {
        expect(rSubject.match.container.id).toBe(archivedPaper.id)
        expect(rSubject.match.container.containerType).toBe('paper')
        expect(rSubject.match.container.archivedAt).toBe('2026-11-28 17:00:00')
        expect('collection' in rSubject.match.container).toBe(false)
        expect(rSubject.issues?.map((i) => i.code)).toEqual(['container_archived'])
      }

      // Batch 2: position and paper sheet lookups naturally do not match Archived containers
      const missRes = await integrationFetch('/containers/resolve', {
        actingUser: activeViewerId,
        json: {
          rows: [
            {
              rowKey: 'former-position',
              identifier: { type: 'position', collectionName: plate.name, position: 'C04' },
            },
            {
              rowKey: 'former-sheet',
              identifier: { type: 'paper', sheetId: formerSheet.id },
            },
            {
              rowKey: 'by-archived-id',
              identifier: { type: 'container_id', containerId: archivedMicronix.id },
            },
          ],
        },
      })
      expect(missRes.status).toBe(200)
      const rawMiss = await missRes.json()
      assertNoNullValues(rawMiss)
      const missBody = containersResolveResponseSchema.parse(rawMiss)
      const missByKey = new Map(missBody.rows.map((r) => [r.rowKey, r]))

      expect(missByKey.get('former-position')?.status).toBe('not_found')
      expect(missByKey.get('former-sheet')?.status).toBe('not_found')
      const byId = missByKey.get('by-archived-id')!
      expect(byId.status).toBe('resolved')
      if (byId.status === 'resolved') {
        expect(byId.match.container.id).toBe(archivedMicronix.id)
        expect(byId.issues?.map((i) => i.code)).toEqual(['container_archived'])
      }

      // Provenance lookup also returns archived container metadata with omitted collection
      const provRes = await integrationFetch('/provenance/lookup', {
        actingUser: activeViewerId,
        json: { containerIds: [archivedMicronix.id] },
      })
      expect(provRes.status).toBe(200)
      const rawProv = await provRes.json()
      assertNoNullValues(rawProv)
      const provBody = provenanceLookupResponseSchema.parse(rawProv)
      expect(provBody.containers).toHaveLength(1)
      expect(provBody.containers[0]!.container.archivedAt).toBe('2026-11-28 15:30:00')
      expect(provBody.containers[0]!.container.archiveReason).toBe('shipped')
      expect('collection' in provBody.containers[0]!.container).toBe(false)
    })
  })

  describe('POST /api/integrations/v1/provenance/lookup', () => {
    it('returns studies, subjects, specimens, and containers with parents, current names, containerIds, and follows Subject merges', async () => {
      const storageTypeRow = await createTestStorageType(db, { name: 'FreezerP' })
      const loc = await createTestLocation(db, {
        name: 'FP1',
        storageTypeId: String(storageTypeRow.id),
        canContainCollections: true,
      })
      const unitUl = await createTestUnit(db, { symbol: 'uL', name: 'uL', category: 'volume' })
      const dnaType = await createTestSpecimenType(db, { name: 'DNA' })
      const plate = await createTestMicronixPlate(db, { name: 'PPlate', locationId: loc.id })

      const studyRow = await createTestStudy(db, {
        title: 'Provenance Study',
        shortCode: 'PROV',
        leadPerson: 'Dr. Prov',
      })
      const targetSubject = await createTestStudySubject(db, {
        studyId: studyRow.id,
        name: 'SUBJ-TARGET',
      })
      const sourceSubject = await createTestStudySubject(db, {
        studyId: studyRow.id,
        name: 'SUBJ-SOURCE',
      })

      // Same specimenType + collectionDate so merging sourceSubject into targetSubject deletes
      // sourceSpec and repoints cSource to targetSpec!
      const targetSpec = await createTestSpecimen(db, dnaType.id, {
        studySubjectId: targetSubject.id,
        collectionDate: '2026-03-01',
      })
      const sourceSpec = await createTestSpecimen(db, dnaType.id, {
        studySubjectId: sourceSubject.id,
        collectionDate: '2026-03-01',
      })

      const cTarget = await createTestStorageContainer(db, {
        specimenId: targetSpec.id,
        unitId: unitUl.id,
      })
      await createTestMicronixTube(db, {
        containerId: cTarget.id,
        collectionId: plate.id,
        barcode: 'PROV-T1',
        position: 'A01',
      })

      const cSource = await createTestStorageContainer(db, {
        specimenId: sourceSpec.id,
        unitId: unitUl.id,
      })
      await createTestMicronixTube(db, {
        containerId: cSource.id,
        collectionId: plate.id,
        barcode: 'PROV-S1',
        position: 'A02',
      })

      // Control specimen & container
      const controlDef = await createTestControlDefinition(db, {
        name: 'Neg Control',
        controlType: 'negative',
      })
      const controlBatchRow = await createTestControlBatch(db, controlDef.id, {
        name: 'NEG-B1',
      })
      const controlSpec = await createTestSpecimen(db, dnaType.id, {
        controlBatchId: controlBatchRow.id,
      })
      const cControl = await createTestStorageContainer(db, {
        specimenId: controlSpec.id,
        unitId: unitUl.id,
      })
      await createTestStaticWell(db, {
        containerId: cControl.id,
        collectionId: plate.id,
        position: 'H12',
      })

      // Perform a real Subject merge!
      await mergeSubjects(db, targetSubject.id, sourceSubject.id, activeMemberId)

      const res = await integrationFetch('/provenance/lookup', {
        actingUser: activeViewerId,
        json: {
          studyIds: [studyRow.id, 999999],
          studySubjectIds: [sourceSubject.id, targetSubject.id, 888888],
          specimenIds: [sourceSpec.id, targetSpec.id, controlSpec.id, 777777],
          containerIds: [cSource.id, cTarget.id, cControl.id, 666666],
        },
      })

      expect(res.status).toBe(200)
      const rawBody = await res.json()
      assertNoNullValues(rawBody)
      const body = provenanceLookupResponseSchema.parse(rawBody)

      // Missing and deleted-by-merge ids are omitted, never an error
      expect(body.studies).toEqual([
        {
          id: studyRow.id,
          shortCode: 'PROV',
          title: 'Provenance Study',
          leadPerson: 'Dr. Prov',
        },
      ])

      // Surviving Subject lists BOTH cTarget and repointed cSource in containerIds
      expect(body.studySubjects).toEqual([
        {
          id: targetSubject.id,
          studyId: studyRow.id,
          studyShortCode: 'PROV',
          studyTitle: 'Provenance Study',
          name: 'SUBJ-TARGET',
          containerIds: [cTarget.id, cSource.id].sort((a, b) => a - b),
        },
      ])

      // sourceSpec was deleted by merge; targetSpec lists both containers; controlSpec lists cControl
      expect(body.specimens.map((s) => s.id)).toEqual(
        [targetSpec.id, controlSpec.id].sort((a, b) => a - b),
      )
      const foundTargetSpec = body.specimens.find((s) => s.id === targetSpec.id)!
      expect(foundTargetSpec.studySubjectId).toBe(targetSubject.id)
      expect(foundTargetSpec.studyId).toBe(studyRow.id)
      expect(foundTargetSpec.containerIds).toEqual([cTarget.id, cSource.id].sort((a, b) => a - b))
      expect(foundTargetSpec.source).toMatchObject({
        type: 'subject',
        id: targetSubject.id,
        name: 'SUBJ-TARGET',
        study: { id: studyRow.id, code: 'PROV', title: 'Provenance Study' },
      })

      const foundControlSpec = body.specimens.find((s) => s.id === controlSpec.id)!
      expect(foundControlSpec.controlBatchId).toBe(controlBatchRow.id)
      expect(foundControlSpec.studySubjectId).toBeUndefined()
      expect(foundControlSpec.containerIds).toEqual([cControl.id])
      expect(foundControlSpec.source).toMatchObject({
        type: 'control',
        id: controlBatchRow.id,
        name: 'NEG-B1',
        controlType: 'negative',
      })

      // cSource still exists and now points to targetSpec and targetSubject!
      const foundSourceContainer = body.containers.find((c) => c.id === cSource.id)!
      expect(foundSourceContainer.specimenId).toBe(targetSpec.id)
      expect(foundSourceContainer.studySubjectId).toBe(targetSubject.id)
      expect(foundSourceContainer.studyId).toBe(studyRow.id)
      expect(foundSourceContainer.source).toMatchObject({
        type: 'subject',
        id: targetSubject.id,
        name: 'SUBJ-TARGET',
      })

      const foundControlContainer = body.containers.find((c) => c.id === cControl.id)!
      expect(foundControlContainer.controlBatchId).toBe(controlBatchRow.id)
      expect(foundControlContainer.container.containerType).toBe('static_well')
    })

    it('rejects oversized id arrays and unknown sequencing fields with 400 VALIDATION_ERROR', async () => {
      const oversized = await integrationFetch('/provenance/lookup', {
        actingUser: activeViewerId,
        json: {
          containerIds: Array.from({ length: 1001 }, (_, i) => i + 1),
        },
      })
      expect(oversized.status).toBe(400)
      expect(await oversized.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' })

      const unknownSeqKey = await integrationFetch('/provenance/lookup', {
        actingUser: activeViewerId,
        json: {
          librarySampleIds: [1],
        },
      })
      expect(unknownSeqKey.status).toBe(400)
      expect(await unknownSeqKey.json()).toMatchObject({ errorCode: 'VALIDATION_ERROR' })
    })

    it('gracefully omits orphan subjects, orphan containers, and invalid control sources without 500', async () => {
      const unitUl = await createTestUnit(db, { symbol: 'uL', name: 'uL', category: 'volume' })
      const dnaType = await createTestSpecimenType(db, { name: 'DNA' })

      withForeignKeysDisabled(sqlite, () => {
        // Orphan subject referencing nonexistent study
        sqlite.exec(
          `INSERT INTO study_subject (id, study_id, name, created, last_updated) VALUES (888001, 999999, 'ORPHAN-SUBJ', '2026-01-01 00:00:00', '2026-01-01 00:00:00')`,
        )
        // Orphan control_batch referencing nonexistent control_definition + specimen pointing to it
        sqlite.exec(
          `INSERT INTO control_batch (id, control_definition_id, name) VALUES (888002, 999999, 'ORPHAN-CTRL')`,
        )
        sqlite.exec(
          `INSERT INTO specimen (id, control_batch_id, specimen_type_id) VALUES (888003, 888002, ${dnaType.id})`,
        )
        // Orphan container referencing nonexistent specimen
        sqlite.exec(
          `INSERT INTO storage_container (id, specimen_id, unit_id, total_quantity, remaining_quantity) VALUES (888004, 999999, ${unitUl.id}, 1, 1)`,
        )
      })

      const res = await integrationFetch('/provenance/lookup', {
        actingUser: activeViewerId,
        json: {
          studySubjectIds: [888001],
          specimenIds: [888003],
          containerIds: [888004],
        },
      })
      expect(res.status).toBe(200)
      const rawBody = await res.json()
      assertNoNullValues(rawBody)
      const body = provenanceLookupResponseSchema.parse(rawBody)

      expect(body.studySubjects).toEqual([])
      expect(body.containers).toEqual([])
      expect(body.specimens).toEqual([
        {
          id: 888003,
          specimenTypeId: dnaType.id,
          specimenTypeName: 'DNA',
          controlBatchId: 888002,
          containerIds: [],
        },
      ])
    })

    it('returns structured positive-control strains, legacy id-only strains, and propertiesError on both resolve and provenance/lookup', async () => {
      const storageTypeRow = await createTestStorageType(db, { name: 'Freezer' })
      const loc = await createTestLocation(db, {
        name: 'Ctrl Freezer',
        storageTypeId: String(storageTypeRow.id),
        canContainCollections: true,
      })
      const plate = await createTestMicronixPlate(db, { name: 'CTRL-PLATE', locationId: loc.id })
      const unitP = await createTestUnit(db, { symbol: 'p/uL', name: 'parasites/uL', category: 'concentration' })
      const ctrlSpecType = await createTestSpecimenType(db, { name: 'Control Blood' })

      const strain3d7 = await createTestStrain(db, { name: '3D7' })
      const strainDd2 = await createTestStrain(db, { name: 'Dd2' })

      const mixDef = await createTestControlDefinition(db, {
        name: '3D7+Dd2 5k',
        controlType: 'blood',
        properties: {
          strains: [
            { id: strain3d7.id, name: '3D7', percentage: 60 },
            { id: strainDd2.id, name: 'Dd2', percentage: 40 },
          ],
          targetDensity: 5000,
          targetDensityUnitId: unitP.id,
        },
      })
      const legacyDef = await createTestControlDefinition(db, {
        name: 'Legacy IDs Only',
        controlType: 'blood',
        properties: { strains: [strain3d7.id, strainDd2.id] },
      })
      const negDef = await createTestControlDefinition(db, {
        name: 'Neg Control',
        controlType: 'negative',
      })
      const corruptDef = await createTestControlDefinition(db, {
        name: 'Corrupt Control',
        controlType: 'blood',
      })
      sqlite.query('UPDATE control_definition SET properties = ? WHERE id = ?').run('{corrupt-json', corruptDef.id)

      const mixBatch = await createTestControlBatch(db, mixDef.id, { name: 'MIX-B1' })
      const legacyBatch = await createTestControlBatch(db, legacyDef.id, { name: 'LEG-B1' })
      const negBatch = await createTestControlBatch(db, negDef.id, { name: 'NEG-B1' })
      const corruptBatch = await createTestControlBatch(db, corruptDef.id, { name: 'BAD-B1' })

      const mixSpec = await createTestSpecimen(db, ctrlSpecType.id, { controlBatchId: mixBatch.id })
      const legacySpec = await createTestSpecimen(db, ctrlSpecType.id, { controlBatchId: legacyBatch.id })
      const negSpec = await createTestSpecimen(db, ctrlSpecType.id, { controlBatchId: negBatch.id })
      const corruptSpec = await createTestSpecimen(db, ctrlSpecType.id, { controlBatchId: corruptBatch.id })

      const cMix = await createTestStorageContainer(db, { specimenId: mixSpec.id, unitId: unitP.id })
      const cLegacy = await createTestStorageContainer(db, { specimenId: legacySpec.id, unitId: unitP.id })
      const cNeg = await createTestStorageContainer(db, { specimenId: negSpec.id, unitId: unitP.id })
      const cCorrupt = await createTestStorageContainer(db, { specimenId: corruptSpec.id, unitId: unitP.id })

      await createTestStaticWell(db, { containerId: cMix.id, collectionId: plate.id, position: 'A01' })
      await createTestStaticWell(db, { containerId: cLegacy.id, collectionId: plate.id, position: 'A02' })
      await createTestStaticWell(db, { containerId: cNeg.id, collectionId: plate.id, position: 'A03' })
      await createTestStaticWell(db, { containerId: cCorrupt.id, collectionId: plate.id, position: 'A04' })

      // 1. Check POST /api/integrations/v1/containers/resolve
      const resolveRes = await integrationFetch('/containers/resolve', {
        actingUser: activeViewerId,
        json: {
          rows: [
            { rowKey: 'mix', identifier: { type: 'container_id', containerId: cMix.id } },
            { rowKey: 'legacy', identifier: { type: 'container_id', containerId: cLegacy.id } },
            { rowKey: 'neg', identifier: { type: 'container_id', containerId: cNeg.id } },
            { rowKey: 'corrupt', identifier: { type: 'container_id', containerId: cCorrupt.id } },
          ],
        },
      })
      expect(resolveRes.status).toBe(200)
      const resolveRaw = await resolveRes.json()
      assertNoNullValues(resolveRaw)
      const resolvedBody = containersResolveResponseSchema.parse(resolveRaw)
      expect(resolvedBody.valid).toBe(true)

      const rowByKey = new Map(resolvedBody.rows.map((r) => [r.rowKey, r]))

      const rMix = rowByKey.get('mix')!
      expect(rMix.status).toBe('resolved')
      if (rMix.status === 'resolved') {
        expect(rMix.match.source).toEqual({
          type: 'control',
          id: mixBatch.id,
          name: 'MIX-B1',
          controlType: 'blood',
          definitionName: '3D7+Dd2 5k',
          definition: { id: mixDef.id, name: '3D7+Dd2 5k' },
          targetDensity: 5000,
          targetDensityUnit: 'p/uL',
          targetDensityUnitId: unitP.id,
          strainComposition: '3D7 (60%); Dd2 (40%)',
          strains: [
            { strainId: strain3d7.id, name: '3D7', percentage: 60 },
            { strainId: strainDd2.id, name: 'Dd2', percentage: 40 },
          ],
        })
      }

      const rLegacy = rowByKey.get('legacy')!
      expect(rLegacy.status).toBe('resolved')
      if (rLegacy.status === 'resolved') {
        expect(rLegacy.match.source).toEqual({
          type: 'control',
          id: legacyBatch.id,
          name: 'LEG-B1',
          controlType: 'blood',
          definitionName: 'Legacy IDs Only',
          definition: { id: legacyDef.id, name: 'Legacy IDs Only' },
          strainComposition: '3D7; Dd2',
          strains: [
            { strainId: strain3d7.id, name: '3D7' },
            { strainId: strainDd2.id, name: 'Dd2' },
          ],
        })
      }

      const rNeg = rowByKey.get('neg')!
      expect(rNeg.status).toBe('resolved')
      if (rNeg.status === 'resolved') {
        expect(rNeg.match.source).toEqual({
          type: 'control',
          id: negBatch.id,
          name: 'NEG-B1',
          controlType: 'negative',
          definitionName: 'Neg Control',
          definition: { id: negDef.id, name: 'Neg Control' },
        })
      }

      const rCorrupt = rowByKey.get('corrupt')!
      expect(rCorrupt.status).toBe('resolved')
      if (rCorrupt.status === 'resolved') {
        expect(rCorrupt.match.source).toMatchObject({
          type: 'control',
          id: corruptBatch.id,
          name: 'BAD-B1',
          controlType: 'blood',
          propertiesError: 'Invalid control properties JSON',
        })
        if (rCorrupt.match.source?.type === 'control') {
          expect(rCorrupt.match.source.strains).toBeUndefined()
          expect(rCorrupt.match.source.strainComposition).toBeUndefined()
        }
      }

      // 2. Rename a strain in SampleDB and verify POST /api/integrations/v1/provenance/lookup reflects it
      sqlite.query('UPDATE strain SET name = ? WHERE id = ?').run('3D7-Refreshed', strain3d7.id)

      const provRes = await integrationFetch('/provenance/lookup', {
        actingUser: activeViewerId,
        json: {
          specimenIds: [mixSpec.id, legacySpec.id, corruptSpec.id],
          containerIds: [cMix.id, cLegacy.id, cCorrupt.id],
        },
      })
      expect(provRes.status).toBe(200)
      const provRaw = await provRes.json()
      assertNoNullValues(provRaw)
      const provBody = provenanceLookupResponseSchema.parse(provRaw)

      const mixContainer = provBody.containers.find((c) => c.id === cMix.id)!
      expect(mixContainer.source).toMatchObject({
        type: 'control',
        id: mixBatch.id,
        targetDensity: 5000,
        targetDensityUnit: 'p/uL',
        targetDensityUnitId: unitP.id,
        strainComposition: '3D7-Refreshed (60%); Dd2 (40%)',
        strains: [
          { strainId: strain3d7.id, name: '3D7-Refreshed', percentage: 60 },
          { strainId: strainDd2.id, name: 'Dd2', percentage: 40 },
        ],
      })

      const mixSpecProv = provBody.specimens.find((s) => s.id === mixSpec.id)!
      expect(mixSpecProv.source).toEqual(mixContainer.source)

      const legacyContainer = provBody.containers.find((c) => c.id === cLegacy.id)!
      expect(legacyContainer.source).toMatchObject({
        type: 'control',
        id: legacyBatch.id,
        strainComposition: '3D7-Refreshed; Dd2',
        strains: [
          { strainId: strain3d7.id, name: '3D7-Refreshed' },
          { strainId: strainDd2.id, name: 'Dd2' },
        ],
      })

      const corruptContainer = provBody.containers.find((c) => c.id === cCorrupt.id)!
      expect(corruptContainer.source).toMatchObject({
        type: 'control',
        id: corruptBatch.id,
        propertiesError: 'Invalid control properties JSON',
      })
      const corruptSpecProv = provBody.specimens.find((s) => s.id === corruptSpec.id)!
      expect(corruptSpecProv.source).toEqual(corruptContainer.source)
    })
  })
})
