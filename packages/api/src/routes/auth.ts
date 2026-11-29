import { Hono } from 'hono'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import { users, sessions } from '../db/schema'
import { eq, and, isNull, gt, ne, or, sql } from 'drizzle-orm'
import bcrypt from 'bcryptjs'
import { z } from 'zod'
import type { Database } from '../db/client'
import { getPasswordRequirements, getSessionSettings } from '../lib/settings'
import { createAuthMiddleware, createAdminMiddleware } from '../middleware/auth'
import { rateLimit } from '../middleware/rate-limit'
import { getRequestId } from '../middleware/request-context'
import { ConflictError, handleRouteError, NotFoundError, ValidationError } from '../lib/error-handler'
import {
  toPublicUser,
  toActorRole,
  verifyLoginCredentials,
  verifyPasswordConstantTime,
  recordFailedLoginAttempt,
  createUserSession,
  deleteSessionByToken,
  logoutSessionByToken,
  deleteUserSessions,
  registerApprovedUser,
  assertUserIdentityFree,
  BCRYPT_COST,
} from '../lib/auth/auth-service'
import { withWriteTransaction } from '../db/write-transaction'
import {
  exemptCurrentRequestFromActivityGuard,
  recordActivity,
  updateActorContext,
  type FieldChange,
} from '../lib/activity'
import { listUserConnectedApps, revokeConnectedApp } from '../lib/mcp/connected-apps'

function publicUserResponse(user: ReturnType<typeof toPublicUser>) {
  return { user: { ...user, username: user.username || undefined } }
}
import { toStoredTimestamp, utcNow } from '../lib/datetime'
import { requireParam, setsNoField } from '../lib/common-validators'

/** 400 for a PATCH or PUT whose body sets no field. */
const NOTHING_TO_UPDATE = 'Nothing to update: send at least one field to change.'

export interface CreateAuthRoutesOptions {
  /** Injectable clock for deterministic testing of failed sign-in grouping. */
  now?: () => Date
}

