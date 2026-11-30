import { eq, and, gt, gte, isNull, lte, ne, sql } from 'drizzle-orm'
import { createHash, randomBytes } from 'node:crypto'
import bcrypt from 'bcryptjs'
import { nanoid } from 'nanoid'
import type { Database } from '../../db/client'
import { withWriteTransaction } from '../../db/write-transaction'
import {
  activityEvents,
  oauthAuthorizationCodes,
  sessions,
  users,
  type users as usersTable,
} from '../../db/schema'
import { getSessionSettings } from '../settings'
import { ConflictError, UnauthorizedError, ValidationError } from '../error-handler'
import { toStoredTimestamp, utcNow } from '../datetime'
import { revokeAllUserConnectedApps } from '../mcp/connected-apps'
import { recordActivity, type ActorOverride, type ActorRole } from '../activity'

export type PublicUser = {
  id: number
  email: string
  username: string | null
  name: string
  role: string
}

export function toPublicUser(row: typeof usersTable.$inferSelect): PublicUser {
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    name: row.name,
    role: row.role,
  }
}

export async function findActiveUserByEmailOrUsername(
  database: Database,
  emailOrUsername: string
): Promise<typeof usersTable.$inferSelect | null> {
  // Email first: a username must never shadow another user's email address.
  const byEmail = await database
    .select()
    .from(users)
    .where(and(eq(users.email, emailOrUsername), isNull(users.deletedAt)))
    .get()
  if (byEmail) return byEmail
  return (
    (await database
      .select()
      .from(users)
      .where(and(eq(users.username, emailOrUsername), isNull(users.deletedAt)))
      .get()) ?? null
  )
}

/** bcrypt cost for every stored password hash, and for the throwaway hash in the login timing guard. */
export const BCRYPT_COST = 10

let dummyPasswordHash: string | null = null

/**
 * Check a password against a user's hash, or against a throwaway hash when there is no such
 * user, so a missing account takes as long to reject as a wrong password.
 */
export async function verifyPasswordConstantTime(password: string, passwordHash: string | undefined): Promise<boolean> {
  if (passwordHash) return bcrypt.compare(password, passwordHash)
  dummyPasswordHash ??= await bcrypt.hash('no-such-user', BCRYPT_COST)
  await bcrypt.compare(password, dummyPasswordHash)
  return false
}

export function toActorRole(role: string): ActorRole {
  return role === 'admin' || role === 'member' || role === 'viewer' ? role : 'viewer'
}

/**
 * Record a failed sign-in attempt in its own small transaction, grouped to at most one event
 * per attempted account per UTC minute (with `count` incremented on repeat attempts).
 * Attempts against accounts that do not exist share one "Unknown account" event per minute so
 * neither the log nor the client response leaks attempted identifiers or account existence.
 */
export async function recordFailedLoginAttempt(
  database: Database,
  params: {
    targetUser: Pick<typeof usersTable.$inferSelect, 'id' | 'name'> | null | undefined
    reason: 'invalid_credentials' | 'invalid_password' | 'pending_approval'
    now?: Date
    actor?: ActorOverride
  },
): Promise<void> {
  const nowDate = params.now ?? new Date()
  const timestamp = toStoredTimestamp(nowDate)
  const minutePrefix = timestamp.slice(0, 16)
  const minuteStart = `${minutePrefix}:00`
  const minuteEnd = `${minutePrefix}:59`
  const targetUser = params.targetUser ?? null
  const actor: ActorOverride = params.actor ?? {
    actorType: 'anonymous',
    userId: null,
    actorName: null,
    actorRole: null,
    channel: 'web',
  }

  await withWriteTransaction(database, async (tx) => {
    const existing = await tx
      .select({ id: activityEvents.id })
      .from(activityEvents)
      .where(
        and(
          eq(activityEvents.action, 'auth.login_failed'),
          gte(activityEvents.occurredAt, minuteStart),
          lte(activityEvents.occurredAt, minuteEnd),
          actor.userId != null
            ? eq(activityEvents.actorUserId, actor.userId)
            : isNull(activityEvents.actorUserId),
          targetUser
            ? and(
                eq(activityEvents.targetType, 'user'),
                eq(activityEvents.targetId, String(targetUser.id)),
              )
            : and(isNull(activityEvents.targetType), isNull(activityEvents.targetId)),
        ),
      )
      .get()

    if (existing) {
      await tx
        .update(activityEvents)
        .set({ count: sql`${activityEvents.count} + 1` })
        .where(eq(activityEvents.id, existing.id))
      return
    }

    await recordActivity(tx, {
      action: 'auth.login_failed',
      outcome: 'failed',
      targetType: targetUser ? 'user' : null,
      targetId: targetUser ? targetUser.id : null,
      targetLabel: targetUser ? targetUser.name : 'Unknown account',
      summary: {
        reason: params.reason,
        unknownAccount: targetUser === null,
      },
      occurredAt: timestamp,
      actor,
    })
  })
}

