import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { Hono } from 'hono'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getActorContext,
  markActivityRecorded,
  runAsSystem,
  runWithActorContext,
  updateActorContext,
  type ActorContext,
} from '../context'
import { requestContextMiddleware } from '../../../middleware/request-context'
import {
  createAdminMiddleware,
  createAuthMiddleware,
  createMemberMiddleware,
} from '../../../middleware/auth'
import { createAuthRoutes } from '../../../routes/auth'
import { createTransferRoutes } from '../../../routes/transfers'
import { setRequestDatabase } from '../../db-context'
import { handleRouteError } from '../../error-handler'
import { defineMcpTool, jsonToolResult } from '../../mcp/types'
import { setConnectedAppsSettings } from '../../settings'
import {
  createDownloadTransfer,
  createUploadTransfer,
} from '../../transfers/transfer-service'
import {
  cleanupTestDatabase,
  setupTestDatabase,
} from '../../../__tests__/helpers/db-setup'
import {
  createTestUser,
  setupPasswordRequirements,
  setupSessionSettings,
} from '../../../__tests__/helpers/auth-helpers'
import {
  authenticatedRequest,
  loginAndGetCookie,
} from '../../../__tests__/helpers/test-client'
import {
  createTestConnectedApp,
  setupMcpTest,
} from '../../../__tests__/helpers/mcp-test-client'

describe('activity ActorContext', () => {
  it('returns undefined outside any actor context', () => {
    expect(getActorContext()).toBeUndefined()
  })

  it('runWithActorContext provides an actor context and restores outer context', async () => {
    const captured = await runWithActorContext(
      {
        actorType: 'user',
        userId: 7,
        actorName: 'Maya Chen',
        actorRole: 'member',
        channel: 'web',
        requestId: 'req_outer',
      },
      async () => {
        const outer = getActorContext()
        expect(outer).toEqual({
          actorType: 'user',
          userId: 7,
          actorName: 'Maya Chen',
          actorRole: 'member',
          channel: 'web',
          requestId: 'req_outer',
          recordedActivity: false,
        })

        const inner = await runWithActorContext(
          {
            actorType: 'user',
            userId: 9,
            actorName: 'Alex Kim',
            actorRole: 'admin',
            channel: 'mcp',
            connectedAppId: 'conn_1',
            connectedAppName: 'Claude Code',
            requestId: 'req_inner',
          },
          async () => {
            markActivityRecorded()
            return { ...getActorContext() }
          },
        )

        expect(inner.recordedActivity).toBe(true)
        expect(inner.channel).toBe('mcp')
        // Outer context is untouched by inner runWithActorContext
        expect(getActorContext()?.userId).toBe(7)
        expect(getActorContext()?.recordedActivity).toBe(false)
        return inner
      },
    )

    expect(captured.userId).toBe(9)
    expect(getActorContext()).toBeUndefined()
  })

  it('updateActorContext and markActivityRecorded mutate the active store in place', () => {
    runWithActorContext({ actorType: 'anonymous', channel: 'web', requestId: 'req_1' }, () => {
      updateActorContext({
        actorType: 'user',
        userId: 42,
        actorName: 'Lab Member',
        actorRole: 'member',
      })
      markActivityRecorded()
      expect(getActorContext()).toEqual({
        actorType: 'user',
        userId: 42,
        actorName: 'Lab Member',
        actorRole: 'member',
        channel: 'web',
        requestId: 'req_1',
        recordedActivity: true,
      })
    })
  })

  it('runAsSystem sets actorType system and channel system', async () => {
    const result = await runAsSystem(
      async () => {
        const ctx = getActorContext()
        expect(ctx).toEqual({
          actorType: 'system',
          channel: 'system',
          requestId: 'req_sys',
          recordedActivity: false,
        })
        return 'ok'
      },
      { requestId: 'req_sys' },
    )
    expect(result).toBe('ok')
    expect(getActorContext()).toBeUndefined()
  })

  it('isolates concurrent async flows', async () => {
    const results = await Promise.all([
      runWithActorContext(
        { actorType: 'user', userId: 1, actorName: 'Alice', actorRole: 'member', channel: 'web' },
        async () => {
          await new Promise((r) => setTimeout(r, 15))
          return getActorContext()?.userId
        },
      ),
      runWithActorContext(
        { actorType: 'user', userId: 2, actorName: 'Bob', actorRole: 'admin', channel: 'web' },
        async () => {
          await new Promise((r) => setTimeout(r, 5))
          return getActorContext()?.userId
        },
      ),
    ])

    expect(results).toEqual([1, 2])
  })
})

