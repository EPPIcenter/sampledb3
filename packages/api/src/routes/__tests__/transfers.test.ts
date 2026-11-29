import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { Database as SQLiteDatabase } from 'bun:sqlite'
import type { Database } from '../../db/client'
import { connectedApps, transfers, users } from '../../db/schema'
import { setRequestDatabase } from '../../lib/db-context'
import { handleRouteError } from '../../lib/error-handler'
import { setConnectedAppsSettings } from '../../lib/settings'
import {
  DOWNLOAD_TRANSFER_TTL_SECONDS,
  createDownloadTransfer,
  expireTransfer,
  hashTransferToken,
  lookupTransferByIdAndToken,
  pruneExpiredTransfers,
  resolveTransferStagingDir,
} from '../../lib/transfers/transfer-service'
import { omitOnWireMiddleware } from '../../middleware/omit-on-wire'
import { clearRateLimitStoreForTesting } from '../../middleware/rate-limit'
import { requestContextMiddleware } from '../../middleware/request-context'
import { createTransferRoutes } from '../transfers'
import { createTestUser } from '../../__tests__/helpers/auth-helpers'
import { cleanupTestDatabase, setupTestDatabase } from '../../__tests__/helpers/db-setup'
import { createTestConnectedApp } from '../../__tests__/helpers/mcp-test-client'

