import { inArray } from 'drizzle-orm'
import type { UserAttributionWire } from '@sampledb/contract/wire'
import type { Database } from '../db/client'
import { users } from '../db/schema'
import { SQL_IN_CHUNK_SIZE } from './sql-helpers'

export type AuditUserRow = {
  createdBy?: number | null
  updatedBy?: number | null
  /** Set on an Archived container (ADR 0015). */
  archivedBy?: number | null
}

/** Collect non-null createdBy / updatedBy / archivedBy user IDs across one or more rows. */
export function collectAuditUserIds(rows: Iterable<AuditUserRow | null | undefined>): number[] {
  const ids = new Set<number>()
  for (const row of rows) {
    if (!row) continue
    if (row.createdBy != null) ids.add(row.createdBy)
    if (row.updatedBy != null) ids.add(row.updatedBy)
    if (row.archivedBy != null) ids.add(row.archivedBy)
  }
  return [...ids]
}

/**
 * Load resolved Record authorship user objects in one batched query (chunked only above SQL_IN_CHUNK_SIZE).
 * Soft-deleted users keep their name and set `deactivated: true`; active users omit `deactivated` (ADR 0005).
 */
export async function loadUserAttributions(
  database: Database,
  userIds: Iterable<number | null | undefined>,
): Promise<Map<number, UserAttributionWire>> {
  const uniqueIds = [...new Set([...userIds].filter((id): id is number => id != null))]
  const map = new Map<number, UserAttributionWire>()
  if (uniqueIds.length === 0) return map

  for (let i = 0; i < uniqueIds.length; i += SQL_IN_CHUNK_SIZE) {
    const batch = uniqueIds.slice(i, i + SQL_IN_CHUNK_SIZE)
    const rows = await database
      .select({ id: users.id, name: users.name, deletedAt: users.deletedAt })
      .from(users)
      .where(inArray(users.id, batch))

    for (const row of rows) {
      map.set(row.id, {
        id: row.id,
        name: row.name,
        ...(row.deletedAt !== null ? { deactivated: true } : {}),
      })
    }
  }

  return map
}

/** Format a resolved user attribution for text surfaces (exports, MCP): appends " (deactivated)" when soft-deleted. */
export function formatUserAttributionName(
  user: UserAttributionWire | null | undefined,
): string | undefined {
  if (!user) return undefined
  return user.deactivated ? `${user.name} (deactivated)` : user.name
}

/** Remove raw createdBy / updatedBy integer columns from a persistence row before serializing to wire JSON. */
export function stripRawAuditColumns<T extends Record<string, unknown>>(
  row: T,
): Omit<T, 'createdBy' | 'updatedBy'> {
  const { createdBy: _createdBy, updatedBy: _updatedBy, ...rest } = row
  return rest as Omit<T, 'createdBy' | 'updatedBy'>
}

/**
 * Replace raw createdBy / updatedBy integer FKs with resolved createdByUser / updatedByUser objects.
 * Unset (null) attributions are omitted so wire JSON obeys ADR 0005.
 */
export function withUserAttribution<T extends AuditUserRow>(
  row: T,
  userMap: ReadonlyMap<number, UserAttributionWire>,
): Omit<T, 'createdBy' | 'updatedBy'> & {
  createdByUser?: UserAttributionWire
  updatedByUser?: UserAttributionWire
} {
  const { createdBy, updatedBy, ...rest } = row
  const createdByUser = createdBy != null ? userMap.get(createdBy) : undefined
  const updatedByUser = updatedBy != null ? userMap.get(updatedBy) : undefined
  return {
    ...rest,
    ...(createdByUser ? { createdByUser } : {}),
    ...(updatedByUser ? { updatedByUser } : {}),
  }
}