export type LoginCredentialCheckResult =
  | { ok: true; user: typeof usersTable.$inferSelect }
  | { ok: false; reason: 'invalid_credentials' | 'pending_approval'; message: string }

/**
 * Shared credential verification used by both browser sign-in (`POST /api/auth/login`)
 * and server-to-server credential verification (`POST /api/integrations/v1/auth/verify`).
 * Performs email-first lookup, constant-time bcrypt verification, soft-delete exclusion,
 * approval check, and grouped failed-sign-in Activity event recording.
 */
export async function checkLoginCredentials(
  database: Database,
  emailOrUsername: string,
  password: string,
  options?: { now?: Date },
): Promise<LoginCredentialCheckResult> {
  const user = await findActiveUserByEmailOrUsername(database, emailOrUsername)
  const valid = await verifyPasswordConstantTime(password, user?.passwordHash)
  if (!user || !valid) {
    await recordFailedLoginAttempt(database, {
      targetUser: user,
      reason: 'invalid_credentials',
      now: options?.now,
    })
    return { ok: false, reason: 'invalid_credentials', message: 'Invalid credentials' }
  }
  if (!user.approvedAt) {
    await recordFailedLoginAttempt(database, {
      targetUser: user,
      reason: 'pending_approval',
      now: options?.now,
    })
    return { ok: false, reason: 'pending_approval', message: 'Account pending approval' }
  }
  return { ok: true, user }
}

export async function verifyLoginCredentials(
  database: Database,
  emailOrUsername: string,
  password: string,
  options?: { now?: Date },
): Promise<typeof usersTable.$inferSelect> {
  const result = await checkLoginCredentials(database, emailOrUsername, password, options)
  if (!result.ok) {
    throw new UnauthorizedError(result.message)
  }
  return result.user
}

/**
 * SHA-256 of a session cookie token, hex encoded. The sessions table stores only this hash, so a
 * copy of the database or an admin session listing cannot be replayed as a cookie. The token has
 * 256 bits of entropy, so an unsalted fast hash is enough and keeps the lookup an indexed equality.
 */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * Start a session for a user. Returns the cookie token, which is not stored, and the session's
 * public id, which admins list and revoke by.
 */
export async function createUserSession(
  database: Database,
  userId: number,
  settingsDatabase: Database = database
): Promise<{ sessionToken: string; publicId: string; expiresAt: number; maxAgeSeconds: number }> {
  const sessionSettings = await getSessionSettings(settingsDatabase)
  if (!sessionSettings) {
    throw new Error('Session settings are not configured. Please run database initialization.')
  }
  const maxAgeSeconds = sessionSettings.maxAgeSeconds
  const sessionToken = randomBytes(32).toString('base64url')
  const publicId = nanoid()
  const expiresAt = Math.floor(Date.now() / 1000) + maxAgeSeconds
  await database.insert(sessions).values({
    id: publicId,
    tokenHash: hashSessionToken(sessionToken),
    userId,
    expiresAt,
  })
  return { sessionToken, publicId, expiresAt, maxAgeSeconds }
}

/** The unexpired session a cookie token belongs to, or null. */
export async function findActiveSessionByToken(
  database: Database,
  sessionToken: string
): Promise<{ id: string; userId: number; expiresAt: number } | null> {
  return (
    (await database
      .select({ id: sessions.id, userId: sessions.userId, expiresAt: sessions.expiresAt })
      .from(sessions)
      .where(and(
        eq(sessions.tokenHash, hashSessionToken(sessionToken)),
        gt(sessions.expiresAt, Math.floor(Date.now() / 1000))
      ))
      .get()) ?? null
  )
}

/** End the session a cookie token belongs to, if any. */
export async function deleteSessionByToken(database: Database, sessionToken: string): Promise<void> {
  await database.delete(sessions).where(eq(sessions.tokenHash, hashSessionToken(sessionToken)))
}

/**
 * End the session a cookie token belongs to and record an `auth.logout` event in the same
 * transaction when an active session was ended. Returns true if a session was deleted.
 */