describe('Transfer links', () => {
  let db: Database
  let sqlite: SQLiteDatabase
  let stagingDir: string
  let now: Date

  beforeEach(async () => {
    const setup = await setupTestDatabase()
    db = setup.db
    sqlite = setup.sqlite
    stagingDir = mkdtempSync(join(tmpdir(), 'sampledb-transfers-route-test-'))
    now = new Date('2026-11-28T12:00:00.000Z')
    await setConnectedAppsSettings(db, { enabled: true })
  })

  afterEach(() => {
    cleanupTestDatabase(sqlite)
    rmSync(stagingDir, { recursive: true, force: true })
    clearRateLimitStoreForTesting()
  })

  function buildApp(options?: { rateLimit?: { maxRequests: number; windowMs: number } }) {
    const app = new Hono()
    app.use('*', async (c, next) => {
      setRequestDatabase(c, db)
      await next()
    })
    app.use('*', requestContextMiddleware())
    app.use('*', omitOnWireMiddleware)
    app.onError((err, c) => handleRouteError(err, c))
    app.route(
      '/api/transfers',
      createTransferRoutes(db, {
        stagingDir,
        now: () => now,
        rateLimit: options?.rateLimit,
      }),
    )
    return app
  }

  function makeUser(email: string, role: 'admin' | 'member' | 'viewer' = 'viewer') {
    return createTestUser(db, { email, name: 'Test Staff', password: 'password123', role })
  }

  it('resolves the default staging directory beside the database file', () => {
    const resolved = resolveTransferStagingDir('/var/lib/sampledb/sampledb.sqlite')
    expect(resolved).toBe('/var/lib/sampledb/transfers')
  })

  it('issues a >=256-bit hashed token bound to user, connection, and file, and downloads without auth headers', async () => {
    const user = await makeUser('staff@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const csvBody = '\uFEFFbarcode,subject_name\r\nBC-1,SUB-1'
    const issued = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_containers',
      fileName: 'study_S1.csv',
      contentType: 'text/csv; charset=utf-8',
      content: csvBody,
      now,
    })

    // >= 256 bits of entropy (32 bytes base64url = 43 chars)
    expect(Buffer.from(issued.token, 'base64url').byteLength).toBeGreaterThanOrEqual(32)
    expect(issued.url).toBe(`https://sampledb.lab.org/api/transfers/${issued.id}/${issued.token}`)
    expect(issued.expiresInSeconds).toBe(DOWNLOAD_TRANSFER_TTL_SECONDS)
    expect(issued.expiresInSeconds).toBe(600)

    // Stored only as hash in DB; file content lives on disk in stagingDir, never in DB
    const row = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    expect(row).toBeDefined()
    expect(row!.tokenHash).toBe(hashTransferToken(issued.token))
    expect(row!.tokenHash).not.toBe(issued.token)
    expect(row!.userId).toBe(user.id)
    expect(row!.connectedAppId).toBe(conn.connectionId)
    expect(existsSync(join(stagingDir, row!.storageKey))).toBe(true)

    // Download needs no cookie and no bearer header
    const path = new URL(issued.url).pathname
    const res = await app.request(path)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="study_S1.csv"')
    expect(res.headers.get('cache-control')).toBe('no-store')
    // Verify exact raw wire bytes including UTF-8 BOM (Response.text() strips BOM per Fetch spec)
    const rawBytes = Buffer.from(await res.arrayBuffer())
    expect(rawBytes.subarray(0, 3)).toEqual(Buffer.from([0xef, 0xbb, 0xbf]))
    expect(rawBytes.toString('utf8')).toBe(csvBody)
  })

  it('preserves null values in downloaded JSON export files through omitOnWireMiddleware', async () => {
    const user = await makeUser('json@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const jsonContent = JSON.stringify(
      {
        export_metadata: { study: 'S1', count: 1 },
        containers: [{ barcode: 'BC-1', position: null, notes: null }],
      },
      null,
      2,
    )
    const issued = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_containers',
      fileName: 'study_S1.json',
      contentType: 'application/json; charset=utf-8',
      content: jsonContent,
      now,
    })

    const res = await app.request(new URL(issued.url).pathname)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="study_S1.json"')
    const parsed = await res.json()
    expect(parsed.containers[0]).toEqual({ barcode: 'BC-1', position: null, notes: null })
  })

  it('refuses unknown links, links for another file, and upload-direction transfers', async () => {
    const user = await makeUser('staff@test.com', 'member')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const fileA = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_containers',
      fileName: 'a.csv',
      contentType: 'text/csv; charset=utf-8',
      content: 'A',
      now,
    })
    const fileB = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_containers',
      fileName: 'b.csv',
      contentType: 'text/csv; charset=utf-8',
      content: 'B',
      now,
    })

    // Unknown id & token
    expect((await app.request('/api/transfers/xfer_unknown/unknown_token')).status).toBe(404)

    // Token for file B used against file A's id
    expect((await app.request(`/api/transfers/${fileA.id}/${fileB.token}`)).status).toBe(404)

    // Wrong token for file A
    expect((await app.request(`/api/transfers/${fileA.id}/wrong_token`)).status).toBe(404)

    // Upload-direction row cannot be downloaded via GET
    await db
      .update(transfers)
      .set({ direction: 'upload' })
      .where(eq(transfers.id, fileB.id))
    expect((await app.request(new URL(fileB.url).pathname)).status).toBe(404)
  })

  it('expires download links after 10 minutes and deletes the staged file', async () => {
    const user = await makeUser('expiry@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_inventory',
      fileName: 'inventory.csv',
      contentType: 'text/csv; charset=utf-8',
      content: 'source_type,count\r\nsubject,1',
      now,
    })

    const row = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    const stagedPath = join(stagingDir, row!.storageKey)
    expect(existsSync(stagedPath)).toBe(true)

    // At 9m59s it still works
    now = new Date(now.getTime() + 599 * 1000)
    expect((await app.request(new URL(issued.url).pathname)).status).toBe(200)

    // At 10m00s it is expired, refused, and the staged file is removed
    now = new Date(now.getTime() + 1000)
    expect((await app.request(new URL(issued.url).pathname)).status).toBe(404)
    expect(existsSync(stagedPath)).toBe(false)
    expect(await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()).toBeUndefined()
  })

  it('refuses download when connection is revoked or user is soft-deleted', async () => {
    const user = await makeUser('revoked@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_specimens',
      fileName: 'specimens.csv',
      contentType: 'text/csv; charset=utf-8',
      content: 'id\r\n1',
      now,
    })

    await db
      .update(connectedApps)
      .set({ revokedAt: '2026-11-28 12:01:00' })
      .where(eq(connectedApps.id, conn.connectionId))
    expect((await app.request(new URL(issued.url).pathname)).status).toBe(404)

    // Unrevoke connection, soft-delete user
    await db
      .update(connectedApps)
      .set({ revokedAt: null })
      .where(eq(connectedApps.id, conn.connectionId))
    await db
      .update(users)
      .set({ deletedAt: '2026-11-28 12:02:00' })
      .where(eq(users.id, user.id))
    expect((await app.request(new URL(issued.url).pathname)).status).toBe(404)
  })

  it('answers 404 while Connected apps setting is off', async () => {
    const user = await makeUser('gate@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_inventory',
      fileName: 'inventory.csv',
      contentType: 'text/csv; charset=utf-8',
      content: 'data',
      now,
    })

    await setConnectedAppsSettings(db, { enabled: false })
    expect((await app.request(new URL(issued.url).pathname)).status).toBe(404)
  })

  it('redacts the transfer token in request logs', async () => {
    const originalLogFormat = process.env.LOG_FORMAT
    process.env.LOG_FORMAT = 'json'
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const user = await makeUser('log@test.com', 'viewer')
      const conn = await createTestConnectedApp(db, { userId: user.id })
      const app = buildApp()

      const issued = await createDownloadTransfer(db, {
        stagingDir,
        publicOrigin: 'https://sampledb.lab.org',
        userId: user.id,
        connectedAppId: conn.connectionId,
        purpose: 'export_inventory',
        fileName: 'inventory.csv',
        contentType: 'text/csv; charset=utf-8',
        content: 'data',
        now,
      })

      const res = await app.request(new URL(issued.url).pathname)
      expect(res.status).toBe(200)

      const loggedLines = logSpy.mock.calls.map((args) => String(args[0]))
      const requestLine = loggedLines.find((line) => line.includes('"HTTP request"'))
      expect(requestLine).toBeDefined()
      expect(requestLine).not.toContain(issued.token)
      const parsed = JSON.parse(requestLine!)
      expect(parsed.context?.path).toBe(`/api/transfers/${issued.id}/[redacted]`)
      expect(parsed.context?.connectedAppId).toBe(conn.connectionId)
    } finally {
      logSpy.mockRestore()
      if (originalLogFormat !== undefined) process.env.LOG_FORMAT = originalLogFormat
      else delete process.env.LOG_FORMAT
    }
  })

  it('rate limits transfer link requests by client address', async () => {
    const originalNodeEnv = process.env.NODE_ENV
    const originalVitest = process.env.VITEST
    const originalTrustProxy = process.env.TRUST_PROXY
    process.env.NODE_ENV = 'production'
    delete process.env.VITEST
    process.env.TRUST_PROXY = 'true'

    try {
      const user = await makeUser('ratelimit@test.com', 'viewer')
      const conn = await createTestConnectedApp(db, { userId: user.id })
      const app = buildApp({ rateLimit: { maxRequests: 2, windowMs: 60_000 } })

      const issued = await createDownloadTransfer(db, {
        stagingDir,
        publicOrigin: 'https://sampledb.lab.org',
        userId: user.id,
        connectedAppId: conn.connectionId,
        purpose: 'export_inventory',
        fileName: 'inventory.csv',
        contentType: 'text/csv; charset=utf-8',
        content: 'data',
        now,
      })

      const path = new URL(issued.url).pathname
      const res1 = await app.request(path, { headers: { 'X-Forwarded-For': '10.0.0.1' } })
      const res2 = await app.request(path, { headers: { 'X-Forwarded-For': '10.0.0.1' } })
      const res3 = await app.request(path, { headers: { 'X-Forwarded-For': '10.0.0.1' } })
      const otherClient = await app.request(path, { headers: { 'X-Forwarded-For': '10.0.0.2' } })

      expect(res1.status).toBe(200)
      expect(res2.status).toBe(200)
      expect(res3.status).toBe(429)
      expect(otherClient.status).toBe(200)
    } finally {
      process.env.NODE_ENV = originalNodeEnv
      if (originalVitest !== undefined) process.env.VITEST = originalVitest
      if (originalTrustProxy !== undefined) process.env.TRUST_PROXY = originalTrustProxy
      else delete process.env.TRUST_PROXY
    }
  })

  it('prunes expired transfers and orphaned files on timer/startup sweep and supports explicit expire', async () => {
    const user = await makeUser('prune@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })

    const expired = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_inventory',
      fileName: 'old.csv',
      contentType: 'text/csv; charset=utf-8',
      content: 'old',
      ttlSeconds: 60,
      now,
    })
    const active = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_inventory',
      fileName: 'fresh.csv',
      contentType: 'text/csv; charset=utf-8',
      content: 'fresh',
      ttlSeconds: 600,
      now,
    })

    const orphanPath = join(stagingDir, 'xfer_orphan.bin')
    writeFileSync(orphanPath, 'orphan-bytes')

    const expiredRow = await db.select().from(transfers).where(eq(transfers.id, expired.id)).get()
    const activeRow = await db.select().from(transfers).where(eq(transfers.id, active.id)).get()

    const later = new Date(now.getTime() + 120 * 1000)
    const pruned = await pruneExpiredTransfers(db, stagingDir, {
      now: later,
      minOrphanAgeMs: 0,
    })

    expect(pruned.prunedRows).toBe(1)
    expect(pruned.deletedFiles).toBe(1)
    expect(pruned.deletedOrphans).toBe(1)
    expect(existsSync(join(stagingDir, expiredRow!.storageKey))).toBe(false)
    expect(existsSync(orphanPath)).toBe(false)
    expect(existsSync(join(stagingDir, activeRow!.storageKey))).toBe(true)
    expect(
      await lookupTransferByIdAndToken(db, { id: active.id, token: active.token, now: later }),
    ).not.toBeNull()

    // Explicit expireTransfer deletes file & row
    const removed = await expireTransfer(db, active.id, stagingDir)
    expect(removed).toBe(true)
    expect(existsSync(join(stagingDir, activeRow!.storageKey))).toBe(false)
    expect(await db.select().from(transfers).where(eq(transfers.id, active.id)).get()).toBeUndefined()
  })
})
