import type { Hono } from 'hono'
import type { Database } from '../db/client'
import { createAdminMiddleware } from '../middleware/auth'
import { parseId, requireParam } from '../lib/common-validators'
import { handleRouteError, UnauthorizedError, ValidationError } from '../lib/error-handler'
import { redactActivityEvent } from '../lib/activity/redaction'

/**
 * Register admin-only Activity event redaction route (#172).
 * Kept in its own module so #171's read routes in `routes/activity.ts` merge cleanly.
 */
export function registerActivityRedactionRoutes(activity: Hono, database: Database): void {
  const adminMiddleware = createAdminMiddleware(database)

  activity.post('/:id/redact', adminMiddleware, async (c) => {
    try {
      const id = parseId(requireParam(c, 'id'))
      if (!id) {
        throw new ValidationError('Invalid activity event ID')
      }

      const user = c.get('user')
      if (!user) {
        throw new UnauthorizedError('Authenticated administrator required')
      }

      const result = await redactActivityEvent(database, id, user.id)
      return c.json(result)
    } catch (error) {
      return handleRouteError(error, c)
    }
  })
}
