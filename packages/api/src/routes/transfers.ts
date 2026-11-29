import { Hono } from 'hono'
import type { Database } from '../db/client'
import { ExpectedNotFoundError, PayloadTooLargeError, handleRouteError } from '../lib/error-handler'
import { isConnectedAppsEnabled } from '../lib/settings'
import {
  lookupTransferByIdAndToken,
  readStagedTransferFile,
  resolveTransferMaxUploadBytes,
  resolveTransferStagingDir,
  sanitizeDownloadFileName,
  saveUploadedTransferFile,
} from '../lib/transfers/transfer-service'
import { keepNullsOnWire } from '../middleware/omit-on-wire'
import { rateLimit } from '../middleware/rate-limit'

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
  const getMaxUploadBytes =
    typeof options.maxUploadBytes === 'function'
      ? options.maxUploadBytes
      : options.maxUploadBytes !== undefined
        ? () => resolveTransferMaxUploadBytes(options.maxUploadBytes as number)
        : () => resolveTransferMaxUploadBytes()

  router.use('*', rateLimit(limitConfig.maxRequests, limitConfig.windowMs))

  router.get('/:id/:token', async (c) => {
    try {
      if (!(await isConnectedAppsEnabled(database))) {
        throw new ExpectedNotFoundError('Not found')
      }

      const id = c.req.param('id')
      const token = c.req.param('token')

      const transfer = await lookupTransferByIdAndToken(database, {
        id,
        token,
        direction: 'download',
        stagingDir,
        now: getNow(),
      })

      if (!transfer) {
        throw new ExpectedNotFoundError('Transfer link is invalid or has expired')
      }

      const bytes = await readStagedTransferFile(stagingDir, transfer.storageKey)
      if (!bytes) {
        throw new ExpectedNotFoundError('Transfer file is no longer available')
      }

      c.set('connectedAppId', transfer.connectedAppId)
      // Preserve exact staged file bytes (including null columns in JSON Container exports)
      // and keep Content-Disposition / Cache-Control headers intact past omitOnWireMiddleware.
      keepNullsOnWire(c)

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
      const now = getNow()

      const transfer = await lookupTransferByIdAndToken(database, {
        id,
        token,
        direction: 'upload',
        stagingDir,
        now,
      })

      if (!transfer) {
        throw new ExpectedNotFoundError('Transfer link is invalid or has expired')
      }

      c.set('connectedAppId', transfer.connectedAppId)

      const maxUploadBytes = getMaxUploadBytes()
      const bytes = await readRequestBodyWithLimit(c.req.raw, maxUploadBytes)

      const saved = await saveUploadedTransferFile(database, {
        transfer,
        stagingDir,
        content: bytes,
        now,
      })

      if (!saved) {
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
