import { Context, Next } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { users } from '../db/schema'
import { eq, and, isNull } from 'drizzle-orm'
import type { Database } from '../db/client'
import { UnauthorizedError } from '../lib/error-handler'
import { findActiveSessionByToken } from '../lib/auth/auth-service'
import {
  getActorContext,
  runWithActorContext,
  updateActorContext,
} from '../lib/activity/context'
import { getRequestId } from './request-context'

export interface AuthUser {
  id: number
  email: string
  username?: string
  name: string
  role: 'admin' | 'member' | 'viewer'
}


// Store database in context for middleware to use
declare module 'hono' {
  interface ContextVariableMap {
    user?: AuthUser
    db?: Database // For test database injection
  }
}

export function createAuthMiddleware(database: Database) {
  return async (c: Context, next: Next) => {
    const dbToUse = database
    const sessionToken = getCookie(c, 'session_id')
    
    if (!sessionToken) {
      throw new UnauthorizedError('No session ID provided')
    }

    const session = await findActiveSessionByToken(dbToUse, sessionToken)

    if (!session) {
      deleteCookie(c, 'session_id')
      throw new UnauthorizedError('Invalid or expired session')
    }

    const user = await dbToUse
      .select({
        id: users.id,
        email: users.email,
        username: users.username,
        name: users.name,
        role: users.role,
      })
      .from(users)
      .where(and(
        eq(users.id, session.userId),
        isNull(users.deletedAt) // Exclude soft-deleted users
      ))
      .get()

    if (!user) {
      return c.json({ error: 'User not found' }, 404)
    }

    const authUser: AuthUser = {
      id: user.id,
      email: user.email,
      username: user.username || undefined,
      name: user.name,
      role: user.role as AuthUser['role'],
    }
    c.set('user', authUser)

    const actorPatch = {
      actorType: 'user' as const,
      userId: authUser.id,
      actorName: authUser.name,
      actorRole: authUser.role,
    }
    if (getActorContext()) {
      updateActorContext(actorPatch)
      await next()
    } else {
      await runWithActorContext(
        {
          ...actorPatch,
          channel: 'web',
          requestId: getRequestId(c),
        },
        () => next(),
      )
    }
  }
}

function runNextWithUserActor(c: Context, user: AuthUser, next: Next): Promise<void> {
  if (getActorContext()) {
    updateActorContext({
      actorType: 'user',
      userId: user.id,
      actorName: user.name,
      actorRole: user.role,
    })
    return next()
  }
  return runWithActorContext(
    {
      actorType: 'user',
      userId: user.id,
      actorName: user.name,
      actorRole: user.role,
      channel: 'web',
      requestId: getRequestId(c),
    },
    () => next(),
  )
}

export function createAdminMiddleware(database: Database) {
  const auth = createAuthMiddleware(database)
  return async (c: Context, next: Next) => {
    // First check authentication
    // If auth returns a Response (e.g., 404 for user not found), return it immediately
    const authResult = await auth(c, async () => {})
    if (authResult instanceof Response) {
      return authResult
    }
    
    const user = c.get('user')
    
    if (!user) {
      throw new UnauthorizedError('User not authenticated')
    }
    
    if (user.role !== 'admin') {
      return c.json({ error: 'Forbidden: Admin access required' }, 403)
    }
    
    await runNextWithUserActor(c, user, next)
  }
}

export function createMemberMiddleware(database: Database) {
  const auth = createAuthMiddleware(database)
  return async (c: Context, next: Next) => {
    // First check authentication
    // If auth returns a Response (e.g., 404 for user not found), return it immediately
    const authResult = await auth(c, async () => {})
    if (authResult instanceof Response) {
      return authResult
    }
    
    const user = c.get('user')
    
    if (!user) {
      throw new UnauthorizedError('User not authenticated')
    }
    
    if (user.role !== 'admin' && user.role !== 'member') {
      return c.json({ error: 'Forbidden: Member access required' }, 403)
    }
    
    await runNextWithUserActor(c, user, next)
  }
}

export function createOptionalAuthMiddleware(database: Database) {
  const auth = createAuthMiddleware(database)
  return async (c: Context, next: Next) => {
    // Same as authMiddleware but doesn't require auth
    // Only catch authentication errors (UnauthorizedError), let other errors propagate
    try {
      await auth(c, next)
    } catch (error) {
      // Only suppress authentication errors - allow route to proceed without auth
      if (error instanceof UnauthorizedError) {
        await next()
      } else {
        // Re-throw database errors and other system errors to global error handler
        throw error
      }
    }
  }
}
