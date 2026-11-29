import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { ERROR_REPORT_LIMITS, errorReportSchema } from '@sampledb/contract'
import type { Database } from '../db/client'
import { errorLogs } from '../db/schema'
import { logFrontendError, cleanupOldErrorLogs, type ErrorLogContext } from '../lib/error-logger'
import { handleRouteError, PayloadTooLargeError } from '../lib/error-handler'
import { eq, and, desc, sql, or } from 'drizzle-orm'
import { createAdminMiddleware, createAuthMiddleware, createOptionalAuthMiddleware } from '../middleware/auth'
import { rateLimit } from '../middleware/rate-limit'
import { utcNow } from '../lib/datetime'
import { requireParam } from '../lib/common-validators'
import { likeContains } from '../lib/sql-like'
import { MAX_PAGE } from '../lib/query-params'
import { withWriteTransaction } from '../db/write-transaction'
import { recordActivity } from '../lib/activity'

/** Header values copied into an error log row are cut to these lengths. */
const MAX_LOGGED_URL_LENGTH = ERROR_REPORT_LIMITS.url
const MAX_LOGGED_USER_AGENT_LENGTH = 500

// Schema for error log query parameters
const errorLogQuerySchema = z.object({
  source: z.enum(['frontend', 'backend']).optional(),
  level: z.enum(['error', 'warning', 'info']).optional(),
  resolved: z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return undefined
    if (typeof val === 'string') {
      return val === 'true'
    }
    if (typeof val === 'boolean') {
      return val
    }
    return undefined
  }, z.boolean().optional()),
  page: z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return undefined
    if (typeof val === 'string') {
      const num = parseInt(val, 10)
      return isNaN(num) ? undefined : num
    }
    return val
  }, z.number().int().positive().max(MAX_PAGE, `The highest page is ${MAX_PAGE}.`).optional()),
  limit: z.preprocess((val) => {
    if (val === undefined || val === null || val === '') return undefined
    if (typeof val === 'string') {
      const num = parseInt(val, 10)
      return isNaN(num) ? undefined : Math.min(num, 100)
    }
    return val
  }, z.number().int().positive().max(100).optional()),
  search: z.string().optional(),
})

/**
 * Create error logs routes
 */