describe('activity ActorContext entry boundaries', () => {
  let consoleLog: ReturnType<typeof vi.spyOn>
  const originalLogFormat = process.env.LOG_FORMAT

  beforeEach(() => {
    process.env.LOG_FORMAT = 'json'
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    if (originalLogFormat !== undefined) {
      process.env.LOG_FORMAT = originalLogFormat
    } else {
      delete process.env.LOG_FORMAT
    }
    consoleLog.mockRestore()
  })

  it('sets anonymous web context in requestContextMiddleware and upgrades it in auth middleware', async () => {
    const { db, sqlite } = await setupTestDatabase()
    try {
      await setupPasswordRequirements(db, 8)
      await setupSessionSettings(db, 3600)
      const user = await createTestUser(db, {
        email: 'maya@test.com',
        name: 'Maya Chen',
        password: 'password123',
        role: 'admin',
      })

      const app = new Hono()
      app.use('*', async (c, next) => {
        setRequestDatabase(c, db)
        await next()
      })
      app.use('*', requestContextMiddleware())
      app.onError((err, c) => handleRouteError(err, c))
      app.route('/api/auth', createAuthRoutes(db, db))

      let capturedPublic: ActorContext | undefined
      let capturedAuthed: ActorContext | undefined
      let capturedMember: ActorContext | undefined
      let capturedAdmin: ActorContext | undefined

      app.get('/api/public', (c) => {
        capturedPublic = getActorContext() ? { ...getActorContext()! } : undefined
        return c.json({ ok: true })
      })
      app.get('/api/authed', createAuthMiddleware(db), (c) => {
        capturedAuthed = getActorContext() ? { ...getActorContext()! } : undefined
        return c.json({ ok: true })
      })
      app.get('/api/member', createMemberMiddleware(db), (c) => {
        capturedMember = getActorContext() ? { ...getActorContext()! } : undefined
        return c.json({ ok: true })
      })
      app.get('/api/admin', createAdminMiddleware(db), (c) => {
        capturedAdmin = getActorContext() ? { ...getActorContext()! } : undefined
        return c.json({ ok: true })
      })

      const cookie = await loginAndGetCookie(app, 'maya@test.com', 'password123')
      consoleLog.mockClear()

      const pubRes = await app.request('http://localhost/api/public', {
        headers: { 'X-Request-Id': 'req_public_1' },
      })
      expect(pubRes.status).toBe(200)
      expect(capturedPublic).toEqual({
        actorType: 'anonymous',
        channel: 'web',
        requestId: 'req_public_1',
        recordedActivity: false,
      })
      const publicLog = JSON.parse(String(consoleLog.mock.calls[0][0]))
      expect(publicLog.context?.userId).toBeUndefined()

      consoleLog.mockClear()
      const authRes = await authenticatedRequest(app, '/api/authed', {
        cookie,
        headers: { 'X-Request-Id': 'req_auth_1' },
      })
      expect(authRes.status).toBe(200)
      expect(capturedAuthed).toEqual({
        actorType: 'user',
        userId: user.id,
        actorName: 'Maya Chen',
        actorRole: 'admin',
        channel: 'web',
        requestId: 'req_auth_1',
        recordedActivity: false,
      })
      const authLog = JSON.parse(String(consoleLog.mock.calls[0][0]))
      expect(authLog.context?.userId).toBe(user.id)

      const memberRes = await authenticatedRequest(app, '/api/member', { cookie })
      expect(memberRes.status).toBe(200)
      expect(capturedMember?.userId).toBe(user.id)
      expect(capturedMember?.channel).toBe('web')

      const adminRes = await authenticatedRequest(app, '/api/admin', { cookie })
      expect(adminRes.status).toBe(200)
      expect(capturedAdmin?.userId).toBe(user.id)
      expect(capturedAdmin?.actorRole).toBe('admin')
    } finally {
      cleanupTestDatabase(sqlite)
    }
  })

  it('carries channel mcp, Connected app id/name, and member-capped role inside an MCP tool call', async () => {
    let capturedInsideTool: ActorContext | undefined
    const inspectActorTool = defineMcpTool({
      name: 'inspect_actor_context',
      description: 'Test helper tool that reads the active ActorContext',
      access: 'read',
      handler: () => {
        const current = getActorContext()
        capturedInsideTool = current ? { ...current } : undefined
        return jsonToolResult({
          actorType: current?.actorType,
          channel: current?.channel,
          userId: current?.userId,
          actorName: current?.actorName,
          actorRole: current?.actorRole,
          connectedAppId: current?.connectedAppId,
          connectedAppName: current?.connectedAppName,
          requestId: current?.requestId,
        })
      },
    })

    const mcp = await setupMcpTest({
      user: { email: 'admin-mcp@test.com', name: 'Admin Maya', role: 'admin' },
      mcpOptions: { extraTools: [inspectActorTool] },
    })

    try {
      consoleLog.mockClear()
      const res = await mcp.client.callTool({
        name: 'inspect_actor_context',
        arguments: {},
      })
      expect(res.isError).toBeFalsy()
      expect(capturedInsideTool).toEqual({
        actorType: 'user',
        userId: mcp.user.id,
        actorName: 'Admin Maya',
        // Effective role is member-capped per ADR 0012 even for an admin user
        actorRole: 'member',
        channel: 'mcp',
        connectedAppId: mcp.connection.connectionId,
        connectedAppName: mcp.connection.clientName,
        requestId: expect.stringMatching(/^req_/),
        recordedActivity: false,
      })

      // Request log line for /api/mcp includes both userId and connectedAppId
      const requestLogLines = consoleLog.mock.calls
        .map((call) => {
          try {
            return JSON.parse(String(call[0]))
          } catch {
            return null
          }
        })
        .filter((entry) => entry?.context?.type === 'request' && entry?.context?.path === '/api/mcp')
      expect(requestLogLines.length).toBeGreaterThanOrEqual(1)
      const lastRequestLog = requestLogLines[requestLogLines.length - 1]
      expect(lastRequestLog.context.userId).toBe(mcp.user.id)
      expect(lastRequestLog.context.connectedAppId).toBe(mcp.connection.connectionId)
    } finally {
      await mcp.cleanup()
    }
  })

  it('carries channel transfer, user, and Connected app in routes/transfers.ts', async () => {
    const { db, sqlite } = await setupTestDatabase()
    const stagingDir = mkdtempSync(join(tmpdir(), 'sampledb-activity-transfer-'))
    try {
      await setConnectedAppsSettings(db, { enabled: true })
      const user = await createTestUser(db, {
        email: 'transfer-user@test.com',
        name: 'Alex Kim',
        role: 'admin',
      })
      const conn = await createTestConnectedApp(db, {
        userId: user.id as number,
        clientName: 'Claude Code',
      })

      const download = await createDownloadTransfer(db, {
        stagingDir,
        publicOrigin: 'http://localhost',
        userId: user.id as number,
        connectedAppId: conn.connectionId,
        purpose: 'export_containers',
        fileName: 'export.csv',
        contentType: 'text/csv',
        content: 'barcode\nMT-1\n',
      })
      const upload = await createUploadTransfer(db, {
        publicOrigin: 'http://localhost',
        userId: user.id as number,
        connectedAppId: conn.connectionId,
        purpose: 'bulk_import',
        fileName: 'import.csv',
      })

      let capturedAfterNext: ActorContext | undefined
      const app = new Hono()
      app.use('*', async (c, next) => {
        setRequestDatabase(c, db)
        await next()
      })
      app.use('*', requestContextMiddleware())
      app.use('*', async (_c, next) => {
        await next()
        const current = getActorContext()
        capturedAfterNext = current ? { ...current } : undefined
      })
      app.onError((err, c) => handleRouteError(err, c))
      app.route('/api/transfers', createTransferRoutes(db, { stagingDir }))

      consoleLog.mockClear()
      const dlRes = await app.request(download.url)
      expect(dlRes.status).toBe(200)
      expect(capturedAfterNext).toEqual({
        actorType: 'user',
        userId: user.id,
        actorName: 'Alex Kim',
        actorRole: 'member',
        channel: 'transfer',
        connectedAppId: conn.connectionId,
        connectedAppName: 'Claude Code',
        requestId: expect.stringMatching(/^req_/),
        recordedActivity: false,
      })

      const dlRequestLogs = consoleLog.mock.calls
        .map((call) => JSON.parse(String(call[0])))
        .filter((entry) => entry?.context?.type === 'request')
      expect(dlRequestLogs).toHaveLength(1)
      expect(dlRequestLogs[0].context.userId).toBe(user.id)
      expect(dlRequestLogs[0].context.connectedAppId).toBe(conn.connectionId)

      capturedAfterNext = undefined
      consoleLog.mockClear()
      const ulRes = await app.request(upload.url, {
        method: 'PUT',
        headers: { 'Content-Type': 'text/csv' },
        body: 'subject_name\nS1\n',
      })
      expect(ulRes.status).toBe(200)
      expect(capturedAfterNext).toEqual({
        actorType: 'user',
        userId: user.id,
        actorName: 'Alex Kim',
        actorRole: 'member',
        channel: 'transfer',
        connectedAppId: conn.connectionId,
        connectedAppName: 'Claude Code',
        requestId: expect.stringMatching(/^req_/),
        recordedActivity: false,
      })

      const ulRequestLogs = consoleLog.mock.calls
        .map((call) => JSON.parse(String(call[0])))
        .filter((entry) => entry?.context?.type === 'request')
      expect(ulRequestLogs).toHaveLength(1)
      expect(ulRequestLogs[0].context.userId).toBe(user.id)
      expect(ulRequestLogs[0].context.connectedAppId).toBe(conn.connectionId)
    } finally {
      rmSync(stagingDir, { recursive: true, force: true })
      cleanupTestDatabase(sqlite)
    }
  })
})
