import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { asc, eq } from 'drizzle-orm'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database } from '../../../db/client'
import { activityEvents, activityEventTargets, connectedApps, errorLogs } from '../../../db/schema'
import { cleanupTestDatabase, setupTestDatabase } from '../../../__tests__/helpers/db-setup'
import {
  createAuthenticatedSession,
  createTestUser,
  setupPasswordRequirements,
  setupSessionSettings,
} from '../../../__tests__/helpers/auth-helpers'
import { createTestConnectedApp } from '../../../__tests__/helpers/mcp-test-client'
import { setRequestDatabase } from '../../db-context'
import { handleRouteError } from '../../error-handler'
import { setConnectedAppsSettings } from '../../settings'
import { requestContextMiddleware } from '../../../middleware/request-context'
import { activityGuardMiddleware } from '../guard'
import { createAuthRoutes } from '../../../routes/auth'
import { createOAuthRoutes } from '../../../routes/oauth'
import { createTransferRoutes } from '../../../routes/transfers'
import { refreshConnectedAppToken } from '../../oauth/oauth-service'
import {
  createDownloadTransfer,
  createUploadTransfer,
  lookupOwnedUploadTransfer,
} from '../../transfers/transfer-service'

const PUBLIC_ORIGIN = 'https://sampledb.lab.org'

