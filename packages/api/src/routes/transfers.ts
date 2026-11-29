import { Hono } from 'hono'
import type { Database } from '../db/client'
import { ExpectedNotFoundError, PayloadTooLargeError, handleRouteError } from '../lib/error-handler'
import {
  getActorContext,
  runWithActorContext,
  updateActorContext,
} from '../lib/activity/context'
import { resolveMcpEffectiveRole } from '../lib/mcp/auth'
import { logInfo } from '../lib/observability'
import { isConnectedAppsEnabled } from '../lib/settings'
import {
  createMaxUploadBytesResolver,
  lookupTransferByIdAndToken,
  readStagedTransferFile,
  recordTransferRefusal,
  resolveTransferStagingDir,
  sanitizeDownloadFileName,
  saveUploadedTransferFile,
} from '../lib/transfers/transfer-service'
import { keepNullsOnWire } from '../middleware/omit-on-wire'
import { rateLimit } from '../middleware/rate-limit'
import { getRequestId } from '../middleware/request-context'

const DEFAULT_TRANSFER_RATE_LIMIT = { maxRequests: 60, windowMs: 60 * 1000 }

export interface CreateTransferRoutesOptions {
  /** Directory where staged transfer files are held (defaults to `<db dir>/transfers`). */
  stagingDir?: string
  /** Injectable clock for deterministic expiry tests. */
  now?: () => Date
  /** Rate limit by client address (defaults to 60 req/min, matching /api/export). */
  rateLimit?: { maxRequests: number; windowMs: number }
  /** Maximum uploaded file size in bytes (defaults to `TRANSFER_MAX_UPLOAD_BYTES` or 10 MiB). */
  maxUploadBytes?: number | (() => number)
}

async function readRequestBodyWithLimit(req: Request, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader)
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new PayloadTooLargeError(`Upload exceeds the maximum allowed size of ${maxBytes} bytes`)
    }
  }

  const stream = req.body
  if (!stream) {
    return Buffer.alloc(0)
  }

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      if (chunk.value.byteLength > 0) {
        total += chunk.value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new PayloadTooLargeError(
            `Upload exceeds the maximum allowed size of ${maxBytes} bytes`,
          )
        }
        chunks.push(chunk.value)
      }
    }
  } finally {
    reader.releaseLock()
  }

  return Buffer.concat(chunks, total)
}

/**
 * Transfer link routes mounted at `/api/transfers`.
 *
 * Download (`GET`) and upload (`PUT`) links carry a 256-bit random token bound to one transfer id,
 * user, and connection, and require no session cookie or bearer header. All routes answer 404
 * while Connected apps is off. Token segments are redacted in request and error logs.
 */
