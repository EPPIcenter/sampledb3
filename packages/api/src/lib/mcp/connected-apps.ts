import { and, desc, eq, gt, isNull, or } from 'drizzle-orm'
import type { Database } from '../../db/client'
import { connectedApps, oauthClients } from '../../db/schema'
import { utcNow } from '../datetime'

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
  options?: { userId?: number },
): Promise<boolean> {
  const conditions = [
    eq(connectedApps.id, connectionId),
    isNull(connectedApps.revokedAt),
  ]
  if (options?.userId !== undefined) {
    conditions.push(eq(connectedApps.userId, options.userId))
  }

  const revoked = await database
    .update(connectedApps)
    .set({ revokedAt: utcNow() })
    .where(and(...conditions))
    .returning({ id: connectedApps.id })

  return revoked.length > 0
}

/**
 * Revoke all active Connected apps belonging to a user.
 * Returns the number of connections revoked.
 */
export async function revokeAllUserConnectedApps(
  database: Database,
  userId: number,
): Promise<number> {
  const revoked = await database
    .update(connectedApps)
    .set({ revokedAt: utcNow() })
    .where(and(eq(connectedApps.userId, userId), isNull(connectedApps.revokedAt)))
    .returning({ id: connectedApps.id })

  return revoked.length
}