describe('Connected app and Transfer refusal Activity events + privacy (#173)', () => {
  let db: Database
  let sqlite: SQLiteDatabase
  let stagingDir: string
  let now: Date

  function createApp(): Hono {
    const app = new Hono()
    app.use('*', async (c, next) => {
      setRequestDatabase(c, db)
      await next()
    })
    app.use('*', requestContextMiddleware())
    app.use('*', activityGuardMiddleware())
    app.onError((err, c) => handleRouteError(err, c))
    app.route('/api/auth', createAuthRoutes(db, db, { now: () => now }))
    app.route(
      '/api/oauth',
      createOAuthRoutes(db, {
        publicOrigin: PUBLIC_ORIGIN,
        now: () => now,
        registerRateLimit: { maxRequests: 100, windowMs: 60_000 },
        tokenRateLimit: { maxRequests: 100, windowMs: 60_000 },
      }),
    )
    app.route(
      '/api/transfers',
      createTransferRoutes(db, {
        stagingDir,
        now: () => now,
        maxUploadBytes: 32,
        rateLimit: { maxRequests: 100, windowMs: 60_000 },
      }),
    )
    return app
  }

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    stagingDir = mkdtempSync(join(tmpdir(), 'sampledb-conn-activity-test-'))
    now = new Date('2026-11-29T12:00:00.000Z')
    await setupPasswordRequirements(db, 8)
    await setupSessionSettings(db, 604800)
    await setConnectedAppsSettings(db, { enabled: true })
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
    rmSync(stagingDir, { recursive: true, force: true })
  })

  it('records authorized, authorization_denied, self/admin revoked, and revoked_all when sessions end', async () => {
    const admin = await createTestUser(db, {
      email: 'admin@lab.org',
      name: 'Admin User',
      password: 'AdminPassword123!',
      role: 'admin',
    })
    const member = await createTestUser(db, {
      email: 'member@lab.org',
      name: 'Member User',
      password: 'MemberPassword123!',
      role: 'member',
    })
    const { cookieHeader: adminCookie } = await createAuthenticatedSession(db, admin.id)
    const { cookieHeader: memberCookie } = await createAuthenticatedSession(db, member.id)
    const app = createApp()

    // Register OAuth client
    const regRes = await app.request('/api/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Code',
        redirect_uris: ['http://127.0.0.1:4321/cb'],
      }),
    })
    expect(regRes.status).toBe(201)
    const { client_id: clientId } = (await regRes.json()) as { client_id: string }

    const verifier = `v_${randomBytes(32).toString('base64url')}`
    const challenge = createHash('sha256').update(verifier).digest('base64url')

    // 1. Deny authorization
    const denyRes = await app.request('/api/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({
        decision: 'deny',
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4321/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    })
    expect(denyRes.status).toBe(200)

    // 2. Allow authorization
    const allowRes = await app.request('/api/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({
        decision: 'allow',
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4321/cb',
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }),
    })
    expect(allowRes.status).toBe(200)

    // 3. Self-disconnect one app and admin-disconnect another
    const selfConn = await createTestConnectedApp(db, { userId: member.id, clientName: 'Self App' })
    const adminConn = await createTestConnectedApp(db, { userId: member.id, clientName: 'Admin Revoked App' })

    const selfRevokeRes = await app.request(`/api/auth/me/connected-apps/${selfConn.connectionId}`, {
      method: 'DELETE',
      headers: { Cookie: memberCookie },
    })
    expect(selfRevokeRes.status).toBe(200)

    const adminRevokeRes = await app.request(`/api/auth/connected-apps/${adminConn.connectionId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    })
    expect(adminRevokeRes.status).toBe(200)

    // 4. Bulk disconnect when user's sessions end (self password change -> revokedBy 'self', admin reset -> 'password_reset', delete -> 'user_deleted')
    await createTestConnectedApp(db, { userId: member.id, clientName: 'Bulk App 1' })
    await createTestConnectedApp(db, { userId: member.id, clientName: 'Bulk App 2' })
    const pwChangeRes = await app.request('/api/auth/me/password', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({
        currentPassword: 'MemberPassword123!',
        newPassword: 'MemberPassword456!',
      }),
    })
    expect(pwChangeRes.status).toBe(200)

    await createTestConnectedApp(db, { userId: member.id, clientName: 'Reset App' })
    const pwResetRes = await app.request(`/api/auth/users/${member.id}/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ password: 'MemberPassword789!' }),
    })
    expect(pwResetRes.status).toBe(200)

    await createTestConnectedApp(db, { userId: member.id, clientName: 'Deleted User App' })
    const delRes = await app.request(`/api/auth/users/${member.id}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    })
    expect(delRes.status).toBe(200)

    const connEvents = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.category, 'connected_app'))
      .orderBy(asc(activityEvents.id))
      .all()

    expect(connEvents.map((e) => e.action)).toEqual([
      'connected_app.authorization_denied',
      'connected_app.authorized',
      'connected_app.revoked',
      'connected_app.revoked',
      'connected_app.revoked_all',
      'connected_app.revoked_all',
      'connected_app.revoked_all',
    ])

    expect(connEvents[0]).toMatchObject({
      outcome: 'denied',
      summary: { clientId, clientName: 'Claude Code' },
    })
    expect(connEvents[1]).toMatchObject({
      outcome: 'succeeded',
      summary: { clientId, clientName: 'Claude Code', scope: 'mcp' },
    })
    expect(connEvents[2].summary).toEqual({
      clientId: selfConn.clientId,
      clientName: 'Self App',
      revokedBy: 'self',
    })
    expect(connEvents[3].summary).toEqual({
      clientId: adminConn.clientId,
      clientName: 'Admin Revoked App',
      revokedBy: 'admin',
    })
    expect(connEvents[4].summary).toEqual({ count: 2, revokedBy: 'self' })
    expect(connEvents[5].summary).toEqual({ count: 1, revokedBy: 'password_reset' })
    expect(connEvents[6].summary).toEqual({ count: 1, revokedBy: 'user_deleted' })
  })

  it('records reused refresh token and refused transfers as Activity events (with stdout warnings) and writes ZERO rows to error_logs', async () => {
    const originalErrorLevel = process.env.ERROR_LOG_LEVEL
    const originalFormat = process.env.LOG_FORMAT
    process.env.ERROR_LOG_LEVEL = 'warning'
    process.env.LOG_FORMAT = 'json'
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})

    try {
      const user = await createTestUser(db, {
        email: 'user@lab.org',
        name: 'Lab User',
        password: 'LabPassword123!',
        role: 'member',
      })
      const otherUser = await createTestUser(db, {
        email: 'other@lab.org',
        name: 'Other User',
        password: 'OtherPassword123!',
        role: 'member',
      })
      const { cookieHeader } = await createAuthenticatedSession(db, user.id)
      const app = createApp()

      // Register, authorize, exchange, refresh, then reuse rotated refresh token
      const regRes = await app.request('/api/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Reuse Client',
          redirect_uris: ['http://127.0.0.1:4444/cb'],
        }),
      })
      const { client_id: clientId } = (await regRes.json()) as { client_id: string }

      const verifier = `v_${randomBytes(32).toString('base64url')}`
      const challenge = createHash('sha256').update(verifier).digest('base64url')

      const allowRes = await app.request('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookieHeader },
        body: JSON.stringify({
          decision: 'allow',
          response_type: 'code',
          client_id: clientId,
          redirect_uri: 'http://127.0.0.1:4444/cb',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        }),
      })
      const { redirectUrl } = (await allowRes.json()) as { redirectUrl: string }
      const code = new URL(redirectUrl).searchParams.get('code')!

      const tok1Res = await app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'http://127.0.0.1:4444/cb',
          client_id: clientId,
          code_verifier: verifier,
        }).toString(),
      })
      expect(tok1Res.status).toBe(200)
      const tok1 = (await tok1Res.json()) as { access_token: string; refresh_token: string }

      const tok2Res = await app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: clientId,
        }).toString(),
      })
      expect(tok2Res.status).toBe(200)

      // Trigger refresh token reuse
      const reuseRes = await app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: clientId,
        }).toString(),
      })
      expect(reuseRes.status).toBe(400)

      // Trigger refused transfers (too_large, bad_token, wrong_user, expired)
      const liveConn = await createTestConnectedApp(db, { userId: user.id })
      const otherConn = await createTestConnectedApp(db, { userId: otherUser.id })

      const ul = await createUploadTransfer(db, {
        publicOrigin: PUBLIC_ORIGIN,
        userId: user.id,
        connectedAppId: liveConn.connectionId,
        purpose: 'bulk_import',
        now,
      })
      const dl = await createDownloadTransfer(db, {
        publicOrigin: PUBLIC_ORIGIN,
        stagingDir,
        userId: user.id,
        connectedAppId: liveConn.connectionId,
        purpose: 'export_containers',
        fileName: 'out.csv',
        contentType: 'text/csv',
        content: 'a,b\n1,2\n',
        now,
      })

      expect((await app.request(new URL(ul.url).pathname, { method: 'PUT', body: 'x'.repeat(64) })).status).toBe(413)
      expect((await app.request(`/api/transfers/${ul.id}/BAD_TOKEN_SECRET`, { method: 'PUT', body: 'x' })).status).toBe(404)
      expect(
        (
          await lookupOwnedUploadTransfer(db, {
            id: ul.id,
            userId: otherUser.id,
            connectedAppId: otherConn.connectionId,
            stagingDir,
            now,
          })
        ).status,
      ).toBe('invalid')

      now = new Date(now.getTime() + 40 * 60 * 1000)
      expect((await app.request(new URL(dl.url).pathname, { method: 'GET' })).status).toBe(404)

      // ZERO rows written to error_logs even with ERROR_LOG_LEVEL=warning!
      const errLogRows = await db.select().from(errorLogs).all()
      expect(errLogRows).toHaveLength(0)

      // Stdout warning lines still emitted
      const warnLines = warnSpy.mock.calls.map((args) => String(args[0]))
      expect(warnLines.some((line) => line.includes('OAuth refresh token reuse detected'))).toBe(true)
      expect(warnLines.some((line) => line.includes('Transfer refused'))).toBe(true)

      // Activity events recorded instead
      const events = await db
        .select()
        .from(activityEvents)
        .orderBy(asc(activityEvents.id))
        .all()

      const reuseEvent = events.find((e) => e.action === 'connected_app.refresh_reused')
      expect(reuseEvent).toBeDefined()
      expect(reuseEvent).toMatchObject({
        category: 'connected_app',
        outcome: 'denied',
        targetType: 'connected_app',
        targetLabel: 'Reuse Client',
        summary: {
          clientId,
          clientName: 'Reuse Client',
          reason: 'refresh_token_reuse_revoked',
        },
      })

      const refusalEvents = events.filter((e) => e.action === 'transfer.refused')
      expect(refusalEvents).toHaveLength(4)
      for (const ev of refusalEvents) {
        expect(ev.category).toBe('connected_app')
        expect(ev.outcome).toBe('denied')
      }
      expect(refusalEvents.map((e) => e.summary)).toEqual([
        { transferId: ul.id, reason: 'too_large', purpose: 'bulk_import' },
        { transferId: ul.id, reason: 'bad_token' },
        { transferId: ul.id, reason: 'wrong_user', purpose: 'bulk_import' },
        { transferId: dl.id, reason: 'expired', purpose: 'export_containers' },
      ])

      // S7: token-verified refusal (expired) carries actorName and member-capped actorRole;
      // bad_token remains anonymous.
      const expiredRefusal = refusalEvents.find(
        (e) => (e.summary as Record<string, unknown> | null)?.reason === 'expired',
      )
      expect(expiredRefusal).toMatchObject({
        actorType: 'user',
        actorUserId: user.id,
        actorName: user.name,
        actorRole: 'member',
      })
      const badTokenRefusal = refusalEvents.find(
        (e) => (e.summary as Record<string, unknown> | null)?.reason === 'bad_token',
      )
      expect(badTokenRefusal).toMatchObject({
        actorType: 'anonymous',
        actorUserId: null,
        actorName: null,
        actorRole: null,
      })
    } finally {
      warnSpy.mockRestore()
      logSpy.mockRestore()
      if (originalErrorLevel !== undefined) process.env.ERROR_LOG_LEVEL = originalErrorLevel
      else delete process.env.ERROR_LOG_LEVEL
      if (originalFormat !== undefined) process.env.LOG_FORMAT = originalFormat
      else delete process.env.LOG_FORMAT
    }
  })

  it('records concurrent refresh-token reuse atomically inside the revocation transaction (S2)', async () => {
    const user = await createTestUser(db, {
      email: 'race@lab.org',
      name: 'Race Member',
      role: 'member',
    })
    const initialRefreshToken = randomBytes(32).toString('base64url')
    const conn = await createTestConnectedApp(db, {
      userId: user.id,
      refreshToken: initialRefreshToken,
      refreshTokenExpiresAt: Math.floor(now.getTime() / 1000) + 3600,
    })
    expect(conn.refreshToken).toBe(initialRefreshToken)

    // Force an error when inserting the connected_app.refresh_reused Activity event so
    // we verify revocation rolls back when event recording fails in the concurrent race branch.
    sqlite.exec(`
      CREATE TRIGGER fail_reuse_activity
      BEFORE INSERT ON activity_events
      WHEN NEW.action = 'connected_app.refresh_reused'
      BEGIN
        SELECT RAISE(ABORT, 'simulated_activity_insert_failure');
      END;
    `)

    const results = await Promise.allSettled([
      refreshConnectedAppToken(
        db,
        {
          refresh_token: initialRefreshToken,
          client_id: conn.clientId,
        },
        PUBLIC_ORIGIN,
        now,
      ),
      refreshConnectedAppToken(
        db,
        {
          refresh_token: initialRefreshToken,
          client_id: conn.clientId,
        },
        PUBLIC_ORIGIN,
        now,
      ),
    ])

    // One call succeeded in rotating the token; the concurrent caller hit the race and failed on the trigger.
    const fulfilled = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)

    // Because revocation and event recording share one transaction, the failed event insert must roll back revocation.
    const connRowAfterRollback = await db
      .select({ revokedAt: connectedApps.revokedAt })
      .from(connectedApps)
      .where(eq(connectedApps.id, conn.connectionId))
      .get()
    expect(connRowAfterRollback?.revokedAt).toBeNull()

    // Now remove the trigger and verify the happy concurrent reuse path revokes AND records one event.
    sqlite.exec('DROP TRIGGER fail_reuse_activity')
    const rotatedRefreshToken = (fulfilled[0] as PromiseFulfilledResult<{ refresh_token: string }>)
      .value.refresh_token
    const happyRace = await Promise.allSettled([
      refreshConnectedAppToken(
        db,
        {
          refresh_token: rotatedRefreshToken,
          client_id: conn.clientId,
        },
        PUBLIC_ORIGIN,
        now,
      ),
      refreshConnectedAppToken(
        db,
        {
          refresh_token: rotatedRefreshToken,
          client_id: conn.clientId,
        },
        PUBLIC_ORIGIN,
        now,
      ),
    ])
    expect(happyRace.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(happyRace.filter((r) => r.status === 'rejected')).toHaveLength(1)

    const connRowRevoked = await db
      .select({ revokedAt: connectedApps.revokedAt })
      .from(connectedApps)
      .where(eq(connectedApps.id, conn.connectionId))
      .get()
    expect(connRowRevoked?.revokedAt).not.toBeNull()

    const reuseEvents = await db
      .select()
      .from(activityEvents)
      .where(eq(activityEvents.action, 'connected_app.refresh_reused'))
      .all()
    expect(reuseEvents).toHaveLength(1)
    expect(reuseEvents[0]?.category).toBe('connected_app')
  })

  it('privacy: never stores passwords, password hashes, session cookies, OAuth codes/tokens/PKCE/state, transfer tokens/URLs, IPs, or user agents in either activity table', async () => {
    const loginPassword = 'PRIVACY_LOGIN_PW_98765!'
    const failedPassword = 'PRIVACY_WRONG_PW_54321!'
    const newPassword = 'PRIVACY_NEW_PW_11111!'
    const resetPassword = 'PRIVACY_RESET_PW_22222!'
    const pkceVerifier = `PRIVACY_VERIFIER_${randomBytes(24).toString('base64url')}`
    const pkceChallenge = createHash('sha256').update(pkceVerifier).digest('base64url')
    const oauthState = `PRIVACY_STATE_${randomBytes(12).toString('base64url')}`
    const badTransferToken = `PRIVACY_BAD_XFER_${randomBytes(12).toString('base64url')}`
    const clientIp = '203.0.113.199'
    const userAgent = 'PrivacyTestUA/42.0'

    const admin = await createTestUser(db, {
      email: 'priv-admin@lab.org',
      name: 'Privacy Admin',
      password: loginPassword,
      role: 'admin',
    })
    const member = await createTestUser(db, {
      email: 'priv-member@lab.org',
      name: 'Privacy Member',
      password: loginPassword,
      role: 'member',
    })

    const app = createApp()

    // Failed login + successful login
    await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': clientIp,
        'User-Agent': userAgent,
      },
      body: JSON.stringify({ emailOrUsername: 'priv-member@lab.org', password: failedPassword }),
    })

    const adminLoginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': clientIp,
        'User-Agent': userAgent,
      },
      body: JSON.stringify({ emailOrUsername: 'priv-admin@lab.org', password: loginPassword }),
    })
    const adminCookie = (adminLoginRes.headers.get('set-cookie') ?? '').split(';')[0]
    const adminCookieToken = adminCookie.replace(/^session_id=/, '')

    const memberLoginRes = await app.request('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': clientIp,
        'User-Agent': userAgent,
      },
      body: JSON.stringify({ emailOrUsername: 'priv-member@lab.org', password: loginPassword }),
    })
    const memberCookie = (memberLoginRes.headers.get('set-cookie') ?? '').split(';')[0]
    const memberCookieToken = memberCookie.replace(/^session_id=/, '')

    // OAuth register -> authorize -> token -> refresh -> reuse
    const regRes = await app.request('/api/oauth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Privacy MCP Client',
        redirect_uris: ['http://127.0.0.1:4567/cb'],
      }),
    })
    const { client_id: clientId } = (await regRes.json()) as { client_id: string }

    const authRes = await app.request('/api/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({
        decision: 'allow',
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'http://127.0.0.1:4567/cb',
        code_challenge: pkceChallenge,
        code_challenge_method: 'S256',
        state: oauthState,
      }),
    })
    const { redirectUrl } = (await authRes.json()) as { redirectUrl: string }
    const authCode = new URL(redirectUrl).searchParams.get('code')!

    const tok1Res = await app.request('/api/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: authCode,
        redirect_uri: 'http://127.0.0.1:4567/cb',
        client_id: clientId,
        code_verifier: pkceVerifier,
      }).toString(),
    })
    const tok1 = (await tok1Res.json()) as { access_token: string; refresh_token: string }

    const tok2Res = await app.request('/api/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok1.refresh_token,
        client_id: clientId,
      }).toString(),
    })
    const tok2 = (await tok2Res.json()) as { access_token: string; refresh_token: string }

    // Trigger refresh token reuse
    await app.request('/api/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: tok1.refresh_token,
        client_id: clientId,
      }).toString(),
    })

    // Trigger transfer refusal with secret tokens
    const conn = await createTestConnectedApp(db, { userId: admin.id })
    const ul = await createUploadTransfer(db, {
      publicOrigin: PUBLIC_ORIGIN,
      userId: admin.id,
      connectedAppId: conn.connectionId,
      purpose: 'bulk_import',
      now,
    })
    await app.request(`/api/transfers/${ul.id}/${badTransferToken}`, {
      method: 'PUT',
      body: 'PRIVACY_FILE_BODY_SECRET',
    })
    await app.request(new URL(ul.url).pathname, {
      method: 'PUT',
      body: 'PRIVACY_LARGE_BODY_SECRET_'.repeat(4),
    })

    // Password change + admin reset
    await app.request('/api/auth/me/password', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({ currentPassword: loginPassword, newPassword }),
    })
    await app.request(`/api/auth/users/${member.id}/password`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify({ password: resetPassword }),
    })

    const allEvents = await db.select().from(activityEvents).all()
    const allTargets = await db.select().from(activityEventTargets).all()
    expect(allEvents.length).toBeGreaterThanOrEqual(8)

    const dump = JSON.stringify({ allEvents, allTargets })
    const forbidden = [
      loginPassword,
      failedPassword,
      newPassword,
      resetPassword,
      '$2a$',
      '$2b$',
      adminCookieToken,
      memberCookieToken,
      authCode,
      pkceVerifier,
      pkceChallenge,
      oauthState,
      tok1.access_token,
      tok1.refresh_token,
      tok2.access_token,
      tok2.refresh_token,
      ul.token,
      ul.url,
      badTransferToken,
      'PRIVACY_FILE_BODY_SECRET',
      'PRIVACY_LARGE_BODY_SECRET',
      clientIp,
      userAgent,
    ]
    for (const secret of forbidden) {
      expect(dump).not.toContain(secret)
    }
  })
})