export function createTransferRoutes(
  database: Database,
  options: CreateTransferRoutesOptions = {},
): Hono {
  const router = new Hono()
  const stagingDir = options.stagingDir ?? resolveTransferStagingDir()
  const getNow = options.now ?? (() => new Date())
  const limitConfig = options.rateLimit ?? DEFAULT_TRANSFER_RATE_LIMIT
  const getMaxUploadBytes = createMaxUploadBytesResolver(options.maxUploadBytes)

  router.use('*', rateLimit(limitConfig.maxRequests, limitConfig.windowMs))
  router.use('*', async (c, next) => {
    if (getActorContext()) {
      updateActorContext({ channel: 'transfer' })
      await next()
    } else {
      await runWithActorContext(
        {
          actorType: 'anonymous',
          channel: 'transfer',
          requestId: getRequestId(c),
        },
        () => next(),
      )
    }
  })

  router.get('/:id/:token', async (c) => {
    try {
      if (!(await isConnectedAppsEnabled(database))) {
        throw new ExpectedNotFoundError('Not found')
      }

      const id = c.req.param('id')
      const token = c.req.param('token')
      const requestId = getRequestId(c)

      const transfer = await lookupTransferByIdAndToken(database, {
        id,
        token,
        direction: 'download',
        stagingDir,
        now: getNow(),
        requestId,
      })

      if (!transfer) {
        throw new ExpectedNotFoundError('Transfer link is invalid or has expired')
      }

      c.set('connectedAppId', transfer.connectedAppId)
      updateActorContext({
        actorType: 'user',
        userId: transfer.userId,
        actorName: transfer.userName,
        actorRole: transfer.userRole ? resolveMcpEffectiveRole(transfer.userRole) : undefined,
        channel: 'transfer',
        connectedAppId: transfer.connectedAppId,
        connectedAppName: transfer.connectedAppName,
      })

      const bytes = await readStagedTransferFile(stagingDir, transfer.storageKey)
      if (!bytes) {
        await recordTransferRefusal(database, {
          transferId: transfer.id,
          reason: 'file_missing',
          purpose: transfer.purpose,
          userId: transfer.userId,
          connectedAppId: transfer.connectedAppId,
          connectedAppName: transfer.connectedAppName,
          requestId,
          now: getNow(),
        })
        throw new ExpectedNotFoundError('Transfer file is no longer available')
      }

      // Preserve exact staged file bytes (including null columns in JSON Container exports)
      // and keep Content-Disposition / Cache-Control headers intact past omitOnWireMiddleware.
      keepNullsOnWire(c)

      logInfo('Transfer file downloaded', {
        kind: 'download',
        purpose: transfer.purpose,
        transferId: transfer.id,
        userId: transfer.userId,
        sizeBytes: bytes.byteLength,
        ...(requestId ? { requestId } : {}),
      })

      const safeFileName = sanitizeDownloadFileName(transfer.fileName)
      return c.body(new Uint8Array(bytes), 200, {
        'Content-Type': transfer.contentType,
        'Content-Disposition': `attachment; filename="${safeFileName}"`,
        'Cache-Control': 'no-store',
        'Content-Length': String(bytes.byteLength),
        'X-Content-Type-Options': 'nosniff',
      })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  router.put('/:id/:token', async (c) => {
    try {
      if (!(await isConnectedAppsEnabled(database))) {
        throw new ExpectedNotFoundError('Not found')
      }

      const id = c.req.param('id')
      const token = c.req.param('token')
      const requestId = getRequestId(c)
      const now = getNow()

      const transfer = await lookupTransferByIdAndToken(database, {
        id,
        token,
        direction: 'upload',
        stagingDir,
        now,
        requestId,
      })

      if (!transfer) {
        throw new ExpectedNotFoundError('Transfer link is invalid or has expired')
      }

      c.set('connectedAppId', transfer.connectedAppId)
      updateActorContext({
        actorType: 'user',
        userId: transfer.userId,
        actorName: transfer.userName,
        actorRole: transfer.userRole ? resolveMcpEffectiveRole(transfer.userRole) : undefined,
        channel: 'transfer',
        connectedAppId: transfer.connectedAppId,
        connectedAppName: transfer.connectedAppName,
      })

      const maxUploadBytes = getMaxUploadBytes()
      let bytes: Buffer
      try {
        bytes = await readRequestBodyWithLimit(c.req.raw, maxUploadBytes)
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          await recordTransferRefusal(database, {
            transferId: transfer.id,
            reason: 'too_large',
            purpose: transfer.purpose,
            userId: transfer.userId,
            connectedAppId: transfer.connectedAppId,
            connectedAppName: transfer.connectedAppName,
            requestId,
            now,
          })
        }
        throw error
      }

      const saved = await saveUploadedTransferFile(database, {
        transfer,
        stagingDir,
        content: bytes,
        now: getNow(),
        requestId,
      })

      if (!saved) {
        await recordTransferRefusal(database, {
          transferId: transfer.id,
          reason: 'expired_or_consumed',
          purpose: transfer.purpose,
          userId: transfer.userId,
          connectedAppId: transfer.connectedAppId,
          connectedAppName: transfer.connectedAppName,
          requestId,
          now: getNow(),
        })
        throw new ExpectedNotFoundError('Transfer link is invalid or has expired')
      }

      c.header('Cache-Control', 'no-store')
      return c.json(saved, 200)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  return router
}
