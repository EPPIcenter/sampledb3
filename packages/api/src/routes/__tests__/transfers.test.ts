import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  DEFAULT_TRANSFER_MAX_UPLOAD_BYTES,
  DOWNLOAD_TRANSFER_TTL_SECONDS,
  UPLOAD_TRANSFER_TTL_SECONDS,
  consumeUploadTransfer,
  createDownloadTransfer,
  createUploadTransfer,
  expireTransfer,
  hashTransferToken,
  lookupTransferByIdAndToken,
  pruneExpiredTransfers,
  resolveTransferMaxUploadBytes,
  resolveTransferStagingDir,
  saveUploadedTransferFile,
} from '../../lib/transfers/transfer-service'
import { omitOnWireMiddleware } from '../../middleware/omit-on-wire'
import { clearRateLimitStoreForTesting } from '../../middleware/rate-limit'
import { requestContextMiddleware } from '../../middleware/request-context'
import { activityGuardMiddleware } from '../../lib/activity/guard'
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

  function buildApp(options?: {
    rateLimit?: { maxRequests: number; windowMs: number }
    maxUploadBytes?: number
  }) {
    const app = new Hono()
    app.use('*', async (c, next) => {
      setRequestDatabase(c, db)
      await next()
    })
    app.use('*', requestContextMiddleware())
    app.use('*', activityGuardMiddleware())
    app.use('*', omitOnWireMiddleware)
    app.onError((err, c) => handleRouteError(err, c))
    app.route(
      '/api/transfers',
      createTransferRoutes(db, {
        stagingDir,
        now: () => now,
        rateLimit: options?.rateLimit,
        maxUploadBytes: options?.maxUploadBytes,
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

  it('issues a 30-minute upload link and accepts PUT upload without auth headers while refusing GET or download PUT', async () => {
    const user = await makeUser('upload@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createUploadTransfer(db, {
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_filter',
      fileName: 'subjects.csv',
      now,
    })

    expect(Buffer.from(issued.token, 'base64url').byteLength).toBeGreaterThanOrEqual(32)
    expect(issued.url).toBe(`https://sampledb.lab.org/api/transfers/${issued.id}/${issued.token}`)
    expect(issued.expiresInSeconds).toBe(UPLOAD_TRANSFER_TTL_SECONDS)
    expect(issued.expiresInSeconds).toBe(1800)

    const initialRow = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    expect(initialRow).toBeDefined()
    expect(initialRow!.direction).toBe('upload')
    expect(initialRow!.tokenHash).toBe(hashTransferToken(issued.token))
    expect(initialRow!.tokenHash).not.toBe(issued.token)
    expect(initialRow!.uploadedAt).toBeNull()
    expect(existsSync(join(stagingDir, initialRow!.storageKey))).toBe(false)

    // GET on an upload link is refused
    const path = new URL(issued.url).pathname
    expect((await app.request(path)).status).toBe(404)

    // PUT uploads file bytes without cookie or bearer header
    const csvBody = 'study_short_code,subject_name\nALPHA,SUB-1\n'
    const putRes = await app.request(path, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/csv; charset=utf-8' },
      body: csvBody,
    })
    expect(putRes.status).toBe(200)
    expect(putRes.headers.get('cache-control')).toBe('no-store')
    const putJson = (await putRes.json()) as {
      transferId: string
      sizeBytes: number
      contentSha256: string
      uploadedAt: string
      expiresAt: string
    }
    expect(putJson.transferId).toBe(issued.id)
    expect(putJson.sizeBytes).toBe(Buffer.byteLength(csvBody, 'utf8'))
    expect(putJson.contentSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(putJson.expiresAt).toBe(issued.expiresAt)

    const updatedRow = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    expect(updatedRow!.sizeBytes).toBe(Buffer.byteLength(csvBody, 'utf8'))
    expect(updatedRow!.contentSha256).toBe(putJson.contentSha256)
    expect(updatedRow!.uploadedAt).not.toBeNull()
    expect(existsSync(join(stagingDir, updatedRow!.storageKey))).toBe(true)

    // PUT on a download link is refused
    const download = await createDownloadTransfer(db, {
      stagingDir,
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_inventory',
      fileName: 'inv.csv',
      contentType: 'text/csv; charset=utf-8',
      content: 'data',
      now,
    })
    expect(
      (await app.request(new URL(download.url).pathname, { method: 'PUT', body: 'overwrite' })).status,
    ).toBe(404)

    // PUT with mismatched transfer id / token is refused
    expect(
      (await app.request(`/api/transfers/${issued.id}/${download.token}`, { method: 'PUT', body: 'x' })).status,
    ).toBe(404)
  })

  it('replaces the staged file and clears validatedContentSha256 when uploaded again', async () => {
    const user = await makeUser('replace@test.com', 'member')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createUploadTransfer(db, {
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'bulk_import',
      now,
    })
    const path = new URL(issued.url).pathname

    const firstBody = 'study_short_code,subject_name\nALPHA,SUB-1\n'
    const res1 = await app.request(path, { method: 'PUT', body: firstBody })
    expect(res1.status).toBe(200)
    const json1 = (await res1.json()) as { contentSha256: string; sizeBytes: number }

    // Simulate a passed validation recorded by #156
    await db
      .update(transfers)
      .set({ validatedContentSha256: json1.contentSha256 })
      .where(eq(transfers.id, issued.id))

    // Advance 5 minutes and upload a replacement file
    now = new Date(now.getTime() + 5 * 60 * 1000)
    const secondBody = 'study_short_code,subject_name\nALPHA,SUB-1\nBETA,SUB-2\n'
    const res2 = await app.request(path, { method: 'PUT', body: secondBody })
    expect(res2.status).toBe(200)
    const json2 = (await res2.json()) as {
      contentSha256: string
      sizeBytes: number
      expiresAt: string
    }

    expect(json2.contentSha256).not.toBe(json1.contentSha256)
    expect(json2.sizeBytes).toBe(Buffer.byteLength(secondBody, 'utf8'))
    // Expiry stays anchored to the original 30-minute link lifetime
    expect(json2.expiresAt).toBe(issued.expiresAt)

    const row = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    expect(row!.contentSha256).toBe(json2.contentSha256)
    expect(row!.validatedContentSha256).toBeNull()
    expect(readFileSync(join(stagingDir, row!.storageKey), 'utf8')).toBe(secondBody)
  })

  it('enforces the configured upload size limit via option and TRANSFER_MAX_UPLOAD_BYTES', async () => {
    const originalEnv = process.env.TRANSFER_MAX_UPLOAD_BYTES
    try {
      delete process.env.TRANSFER_MAX_UPLOAD_BYTES
      expect(resolveTransferMaxUploadBytes()).toBe(DEFAULT_TRANSFER_MAX_UPLOAD_BYTES)

      process.env.TRANSFER_MAX_UPLOAD_BYTES = '4096'
      expect(resolveTransferMaxUploadBytes()).toBe(4096)

      // Invalid env value falls back safely to default
      process.env.TRANSFER_MAX_UPLOAD_BYTES = 'not-a-number'
      expect(resolveTransferMaxUploadBytes()).toBe(DEFAULT_TRANSFER_MAX_UPLOAD_BYTES)

      process.env.TRANSFER_MAX_UPLOAD_BYTES = '32'
      const user = await makeUser('sizelimit@test.com', 'viewer')
      const conn = await createTestConnectedApp(db, { userId: user.id })
      const app = buildApp()

      const issued = await createUploadTransfer(db, {
        publicOrigin: 'https://sampledb.lab.org',
        userId: user.id,
        connectedAppId: conn.connectionId,
        purpose: 'export_filter',
        now,
      })
      const path = new URL(issued.url).pathname

      // Exactly at the limit (32 bytes) succeeds
      const exactBody = 'a'.repeat(32)
      const okRes = await app.request(path, { method: 'PUT', body: exactBody })
      expect(okRes.status).toBe(200)

      // Over the limit with Content-Length header is refused with 413
      const overRes = await app.request(path, {
        method: 'PUT',
        headers: { 'Content-Length': '33' },
        body: 'b'.repeat(33),
      })
      expect(overRes.status).toBe(413)
      const overJson = (await overRes.json()) as { errorCode: string }
      expect(overJson.errorCode).toBe('PAYLOAD_TOO_LARGE')

      // Over the limit via chunked stream without Content-Length is also refused with 413
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('c'.repeat(20)))
          controller.enqueue(new TextEncoder().encode('c'.repeat(20)))
          controller.close()
        },
      })
      const streamRes = await app.request(
        new Request(`http://localhost${path}`, { method: 'PUT', body: stream }),
      )
      expect(streamRes.status).toBe(413)

      // Previous valid upload remains untouched after refused over-limit attempts
      const row = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
      expect(row!.sizeBytes).toBe(32)
      expect(readFileSync(join(stagingDir, row!.storageKey), 'utf8')).toBe(exactBody)
    } finally {
      if (originalEnv !== undefined) process.env.TRANSFER_MAX_UPLOAD_BYTES = originalEnv
      else delete process.env.TRANSFER_MAX_UPLOAD_BYTES
    }
  })

  it('expires upload links after 30 minutes, deletes the staged file, and redacts PUT tokens in logs', async () => {
    const originalLogFormat = process.env.LOG_FORMAT
    process.env.LOG_FORMAT = 'json'
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const user = await makeUser('upload-expiry@test.com', 'viewer')
      const conn = await createTestConnectedApp(db, { userId: user.id })
      const app = buildApp()

      const issued = await createUploadTransfer(db, {
        publicOrigin: 'https://sampledb.lab.org',
        userId: user.id,
        connectedAppId: conn.connectionId,
        purpose: 'export_filter',
        now,
      })
      const path = new URL(issued.url).pathname
      const row = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
      const stagedPath = join(stagingDir, row!.storageKey)

      // At 29m59s upload still works
      now = new Date(now.getTime() + (UPLOAD_TRANSFER_TTL_SECONDS - 1) * 1000)
      const okRes = await app.request(path, { method: 'PUT', body: 'barcode\nMTX-1\n' })
      expect(okRes.status).toBe(200)
      expect(existsSync(stagedPath)).toBe(true)

      const loggedLines = logSpy.mock.calls.map((args) => String(args[0]))
      const requestLine = loggedLines.find((line) => line.includes('"HTTP request"'))
      expect(requestLine).toBeDefined()
      expect(requestLine).not.toContain(issued.token)
      const parsed = JSON.parse(requestLine!)
      expect(parsed.context?.path).toBe(`/api/transfers/${issued.id}/[redacted]`)
      expect(parsed.context?.connectedAppId).toBe(conn.connectionId)

      // At 30m00s it is expired, refused, and the staged file and row are removed
      now = new Date(now.getTime() + 1000)
      expect((await app.request(path, { method: 'PUT', body: 'barcode\nMTX-2\n' })).status).toBe(404)
      expect(existsSync(stagedPath)).toBe(false)
      expect(await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()).toBeUndefined()
    } finally {
      logSpy.mockRestore()
      if (originalLogFormat !== undefined) process.env.LOG_FORMAT = originalLogFormat
      else delete process.env.LOG_FORMAT
    }
  })

  it('refuses PUT uploads when Connected apps is off, connection is revoked, or user is soft-deleted', async () => {
    const user = await makeUser('upload-revoked@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createUploadTransfer(db, {
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_filter',
      now,
    })
    const path = new URL(issued.url).pathname

    await setConnectedAppsSettings(db, { enabled: false })
    expect((await app.request(path, { method: 'PUT', body: 'barcode\n1\n' })).status).toBe(404)

    await setConnectedAppsSettings(db, { enabled: true })
    await db
      .update(connectedApps)
      .set({ revokedAt: '2026-11-28 12:01:00' })
      .where(eq(connectedApps.id, conn.connectionId))
    expect((await app.request(path, { method: 'PUT', body: 'barcode\n1\n' })).status).toBe(404)

    await db
      .update(connectedApps)
      .set({ revokedAt: null })
      .where(eq(connectedApps.id, conn.connectionId))
    await db
      .update(users)
      .set({ deletedAt: '2026-11-28 12:02:00' })
      .where(eq(users.id, user.id))
    expect((await app.request(path, { method: 'PUT', body: 'barcode\n1\n' })).status).toBe(404)
  })

  it('keeps DB content_sha256 and disk bytes in sync across overlapping PUTs and cleans up tmp files on failure', async () => {
    const user = await makeUser('upload-race@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createUploadTransfer(db, {
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_filter',
      now,
    })
    const path = new URL(issued.url).pathname

    // Launch multiple overlapping PUT requests with distinct payloads
    const bodies = Array.from({ length: 12 }, (_, i) => `barcode\nMTX-${i}-${'x'.repeat(2000 + i * 137)}\n`)
    const responses = await Promise.all(
      bodies.map((body) => app.request(path, { method: 'PUT', body })),
    )
    for (const res of responses) {
      expect(res.status).toBe(200)
    }

    const row = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    expect(row).toBeDefined()
    expect(row!.contentSha256).toBeTruthy()
    const diskBytes = readFileSync(join(stagingDir, row!.storageKey))
    const diskSha = createHash('sha256').update(diskBytes).digest('hex')
    expect(row!.contentSha256).toBe(diskSha)
    expect(row!.sizeBytes).toBe(diskBytes.byteLength)
    expect(readdirSync(stagingDir).filter((name) => name.endsWith('.tmp'))).toEqual([])

    // If renaming into place fails, the DB update must roll back and the tmp file must be deleted
    const issuedFail = await createUploadTransfer(db, {
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_filter',
      now,
    })
    const failTransfer = await lookupTransferByIdAndToken(db, {
      id: issuedFail.id,
      token: issuedFail.token,
      direction: 'upload',
      now,
    })
    expect(failTransfer).not.toBeNull()
    const blockerDir = join(stagingDir, failTransfer!.storageKey)
    mkdirSync(blockerDir)
    writeFileSync(join(blockerDir, 'keep'), 'non-empty')

    await expect(
      saveUploadedTransferFile(db, {
        transfer: failTransfer!,
        stagingDir,
        content: Buffer.from('barcode\nFAIL-1\n'),
        now,
      }),
    ).rejects.toThrow()

    const failRow = await db.select().from(transfers).where(eq(transfers.id, issuedFail.id)).get()
    expect(failRow!.contentSha256).toBeNull()
    expect(failRow!.uploadedAt).toBeNull()
    expect(readdirSync(stagingDir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('marks transfer consumed before deleting the file and refuses a PUT after consume', async () => {
    const user = await makeUser('upload-consume@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createUploadTransfer(db, {
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'bulk_import',
      now,
    })
    const path = new URL(issued.url).pathname

    const put1 = await app.request(path, { method: 'PUT', body: 'subject_name\nS1\n' })
    expect(put1.status).toBe(200)

    const rowBefore = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    const stagedPath = join(stagingDir, rowBefore!.storageKey)
    expect(existsSync(stagedPath)).toBe(true)

    const consumed = await consumeUploadTransfer(db, {
      id: issued.id,
      stagingDir,
      now,
    })
    expect(consumed.fileDeleted).toBe(true)
    expect(existsSync(stagedPath)).toBe(false)

    // Subsequent PUT to the consumed upload link must be refused and leave no file on disk
    const putAfter = await app.request(path, { method: 'PUT', body: 'subject_name\nS2\n' })
    expect(putAfter.status).toBe(404)
    expect(existsSync(stagedPath)).toBe(false)
    expect(readdirSync(stagingDir).filter((name) => name.endsWith('.tmp'))).toEqual([])

    // Even direct saveUploadedTransferFile with a stale TransferRecord must return null and leave no file
    const staleSave = await saveUploadedTransferFile(db, {
      transfer: {
        id: rowBefore!.id,
        direction: 'upload',
        purpose: rowBefore!.purpose,
        userId: rowBefore!.userId,
        connectedAppId: rowBefore!.connectedAppId,
        fileName: rowBefore!.fileName,
        contentType: rowBefore!.contentType,
        storageKey: rowBefore!.storageKey,
        sizeBytes: rowBefore!.sizeBytes,
        contentSha256: rowBefore!.contentSha256,
        validatedContentSha256: rowBefore!.validatedContentSha256,
        metadata: rowBefore!.metadata ?? null,
        expiresAt: rowBefore!.expiresAt,
        uploadedAt: rowBefore!.uploadedAt,
        consumedAt: null,
        createdAt: rowBefore!.createdAt,
      },
      stagingDir,
      content: Buffer.from('subject_name\nS3\n'),
      now,
    })
    expect(staleSave).toBeNull()
    expect(existsSync(stagedPath)).toBe(false)
    expect(readdirSync(stagingDir).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  it('re-reads the clock before saving so an upload that finishes after expiry is refused (A12)', async () => {
    const user = await makeUser('slow-upload@test.com', 'viewer')
    const conn = await createTestConnectedApp(db, { userId: user.id })
    const app = buildApp()

    const issued = await createUploadTransfer(db, {
      publicOrigin: 'https://sampledb.lab.org',
      userId: user.id,
      connectedAppId: conn.connectionId,
      purpose: 'export_filter',
      ttlSeconds: 60,
      now,
    })
    const path = new URL(issued.url).pathname
    const row = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    const stagedPath = join(stagingDir, row!.storageKey)

    // Start upload at T=59s (valid); while streaming body, clock advances past T=60s (expired)
    now = new Date(now.getTime() + 59 * 1000)
    let chunkIndex = 0
    const slowBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunkIndex === 0) {
          chunkIndex++
          controller.enqueue(new TextEncoder().encode('barcode\n'))
        } else {
          now = new Date(now.getTime() + 5 * 1000)
          controller.enqueue(new TextEncoder().encode('MTX-LATE\n'))
          controller.close()
        }
      },
    })

    const res = await app.request(
      new Request(`http://localhost${path}`, { method: 'PUT', body: slowBody }),
    )
    expect(res.status).toBe(404)
    expect(existsSync(stagedPath)).toBe(false)
    const rowAfter = await db.select().from(transfers).where(eq(transfers.id, issued.id)).get()
    expect(rowAfter?.uploadedAt ?? null).toBeNull()
  })
})
