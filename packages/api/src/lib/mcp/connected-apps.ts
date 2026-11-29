import { and, desc, eq, gt, isNull, or } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { connectedApps, oauthClients, users } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { recordActivity } from '../activity'
import { utcNow } from '../datetime'
import { logInfo } from '../observability'

export interface ConnectedAppSummary {
  id: string
  clientId: string
  clientName: string
  createdAt: string
  lastUsedAt: string | null
}

/**
 * List active (non-revoked, non-expired) Connected apps for a user, most recently connected first.
 * Selects only public metadata fields — token hashes are never exposed.
 */
export async function listUserConnectedApps(
  database: Database,
  userId: number,
  now: Date = new Date(),
): Promise<ConnectedAppSummary[]> {
  const nowSeconds = Math.floor(now.getTime() / 1000)

  return database
    .select({
      id: connectedApps.id,
      clientId: connectedApps.clientId,
      clientName: oauthClients.name,
      createdAt: connectedApps.createdAt,
      lastUsedAt: connectedApps.lastUsedAt,
    })
    .from(connectedApps)
    .innerJoin(oauthClients, eq(connectedApps.clientId, oauthClients.id))
    .where(
      and(
        eq(connectedApps.userId, userId),
        isNull(connectedApps.revokedAt),
        or(
          gt(connectedApps.refreshTokenExpiresAt, nowSeconds),
          gt(connectedApps.accessTokenExpiresAt, nowSeconds),
        ),
      ),
    )
    .orderBy(desc(connectedApps.createdAt))
}

/**
 * Revoke a single active Connected app by its public id.
 * When `options.userId` is provided, only revokes if the connection belongs to that user.
 * Returns true if an active connection was revoked, false otherwise.
 */
export async function revokeConnectedApp(
  database: Database,
  connectionId: string,
  options?: {
    userId?: number
    revokedBy?: 'self' | 'admin' | 'reuse_detection'
    requestId?: string
  },
): Promise<boolean> {
  const conditions = [
    eq(connectedApps.id, connectionId),
    isNull(connectedApps.revokedAt),
  ]
  if (options?.userId !== undefined) {
    conditions.push(eq(connectedApps.userId, options.userId))
  }

  const revokedBy = options?.revokedBy ?? (options?.userId !== undefined ? 'self' : 'admin')

  const revoked = await withWriteTransaction(database, async (tx) => {
    const rows = await tx
      .update(connectedApps)
      .set({ revokedAt: utcNow() })
      .where(and(...conditions))
      .returning({
        id: connectedApps.id,
        userId: connectedApps.userId,
        clientId: connectedApps.clientId,
      })

    if (rows.length > 0) {
      const row = rows[0]
      const client = await tx
        .select({ name: oauthClients.name })
        .from(oauthClients)
        .where(eq(oauthClients.id, row.clientId))
        .get()

      await recordActivity(tx, {
        action: 'connected_app.revoked',
        targetType: 'connected_app',
        targetId: row.id,
        targetLabel: client?.name ?? row.id,
        summary: {
          clientId: row.clientId,
          ...(client?.name ? { clientName: client.name } : {}),
          revokedBy,
        },
        targets: [
          { entityType: 'connected_app', entityId: row.id, relation: 'deleted' },
          { entityType: 'user', entityId: row.userId, relation: 'affected' },
        ],
        ...(options?.requestId ? { actor: { requestId: options.requestId } } : {}),
      })
    }

    return rows
  })

  if (revoked.length > 0) {
    logInfo('Connected app revoked', {
      userId: revoked[0].userId,
      connectedAppId: revoked[0].id,
      ...(options?.requestId ? { requestId: options.requestId } : {}),
    })
  }

  return revoked.length > 0
}

/**
 * Revoke all active Connected apps belonging to a user.
 * Returns the number of connections revoked.
 */
export async function revokeAllUserConnectedApps(
  database: Database,
  userId: number,
  options?: {
    revokedBy?: 'self' | 'admin' | 'password_reset' | 'user_deleted'
    requestId?: string
  },
): Promise<number> {
  const revokedBy = options?.revokedBy ?? 'admin'

  const revoked = await withWriteTransaction(database, async (tx) => {
    const rows = await tx
      .update(connectedApps)
      .set({ revokedAt: utcNow() })
      .where(and(eq(connectedApps.userId, userId), isNull(connectedApps.revokedAt)))
      .returning({ id: connectedApps.id })

    if (rows.length > 0) {
      const userRow = await tx
        .select({ name: users.name })
        .from(users)
        .where(eq(users.id, userId))
        .get()

      await recordActivity(tx, {
        action: 'connected_app.revoked_all',
        targetType: 'user',
        targetId: userId,
        targetLabel: userRow?.name ?? `User #${userId}`,
        summary: {
          count: rows.length,
          revokedBy,
        },
        targets: [
          { entityType: 'user', entityId: userId, relation: 'affected' },
          ...rows.map((r) => ({
            entityType: 'connected_app' as const,
            entityId: r.id,
            relation: 'deleted' as const,
          })),
        ],
        ...(options?.requestId ? { actor: { requestId: options.requestId } } : {}),
      })
    }

    return rows
  })

  if (revoked.length > 0) {
    logInfo('Connected apps revoked for user', {
      userId,
      count: revoked.length,
      ...(options?.requestId ? { requestId: options.requestId } : {}),
    })
  }

  return revoked.length
}