export function createAuthRoutes(
  database: Database,
  settingsDb?: Database,
  options?: CreateAuthRoutesOptions,
) {
  const auth = new Hono()
  // Use settingsDb if provided (for tests), otherwise use the passed database
  const dbForSettings = settingsDb || database
  const getNow = options?.now ?? (() => new Date())
  
  // Create middleware with the test database
  const authMiddleware = createAuthMiddleware(database)
  const adminMiddleware = createAdminMiddleware(database)

  // Helper to get password requirements from the correct database
  const getPasswordRequirementsFromDb = async () => {
    const dbForSettings = settingsDb || database
    return await getPasswordRequirements(dbForSettings)
  }

  // Helper to get session settings from the correct database
  const getSessionSettingsFromDb = async () => {
    const dbForSettings = settingsDb || database
    return await getSessionSettings(dbForSettings)
  }

const loginSchema = z.object({
  emailOrUsername: z.string().min(1),
  password: z.string().min(1),
})

/** Usernames cannot contain "@", so a username can never be confused with an email at login. */
const usernameSchema = z
  .string()
  .min(1)
  .refine((value) => !value.includes('@'), { message: 'Username cannot contain "@"' })
  .optional()
  .nullable()

// Dynamic register schema - password min length will be set based on settings
const createRegisterSchema = async () => {
  const passwordRequirements = await getPasswordRequirementsFromDb()
  if (!passwordRequirements) {
    throw new Error('Password requirements are not configured. Please run database initialization.')
  }
  const minLength = passwordRequirements.minLength
  return z.object({
    email: z.string().email(),
    name: z.string().min(1),
    username: usernameSchema,
    password: z.string().min(minLength),
    role: z.enum(['admin', 'member', 'viewer']).default('member'),
  })
}

// Login - rate limited for brute force protection (10 attempts per minute per IP)
auth.post('/login', rateLimit(10, 60 * 1000), async (c) => {
  try {
    const body = await c.req.json()
    const { emailOrUsername, password } = loginSchema.parse(body)
    const now = getNow()

    const user = await verifyLoginCredentials(database, emailOrUsername, password, { now })
    const { sessionToken, maxAgeSeconds } = await withWriteTransaction(database, async (tx) => {
      const session = await createUserSession(tx, user.id, settingsDb ?? tx)
      const timestamp = toStoredTimestamp(now)

      // Update last login
      await tx
        .update(users)
        .set({ lastLogin: timestamp })
        .where(eq(users.id, user.id))

      await recordActivity(tx, {
        action: 'auth.login_succeeded',
        targetType: 'user',
        targetId: user.id,
        targetLabel: user.name,
        summary: { method: 'password' },
        occurredAt: timestamp,
        actor: {
          actorType: 'user',
          userId: user.id,
          actorName: user.name,
          actorRole: toActorRole(user.role),
          channel: 'web',
        },
      })

      return session
    })

    updateActorContext({
      actorType: 'user',
      userId: user.id,
      actorName: user.name,
      actorRole: toActorRole(user.role),
    })

    setCookie(c, 'session_id', sessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: maxAgeSeconds,
      path: '/',
    })

    const publicUser = toPublicUser(user)
    return c.json({
      user: {
        ...publicUser,
        username: publicUser.username || undefined,
      },
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// Self-register (public, rate-limited) - creates user with approvedAt=null
const createSelfRegisterSchema = async () => {
  const passwordRequirements = await getPasswordRequirementsFromDb()
  if (!passwordRequirements) {
    throw new Error('Password requirements are not configured. Please run database initialization.')
  }
  const minLength = passwordRequirements.minLength
  return z.object({
    email: z.string().email(),
    name: z.string().min(1),
    username: usernameSchema,
    password: z.string().min(minLength),
  })
}

auth.post('/self-register', rateLimit(5, 60 * 1000), async (c) => {
  try {
    const body = await c.req.json()
    const schema = await createSelfRegisterSchema()
    const data = schema.parse(body)

    await assertUserIdentityFree(database, { email: data.email, username: data.username })

    const passwordHash = await bcrypt.hash(data.password, BCRYPT_COST)
    const createdAt = utcNow()

    const user = await withWriteTransaction(database, async (tx) => {
      const [created] = await tx
        .insert(users)
        .values({
          email: data.email,
          username: data.username || null,
          name: data.name,
          passwordHash,
          role: 'member',
          createdAt,
          approvedAt: null, // Pending admin approval
        })
        .returning()

      await recordActivity(tx, {
        action: 'auth.self_registered',
        targetType: 'user',
        targetId: created.id,
        targetLabel: created.name,
        summary: { pendingApproval: true },
        targets: [{ entityType: 'user', entityId: created.id, relation: 'created' }],
        actor: {
          actorType: 'anonymous',
          userId: null,
          actorName: null,
          actorRole: null,
          channel: 'web',
        },
      })

      return created
    })

    return c.json({
      user: {
        id: user.id,
        email: user.email,
        username: user.username || undefined,
        name: user.name,
        role: user.role,
      },
    }, 201)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// Logout
auth.post('/logout', async (c) => {
  const sessionToken = getCookie(c, 'session_id')
  let endedSession = false
  if (sessionToken) {
    endedSession = await logoutSessionByToken(database, sessionToken, { now: getNow() })
  }
  if (!endedSession) {
    exemptCurrentRequestFromActivityGuard('Logout with no active session')
  }
  deleteCookie(c, 'session_id')
  return c.json({ message: 'Logged out' })
})

// Get current user (requires authentication)
auth.get('/me', authMiddleware, async (c) => {
  const user = c.get('user')!
  const fullUser = await database.select().from(users).where(eq(users.id, user.id)).get()
  if (!fullUser) {
    return c.json({ error: 'User not found' }, 404)
  }
  const publicUser = toPublicUser(fullUser)
  return c.json({
    user: { ...publicUser, username: publicUser.username || undefined },
  })
})

// Register (admin only in production)
auth.post('/register', adminMiddleware, async (c) => {
  try {
    const body = await c.req.json()
    const registerSchema = await createRegisterSchema()
    const data = registerSchema.parse(body)
    const user = await registerApprovedUser(database, {
      email: data.email,
      name: data.name,
      username: data.username,
      password: data.password,
      role: data.role,
    })
    return c.json(publicUserResponse(toPublicUser(user)), 201)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
  })

// Get current user (alias for /me)
auth.get('/current', authMiddleware, async (c) => {
  const user = c.get('user')!
  const fullUser = await database.select().from(users).where(eq(users.id, user.id)).get()
  if (!fullUser) {
    return c.json({ error: 'User not found' }, 404)
  }
  const publicUser = toPublicUser(fullUser)
  return c.json({
    user: { ...publicUser, username: publicUser.username || undefined },
  })
})

// Update current user profile (self-service)
auth.patch('/me', authMiddleware, async (c) => {
  try {
    const currentUser = c.get('user')!
    const body = await c.req.json()
    const updateSchema = z.object({
      name: z.string().min(1).optional(),
      email: z.string().email().optional(),
      username: usernameSchema,
    })
    const data = updateSchema.parse(body)

    // Get current user from database
    const existing = await database
      .select()
      .from(users)
      .where(eq(users.id, currentUser.id))
      .get()

    if (!existing) {
      return c.json({ error: 'User not found' }, 404)
    }

    if (setsNoField(data)) {
      throw new ValidationError(NOTHING_TO_UPDATE)
    }

    await assertUserIdentityFree(database, { email: data.email, username: data.username }, currentUser.id)

    const updated = await withWriteTransaction(database, async (tx) => {
      const [row] = await tx
        .update(users)
        .set(data)
        .where(eq(users.id, currentUser.id))
        .returning()

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime invariant per avoid-masking-bugs: update must return row
      if (!row) {
        return null
      }

      const changes: Record<string, FieldChange> = {}
      if (data.name !== undefined && data.name !== existing.name) {
        changes.name = { from: existing.name, to: row.name }
      }
      if (data.email !== undefined && data.email !== existing.email) {
        changes.email = { from: existing.email, to: row.email }
      }
      if (data.username !== undefined && (data.username ?? null) !== (existing.username ?? null)) {
        changes.username = { from: existing.username ?? null, to: row.username ?? null }
      }

      await recordActivity(tx, {
        action: 'user.updated',
        targetType: 'user',
        targetId: row.id,
        targetLabel: row.name,
        summary: { changes },
        targets: [{ entityType: 'user', entityId: row.id, relation: 'updated' }],
      })

      return row
    })

    if (!updated) {
      return c.json({ error: 'User not found' }, 404)
    }
    return c.json({
      user: {
        id: updated.id,
        email: updated.email,
        username: updated.username || undefined,
        name: updated.name,
        role: updated.role,
      },
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// Change current user password (self-service)
auth.patch('/me/password', authMiddleware, async (c) => {
  try {
    const currentUser = c.get('user')!
    const body = await c.req.json()
    const schema = z.object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(1),
    })
    const { currentPassword, newPassword } = schema.parse(body)

    // Get password requirements
    const passwordRequirements = await getPasswordRequirementsFromDb()
    if (!passwordRequirements) {
      throw new Error('Password requirements are not configured')
    }

    if (newPassword.length < passwordRequirements.minLength) {
      return c.json({ 
        error: `Password must be at least ${passwordRequirements.minLength} characters` 
      }, 400)
    }

    // Get current user from database
    const existing = await database
      .select()
      .from(users)
      .where(eq(users.id, currentUser.id))
      .get()

    if (!existing) {
      return c.json({ error: 'User not found' }, 404)
    }

    // Verify current password
    const valid = await bcrypt.compare(currentPassword, existing.passwordHash)
    if (!valid) {
      return c.json({ error: 'Current password is incorrect' }, 401)
    }

    // Hash new password
    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST)

    await withWriteTransaction(database, async (tx) => {
      await tx
        .update(users)
        .set({ passwordHash })
        .where(eq(users.id, currentUser.id))

      // Revoke all existing sessions except the current one for security
      // (all of them when there is no session cookie)
      await deleteUserSessions(tx, currentUser.id, getCookie(c, 'session_id'), {
        revokedBy: 'self',
        requestId: getRequestId(c),
      })

      await recordActivity(tx, {
        action: 'user.password_changed',
        targetType: 'user',
        targetId: currentUser.id,
        targetLabel: existing.name,
        summary: { selfService: true },
        targets: [{ entityType: 'user', entityId: currentUser.id, relation: 'updated' }],
      })
    })

    return c.json({ message: 'Password changed successfully' })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// List active Connected apps for the current user
auth.get('/me/connected-apps', authMiddleware, async (c) => {
  try {
    const currentUser = c.get('user')!
    const apps = await listUserConnectedApps(database, currentUser.id)
    return c.json({ connectedApps: apps })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Disconnect one of the current user's Connected apps
auth.delete('/me/connected-apps/:id', authMiddleware, async (c) => {
  try {
    const currentUser = c.get('user')!
    const connectionId = requireParam(c, 'id')
    const revoked = await revokeConnectedApp(database, connectionId, {
      userId: currentUser.id,
      revokedBy: 'self',
      requestId: getRequestId(c),
    })
    if (!revoked) {
      throw new NotFoundError('Connected app')
    }
    return c.json({ message: 'Connected app disconnected' })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// List all users (admin only, requires authentication)
auth.get('/users', adminMiddleware, async (c) => {
  try {
    const includeDeleted = c.req.query('includeDeleted') === 'true'
    
    let query = database
      .select({
        id: users.id,
        email: users.email,
        username: users.username,
        name: users.name,
        role: users.role,
        createdAt: users.createdAt,
        lastLogin: users.lastLogin,
        deletedAt: users.deletedAt,
        approvedAt: users.approvedAt,
      })
      .from(users)
    
    // Exclude soft-deleted users unless explicitly requested
    if (!includeDeleted) {
      query = query.where(isNull(users.deletedAt)) as any
    }
    
    const allUsers = await query.orderBy(users.name)
    
    return c.json({ users: allUsers })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Switch user (for shared workstations - requires password confirmation and authentication)
// Rate limited like login: it verifies another user's password.
auth.post('/switch', rateLimit(10, 60 * 1000), authMiddleware, async (c) => {
  try {
    const currentUser = c.get('user')!
    const body = await c.req.json()
    const schema = z.object({
      userId: z.number().int(),
      password: z.string().min(1),
    })
    
    const { userId, password } = schema.parse(body)
    
    // Get the target user (exclude soft-deleted)
    const targetUser = await database
      .select()
      .from(users)
      .where(and(
        eq(users.id, userId),
        isNull(users.deletedAt)
      ))
      .get()
    
    // Same response for a missing user and a wrong password, so the endpoint does not reveal
    // which accounts exist; approval status is only reported after the password checks out.
    const now = getNow()
    const valid = await verifyPasswordConstantTime(password, targetUser?.passwordHash)
    if (!targetUser || !valid) {
      await recordFailedLoginAttempt(database, {
        targetUser,
        reason: 'invalid_password',
        now,
      })
      return c.json({ error: 'Invalid password' }, 401)
    }

    if (!targetUser.approvedAt) {
      await recordFailedLoginAttempt(database, {
        targetUser,
        reason: 'pending_approval',
        now,
      })
      return c.json({ error: 'Account pending approval' }, 401)
    }
    
    // Get session settings
    const sessionSettings = await getSessionSettingsFromDb()
    if (!sessionSettings) {
      throw new Error('Session settings are not configured. Please run database initialization.')
    }

    const oldSessionToken = getCookie(c, 'session_id')
    const { sessionToken, maxAgeSeconds } = await withWriteTransaction(database, async (tx) => {
      // Delete old session
      if (oldSessionToken) {
        await deleteSessionByToken(tx, oldSessionToken)
      }

      // Create new session for target user
      const createdSession = await createUserSession(tx, targetUser.id, settingsDb ?? tx)
      const timestamp = toStoredTimestamp(now)

      // Update last login
      await tx
        .update(users)
        .set({ lastLogin: timestamp })
        .where(eq(users.id, targetUser.id))

      await recordActivity(tx, {
        action: 'auth.user_switched',
        targetType: 'user',
        targetId: targetUser.id,
        targetLabel: targetUser.name,
        summary: {
          fromUserId: currentUser.id,
          fromUserName: currentUser.name,
          toUserId: targetUser.id,
          toUserName: targetUser.name,
        },
        targets: [
          { entityType: 'user', entityId: targetUser.id, relation: 'primary' },
          { entityType: 'user', entityId: currentUser.id, relation: 'affected' },
        ],
        occurredAt: timestamp,
      })

      return createdSession
    })
    
    setCookie(c, 'session_id', sessionToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: maxAgeSeconds,
      path: '/',
    })
    
    return c.json({
      user: {
        id: targetUser.id,
        email: targetUser.email,
        username: targetUser.username || undefined,
        name: targetUser.name,
        role: targetUser.role,
      },
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// Update user (admin only)
auth.put('/users/:id', adminMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      return c.json({ error: 'Invalid user ID' }, 400)
    }

    const body = await c.req.json()
    const updateSchema = z.object({
      name: z.string().min(1).optional(),
      email: z.string().email().optional(),
      username: usernameSchema,
      role: z.enum(['admin', 'member', 'viewer']).optional(),
    })
    const data = updateSchema.parse(body)

    // Check if user exists (including soft-deleted for admin operations)
    const existing = await database
      .select()
      .from(users)
      .where(eq(users.id, id))
      .get()

    if (!existing) {
      return c.json({ error: 'User not found' }, 404)
    }

    if (setsNoField(data)) {
      throw new ValidationError(NOTHING_TO_UPDATE)
    }

    await assertUserIdentityFree(database, { email: data.email, username: data.username }, id)

    // Prevent removing the last admin
    if (data.role && data.role !== 'admin' && existing.role === 'admin') {
      const countResult = await database
        .select({ count: sql<number>`count(*)` })
        .from(users)
        .where(and(
          eq(users.role, 'admin'),
          isNull(users.deletedAt)
        ))
      const adminCount = Number(countResult[0]?.count ?? 0)
      if (adminCount <= 1) {
        return c.json({ error: 'Cannot remove the last admin' }, 400)
      }
    }

    const updated = await withWriteTransaction(database, async (tx) => {
      const [row] = await tx
        .update(users)
        .set(data)
        .where(eq(users.id, id))
        .returning()

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- runtime invariant per avoid-masking-bugs: update must return row
      if (!row) {
        return null
      }

      const changes: Record<string, FieldChange> = {}
      if (data.name !== undefined && data.name !== existing.name) {
        changes.name = { from: existing.name, to: row.name }
      }
      if (data.email !== undefined && data.email !== existing.email) {
        changes.email = { from: existing.email, to: row.email }
      }
      if (data.username !== undefined && (data.username ?? null) !== (existing.username ?? null)) {
        changes.username = { from: existing.username ?? null, to: row.username ?? null }
      }
      if (data.role !== undefined && data.role !== existing.role) {
        changes.role = { from: existing.role, to: row.role }
      }

      await recordActivity(tx, {
        action: 'user.updated',
        targetType: 'user',
        targetId: row.id,
        targetLabel: row.name,
        summary: { changes },
        targets: [{ entityType: 'user', entityId: row.id, relation: 'updated' }],
      })

      return row
    })

    if (!updated) {
      return c.json({ error: 'User not found' }, 404)
    }
    return c.json({
      user: {
        id: updated.id,
        email: updated.email,
        username: updated.username || undefined,
        name: updated.name,
        role: updated.role,
        createdAt: updated.createdAt,
        lastLogin: updated.lastLogin,
        deletedAt: updated.deletedAt,
        approvedAt: updated.approvedAt ?? undefined,
      },
    })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// Approve user (admin only) - allows pending self-registered users to log in
auth.patch('/users/:id/approve', adminMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      return c.json({ error: 'Invalid user ID' }, 400)
    }

    const existing = await database
      .select()
      .from(users)
      .where(and(
        eq(users.id, id),
        isNull(users.deletedAt)
      ))
      .get()

    if (!existing) {
      return c.json({ error: 'User not found' }, 404)
    }

    const approvedAt = utcNow()
    await withWriteTransaction(database, async (tx) => {
      await tx
        .update(users)
        .set({ approvedAt })
        .where(eq(users.id, id))

      await recordActivity(tx, {
        action: 'user.approved',
        targetType: 'user',
        targetId: existing.id,
        targetLabel: existing.name,
        summary: { role: toActorRole(existing.role) },
        targets: [{ entityType: 'user', entityId: existing.id, relation: 'updated' }],
      })
    })

    return c.json({
      user: {
        id: existing.id,
        email: existing.email,
        username: existing.username || undefined,
        name: existing.name,
        role: existing.role,
        approvedAt,
      },
    })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Reset user password (admin only)
auth.patch('/users/:id/password', adminMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      return c.json({ error: 'Invalid user ID' }, 400)
    }

    const body = await c.req.json()
    const schema = z.object({
      password: z.string().min(1),
    })
    const { password } = schema.parse(body)

    // Get password requirements
    const passwordRequirements = await getPasswordRequirementsFromDb()
    if (!passwordRequirements) {
      throw new Error('Password requirements are not configured')
    }

    if (password.length < passwordRequirements.minLength) {
      return c.json({ 
        error: `Password must be at least ${passwordRequirements.minLength} characters` 
      }, 400)
    }

    // Check if user exists
    const existing = await database
      .select()
      .from(users)
      .where(eq(users.id, id))
      .get()

    if (!existing) {
      return c.json({ error: 'User not found' }, 404)
    }

    // Hash new password
    const passwordHash = await bcrypt.hash(password, BCRYPT_COST)

    await withWriteTransaction(database, async (tx) => {
      await tx
        .update(users)
        .set({ passwordHash })
        .where(eq(users.id, id))

      // Revoke all existing sessions for this user
      const { sessionsRevoked } = await deleteUserSessions(tx, id, undefined, {
        revokedBy: 'password_reset',
        requestId: getRequestId(c),
      })

      await recordActivity(tx, {
        action: 'user.password_reset',
        targetType: 'user',
        targetId: existing.id,
        targetLabel: existing.name,
        summary: { sessionsRevoked },
        targets: [{ entityType: 'user', entityId: existing.id, relation: 'updated' }],
      })
    })

    return c.json({ message: 'Password reset successfully' })
  } catch (error) {
    if (error instanceof z.ZodError) {
      return c.json({ error: 'Invalid input', details: error.issues }, 400)
    }
    return handleRouteError(error, c)
  }
})

// Soft delete user (admin only)
auth.delete('/users/:id', adminMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      return c.json({ error: 'Invalid user ID' }, 400)
    }

    // Check if user exists
    const existing = await database
      .select()
      .from(users)
      .where(and(
        eq(users.id, id),
        isNull(users.deletedAt)
      ))
      .get()

    if (!existing) {
      return c.json({ error: 'User not found' }, 404)
    }

    // Prevent deleting the last admin
    if (existing.role === 'admin') {
      const adminCount = await database
        .select()
        .from(users)
        .where(and(
          eq(users.role, 'admin'),
          isNull(users.deletedAt)
        ))
        .then(rows => rows.length)

      if (adminCount <= 1) {
        return c.json({ error: 'Cannot delete the last admin' }, 400)
      }
    }

    // Soft delete: set deletedAt timestamp
    const deletedAt = utcNow()
    const softDeleted = await withWriteTransaction(database, async (tx) => {
      const rows = await tx
        .update(users)
        .set({ deletedAt })
        .where(eq(users.id, id))
        .returning()

      if (rows.length === 0) {
        return rows
      }

      // Revoke all existing sessions for this user
      const { sessionsRevoked, connectedAppsRevoked } = await deleteUserSessions(tx, id, undefined, {
        revokedBy: 'user_deleted',
        requestId: getRequestId(c),
      })

      await recordActivity(tx, {
        action: 'user.deleted',
        targetType: 'user',
        targetId: existing.id,
        targetLabel: existing.name,
        summary: {
          role: toActorRole(existing.role),
          sessionsRevoked,
          connectedAppsRevoked,
          destructive: true,
        },
        targets: [{ entityType: 'user', entityId: existing.id, relation: 'deleted' }],
      })

      return rows
    })

    if (softDeleted.length === 0) {
      return c.json({ error: 'User not found' }, 404)
    }

    return c.json({ message: 'User deleted successfully' })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Restore soft-deleted user (admin only)
auth.post('/users/:id/restore', adminMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      return c.json({ error: 'Invalid user ID' }, 400)
    }

    // Check if user exists and is soft-deleted
    const existing = await database
      .select()
      .from(users)
      .where(eq(users.id, id))
      .get()

    if (!existing) {
      return c.json({ error: 'User not found' }, 404)
    }

    if (!existing.deletedAt) {
      return c.json({ error: 'User is not deleted' }, 400)
    }

    // Emails and usernames are unique across all users; check both before restoring.
    for (const [label, column, value] of [
      ['email', users.email, existing.email],
      ['username', users.username, existing.username],
    ] as const) {
      if (!value) continue
      const holder = await database
        .select({ id: users.id })
        .from(users)
        .where(and(eq(column, value), ne(users.id, id)))
        .get()
      if (holder) {
        throw new ConflictError(`Cannot restore user: ${label} is already in use by another user`)
      }
    }

    // Restore: clear deletedAt
    const restored = await withWriteTransaction(database, async (tx) => {
      await tx
        .update(users)
        .set({ deletedAt: null })
        .where(eq(users.id, id))

      const [row] = await tx
        .select()
        .from(users)
        .where(eq(users.id, id))
        .limit(1)

      await recordActivity(tx, {
        action: 'user.restored',
        targetType: 'user',
        targetId: row.id,
        targetLabel: row.name,
        summary: { role: toActorRole(row.role) },
        targets: [{ entityType: 'user', entityId: row.id, relation: 'updated' }],
      })

      return row
    })

    return c.json({
      user: {
        id: restored.id,
        email: restored.email,
        username: restored.username || undefined,
        name: restored.name,
        role: restored.role,
        createdAt: restored.createdAt,
        lastLogin: restored.lastLogin,
        deletedAt: restored.deletedAt,
      },
    })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Get active sessions for a user (admin only). Each session is listed by its public id, which
// revokes it through DELETE /sessions/:id but cannot be used as a session cookie.
auth.get('/users/:id/sessions', adminMiddleware, async (c) => {
  try {
    const id = parseInt(requireParam(c, 'id'))
    if (isNaN(id)) {
      throw new ValidationError('Invalid user ID')
    }

    // Check if user exists
    const user = await database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, id))
      .get()

    if (!user) {
      throw new NotFoundError('User', id)
    }

    const now = Math.floor(Date.now() / 1000)
    const activeSessions = await database
      .select({
        id: sessions.id,
        expiresAt: sessions.expiresAt,
      })
      .from(sessions)
      .where(and(
        eq(sessions.userId, id),
        gt(sessions.expiresAt, now)
      ))

    return c.json({ sessions: activeSessions })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Revoke a session by its public id (admin only)
auth.delete('/sessions/:id', adminMiddleware, async (c) => {
  try {
    const publicId = requireParam(c, 'id')

    const deleted = await withWriteTransaction(database, async (tx) => {
      const rows = await tx
        .delete(sessions)
        .where(eq(sessions.id, publicId))
        .returning({ id: sessions.id, userId: sessions.userId })

      if (rows.length === 0) {
        return rows
      }

      const targetUser = await tx
        .select({ id: users.id, name: users.name })
        .from(users)
        .where(eq(users.id, rows[0].userId))
        .get()

      await recordActivity(tx, {
        action: 'session.revoked',
        targetType: 'session',
        targetId: publicId,
        targetLabel: targetUser?.name ?? publicId,
        summary: {
          ...(targetUser ? { targetUserId: targetUser.id, targetUserName: targetUser.name } : {}),
          revokedCount: 1,
        },
        targets: [
          { entityType: 'session', entityId: publicId, relation: 'deleted' },
          ...(targetUser
            ? [{ entityType: 'user' as const, entityId: targetUser.id, relation: 'affected' as const }]
            : []),
        ],
      })

      return rows
    })

    if (deleted.length === 0) {
      throw new NotFoundError('Session')
    }

    return c.json({ message: 'Session revoked successfully' })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// List active Connected apps for a user (admin only)
auth.get('/users/:id/connected-apps', adminMiddleware, async (c) => {
  try {
    const rawId = requireParam(c, 'id')
    const id = /^\d+$/.test(rawId) ? Number(rawId) : NaN
    if (!Number.isSafeInteger(id) || id <= 0) {
      throw new ValidationError('Invalid user ID')
    }

    const user = await database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, id))
      .get()

    if (!user) {
      throw new NotFoundError('User', id)
    }

    const apps = await listUserConnectedApps(database, id)
    return c.json({ connectedApps: apps })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

// Disconnect a Connected app by its public id (admin only)
auth.delete('/connected-apps/:id', adminMiddleware, async (c) => {
  try {
    const connectionId = requireParam(c, 'id')
    const revoked = await revokeConnectedApp(database, connectionId, {
      revokedBy: 'admin',
      requestId: getRequestId(c),
    })
    if (!revoked) {
      throw new NotFoundError('Connected app')
    }

    return c.json({ message: 'Connected app disconnected' })
  } catch (error) {
    return handleRouteError(error, c)
  }
})

  return auth
}

// Default export removed - routes must be created with database injection via createAuthRoutes()
// This will be handled in index.ts
