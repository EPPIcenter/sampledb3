import { createHash, randomBytes } from 'node:crypto'
import { and, desc, eq, isNull, lte, or } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { Database } from '../../db/client'
import { apiTokens, users } from '../../db/schema'
import { withWriteTransaction } from '../../db/write-transaction'
import { getActorContext, recordActivity, type ActorOverride } from '../activity'
import { parseStoredTimestamp, toStoredTimestamp } from '../datetime'
import { NotFoundError, ValidationError } from '../error-handler'
import { logWarn } from '../observability'

/** Prefix for raw integration service tokens so secret scanners recognize them unambiguously. */
export const SERVICE_TOKEN_PREFIX = 'sdb_int_'

/** Scope granted to read-only `/api/integrations/v1` service tokens. */
export const INTEGRATION_READ_SCOPE = 'integrations:read'

/** Minimum interval between `api_tokens.last_used_at` updates for a token. */
export const SERVICE_TOKEN_LAST_USED_THROTTLE_MS = 60_000

export interface ServiceTokenRecord {
  id: string
  name: string
  scope: string
  createdBy: number | null
  createdAt: string
  lastUsedAt: string | null
  expiresAt: number | null
  revokedAt: string | null
  active: boolean
}

export interface CreateServiceTokenInput {
  name: string
  scope?: string
  createdBy?: number | null
  expiresAt?: number | null
  now?: Date
}

export interface CreateServiceTokenResult {
  /** Raw bearer secret (256 bits of entropy). Returned once and never persisted. */
  token: string
  record: ServiceTokenRecord
}

export type AuthenticateServiceTokenResult =
  | { ok: true; token: ServiceTokenRecord }
  | { ok: false; reason: 'invalid_api_token' | 'token_scope' }

/**
 * SHA-256 hex digest of a raw service token. Only the hash is stored in SQLite,
 * matching `sessions` and `connected_apps`.
 */
export function hashServiceToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex')
}

function isTokenActive(
  row: Pick<typeof apiTokens.$inferSelect, 'revokedAt' | 'expiresAt'>,
  now: Date,
): boolean {
  if (row.revokedAt !== null) return false
  if (row.expiresAt !== null && row.expiresAt <= Math.floor(now.getTime() / 1000)) return false
  return true
}

function toServiceTokenRecord(
  row: typeof apiTokens.$inferSelect,
  now: Date,
): ServiceTokenRecord {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    active: isTokenActive(row, now),
  }
}

function defaultSystemActor(): ActorOverride | undefined {
  if (getActorContext()) return undefined
  return {
    actorType: 'system',
    userId: null,
    actorName: 'CLI',
    actorRole: null,
    channel: 'system',
  }
}

/**
 * Mint a new admin service token with 256 bits of random entropy.
 * Stores only its SHA-256 hex digest and records an admin-only `api_token.created` Activity event.
 */
export async function createServiceToken(
  database: Database,
  input: CreateServiceTokenInput,
): Promise<CreateServiceTokenResult> {
  const name = input.name.trim()
  if (!name) {
    throw new ValidationError('Service token name is required')
  }
  const scope = (input.scope ?? INTEGRATION_READ_SCOPE).trim()
  if (!scope) {
    throw new ValidationError('Service token scope is required')
  }
  const now = input.now ?? new Date()
  if (input.expiresAt !== undefined && input.expiresAt !== null) {
    if (!Number.isInteger(input.expiresAt) || input.expiresAt <= Math.floor(now.getTime() / 1000)) {
      throw new ValidationError('expiresAt must be a future Unix epoch timestamp in seconds')
    }
  }

  if (input.createdBy !== undefined && input.createdBy !== null) {
    const creator = await database
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, input.createdBy))
      .get()
    if (!creator) {
      throw new ValidationError(`User with id ${input.createdBy} not found`)
    }
  }

  const rawToken = `${SERVICE_TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`
  const tokenHash = hashServiceToken(rawToken)
  const id = nanoid()
  const createdAt = toStoredTimestamp(now)

  const inserted = await withWriteTransaction(database, async (tx) => {
    const [row] = await tx
      .insert(apiTokens)
      .values({
        id,
        name,
        tokenHash,
        scope,
        createdBy: input.createdBy ?? null,
        createdAt,
        expiresAt: input.expiresAt ?? null,
      })
      .returning()

    await recordActivity(tx, {
      action: 'api_token.created',
      targetType: 'api_token',
      targetId: row.id,
      targetLabel: row.name,
      summary: {
        name: row.name,
        scope: row.scope,
        ...(row.expiresAt !== null ? { expiresAt: row.expiresAt } : {}),
      },
      targets: [{ entityType: 'api_token', entityId: row.id, relation: 'created' }],
      occurredAt: createdAt,
      actor: defaultSystemActor(),
    })

    return row
  })

  return {
    token: rawToken,
    record: toServiceTokenRecord(inserted, now),
  }
}