export function createErrorLogsRoutes(database: Database): Hono {
  const errorLogsRoutes = new Hono()
  const authMiddleware = createAuthMiddleware(database)
  const optionalAuthMiddleware = createOptionalAuthMiddleware(database)
  const adminMiddleware = createAdminMiddleware(database)

  // POST /api/error-logs - Accept frontend error reports
  // Use optional auth so errors can be logged even if session expired
  // Rate limited to prevent error-log flooding (60 requests per minute per IP), and capped in
  // size (ERROR_REPORT_LIMITS): 413 for an oversized body, 400 for an oversized field.
  const errorReportBodyLimit = bodyLimit({
    maxSize: ERROR_REPORT_LIMITS.bodyBytes,
    onError: () => {
      throw new PayloadTooLargeError(`Error report body is over ${ERROR_REPORT_LIMITS.bodyBytes} bytes`)
    },
  })
  errorLogsRoutes.post('/', rateLimit(60, 60 * 1000), errorReportBodyLimit, optionalAuthMiddleware, async (c) => {
    try {
      const body = await c.req.json()
      const errorData = errorReportSchema.parse(body)
      
      // Extract context from request
      // User may be undefined if not authenticated (e.g., session expired)
      const user = c.get('user')
      const clientUrl = typeof errorData.context?.url === 'string' ? errorData.context.url : undefined
      const url = (clientUrl || c.req.header('referer') || c.req.url).slice(0, MAX_LOGGED_URL_LENGTH)
      const userAgent = c.req.header('user-agent')?.slice(0, MAX_LOGGED_USER_AGENT_LENGTH)
      
      const errorContext: ErrorLogContext = {
        userId: user?.id,
        url,
        userAgent,
        additionalContext: {
          ...errorData.context,
          pageUrl: url,
        },
      }
      
      // Log the error
      // If stack trace exists, create Error object and preserve the original client-side stack
      let errorToLog: unknown = errorData.message
      if (errorData.stack) {
        const error = new Error(errorData.message)
        error.stack = errorData.stack // Preserve the original client-side stack trace
        if (errorData.errorCode) {
          error.name = errorData.errorCode
        }
        errorToLog = error
      }
      
      await logFrontendError(
        database,
        errorData.level,
        errorData.message,
        errorToLog,
        errorContext
      )
      
      return c.json({ success: true }, 201)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // GET /api/error-logs - Retrieve error logs with filtering and pagination
  errorLogsRoutes.get('/', adminMiddleware, async (c) => {
    try {
      const queryParams = errorLogQuerySchema.parse(c.req.query())
      const { source, level, resolved, page, limit, search } = queryParams
      
      // Build query
      let query = database.select().from(errorLogs)
      
      // Apply filters
      const conditions = []
      if (source) {
        conditions.push(eq(errorLogs.source, source))
      }
      if (level) {
        conditions.push(eq(errorLogs.level, level))
      }
      if (resolved !== undefined) {
        conditions.push(eq(errorLogs.resolved, resolved))
      }
      if (search) {
        conditions.push(
          or(
            likeContains(errorLogs.message, search),
            likeContains(errorLogs.errorCode, search),
            likeContains(sql`CAST(${errorLogs.context} AS TEXT)`, search)
          )!
        )
      }
      
      if (conditions.length > 0) {
        query = query.where(and(...conditions)) as any
      }
      
      // Order by timestamp descending (newest first)
      query = query.orderBy(desc(errorLogs.timestamp)) as any
      
      // Get total count for pagination
      let countQuery = database
        .select({ count: sql<number>`count(*)` })
        .from(errorLogs)
      
      if (conditions.length > 0) {
        countQuery = countQuery.where(and(...conditions)) as any
      }
      
      const [{ count: totalCount }] = await countQuery
      
      // Apply pagination only if provided
      const returnAll = page === undefined && limit === undefined
      if (!returnAll && page !== undefined && limit !== undefined) {
        const offset = (page - 1) * limit
        query = query.limit(limit).offset(offset) as any
      }
      
      const logs = await query
      
      return c.json({
        logs,
        pagination: returnAll ? undefined : {
          page: page || 1,
          limit: limit || 50,
          total: totalCount,
          totalPages: Math.ceil(totalCount / (limit || 50)),
        },
      })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // GET /api/error-logs/:id - Get a specific error log
  errorLogsRoutes.get('/:id', adminMiddleware, async (c) => {
    try {
      const id = parseInt(requireParam(c, 'id'))
      
      if (isNaN(id)) {
        return c.json({ error: 'Invalid error log ID' }, 400)
      }
      
      const log = await database
        .select()
        .from(errorLogs)
        .where(eq(errorLogs.id, id))
        .get()
      
      if (!log) {
        return c.json({ error: 'Error log not found' }, 404)
      }
      
      return c.json(log)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // PATCH /api/error-logs/:id/resolve - Mark error as resolved
  errorLogsRoutes.patch('/:id/resolve', adminMiddleware, async (c) => {
    try {
      const id = parseInt(requireParam(c, 'id'))
      
      if (isNaN(id)) {
        return c.json({ error: 'Invalid error log ID' }, 400)
      }
      
      const user = c.get('user')!
      
      const log = await database
        .select()
        .from(errorLogs)
        .where(eq(errorLogs.id, id))
        .get()
      
      if (!log) {
        return c.json({ error: 'Error log not found' }, 404)
      }
      
      await withWriteTransaction(database, async (tx) => {
        await tx
          .update(errorLogs)
          .set({
            resolved: true,
            resolvedAt: utcNow(),
            resolvedBy: user.id,
          })
          .where(eq(errorLogs.id, id))

        await recordActivity(tx, {
          action: 'error_log.resolved',
          targetType: 'error_log',
          targetId: id,
          targetLabel: `Error log #${id}`,
          summary: {
            errorLogId: id,
            resolved: true,
          },
          targets: [{ entityType: 'error_log', entityId: id, relation: 'updated' }],
        })
      })
      
      return c.json({ success: true })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  // POST /api/error-logs/cleanup - Clean up old error logs based on retention policy
  errorLogsRoutes.post('/cleanup', adminMiddleware, async (c) => {
    try {
      // Optional retention days override in request body
      let retentionDays: number | undefined = undefined
      try {
        const body = await c.req.json()
        if (body && typeof body.retentionDays !== 'undefined') {
          retentionDays = parseInt(String(body.retentionDays), 10)
          if (isNaN(retentionDays) || retentionDays < 0) {
            return c.json({ error: 'Invalid retentionDays value. Must be a positive number.' }, 400)
          }
        }
      } catch {
        // No body provided, use default from env var
      }
      
      const result = await withWriteTransaction(database, async (tx) => {
        const cleanupResult = await cleanupOldErrorLogs(tx, retentionDays)
        await recordActivity(tx, {
          action: 'error_log.cleaned_up',
          summary: {
            deletedCount: cleanupResult.deleted,
            retentionDays: cleanupResult.retentionDays,
          },
        })
        return cleanupResult
      })
      
      return c.json({
        success: true,
        deleted: result.deleted,
        retentionDays: result.retentionDays,
        message: `Deleted ${result.deleted} error log(s) older than ${result.retentionDays} days`,
      })
    } catch (error) {
      return handleRouteError(error, c)
    }
  })

  return errorLogsRoutes
}
