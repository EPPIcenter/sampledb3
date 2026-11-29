import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { z } from 'zod'
import { activityEvents, activityEventTargets, errorLogs } from '../../db/schema'
import { setRequestDatabase } from '../../lib/db-context'
import { ValidationError } from '../../lib/error-handler'
import { revokeAllUserConnectedApps, revokeConnectedApp } from '../../lib/mcp/connected-apps'
import { UnknownNameError } from '../../lib/mcp/name-resolvers'
import { defineMcpTool } from '../../lib/mcp/types'
import { pruneOAuthArtifacts } from '../../lib/oauth/oauth-service'
import { setConnectedAppsSettings } from '../../lib/settings'
import {
  createDownloadTransfer,
  createUploadTransfer,
  lookupOwnedUploadTransfer,
  pruneExpiredTransfers,
} from '../../lib/transfers/transfer-service'
import { requestContextMiddleware } from '../../middleware/request-context'
import { activityGuardMiddleware } from '../../lib/activity/guard'
import { createAuthRoutes } from '../../routes/auth'
import { createMcpRoutes } from '../../routes/mcp'
import { createOAuthRoutes } from '../../routes/oauth'
import { createSettingsRoutes } from '../../routes/settings'
import { createTransferRoutes } from '../../routes/transfers'
import { createAuthenticatedSession, createTestUser } from '../helpers/auth-helpers'
import { createTestDatabase } from '../helpers/db-setup'
import {
  createMcpSdkClient,
  createTestConnectedApp,
  setupMcpTest,
  type McpTestContext,
} from '../helpers/mcp-test-client'

interface ParsedLogEntry {
  level?: string
  message?: string
  requestId?: string
  context?: Record<string, unknown>
}

function parseCapturedJsonLogs(calls: unknown[][]): ParsedLogEntry[] {
  const entries: ParsedLogEntry[] = []
  for (const call of calls) {
    try {
      const parsed = JSON.parse(String(call[0])) as ParsedLogEntry
      if (parsed && typeof parsed === 'object') {
        entries.push(parsed)
      }
    } catch {
      // ignore non-JSON test helper lines
    }
  }
  return entries
}