/**
 * List all service tokens (newest first). Never returns token hashes or raw tokens.
 */
export async function listServiceTokens(
  database: Database,
  now: Date = new Date(),
): Promise<ServiceTokenRecord[]> {
  const rows = await database
    .select()
    .from(apiTokens)
    .orderBy(desc(apiTokens.createdAt), desc(apiTokens.id))
  return rows.map((row) => toServiceTokenRecord(row, now))
}

/**
 * Revoke a service token by its public id. Idempotent if already revoked.
 */
export async function revokeServiceToken(
  database: Database,
  id: string,
  options?: { now?: Date },
): Promise<{ record: ServiceTokenRecord; alreadyRevoked: boolean }> {
  const now = options?.now ?? new Date()
  const existing = await database.select().from(apiTokens).where(eq(apiTokens.id, id)).get()
  if (!existing) {
    throw new NotFoundError('Service token', id)
  }
  if (existing.revokedAt !== null) {
    return { record: toServiceTokenRecord(existing, now), alreadyRevoked: true }
  }

  const revokedAt = toStoredTimestamp(now)
  const updated = await withWriteTransaction(database, async (tx) => {
    const rows = await tx
      .update(apiTokens)
      .set({ revokedAt })
      .where(and(eq(apiTokens.id, id), isNull(apiTokens.revokedAt)))
      .returning()

    const row = rows.at(0)
    if (!row) {
      const current = await tx.select().from(apiTokens).where(eq(apiTokens.id, id)).get()
      if (!current) {
        throw new NotFoundError('Service token', id)
      }
      return { row: current, alreadyRevoked: true }
    }

    await recordActivity(tx, {
      action: 'api_token.revoked',
      targetType: 'api_token',
      targetId: row.id,
      targetLabel: row.name,
      summary: {
        name: row.name,
        scope: row.scope,
      },
      targets: [{ entityType: 'api_token', entityId: row.id, relation: 'updated' }],
      occurredAt: revokedAt,
      actor: defaultSystemActor(),
    })

    return { row, alreadyRevoked: false }
  })

  return {
    record: toServiceTokenRecord(updated.row, now),
    alreadyRevoked: updated.alreadyRevoked,
  }
}

/**
 * Authenticate a raw bearer token against `api_tokens` for the required scope.
 */
export async function authenticateServiceToken(
  database: Database,
  rawToken: string,
  options?: { requiredScope?: string; now?: Date },
): Promise<AuthenticateServiceTokenResult> {
  const now = options?.now ?? new Date()
  const requiredScope = options?.requiredScope ?? INTEGRATION_READ_SCOPE
  const tokenHash = hashServiceToken(rawToken)

  const row = await database
    .select()
    .from(apiTokens)
    .where(eq(apiTokens.tokenHash, tokenHash))
    .get()

  if (!row) {
    return { ok: false, reason: 'invalid_api_token' }
  }
  if (!isTokenActive(row, now)) {
    return { ok: false, reason: 'invalid_api_token' }
  }
  if (row.scope !== requiredScope) {
    return { ok: false, reason: 'token_scope' }
  }

  return {
    ok: true,
    token: toServiceTokenRecord(row, now),
  }
}

/**
 * Update `api_tokens.last_used_at` at most once per minute per token.
 * Runs as a single conditional UPDATE outside transaction helpers; losing a write is harmless.
 */
export async function touchServiceTokenLastUsed(
  database: Database,
  tokenId: string,
  previousLastUsedAt: string | null,
  now: Date = new Date(),
): Promise<boolean> {
  if (previousLastUsedAt !== null) {
    const parsed = parseStoredTimestamp(previousLastUsedAt)
    if (parsed !== null && now.getTime() - parsed.getTime() < SERVICE_TOKEN_LAST_USED_THROTTLE_MS) {
      return false
    }
  }

  const nowStamp = toStoredTimestamp(now)
  const cutoffStamp = toStoredTimestamp(
    new Date(now.getTime() - SERVICE_TOKEN_LAST_USED_THROTTLE_MS),
  )

  try {
    const updated = await database
      .update(apiTokens)
      .set({ lastUsedAt: nowStamp })
      .where(
        and(
          eq(apiTokens.id, tokenId),
          or(isNull(apiTokens.lastUsedAt), lte(apiTokens.lastUsedAt, cutoffStamp)),
        ),
      )
      .returning({ id: apiTokens.id })

    return updated.length > 0
  } catch (error) {
    logWarn(
      'Failed to update service token last_used_at',
      { serviceTokenId: tokenId },
      error instanceof Error ? error : new Error(String(error)),
    )
    return false
  }
}
