import { Hono } from 'hono'
import type { Database } from '../db/client'
import { ExpectedNotFoundError, handleRouteError } from '../lib/error-handler'
import { isConnectedAppsEnabled } from '../lib/settings'
import {
  lookupTransferByIdAndToken,
  readStagedTransferFile,
  resolveTransferStagingDir,
  sanitizeDownloadFileName,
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
}

/**
 * Transfer link routes mounted at `/api/transfers`.
 *
 * Download links carry a 256-bit random token bound to one transfer id, user, and connection,
 * and require no session cookie or bearer header. All routes answer 404 while Connected apps is off.
 * Token segments are redacted in request and error logs.
 */
export function createTransferRoutes(
  database: Database,
  options: CreateTransferRoutesOptions = {},
): Hono {
  const router = new Hono()
  const stagingDir = options.stagingDir ?? resolveTransferStagingDir()
  const getNow = options.now ?? (() => new Date())
  const limitConfig = options.rateLimit ?? DEFAULT_TRANSFER_RATE_LIMIT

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

  return router
}