describe('Connected apps structured logging and never-log invariants (C)', () => {
  let ctx: McpTestContext | null = null
  const tempDirs: string[] = []

  afterEach(async () => {
    if (ctx) {
      await ctx.cleanup()
      ctx = null
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('logs one stdout info line per MCP tool call with outcome, durationMs, counts, and no tool arguments', async () => {
    const unknownTool = defineMcpTool({
      name: 'test_unknown_name',
      description: 'Throws UnknownNameError',
      access: 'read',
      inputSchema: z.object({ query: z.string() }),
      handler: async () => {
        throw new UnknownNameError('study', 'MISSING_STUDY', ['ALPHA'])
      },
    })
    const invalidTool = defineMcpTool({
      name: 'test_validation_error',
      description: 'Throws ValidationError',
      access: 'read',
      inputSchema: z.object({ note: z.string() }),
      handler: async () => {
        throw new ValidationError('Invalid note format')
      },
    })
    const boomTool = defineMcpTool({
      name: 'test_unexpected_failure',
      description: 'Throws plain Error',
      access: 'read',
      inputSchema: z.object({ secret: z.string() }),
      handler: async () => {
        throw new Error('DB exploded')
      },
    })

    ctx = await setupMcpTest({
      mcpOptions: { extraTools: [unknownTool, invalidTool, boomTool] },
    })

    const originalFormat = process.env.LOG_FORMAT
    process.env.LOG_FORMAT = 'json'
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const secretArg = 'NEVERLOG_TOOL_ARGUMENT_98765'
      await ctx.client.callTool({ name: 'search', arguments: { query: secretArg } })
      await ctx.client.callTool({ name: 'test_unknown_name', arguments: { query: secretArg } })
      await ctx.client.callTool({ name: 'test_validation_error', arguments: { note: secretArg } })
      await ctx.client.callTool({ name: 'test_unexpected_failure', arguments: { secret: secretArg } })

      const infoLogs = parseCapturedJsonLogs(logSpy.mock.calls)
      const toolCalls = infoLogs.filter((entry) => entry.message === 'MCP tool call')
      expect(toolCalls).toHaveLength(4)

      const byTool = new Map(toolCalls.map((entry) => [entry.context?.tool, entry]))

      const searchLog = byTool.get('search')
      expect(searchLog?.context?.outcome).toBe('ok')
      expect(typeof searchLog?.context?.durationMs).toBe('number')
      expect(searchLog?.context?.userId).toBe(ctx.user.id)
      expect(searchLog?.context?.connectedAppId).toBe(ctx.connection.connectionId)
      expect(typeof searchLog?.context?.requestId).toBe('string')
      expect(searchLog?.context?.count).toBe(0)
      expect(searchLog?.context?.total).toBe(0)

      expect(byTool.get('test_unknown_name')?.context?.outcome).toBe('unknown_name')
      expect(byTool.get('test_validation_error')?.context?.outcome).toBe('rejected')
      expect(byTool.get('test_unexpected_failure')?.context?.outcome).toBe('failed')

      // Tool arguments never appear in any stdout line
      const allStdout = [...logSpy.mock.calls, ...errSpy.mock.calls]
        .map((args) => args.map(String).join(' '))
        .join('\n')
      expect(allStdout).not.toContain(secretArg)
    } finally {
      logSpy.mockRestore()
      errSpy.mockRestore()
      if (originalFormat !== undefined) process.env.LOG_FORMAT = originalFormat
      else delete process.env.LOG_FORMAT
    }
  })

  it('logs OAuth, Connected app, settings, prune, and transfer events on stdout and records Activity events (not error_logs warnings) for reuse and refused transfers', async () => {
    const { db, sqlite } = await createTestDatabase()
    const stagingDir = mkdtempSync(join(tmpdir(), 'sampledb-logging-test-'))
    tempDirs.push(stagingDir)

    let now = new Date('2026-11-29T12:00:00.000Z')
    const publicOrigin = 'https://sampledb.lab.org'
    const admin = await createTestUser(db, {
      email: 'admin-log@test.com',
      name: 'Admin Log',
      role: 'admin',
    })
    const otherUser = await createTestUser(db, {
      email: 'other-log@test.com',
      name: 'Other Log',
      role: 'member',
    })
    const { cookieHeader: adminCookie } = await createAuthenticatedSession(db, admin.id)

    const app = new Hono()
    app.use('*', async (c, next) => {
      setRequestDatabase(c, db)
      await next()
    })
    app.use('*', requestContextMiddleware())
    app.use('*', activityGuardMiddleware())
    app.route('/api/settings', createSettingsRoutes(db))
    app.route('/api/auth', createAuthRoutes(db))
    app.route(
      '/api/oauth',
      createOAuthRoutes(db, {
        publicOrigin,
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

    const originalFormat = process.env.LOG_FORMAT
    const originalErrorLevel = process.env.ERROR_LOG_LEVEL
    process.env.LOG_FORMAT = 'json'
    process.env.ERROR_LOG_LEVEL = 'warning'

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      // 1. Admin enables connected_apps setting
      const enableRes = await app.request('/api/settings/connected_apps', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({ enabled: true }),
      })
      expect(enableRes.status).toBe(200)

      // 2. Register OAuth client
      const regRes = await app.request('/api/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'Logging Test Client',
          redirect_uris: ['http://127.0.0.1:4321/secret-path?foo=bar'],
        }),
      })
      expect(regRes.status).toBe(201)
      const regJson = (await regRes.json()) as { client_id: string }

      // 3. Deny once, then allow once
      const verifier = 'v'.repeat(48)
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      const denyRes = await app.request('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          decision: 'deny',
          response_type: 'code',
          client_id: regJson.client_id,
          redirect_uri: 'http://127.0.0.1:4321/secret-path?foo=bar',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'deny-state-marker',
        }),
      })
      expect(denyRes.status).toBe(200)

      const allowRes = await app.request('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
        body: JSON.stringify({
          decision: 'allow',
          response_type: 'code',
          client_id: regJson.client_id,
          redirect_uri: 'http://127.0.0.1:4321/secret-path?foo=bar',
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state: 'allow-state-marker',
        }),
      })
      expect(allowRes.status).toBe(200)
      const allowJson = (await allowRes.json()) as { redirectUrl: string }
      const code = new URL(allowJson.redirectUrl).searchParams.get('code')!

      // 4. Exchange code -> tokens, then refresh, then reuse rotated refresh token
      const tokRes = await app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'http://127.0.0.1:4321/secret-path?foo=bar',
          client_id: regJson.client_id,
          code_verifier: verifier,
        }).toString(),
      })
      expect(tokRes.status).toBe(200)
      const tok1 = (await tokRes.json()) as { access_token: string; refresh_token: string }

      const refRes = await app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: regJson.client_id,
        }).toString(),
      })
      expect(refRes.status).toBe(200)

      // Reuse the already-rotated first refresh token
      const reuseRes = await app.request('/api/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: tok1.refresh_token,
          client_id: regJson.client_id,
        }).toString(),
      })
      expect(reuseRes.status).toBe(400)

      // 5. Disconnect one connection and revokeAll for another
      const connA = await createTestConnectedApp(db, { userId: admin.id })
      const connB = await createTestConnectedApp(db, { userId: admin.id })
      await revokeConnectedApp(db, connA.connectionId, { userId: admin.id, requestId: 'req_test_revoke' })
      await revokeAllUserConnectedApps(db, admin.id, { requestId: 'req_test_revoke_all' })

      // 6. Transfer lifecycle: issue download + download, issue upload + upload + refusals
      const liveConn = await createTestConnectedApp(db, { userId: admin.id })
      const otherConn = await createTestConnectedApp(db, { userId: otherUser.id })

      const dl = await createDownloadTransfer(db, {
        publicOrigin,
        stagingDir,
        userId: admin.id,
        connectedAppId: liveConn.connectionId,
        purpose: 'export_containers',
        fileName: 'containers.csv',
        contentType: 'text/csv; charset=utf-8',
        content: 'a,b\n1,2\n',
        now,
        requestId: 'req_issue_dl',
      })
      const dlRes = await app.request(new URL(dl.url).pathname, { method: 'GET' })
      expect(dlRes.status).toBe(200)

      const ul = await createUploadTransfer(db, {
        publicOrigin,
        userId: admin.id,
        connectedAppId: liveConn.connectionId,
        purpose: 'export_filter',
        now,
        requestId: 'req_issue_ul',
      })
      // Successful upload
      const ulOk = await app.request(new URL(ul.url).pathname, { method: 'PUT', body: 'ok\n' })
      expect(ulOk.status).toBe(200)
      // Too-large upload refusal
      const ulLarge = await app.request(new URL(ul.url).pathname, {
        method: 'PUT',
        body: 'x'.repeat(64),
      })
      expect(ulLarge.status).toBe(413)
      // Bad token refusal
      const badTok = await app.request(`/api/transfers/${ul.id}/WRONG_TOKEN_VALUE`, {
        method: 'PUT',
        body: 'x',
      })
      expect(badTok.status).toBe(404)
      // Wrong user lookup refusal
      const wrongOwner = await lookupOwnedUploadTransfer(db, {
        id: ul.id,
        userId: otherUser.id,
        connectedAppId: otherConn.connectionId,
        stagingDir,
        now,
        requestId: 'req_wrong_user',
      })
      expect(wrongOwner.status).toBe('invalid')

      // Advance time past expiry -> expired transfer refusal + prune
      now = new Date(now.getTime() + 40 * 60 * 1000)
      const expRes = await app.request(new URL(dl.url).pathname, { method: 'GET' })
      expect(expRes.status).toBe(404)

      await pruneExpiredTransfers(db, stagingDir, { now })
      await pruneOAuthArtifacts(db, new Date(now.getTime() + 100 * 24 * 60 * 60 * 1000))

      const infoLogs = parseCapturedJsonLogs(logSpy.mock.calls)
      const warnLogs = parseCapturedJsonLogs(warnSpy.mock.calls)

      // Verify each required stdout info event
      const settingLog = infoLogs.find((e) => e.message === 'Connected apps setting updated')
      expect(settingLog?.context?.userId).toBe(admin.id)
      expect(settingLog?.context?.enabled).toBe(true)

      const regLog = infoLogs.find((e) => e.message === 'OAuth client registered')
      expect(regLog?.context?.clientId).toBe(regJson.client_id)
      expect(regLog?.context?.clientName).toBe('Logging Test Client')
      expect(regLog?.context?.redirectHosts).toEqual(['127.0.0.1:4321'])

      const denyLog = infoLogs.find((e) => e.message === 'OAuth authorization denied')
      expect(denyLog?.context?.userId).toBe(admin.id)
      expect(denyLog?.context?.clientId).toBe(regJson.client_id)
      expect(denyLog?.context?.clientName).toBe('Logging Test Client')

      const allowLog = infoLogs.find((e) => e.message === 'OAuth authorization allowed')
      expect(allowLog?.context?.userId).toBe(admin.id)
      expect(allowLog?.context?.clientId).toBe(regJson.client_id)
      expect(allowLog?.context?.clientName).toBe('Logging Test Client')

      const issuedLog = infoLogs.find((e) => e.message === 'OAuth tokens issued')
      expect(issuedLog?.context?.userId).toBe(admin.id)
      expect(typeof issuedLog?.context?.connectedAppId).toBe('string')

      const refreshedLog = infoLogs.find((e) => e.message === 'OAuth tokens refreshed')
      expect(refreshedLog?.context?.userId).toBe(admin.id)
      expect(refreshedLog?.context?.connectedAppId).toBe(issuedLog?.context?.connectedAppId)

      const revokedOneLog = infoLogs.find((e) => e.message === 'Connected app revoked')
      expect(revokedOneLog?.context?.userId).toBe(admin.id)
      expect(revokedOneLog?.context?.connectedAppId).toBe(connA.connectionId)

      const revokedAllLog = infoLogs.find((e) => e.message === 'Connected apps revoked for user')
      expect(revokedAllLog?.context?.userId).toBe(admin.id)
      expect(revokedAllLog?.context?.count).toBe(1)

      const dlIssuedLog = infoLogs.find(
        (e) => e.message === 'Transfer link issued' && e.context?.transferId === dl.id,
      )
      expect(dlIssuedLog?.context?.kind).toBe('download')
      expect(dlIssuedLog?.context?.userId).toBe(admin.id)
      expect(dlIssuedLog?.context?.sizeBytes).toBe(8)

      const dlDownloadedLog = infoLogs.find(
        (e) => e.message === 'Transfer file downloaded' && e.context?.transferId === dl.id,
      )
      expect(dlDownloadedLog?.context?.kind).toBe('download')
      expect(dlDownloadedLog?.context?.userId).toBe(admin.id)
      expect(dlDownloadedLog?.context?.sizeBytes).toBe(8)

      const ulUploadedLog = infoLogs.find(
        (e) => e.message === 'Transfer file uploaded' && e.context?.transferId === ul.id,
      )
      expect(ulUploadedLog?.context?.kind).toBe('upload')
      expect(ulUploadedLog?.context?.userId).toBe(admin.id)
      expect(ulUploadedLog?.context?.sizeBytes).toBe(3)

      expect(infoLogs.some((e) => e.message === 'Expired transfers pruned')).toBe(true)
      expect(infoLogs.some((e) => e.message === 'OAuth artifacts pruned')).toBe(true)

      // Verify warning stdout lines are kept, error_logs has no warnings for reuse/refusals,
      // and Activity events record them instead (ADR 0004/0012/0013, #173).
      expect(
        warnLogs.some(
          (e) =>
            e.message === 'OAuth refresh token reuse detected' &&
            e.context?.clientName === 'Logging Test Client',
        ),
      ).toBe(true)
      expect(warnLogs.some((e) => e.message === 'Transfer refused')).toBe(true)

      const dbWarnings = await db.select().from(errorLogs).all()
      expect(dbWarnings).toHaveLength(0)

      const recordedEvents = await db.select().from(activityEvents).all()
      const reuseEvent = recordedEvents.find((e) => e.action === 'connected_app.refresh_reused')
      expect(reuseEvent).toBeDefined()
      expect(reuseEvent?.category).toBe('connected_app')
      expect(reuseEvent?.outcome).toBe('denied')
      expect(reuseEvent?.connectedAppId).toBe(issuedLog?.context?.connectedAppId)
      expect(reuseEvent?.connectedAppName).toBe('Logging Test Client')
      expect(reuseEvent?.summary).toMatchObject({
        clientId: regJson.client_id,
        clientName: 'Logging Test Client',
        reason: 'refresh_token_reuse_revoked',
      })

      const refusalEvents = recordedEvents.filter((e) => e.action === 'transfer.refused')
      const refusalReasons = refusalEvents.map((e) => ({
        transferId: (e.summary as Record<string, unknown> | null)?.transferId,
        reason: (e.summary as Record<string, unknown> | null)?.reason,
      }))
      expect(refusalReasons).toContainEqual({ transferId: ul.id, reason: 'too_large' })
      expect(refusalReasons).toContainEqual({ transferId: ul.id, reason: 'bad_token' })
      expect(refusalReasons).toContainEqual({ transferId: ul.id, reason: 'wrong_user' })
      expect(refusalReasons).toContainEqual({ transferId: dl.id, reason: 'expired' })
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errSpy.mockRestore()
      sqlite.close()
      if (originalFormat !== undefined) process.env.LOG_FORMAT = originalFormat
      else delete process.env.LOG_FORMAT
      if (originalErrorLevel !== undefined) process.env.ERROR_LOG_LEVEL = originalErrorLevel
      else delete process.env.ERROR_LOG_LEVEL
    }
  })

  it('never logs access/refresh tokens, auth codes, PKCE values, state, transfer tokens, tool arguments, or file contents', async () => {
    const { db, sqlite } = await createTestDatabase()
    const stagingDir = mkdtempSync(join(tmpdir(), 'sampledb-neverlog-test-'))
    tempDirs.push(stagingDir)

    const now = new Date('2026-11-29T12:00:00.000Z')
    const publicOrigin = 'https://sampledb.lab.org'
    await setConnectedAppsSettings(db, { enabled: true })
    const user = await createTestUser(db, {
      email: 'neverlog@test.com',
      name: 'Never Log',
      role: 'member',
    })
    const { cookieHeader: cookie } = await createAuthenticatedSession(db, user.id)

    const app = new Hono()
    app.use('*', async (c, next) => {
      setRequestDatabase(c, db)
      await next()
    })
    app.use('*', requestContextMiddleware())
    app.use('*', activityGuardMiddleware())
    app.route(
      '/api/oauth',
      createOAuthRoutes(db, {
        publicOrigin,
        now: () => now,
        registerRateLimit: { maxRequests: 100, windowMs: 60_000 },
        tokenRateLimit: { maxRequests: 100, windowMs: 60_000 },
      }),
    )
    app.route(
      '/api/mcp',
      createMcpRoutes(db, {
        publicOrigin,
        stagingDir,
        now: () => now,
        rateLimit: { maxRequests: 100, windowMs: 60_000 },
      }),
    )
    app.route(
      '/api/transfers',
      createTransferRoutes(db, {
        stagingDir,
        now: () => now,
        rateLimit: { maxRequests: 100, windowMs: 60_000 },
      }),
    )

    const originalFormat = process.env.LOG_FORMAT
    const originalErrorLevel = process.env.ERROR_LOG_LEVEL
    process.env.LOG_FORMAT = 'json'
    process.env.ERROR_LOG_LEVEL = 'info'

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const pkceVerifier = `VERIFIER_${randomBytes(32).toString('base64url')}`
    const pkceChallenge = createHash('sha256').update(pkceVerifier).digest('base64url')
    const oauthState = `STATE_SECRET_${randomBytes(12).toString('base64url')}`
    const toolArgSecret = 'NEVERLOG_SUBJECT_QUERY_SECRET_42'
    const fileContentSecret = 'NEVERLOG_SENSITIVE_BARCODE_CONTENT_99'
    const badTransferToken = `BAD_XFER_SECRET_${randomBytes(12).toString('base64url')}`

    try {
      // 1. Full OAuth flow: register -> authorize -> token -> refresh -> reuse
      const regRes = await app.request('/api/oauth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client_name: 'NeverLog Client',
          redirect_uris: ['http://127.0.0.1:4567/cb'],
        }),
      })
      const { client_id: clientId } = (await regRes.json()) as { client_id: string }

      const authRes = await app.request('/api/oauth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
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

      // 2. MCP tool call with distinctive argument + upload & download transfer
      const sdk = await createMcpSdkClient(app, tok2.access_token)
      try {
        await sdk.client.callTool({ name: 'search', arguments: { query: toolArgSecret } })

        const filterStart = await sdk.client.callTool({
          name: 'upload_filter_file',
          arguments: { fileName: 'barcodes.csv' },
        })
        const filterPayload = filterStart.structuredContent as {
          filterFileRef: string
          uploadUrl: string
        }
        const uploadPath = new URL(filterPayload.uploadUrl).pathname
        const uploadToken = uploadPath.split('/').pop()!

        const putRes = await app.request(uploadPath, {
          method: 'PUT',
          body: `barcode\n${fileContentSecret}\n`,
        })
        expect(putRes.status).toBe(200)

        // Bad transfer token refusal
        await app.request(`/api/transfers/${filterPayload.filterFileRef}/${badTransferToken}`, {
          method: 'PUT',
          body: fileContentSecret,
        })

        // Export download transfer
        const exportRes = await sdk.client.callTool({
          name: 'export_containers',
          arguments: {
            selection: {
              kind: 'micronix_barcodes',
              filterFileRef: filterPayload.filterFileRef,
            },
            format: 'csv',
          },
        })
        expect(exportRes.isError).not.toBe(true)
        const exportPayload = exportRes.structuredContent as { downloadUrl: string }
        const downloadPath = new URL(exportPayload.downloadUrl).pathname
        const downloadToken = downloadPath.split('/').pop()!
        const getRes = await app.request(downloadPath, { method: 'GET' })
        expect(getRes.status).toBe(200)

        // Trigger rotated refresh token reuse (revokes connection and writes warning)
        await app.request('/api/oauth/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            refresh_token: tok1.refresh_token,
            client_id: clientId,
          }).toString(),
        })

        const allStdout = [
          ...logSpy.mock.calls,
          ...warnSpy.mock.calls,
          ...errSpy.mock.calls,
        ]
          .map((args) => args.map(String).join(' '))
          .join('\n')
        const allErrorLogRows = JSON.stringify(await db.select().from(errorLogs).all())
        const allActivityRows = JSON.stringify(await db.select().from(activityEvents).all())
        const allActivityTargetRows = JSON.stringify(
          await db.select().from(activityEventTargets).all(),
        )
        const combined = `${allStdout}\n${allErrorLogRows}\n${allActivityRows}\n${allActivityTargetRows}`

        const secrets = [
          tok1.access_token,
          tok1.refresh_token,
          tok2.access_token,
          tok2.refresh_token,
          authCode,
          pkceVerifier,
          pkceChallenge,
          oauthState,
          uploadToken,
          downloadToken,
          badTransferToken,
          toolArgSecret,
          fileContentSecret,
        ]

        for (const secret of secrets) {
          expect(combined).not.toContain(secret)
        }
      } finally {
        await sdk.client.close()
      }
    } finally {
      logSpy.mockRestore()
      warnSpy.mockRestore()
      errSpy.mockRestore()
      sqlite.close()
      if (originalFormat !== undefined) process.env.LOG_FORMAT = originalFormat
      else delete process.env.LOG_FORMAT
      if (originalErrorLevel !== undefined) process.env.ERROR_LOG_LEVEL = originalErrorLevel
      else delete process.env.ERROR_LOG_LEVEL
    }
  })
})