export async function logoutSessionByToken(
  database: Database,
  sessionToken: string,
  options?: { now?: Date },
): Promise<boolean> {
  return withWriteTransaction(database, async (tx) => {
    const deleted = await tx
      .delete(sessions)
      .where(eq(sessions.tokenHash, hashSessionToken(sessionToken)))
      .returning({ id: sessions.id, userId: sessions.userId })

    if (deleted.length === 0) {
      return false
    }

    const sessionRow = deleted[0]
    const userRow = await tx
      .select({ id: users.id, name: users.name, role: users.role })
      .from(users)
      .where(eq(users.id, sessionRow.userId))
      .get()

    await recordActivity(tx, {
      action: 'auth.logout',
      targetType: 'user',
      targetId: sessionRow.userId,
      targetLabel: userRow?.name ?? null,
      summary: {},
      occurredAt: toStoredTimestamp(options?.now ?? new Date()),
      actor: {
        actorType: 'user',
        userId: sessionRow.userId,
        actorName: userRow?.name ?? null,
        actorRole: userRow ? toActorRole(userRow.role) : null,
        channel: 'web',
      },
    })

    return true
  })
}

/**
 * End all of a user's sessions (or all but the one a cookie token belongs to when `keepToken`
 * is given) and revoke all of the user's active Connected apps.
 */
export async function deleteUserSessions(
  database: Database,
  userId: number,
  keepToken?: string,
  options?: {
    revokedBy?: 'self' | 'admin' | 'password_reset' | 'user_deleted'
    requestId?: string
  },
): Promise<{ sessionsRevoked: number; connectedAppsRevoked: number }> {
  return withWriteTransaction(database, async (tx) => {
    const deletedSessions = await tx
      .delete(sessions)
      .where(
        keepToken
          ? and(eq(sessions.userId, userId), ne(sessions.tokenHash, hashSessionToken(keepToken)))
          : eq(sessions.userId, userId),
      )
      .returning({ id: sessions.id })
    await tx
      .delete(oauthAuthorizationCodes)
      .where(and(eq(oauthAuthorizationCodes.userId, userId), isNull(oauthAuthorizationCodes.usedAt)))
    const connectedAppsRevoked = await revokeAllUserConnectedApps(tx, userId, {
      revokedBy: options?.revokedBy,
      requestId: options?.requestId,
    })
    return {
      sessionsRevoked: deletedSessions.length,
      connectedAppsRevoked,
    }
  })
}

/**
 * Check that an email and a username can be given to a user: `userId`, or a new user when
 * omitted. Emails and usernames are unique across every user, soft-deleted ones included, so
 * a deleted user still holds theirs. An active holder throws a `ValidationError` (400, as
 * before); a soft-deleted holder throws a `ConflictError` (409) that says to restore that user.
 */
export async function assertUserIdentityFree(
  database: Database,
  identity: { email?: string | null; username?: string | null },
  userId?: number
): Promise<void> {
  const fields = [
    { label: 'Email', column: users.email, value: identity.email },
    { label: 'Username', column: users.username, value: identity.username },
  ]
  for (const { label, column, value } of fields) {
    if (!value) continue
    const holder = await database
      .select({ id: users.id, deletedAt: users.deletedAt })
      .from(users)
      .where(userId === undefined ? eq(column, value) : and(eq(column, value), ne(users.id, userId)))
      .get()
    if (!holder) continue
    if (holder.deletedAt === null) throw new ValidationError(`${label} already in use`)
    throw new ConflictError(
      `${label} already in use by a deleted user. Restore that user, or choose another ${label.toLowerCase()}.`
    )
  }
}

export async function registerApprovedUser(
  database: Database,
  data: {
    email: string
    name: string
    username?: string | null
    password: string
    role: string
  }
): Promise<typeof usersTable.$inferSelect> {
  await assertUserIdentityFree(database, { email: data.email, username: data.username })
  const passwordHash = await bcrypt.hash(data.password, BCRYPT_COST)
  const createdAt = utcNow()
  return withWriteTransaction(database, async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        email: data.email,
        username: data.username ?? null,
        name: data.name,
        passwordHash,
        role: data.role,
        createdAt,
        approvedAt: createdAt,
      })
      .returning()

    await recordActivity(tx, {
      action: 'user.created',
      targetType: 'user',
      targetId: user.id,
      targetLabel: user.name,
      summary: {
        role: toActorRole(user.role),
        approved: true,
      },
      targets: [{ entityType: 'user', entityId: user.id, relation: 'created' }],
    })

    return user
  })
}
